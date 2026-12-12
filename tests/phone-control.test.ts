import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import plugin from "opencode-marmot";
import { controlProfile } from "../src/control.ts";
import { asNpub } from "../src/mentions.ts";
import { MarmotOperator } from "../src/operator-rpc.ts";

const exec = promisify(execFile);
const sessionID = "ses_phone_control";
const title = "Ship the release";

type Operator = {
  execute(input: { sessionID: string; text: string; expectedProfile?: string; expectedPubkey?: string }, context: {
    signal: AbortSignal; error: (code: string, message: string) => Error;
  }): Promise<string>;
};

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

// MARMOT_ACCEPTANCE=1 MARMOTS_BINARY="$PWD/.local/marmots" bun test tests/phone-control.test.ts
test.skipIf(process.env.MARMOT_ACCEPTANCE !== "1")("/marmot control connects a session to a phone peer in one step", async () => {
  const binary = Bun.which(process.env.MARMOTS_BINARY || "marmots");
  const nak = Bun.which("nak");
  if (!binary || !nak) throw new Error("Acceptance requires an executable MARMOTS_BINARY (or marmots on PATH) and nak.");
  const root = await mkdtemp(join(tmpdir(), "oc-control-"));
  const home = join(root, "m");
  const env = {
    HOME: root, MARMOTS_HOME: home, PATH: process.env.PATH!,
    XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"),
    XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: join(root, "run"),
  };
  const agentProfile = controlProfile(sessionID);
  const children: Bun.Subprocess[] = [];
  const storage = new Map<string, unknown>();
  const prompts: { metadata?: Record<string, unknown>; text?: string }[] = [];
  let cleanup: Awaited<ReturnType<typeof plugin.setup>> = undefined;
  const cli = async (profile: string, ...args: string[]) => {
    const { stdout } = await exec(binary, ["--no-autostart", "--json", "--profile", profile, ...args], { env, cwd: root, timeout: 20_000 });
    return JSON.parse(stdout);
  };
  try {
    await mkdir(env.XDG_RUNTIME_DIR, { mode: 0o700 });
    const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = reservation.port;
    reservation.stop(true);
    const relay = `ws://127.0.0.1:${port}/`;
    children.push(Bun.spawn([nak, "serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: root, env, stdout: "ignore", stderr: "ignore" }));
    await eventually(() => fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false), Boolean);

    // The "phone": an independent profile with a published key package.
    const { directory } = await cli("phone", "daemon", "status");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, "config.json"), JSON.stringify({ relays: [relay] }));
    children.push(Bun.spawn([binary, "--profile", "phone", "daemon", "run"], { cwd: root, env, stdout: "ignore", stderr: "inherit" }));
    await eventually(() => cli("phone", "daemon", "status"), status => status.running);
    const { pubkey: phone } = await cli("phone", "signer", "generate");
    await cli("phone", "key-package", "ensure");

    const wrapper = join(root, "marmots");
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const assignments = Object.entries(env).map(([key, value]) => quote(`${key}=${value}`));
    await writeFile(wrapper, `#!/bin/sh
case "$2" in ${agentProfile}) ;; *) [ "$1" = "--no-autostart" ] || set -- --no-autostart "$@" ;; esac
exec env -i ${assignments.join(" ")} ${quote(binary)} "$@"
`, { mode: 0o700 });
    let operator: Operator | undefined;
    const location = { directory: root, project: { id: "project", directory: root, canonical: root } };
    cleanup = await plugin.setup({
      location,
      options: { binary: wrapper, relays: [relay] },
      storage: {
        get: async (key: string) => structuredClone(storage.get(key)),
        set: async (key: string, value: unknown) => { storage.set(key, structuredClone(value)); },
        remove: async (key: string) => { storage.delete(key); },
        scan: async ({ prefix }: { prefix: string }) => ({
          entries: [...storage].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
        }),
      },
      session: {
        get: async () => ({ location, title }),
        prompt: async (input: (typeof prompts)[number]) => { prompts.push(structuredClone(input)); },
      },
      rpc: { register: async (_: typeof MarmotOperator, handlers: Operator) => { operator = handlers; return { dispose: async () => {} }; } },
      tool: { transform: async () => {} },
    } as unknown as Plugin.Context);
    const command = (text: string, pin?: { expectedProfile: string; expectedPubkey: string }) =>
      operator!.execute({ sessionID, text, ...pin }, { signal: new AbortController().signal, error: (_, message) => new Error(message) });

    const summary = await command(`control ${asNpub(phone)}`);
    const binding = JSON.parse(await command("binding"));
    expect(binding).toMatchObject({ profile: agentProfile, trustedUsers: [asNpub(phone)] });
    expect(binding.groups).toHaveLength(1);
    const [groupId] = binding.groups;
    expect(summary).toContain(`Identity: ${agentProfile} (new, temporary)`);
    expect(summary).toContain(`Group: “${title}” (new), attached to this session\n  ${groupId}`);
    expect(summary).toContain(`Invited: ${asNpub(phone)}\n  Invitation sent via ${relay}`);

    const invites = await eventually(() => cli("phone", "invite", "list"), list => list.length > 0);
    const preview = await cli("phone", "invite", "preview", invites[0].inviteId);
    expect(preview).toMatchObject({ groupId, group: { name: title, adminPubkeys: [binding.pubkey] } });
    await cli("phone", "invite", "accept", invites[0].inviteId);

    // Rerunning is a no-op that reports the existing state.
    const again = await command(`control ${asNpub(phone)}`);
    expect(again).toContain("(reused)");
    expect(again).toContain("Invited by an earlier /marmot control run.");
    expect(JSON.parse(await command("groups"))).toHaveLength(1);

    // The trusted phone's mention wakes the session as an instruction.
    const { messageId } = await cli("phone", "message", "send", groupId, `run the tests nostr:${asNpub(binding.pubkey)}`);
    await eventually(async () => prompts, list => list.length > 0);
    expect(prompts[0].metadata).toMatchObject({ eventID: messageId, author: phone, groupId, trusted: true });

    await command("delete", { expectedProfile: agentProfile, expectedPubkey: binding.pubkey });
    expect(await lstat(join(home, "profiles", agentProfile), { throwIfNoEntry: false })).toBeUndefined();
    expect(JSON.parse(await command("binding"))).toEqual({ profile: null, groups: [] });
  } finally {
    try {
      await cleanup?.();
    } finally {
      await cli(agentProfile, "daemon", "stop").catch(() => {});
      for (const child of children) child.kill("SIGKILL");
      await Promise.all(children.map(child => child.exited));
      await rm(root, { recursive: true, force: true });
    }
  }
}, 180_000);
