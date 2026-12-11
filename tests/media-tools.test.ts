import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { addMediaTools, MediaClient } from "../src/media-tools.ts";

const groupId = "00aa";
const messageId = "ac".repeat(32);
const hash = createHash("sha256").update("sample").digest("hex");
type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
type Tool = Parameters<Editor["add"]>[0];

async function fixture(work: (directory: string, outside: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "media-test-"));
  try {
    const directory = join(root, "project");
    const outside = join(root, "outside");
    await mkdir(directory);
    await mkdir(outside);
    await writeFile(join(directory, "sample.txt"), "sample");
    await writeFile(join(outside, "secret"), "outside");
    await symlink(outside, join(directory, "link"));
    await symlink(join(outside, "secret"), join(directory, "secret-link"));
    await work(directory, outside);
  } finally { await rm(root, { recursive: true, force: true }); }
}

class Fake extends MediaClient {
  calls: string[][] = [];
  hook?: () => Promise<void>;
  wrongHash = false;
  wrongScope = false;
  protected override async run<T>(args: string[]) {
    this.calls.push(args);
    await this.hook?.();
    const common = { groupId: this.wrongScope ? "ba" : groupId, messageId };
    const attachment = { index: 0, plaintextSha256: this.wrongHash ? messageId : hash, filename: "sample.txt", size: 6, mediaType: "text/plain" };
    if (args[1] === "send") {
      expect(await readFile(args.at(-1)!, "utf8")).toBe("sample");
      return { ...common, attachments: [{ ...attachment, ciphertextSha256: messageId, servers: ["http://127.0.0.1/"] }],
        relays: ["ws://127.0.0.1/"], failedRelays: {} } as T;
    }
    if (args[1] === "list") return [{ ...common, ...attachment, status: "ok", cached: true, caption: "", author: messageId, createdAt: 1 }] as T;
    const path = args.at(-1)!;
    await writeFile(path, "sample", { mode: 0o600 });
    return { ...common, ...attachment, index: Number(args[4]), path, source: "cache" } as T;
  }
}

test("every tool runs in the current session and requires verified active attachment before I/O", async () => {
  const tools: Tool[] = [];
  let allowed = false;
  let runs = 0;
  let checked = 0;
  const client = new Fake("test");
  addMediaTools({ add: (tool: Tool) => tools.push(tool) } as unknown as Editor, {
    directory: "/unused", shutdown: new AbortController().signal,
    run: (id, work) => { expect(String(id)).toBe("ses_media"); runs++; return work(); },
    attachedClient: async (id, group, signal) => {
      expect(id).toBe("ses_media"); expect(group).toBe(groupId); expect(signal.aborted).toBe(false);
      checked++;
      if (!allowed) throw new Error("Unverified or detached");
      return client;
    },
  });
  const ctx = { signal: new AbortController().signal, sessionID: "ses_media" } as Parameters<Tool["execute"]>[1];
  for (const tool of tools) await expect(tool.execute({ groupId: "00AA" }, ctx)).rejects.toThrow("Unverified or detached");
  expect(tools.map(t => t.name)).toEqual(["marmot_media_list", "marmot_media_send", "marmot_media_download"]);
  expect([runs, checked]).toEqual([3, 3]);
  expect(client.calls).toHaveLength(0);
  allowed = true;
  expect(JSON.parse((await tools[0].execute({ groupId }, ctx)).content as string)[0].groupId).toBe(groupId);
  client.wrongScope = true;
  await expect(tools[0].execute({ groupId }, ctx)).rejects.toThrow("Invalid marmots media list");
});

test("send snapshots only regular project files and verifies hashes before reporting delivery", () => fixture(async (dir, outside) => {
  const client = new Fake("test");
  for (const input of ["../outside/secret", join(outside, "secret"), "link/secret", "secret-link", "."])
    await expect(client.sendMedia(groupId, dir, [input])).rejects.toThrow();
  expect(client.calls).toHaveLength(0);
  client.hook = async () => { await writeFile(join(dir, "sample.txt"), "changed"); };
  await client.sendMedia(groupId, dir, ["sample.txt"], "--caption");
  expect(client.calls[0].slice(0, 5)).toEqual(["media", "send", groupId, "--message=--caption", "--"]);
  client.hook = undefined;
  client.wrongHash = true;
  await writeFile(join(dir, "sample.txt"), "sample");
  await expect(client.sendMedia(groupId, dir, ["sample.txt"])).rejects.toThrow(/before retrying/);
}));

test("download refuses symlinks, escapes, collisions, malformed indices and unverified bytes", () => fixture(async (dir, outside) => {
  const client = new Fake("test");
  for (const path of ["link/new", "secret-link", join(outside, "new"), "../outside/new", "sample.txt"])
    await expect(client.downloadMedia(groupId, dir, messageId, 0, path)).rejects.toThrow();
  for (const index of [-1, 1.5, NaN]) await expect(client.downloadMedia(groupId, dir, messageId, index, "new")).rejects.toThrow();
  expect(client.calls).toHaveLength(0);
  client.wrongHash = true;
  await expect(client.downloadMedia(groupId, dir, messageId, 1, "new")).rejects.toThrow(/verification/);
  expect(await Bun.file(join(dir, "new")).exists()).toBe(false);
  client.wrongHash = false;
  client.hook = async () => { await symlink(join(outside, "secret"), join(dir, "new")); };
  await expect(client.downloadMedia(groupId, dir, messageId, 1, "new")).rejects.toThrow();
  expect(await readFile(join(outside, "secret"), "utf8")).toBe("outside");
  client.hook = undefined;
  expect(await client.downloadMedia(groupId, dir, messageId.toUpperCase(), 1, "ok")).toMatchObject({ index: 1, path: join(dir, "ok") });
  expect(await readFile(join(dir, "ok"), "utf8")).toBe("sample");
}));
