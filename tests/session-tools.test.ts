import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import plugin from "opencode-marmot";
import { MarmotOperator } from "../src/operator-rpc.ts";

const alpha = "aa".repeat(32);
const beta = "bb".repeat(32);
const invite = "11".repeat(32);
const pubkey = "22".repeat(32);
const relay = "wss://relay.example";

async function installFake(directory: string) {
  const binary = join(directory, "fake-marmots.cjs");
  await writeFile(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const [flag, profile, format, family, action, ...args] = process.argv.slice(2);
if (flag !== "--profile" || format !== "--json" || !["reviewer", "other"].includes(profile))
  throw new Error("unexpected profile or output mode");
const input = fs.readFileSync(0, "utf8");
const op = family + " " + action;
fs.appendFileSync(path.join(__dirname, "calls"), JSON.stringify({ profile, op, args, input }) + "\\n");
const [alpha, beta, invite, defaultKey, relay] = ${JSON.stringify([alpha, beta, invite, pubkey, relay])};
const signer = path.join(__dirname, profile + ".pubkey");
const pubkey = fs.existsSync(signer) ? fs.readFileSync(signer, "utf8") : defaultKey;
const accepted = path.join(__dirname, profile + ".accepted");
const groups = fs.existsSync(accepted) ? [alpha, beta] : [alpha];
const details = id => ({
  groupId: id, name: id === alpha ? "Alpha" : "Beta", status: "active", nostrGroupId: "44".repeat(32),
  description: "", avatarUrl: null, retentionSeconds: null, members: [pubkey], adminPubkeys: [pubkey],
  relays: [relay], mediaEndpoints: [], epoch: "1", convergence: "converged",
});
function run() {
  switch (op) {
    case "daemon status": return { running: true };
    case "signer status": return { pubkey };
    case "config get": return { relays: [relay] };
    case "key-package list": return [];
    case "invite list": return fs.existsSync(accepted) ? [] : [{ inviteId: invite, inviter: pubkey, createdAt: 1 }];
    case "invite preview":
      if (args[0] === invite) return { inviteId: invite, groupId: beta, relays: [relay],
        group: { name: "Beta", description: "", adminPubkeys: [pubkey], relays: [relay] } };
      break;
    case "invite accept":
      if (args[0] !== invite) break;
      fs.writeFileSync(accepted, "");
      return { ...details(beta), keyPackage: { consumed: "33".repeat(32), replacement: null } };
    case "group list": return groups.map(groupId => ({
      groupId, status: fs.existsSync(path.join(__dirname, profile + ".removed." + groupId)) ? "removed" : "active",
    }));
    case "group info": if (groups.includes(args[0])) return details(args[0]); break;
    case "message send":
      if (groups.includes(args[0]) && args[1] === "--stdin" && input)
        return { groupId: args[0], messageId: "55".repeat(32), relays: [relay], failedRelays: {} };
      break;
    case "message list":
      if (groups.includes(args[0]) && args[1] === "--limit")
        return [{ groupId: args[0], messageId: "66".repeat(32), author: pubkey, createdAt: 1,
          createdAtMs: 1000, content: "from " + args[0], attachments: [] }];
      break;
  }
  throw new Error("unexpected fake CLI operation: " + JSON.stringify({ op, args }));
}
console.log(JSON.stringify(run()));
`, { mode: 0o700 });
  return binary;
}

type Operator = {
  execute(input: { sessionID: string; text: string; expectedProfile?: string | null }, context: { signal: AbortSignal; error(type: string, message: string): Error }): Promise<string>;
};
type Tool = {
  name: string;
  execute(input: Record<string, unknown>, ctx: { sessionID: string; signal: AbortSignal }): Promise<{ content: string }>;
};

async function load(binary: string, directory: string, storage: Map<string, unknown>) {
  let operator: Operator | undefined;
  const tools = new Map<string, Tool>();
  function registry<T extends { name: string }>(entries: Map<string, T>) {
    return { transform: (fn: (editor: { add(item: T): void }) => void) =>
      fn({ add: (item) => entries.set(item.name, item) }) };
  }
  const ctx = {
    options: { binary }, location: { directory },
    rpc: {
      async register(definition: typeof MarmotOperator, handlers: Operator) {
        expect(definition).toBe(MarmotOperator);
        operator = handlers;
        return { dispose: async () => { operator = undefined; } };
      },
    },
    tool: registry(tools),
    storage: {
      get: async (key: string) => structuredClone(storage.get(key)),
      set: async (key: string, value: unknown) => storage.set(key, structuredClone(value)),
    },
    session: {
      get: async () => ({ location: { directory } }),
    },
  };
  const cleanup = await plugin.setup(ctx as unknown as Plugin.Context);
  return {
    cleanup,
    tools: [...tools.keys()].sort(),
    async command(sessionID: string, text: string, expectedProfile?: string | null) {
      const input = expectedProfile === undefined ? { sessionID, text } : { sessionID, text, expectedProfile };
      return operator!.execute(input, { signal: new AbortController().signal, error: (_, message) => new Error(message) });
    },
    async tool(sessionID: string, name: string, input: Record<string, unknown> = {}) {
      const result = await tools.get(name)!.execute(input, { sessionID, signal: new AbortController().signal });
      return JSON.parse(result.content);
    },
  };
}

test("operator bindings scope Marmot tools to a session across invitations, profile changes and reload", async () => {
  const directory = await mkdtemp(join(tmpdir(), "marmot-tools-"));
  const storage = new Map<string, unknown>();
  const first = "ses_first";
  const second = "ses_second";
  const calls = () => readFile(join(directory, "calls"), "utf8");
  let harness: Awaited<ReturnType<typeof load>> | undefined;
  try {
    const binary = await installFake(directory);
    harness = await load(binary, directory, storage);
    const { command, tool } = harness;
    expect(harness.tools).toEqual(["marmot_groups", "marmot_read", "marmot_send"]);
    await command(first, "use reviewer");
    expect(JSON.parse(await command(first, "invites"))[0].inviteId).toBe(invite);
    expect(JSON.parse(await command(first, `preview ${invite}`)).groupId).toBe(beta);
    await expect(command(first, `attach ${beta}`)).rejects.toThrow(/membership/i);
    const beforeStaleAccept = await calls();
    await expect(command(first, `accept ${invite}`, "other")).rejects.toThrow(/profile/i);
    expect(await calls()).toBe(beforeStaleAccept);
    expect(JSON.parse(await command(first, `accept ${invite}`, "reviewer")).groupId).toBe(beta);
    expect(JSON.parse(await command(first, "groups")).map((g: { groupId: string }) => g.groupId)).toEqual([alpha, beta]);
    expect(await tool(first, "marmot_groups")).toEqual([]);
    await expect(tool(first, "marmot_read", { groupId: beta })).rejects.toThrow(/not attached/i);

    await command(first, `attach ${alpha}`);
    await command(first, `attach ${beta}`);
    await command(first, "use reviewer");
    await expect(tool(second, "marmot_groups")).rejects.toThrow(/profile/i);
    await command(second, "use reviewer");
    await command(second, `attach ${alpha}`);
    const beforeList = await calls();
    expect(await tool(second, "marmot_groups")).toEqual([{ groupId: alpha, name: "Alpha" }]);
    expect((await calls()).slice(beforeList.length)).not.toContain(beta);
    const beforeDenied = await calls();
    await expect(tool(second, "marmot_read", { groupId: beta })).rejects.toThrow(/not attached/i);
    await expect(tool(second, "marmot_send", { groupId: beta, text: "denied" })).rejects.toThrow(/not attached/i);
    const deniedOps = (await calls()).slice(beforeDenied.length).trim().split("\n").filter(Boolean)
      .map(line => JSON.parse(line).op);
    expect(deniedOps.every(op => ["daemon status", "signer status"].includes(op))).toBe(true);

    for (const groupId of [alpha, beta]) {
      const text = `message for ${groupId}\nwith a second line`;
      expect(await tool(first, "marmot_send", { groupId, text })).toMatchObject({ groupId, relays: [relay] });
      expect(await tool(first, "marmot_read", { groupId, limit: 3 })).toEqual([
        expect.objectContaining({ groupId, content: `from ${groupId}` }),
      ]);
      const entries = (await calls()).trim().split("\n").map(line => JSON.parse(line));
      expect(entries).toContainEqual({ profile: "reviewer", op: "message send", args: [groupId, "--stdin"], input: text });
      expect(entries).toContainEqual({ profile: "reviewer", op: "message list", args: [groupId, "--limit", "3"], input: "" });
    }

    await harness.cleanup?.();
    harness = await load(binary, directory, storage);
    expect(await harness.tool(first, "marmot_groups")).toEqual([
      { groupId: alpha, name: "Alpha" }, { groupId: beta, name: "Beta" },
    ]);
    await harness.command(first, `detach ${beta}`);
    await expect(harness.tool(first, "marmot_send", { groupId: beta, text: "detached" })).rejects.toThrow(/not attached/i);
    await harness.command(first, "use other");
    expect(await harness.tool(first, "marmot_groups")).toEqual([]);
    await expect(harness.tool(first, "marmot_read", { groupId: alpha })).rejects.toThrow(/not attached/i);
    expect(await harness.tool(second, "marmot_groups")).toEqual([expect.objectContaining({ groupId: alpha })]);
    expect(JSON.parse(await harness.command(second, "status")).profile).toBe("reviewer");
    expect(JSON.parse(await harness.command(first, "status")).profile).toBe("other");

    await writeFile(join(directory, `reviewer.removed.${alpha}`), "");
    const beforeRemovalCheck = await calls();
    expect(await harness.tool(second, "marmot_groups")).toEqual([]);
    await expect(harness.tool(second, "marmot_read", { groupId: alpha })).rejects.toThrow(/active member/i);
    await expect(harness.tool(second, "marmot_send", { groupId: alpha, text: "removed" })).rejects.toThrow(/active member/i);
    expect((await calls()).slice(beforeRemovalCheck.length)).not.toContain('"op":"message');
    // A stale management dialog cannot disconnect or rename the replacement identity.
    const beforeManagement = await calls();
    await expect(harness.command(first, "name Changed Name", "reviewer")).rejects.toThrow(/profile changed/i);
    await expect(harness.command(first, "unuse", "reviewer")).rejects.toThrow(/profile changed/i);
    await expect(harness.command(first, "create typo")).rejects.toThrow(/relay-url/);
    expect(await calls()).toBe(beforeManagement);
    await harness.command(first, "unuse", "other");
    expect(JSON.parse(await harness.command(first, "binding"))).toEqual({ profile: null, groups: [] });
    expect(JSON.parse(await harness.command(second, "binding")).profile).toBe("reviewer");
  } finally {
    await harness?.cleanup?.();
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);

test("same-name signer replacement and legacy bindings require explicit reselection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "marmot-pins-"));
  const storage = new Map<string, unknown>();
  const legacy = "ses_legacy";
  const pinned = "ses_pinned";
  storage.set(`binding:${legacy}`, { profile: "reviewer", groups: [alpha] });
  let harness: Awaited<ReturnType<typeof load>> | undefined;
  try {
    harness = await load(await installFake(directory), directory, storage);
    const { command, tool } = harness;
    await command(pinned, "use reviewer");
    await command(pinned, `attach ${alpha}`);
    expect(storage.get(`binding:${pinned}`)).toEqual({ profile: "reviewer", pubkey, groups: [alpha] });
    const replacement = "cd".repeat(32);
    await writeFile(join(directory, "reviewer.pubkey"), replacement);
    for (const session of [pinned, legacy]) {
      const log = join(directory, "calls");
      const before = await readFile(log, "utf8");
      await expect(tool(session, "marmot_groups")).rejects.toThrow();
      await expect(tool(session, "marmot_read", { groupId: alpha })).rejects.toThrow();
      await expect(tool(session, "marmot_send", { groupId: alpha, text: "denied" })).rejects.toThrow();
      await expect(command(session, `accept ${invite}`, "reviewer")).rejects.toThrow();
      const operations = (await readFile(log, "utf8")).slice(before.length).trim().split("\n").filter(Boolean)
        .map(line => JSON.parse(line).op);
      expect(operations.every(op => ["daemon status", "signer status"].includes(op))).toBe(true);
      expect(storage.get(`binding:${session}`)).toMatchObject({ groups: [alpha] });
      await command(session, "use reviewer");
      expect(storage.get(`binding:${session}`)).toEqual({ profile: "reviewer", pubkey: replacement, groups: [] });
      expect(await tool(session, "marmot_groups")).toEqual([]);
      await expect(tool(session, "marmot_read", { groupId: alpha })).rejects.toThrow(/not attached/i);
      await command(session, `attach ${alpha}`);
      expect(await tool(session, "marmot_groups")).toEqual([{ groupId: alpha, name: "Alpha" }]);
    }
  } finally {
    await harness?.cleanup?.();
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);
