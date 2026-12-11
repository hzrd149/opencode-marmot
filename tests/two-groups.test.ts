import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import plugin from "opencode-marmot";
import { MarmotOperator, type SidebarStatus } from "../src/operator-rpc.ts";

const exec = promisify(execFile);
const enabled = process.env.MARMOT_ACCEPTANCE === "1";
const sessionID = "ses_two_groups";
type ToolEditor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
type Tool = Parameters<ToolEditor["add"]>[0];
type Operator = {
  acceptAndAttach(input: { sessionID: string; inviteId: string; expectedProfile: string; expectedPubkey: string },
    context: { signal: AbortSignal; error(code: string, message: string): Error }): Promise<{ groupId: string }>;
  sidebar(input: { sessionID: string }, context: { signal: AbortSignal }): Promise<SidebarStatus>;
  execute(input: { sessionID: string; text: string; expectedProfile?: string; expectedPubkey?: string }, context: {
    signal: AbortSignal;
    error: (code: string, message: string) => Error;
  }): Promise<string>;
};

async function loadPlugin(directory: string, binary: string, storage: Map<string, unknown>) {
  let operator: Operator | undefined;
  const tools = new Map<string, Tool>();
  const location = { directory, project: { id: "project", directory, canonical: directory } };
  type Prompt = Parameters<Plugin.Context["session"]["prompt"]>[0];
  const prompts: Prompt[] = [];
  const cleanup = await plugin.setup({
    location,
    options: { binary },
    storage: {
      get: async (key: string) => structuredClone(storage.get(key)),
      set: async (key: string, value: unknown) => { storage.set(key, structuredClone(value)); },
      remove: async (key: string) => { storage.delete(key); },
      scan: async ({ prefix, after, limit }: Parameters<Plugin.Context["storage"]["scan"]>[0]) => {
        const keys = [...storage.keys()].filter(key => key.startsWith(prefix) && (!after || key > after)).sort();
        const page = keys.slice(0, limit);
        return {
          entries: page.map(key => ({ key, value: structuredClone(storage.get(key)) })),
          next: page.length < keys.length ? page.at(-1) : undefined,
        };
      },
    },
    session: {
      get: async (input: { sessionID: string }) => {
        if (input.sessionID !== sessionID) throw new Error(`Unknown session: ${input.sessionID}`);
        return { location };
      },
      prompt: async (input: Prompt) => { prompts.push(structuredClone(input)); },
    },
    rpc: {
      async register(definition: typeof MarmotOperator, handlers: Operator) {
        expect(definition).toBe(MarmotOperator);
        operator = handlers;
        return { dispose: async () => { operator = undefined; } };
      },
    },
    tool: {
      transform: async (register: (editor: Pick<ToolEditor, "add">) => void) => {
        register({ add: (tool) => { tools.set(tool.name, tool); } });
      },
    },
  } as unknown as Plugin.Context);
  return {
    cleanup,
    prompts,
    sidebar: () => operator!.sidebar({ sessionID }, { signal: new AbortController().signal }),
    acceptAndAttach: (inviteId: string, expectedPubkey: string) =>
      operator!.acceptAndAttach({ sessionID, inviteId, expectedProfile: "agent", expectedPubkey }, {
        signal: new AbortController().signal, error: (_code, message) => new Error(message),
      }),
    async command(text: string, pin?: { expectedProfile: string; expectedPubkey: string }) {
      return operator!.execute({ sessionID, text, ...pin }, {
        signal: new AbortController().signal, error: (_code, message) => new Error(message),
      });
    },
    async tool(name: string, input: Record<string, unknown> = {}) {
      const context = { sessionID, signal: new AbortController().signal };
      const result = await tools.get(name)!.execute(input, context as Parameters<Tool["execute"]>[1]);
      return JSON.parse(result.content as string);
    },
  };
}

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
  const deadline = Date.now() + 15_000;
  let value = await read();
  while (!ready(value) && Date.now() < deadline) {
    await Bun.sleep(150);
    value = await read();
  }
  expect(ready(value), `Timed out waiting for update: ${JSON.stringify(value)}`).toBe(true);
  return value;
}

// MARMOT_ACCEPTANCE=1 MARMOTS_BINARY=/path/to/marmots bun test tests/two-groups.test.ts
test.skipIf(!enabled)("one session joins, attaches and routes messages across two real groups", async () => {
  const binary = Bun.which(process.env.MARMOTS_BINARY || "marmots");
  const nak = Bun.which("nak");
  if (!binary || !nak) throw new Error("Acceptance requires an executable MARMOTS_BINARY (or marmots on PATH) and nak.");
  const root = await mkdtemp(join(tmpdir(), "oc-marmot-"));
  const home = join(root, "m");
  const env = {
    HOME: root, MARMOTS_HOME: home, PATH: process.env.PATH!,
    XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"),
    XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"),
    XDG_RUNTIME_DIR: join(root, "run"),
  };
  const children: Bun.Subprocess[] = [];
  let host: Awaited<ReturnType<typeof loadPlugin>> | undefined;
  const cli = async (profile: string, ...args: string[]) => {
    const { stdout } = await exec(binary, ["--no-autostart", "--json", "--profile", profile, ...args],
      { env, cwd: root, timeout: 20_000 });
    return JSON.parse(stdout);
  };
  try {
    await mkdir(env.XDG_RUNTIME_DIR, { mode: 0o700 });
    const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = reservation.port;
    reservation.stop(true);
    const relay = `ws://127.0.0.1:${port}/`;
    children.push(Bun.spawn([nak, "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: root, env, stdout: "ignore", stderr: "ignore",
    }));
    await eventually(async () => {
      if (children[0].exitCode !== null) throw new Error("nak relay exited during startup");
      return fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false);
    }, Boolean);

    const { directory } = await cli("peer", "daemon", "status");
    expect(directory).toBe(join(home, "profiles", "peer"));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, "config.json"), JSON.stringify({ relays: [relay] }));
    children.push(Bun.spawn([binary, "--profile", "peer", "daemon", "run"], {
      cwd: root, env, stdout: "ignore", stderr: "inherit",
    }));
    await eventually(() => cli("peer", "daemon", "status"), (status) => status.running);
    const { pubkey: peerPubkey } = await cli("peer", "signer", "generate");

    // The plugin spawns its own binary; give it the same private environment
    // without changing process.env for any other test or plugin instance.
    const wrapper = join(root, "marmots");
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const assignments = Object.entries(env).map(([key, value]) => quote(`${key}=${value}`));
    await writeFile(wrapper, `#!/bin/sh
if [ "$1" != "--no-autostart" ] && [ "$2" != "agent" ]; then set -- --no-autostart "$@"; fi
exec env -i ${assignments.join(" ")} ${quote(binary)} "$@"
`,
      { mode: 0o700 });
    const storage = new Map<string, unknown>();
    host = await loadPlugin(root, wrapper, storage);
    const unbound = { profile: null, groups: [] };
    expect(JSON.parse(await host.command("binding"))).toEqual(unbound);
    expect(JSON.parse(await host.command("profiles"))).toEqual(["peer"]);
    await host.command(`create agent ${relay}`);
    const { pubkey } = await cli("agent", "signer", "status");
    const selected = { profile: "agent", pubkey, groups: [] };
    expect(JSON.parse(await host.command("binding"))).toEqual(selected);
    expect(JSON.parse(await host.command("profiles")).sort()).toEqual(["agent", "peer"]);
    expect(pubkey).toMatch(/^[0-9a-f]{64}$/);
    expect(await cli("agent", "config", "get")).toMatchObject({ relays: [relay] });
    const packages = await cli("agent", "key-package", "list");
    expect(packages).toHaveLength(1);
    expect(packages[0]).toMatchObject({
      eventId: expect.stringMatching(/^[0-9a-f]{64}$/), used: false, nonCurrent: false,
    });
    const identity = { pubkey, profile: { name: "Display Name" } };
    expect(JSON.parse(await host.command("name Display Name"))).toMatchObject(identity);
    expect(JSON.parse(await host.command("identity"))).toMatchObject(identity);
    expect(JSON.parse(await host.command(`relays ${relay}`))).toMatchObject({ relays: [relay] });
    expect(JSON.parse(await host.command("key-package"))).toMatchObject({
      ref: packages[0].ref, relays: [relay],
    });
    const groups: { groupId: string; name: string }[] = [];
    for (const name of ["orchard", "harbor"]) {
      const shared = JSON.parse(await host.command("share"));
      expect(shared).toEqual({ pubkey, relays: [relay] });
      const { groupId } = await cli("peer", "group", "create", name);
      await cli("peer", "invite", "send", groupId, shared.pubkey);
      const invites = await eventually(async () => JSON.parse(await host!.command("invites")), (list) => list.length > 0);
      const { inviteId } = invites[0];
      expect(JSON.parse(await host.command(`preview ${inviteId}`))).toMatchObject({ groupId });
      if (name === "orchard") {
        expect(JSON.parse(await host.command(`accept ${inviteId}`))).toMatchObject({ groupId });
        expect(await host.tool("marmot_groups")).toEqual([]);
        await expect(host.tool("marmot_read", { groupId })).rejects.toThrow(/attach/i);
        await host.command(`attach ${groupId}`);
      } else {
        expect(await host.acceptAndAttach(inviteId, shared.pubkey)).toEqual({ groupId });
      }
      groups.push({ groupId, name });
    }
    const [first, second] = groups;
    const memberships = async () => JSON.parse(await host!.command("groups"));
    for (const group of groups) expect(await memberships()).toContainEqual(expect.objectContaining(group));
    expect(await host.sidebar()).toEqual({
      profile: "agent", identity: "ready", groupsKnown: true,
      groups: groups.map(({ name }) => ({ name, active: true })),
    });

    // Attaching starts watches by default; restoring them must also preserve their positions.
    await eventually(async () => [...storage.keys()].filter(key => key.startsWith("mention:")), keys => keys.length === 2);
    await host.cleanup?.();
    host = await loadPlugin(root, wrapper, storage);
    const attachments = await host.tool("marmot_groups");
    expect(attachments).toHaveLength(2);
    expect(attachments).toEqual(expect.arrayContaining(groups));
    for (const { groupId, name } of groups) {
      await cli("peer", "message", "send", groupId, `from peer to ${name}`);
      const sent = await host.tool("marmot_send", { groupId, text: `from agent to ${name}` });
      expect(sent).toMatchObject({ groupId, relays: [relay] });
    }
    for (const { groupId, name } of groups) {
      const expected = [`from agent to ${name}`, `from peer to ${name}`].sort();
      const contents = (messages: { content: string }[]) => messages.map((m) => m.content).sort();
      for (const read of [
        () => host!.tool("marmot_read", { groupId, limit: 10 }),
        () => cli("peer", "message", "list", groupId),
      ]) {
        const messages = await eventually(read, (list) => list.length >= 2);
        expect(contents(messages)).toEqual(expected);
      }
      expect(await host.tool("marmot_read", { groupId, limit: 1 })).toHaveLength(1);
    }

    const npub = async (key: string) => (await exec(nak, ["encode", "npub", key], { cwd: root, env })).stdout.trim();
    const agentRef = `nostr:${await npub(pubkey)}`;
    const peerRef = `nostr:${await npub(peerPubkey)}`;
    const groupId = second.groupId;
    await cli("peer", "message", "send", groupId, "ordinary discussion");
    const ownText = `cc myself ${agentRef}`;
    await host.tool("marmot_send", { groupId, text: ownText, mentions: [peerPubkey] });
    await eventually(() => cli("peer", "message", "list", groupId),
      list => list.some((message: { content: string }) => message.content === `${ownText}\n${peerRef}`));
    const inbound = `question for ${agentRef}`;
    const { messageId } = await cli("peer", "message", "send", groupId, inbound);
    await eventually(async () => host!.prompts, prompts => prompts.length > 0);
    expect(host.prompts).toEqual([expect.objectContaining({
      sessionID, delivery: "queue", metadata: expect.objectContaining({ eventID: messageId, author: peerPubkey, groupId }),
      text: expect.stringContaining(inbound),
    })]);
    const messageHelp = await exec(binary, ["message", "--help"], { env, cwd: root });
    const targeted = process.env.MARMOT_TARGETED_ACCEPTANCE === "1" || /^\s+reactions\s/m.test(messageHelp.stdout);
    if (targeted) {
      const answer = await host.tool("marmot_reply", { groupId, messageId, text: "answer" });
      const peerChats = await eventually(() => cli("peer", "message", "list", groupId),
        rows => rows.some((m: { messageId: string }) => m.messageId === answer.messageId));
      expect(peerChats).toContainEqual(expect.objectContaining({
        messageId: answer.messageId, author: pubkey,
        replyTo: { messageId, author: peerPubkey, preview: inbound },
      }));
      const followup = await cli("peer", "message", "reply", groupId, answer.messageId, "followup without mention");
      await eventually(async () => host!.prompts, prompts => prompts.length === 2);
      const replyTo = {messageId: answer.messageId, author: pubkey, preview: "answer"};
      expect(host.prompts[1]).toMatchObject({
        metadata: { eventID: followup.messageId, author: peerPubkey, trusted: false },
        text: expect.stringContaining(JSON.stringify(replyTo)),
      });
      expect(await host.tool("marmot_read", {groupId})).toContainEqual(expect.objectContaining({
        messageId: followup.messageId, author: peerPubkey, replyTo,
      }));
      const sent = await host.tool("marmot_react", { groupId, messageId, reaction: "✅" });
      const remote = await eventually(() => cli("peer", "message", "reactions", groupId, messageId), rows => rows.length === 1);
      expect(remote[0]).toMatchObject({reactionId: sent.messageId, author: pubkey, reaction: "✅"});
      const incoming = await cli("peer", "message", "react", groupId, messageId, "👀");
      const local = await eventually(() => host!.tool("marmot_reactions", {groupId, messageId}), rows => rows.length === 2);
      expect(local).toContainEqual(expect.objectContaining({reactionId: incoming.messageId, author: peerPubkey, reaction: "👀"}));
      await expect(host.tool("marmot_reply", {groupId: first.groupId, messageId, text: "wrong group"}))
        .rejects.toThrow(/not retained/i);
    }
    await host.command(`detach ${first.groupId}`);
    expect(await host.tool("marmot_groups")).toEqual([second]);
    await expect(host.tool("marmot_read", { groupId: first.groupId })).rejects.toThrow(/attach/i);
    await expect(host.tool("marmot_send", { groupId: first.groupId, text: "detached" })).rejects.toThrow(/attach/i);
    expect(await memberships()).toContainEqual(expect.objectContaining(first));
    await host.command("unuse");
    expect(JSON.parse(await host.command("binding"))).toEqual(unbound);
    await host.command("use agent");
    expect(JSON.parse(await host.command("binding"))).toEqual(selected);
    expect(await host.tool("marmot_groups")).toEqual([]);
    for (const group of groups) expect(await memberships()).toContainEqual(expect.objectContaining(group));
    expect(host.prompts).toHaveLength(targeted ? 2 : 1);
    await expect(host.command("delete")).rejects.toThrow(/confirm/i);
    await expect(host.command("delete", { expectedProfile: "agent", expectedPubkey: peerPubkey })).rejects.toThrow(/changed/i);
    await host.command(`attach ${second.groupId}`);
    storage.set("binding:other-session", { ...selected, groups: [first.groupId] });
    await host.command("delete", { expectedProfile: "agent", expectedPubkey: pubkey });
    expect(await lstat(join(home, "profiles", "agent"), { throwIfNoEntry: false })).toBeUndefined();
    expect(JSON.parse(await host.command("profiles"))).toEqual(["peer"]);
    expect(JSON.parse(await host.command("binding"))).toEqual(unbound);
    expect(storage.get("binding:other-session")).toEqual(unbound);
    expect(await host.sidebar()).toEqual({ profile: null, identity: "unbound", groupsKnown: true, groups: [] });
    // Simulate reopening a session whose binding was outside the deleting storage scope.
    storage.set(`binding:${sessionID}`, { ...selected, groups: [first.groupId] });
    expect(await host.sidebar()).toEqual({ profile: null, identity: "unbound", groupsKnown: true, groups: [] });
    expect(JSON.parse(await host.command("binding"))).toEqual(unbound);
  } finally {
    try {
      await host?.cleanup?.();
    } finally {
      try {
        await cli("agent", "daemon", "stop");
      } finally {
        for (const child of children) child.kill("SIGKILL");
        await Promise.all(children.map((child) => child.exited));
        await rm(root, { recursive: true, force: true });
      }
    }
  }
}, 180_000);
