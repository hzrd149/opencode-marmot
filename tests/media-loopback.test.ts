import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaClient } from "../src/media-tools.ts";

// MARMOT_ACCEPTANCE=1 MARMOTS_BINARY="$PWD/.local/marmots" bun test tests/media-loopback.test.ts
test.skipIf(process.env.MARMOT_ACCEPTANCE !== "1")("two isolated profiles exchange encrypted attachments over loopback Blossom", async () => {
  const binary = Bun.which(process.env.MARMOTS_BINARY || "marmots");
  const nak = Bun.which("nak");
  if (!binary || !nak) throw new Error("Requires marmots 0.10.0 and nak.");
  const root = await mkdtemp(join(tmpdir(), "oc-media-"));
  const home = join(root, "profiles-home");
  const env = { PATH: process.env.PATH!, HOME: root, MARMOTS_HOME: home, XDG_RUNTIME_DIR: join(root, "run"), MARMOTS_ALLOW_LOOPBACK_MEDIA: "1" };
  const children: Bun.Subprocess[] = [];
  const wrapper = join(root, "marmots");
  const cli = async (profile: string, ...args: string[]) => {
    const p = Bun.spawn([wrapper, "--no-autostart", "--profile", profile, "--json", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    if (code) throw new Error(`${args.join(" ")}: ${err}`);
    return JSON.parse(out);
  };
  async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
    const end = Date.now() + 15_000;
    do {
      const value = await read();
      if (ready(value)) return value;
      await Bun.sleep(150);
    } while (Date.now() < end);
    throw new Error("Timed out awaiting loopback fixture.");
  }
  try {
    await mkdir(env.XDG_RUNTIME_DIR, { mode: 0o700 });
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const assignments = Object.entries(env).map(([k, v]) => quote(`${k}=${v}`)).join(" ");
    await writeFile(wrapper, `#!/bin/sh\nexec env -i ${assignments} ${quote(binary)} "$@"\n`, { mode: 0o700 });
    const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = reservation.port;
    reservation.stop(true);
    const relay = `ws://127.0.0.1:${port}/`;
    const blossom = `http://127.0.0.1:${port}/`;
    children.push(Bun.spawn([nak, "serve", "--blossom", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: root, env, stderr: "ignore", stdout: "ignore",
    }));
    await waitFor(() => fetch(blossom).then(() => true, () => false), Boolean);
    for (const profile of ["alice", "bob"]) {
      const dir = join(home, "profiles", profile);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(join(dir, "config.json"), JSON.stringify({ relays: [relay] }));
      children.push(Bun.spawn([wrapper, "--profile", profile, "daemon", "run"], { cwd: root, stdout: "ignore", stderr: "inherit" }));
      await waitFor(() => cli(profile, "daemon", "status"), status => status.running);
      await cli(profile, "signer", "generate");
    }
    await cli("bob", "key-package", "ensure");
    const { pubkey } = await cli("bob", "signer", "status");
    const { groupId } = await cli("alice", "group", "create", "private fixture", "--blossom", blossom);
    await cli("alice", "invite", "send", groupId, pubkey);
    const invites = await waitFor(() => cli("bob", "invite", "list"), list => list.length > 0);
    await cli("bob", "invite", "accept", invites[0].inviteId);
    const alice = new MediaClient("alice", wrapper, undefined, false);
    const bob = new MediaClient("bob", wrapper, undefined, false);
    const bytes = Buffer.from("An attachment for the second index.\0");
    await writeFile(join(root, "one.txt"), "one");
    await writeFile(join(root, "two.bin"), bytes);
    const ack = await alice.sendMedia(groupId, root, ["one.txt", "two.bin"], "--private caption");
    const records = await waitFor(() => bob.listMedia(groupId), list => list.length === 2);
    expect(records[1]).toMatchObject({ index: 1, caption: "--private caption", cached: false, messageId: ack.messageId });
    const attachments = ack.attachments as { ciphertextSha256: string }[];
    const blob = await fetch(blossom + attachments[1].ciphertextSha256);
    expect(blob.ok).toBe(true);
    expect(Buffer.from(await blob.arrayBuffer()).includes(bytes)).toBe(false);
    const received = await bob.downloadMedia(groupId, root, ack.messageId as string, 1, "received.bin");
    expect(received).toMatchObject({ source: "network", size: bytes.length });
    expect(await readFile(received.path)).toEqual(bytes);
    expect((await stat(received.path)).mode & 0o777).toBe(0o600);
  } finally {
    for (const child of children.reverse()) child.kill();
    await Promise.all(children.map(p => p.exited));
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
