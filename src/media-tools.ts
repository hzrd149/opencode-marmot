import type { Plugin } from "@opencode/plugin";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, open, realpath, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { GroupClient } from "./group-tools.ts";

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
type Tool = Parameters<Editor["add"]>[0];
type SessionID = Parameters<Tool["execute"]>[1]["sessionID"];
type Row = Record<string, unknown>;
const row = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");
const maxBytes = 512 * 1024 * 1024 - 16;

function pathParts(directory: string, input: string) {
  if (typeof input !== "string" || !input || input.includes("\0") || input.split(sep).includes("..") || input.endsWith(sep))
    throw new Error("Specify a file path inside the project.");
  const local = relative(directory, resolve(directory, input));
  if (!local || local === ".." || local.startsWith(".." + sep) || isAbsolute(local))
    throw new Error("File must be inside the project.");
  return local.split(sep);
}

// Walk one component at a time with O_NOFOLLOW, pinning the current directory
// across asynchronous calls. Never ask the daemon to reopen a checked project path.
function descriptor(fd: number) {
  return `${process.platform === "linux" ? "/proc/self/fd" : "/dev/fd"}/${fd}`;
}

async function withParent<T>(directory: string, input: string, work: (path: string) => Promise<T>) {
  const parts = pathParts(directory, input);
  const name = parts.pop()!;
  const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY;
  let handle = await open(await realpath(directory), flags);
  try {
    for (const part of parts) {
      const next = await open(join(descriptor(handle.fd), part), flags);
      await handle.close();
      handle = next;
    }
    return await work(join(descriptor(handle.fd), name));
  } finally {
    await handle.close();
  }
}

async function sha256(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function withStaging<T>(work: (path: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "marmot-media-"));
  try { return await work(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

export class MediaClient extends GroupClient {
  async listMedia(groupId: string) {
    const items = await this.run<unknown>(["media", "list", groupId]);
    if (!Array.isArray(items) || !items.every(item => row(item) && item.groupId === groupId && digest(item.messageId) &&
      count(item.index) && digest(item.author) && count(item.createdAt) && typeof item.caption === "string" &&
      ["ok", "invalid", "key-unavailable"].includes(String(item.status)) && typeof item.cached === "boolean" &&
      (item.size === null || count(item.size)) && (item.filename === null || typeof item.filename === "string") &&
      (item.mediaType === null || typeof item.mediaType === "string") && (item.plaintextSha256 === null || digest(item.plaintextSha256))))
      throw new Error("Invalid marmots media list output.");
    return items;
  }

  async sendMedia(groupId: string, directory: string, files: string[], caption?: string) {
    if (!strings(files) || !files.length || (caption !== undefined && typeof caption !== "string"))
      throw new Error("Specify at least one project file and an optional text caption.");
    return withStaging(async stage => {
      const snapshots: { path: string; hash: string; size: number }[] = [];
      let total = 0;
      for (const file of files) {
        const folder = join(stage, String(snapshots.length));
        await mkdir(folder);
        const snapshot = join(folder, basename(file));
        await withParent(directory, file, async path => {
          const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const info = await source.stat();
            if (!info.isFile() || !info.size || total + info.size > maxBytes) throw new Error("Expected nonempty regular files totaling at most 512 MiB minus 16 bytes.");
            await copyFile(descriptor(source.fd), snapshot, constants.COPYFILE_EXCL);
          } finally { await source.close(); }
        });
        const { size } = await stat(snapshot);
        total += size;
        if (!size || total > maxBytes) throw new Error("Attachment size changed during preparation.");
        snapshots.push({ path: snapshot, size, hash: await sha256(snapshot) });
      }
      const args = ["media", "send", groupId];
      if (caption !== undefined) args.push(`--message=${caption}`);
      const ack = await this.run<unknown>([...args, "--", ...snapshots.map(s => s.path)]).catch((error: Error) => {
        throw new Error(`Check the group before retrying this media send. ${error.message}`, { cause: error });
      });
      if (!row(ack) || ack.groupId !== groupId || !digest(ack.messageId) || !strings(ack.relays) || !ack.relays.length ||
        !row(ack.failedRelays) || !strings(Object.values(ack.failedRelays)) ||
        !Array.isArray(ack.attachments) || ack.attachments.length !== snapshots.length ||
        !ack.attachments.every((a, i) => row(a) && a.index === i && a.size === snapshots[i].size &&
          a.plaintextSha256 === snapshots[i].hash && digest(a.ciphertextSha256) && typeof a.filename === "string" &&
          typeof a.mediaType === "string" && strings(a.servers) && a.servers.length))
        throw new Error("Invalid media send acknowledgement. Check the group before retrying.");
      return ack;
    });
  }

  async downloadMedia(groupId: string, directory: string, messageId: string, index: number, output: string) {
    if (typeof messageId !== "string" || !digest(messageId.toLowerCase()) || !count(index))
      throw new Error("Specify a 64-character hex message ID and a non-negative integer index.");
    const id = messageId.toLowerCase();
    return withParent(directory, output, async target => {
      if (await lstat(target, { throwIfNoEntry: false })) throw new Error("Output already exists.");
      return withStaging(async stage => {
        const path = join(stage, "download");
        const ack = await this.run<unknown>(["media", "download", groupId, id, String(index), "--output", path]);
        if (!row(ack) || ack.groupId !== groupId || ack.messageId !== id || ack.index !== index || ack.path !== path ||
          !count(ack.size) || !digest(ack.plaintextSha256) || typeof ack.filename !== "string" || typeof ack.mediaType !== "string" ||
          (ack.source !== "cache" && ack.source !== "network")) throw new Error("Invalid media download acknowledgement.");
        const info = await lstat(path);
        if (!info.isFile() || info.size !== ack.size || (info.mode & 0o077) || await sha256(path) !== ack.plaintextSha256)
          throw new Error("Downloaded file failed verification.");
        // Hard-link publication is atomic and refuses existing destinations,
        // even if another caller created the target after our initial check.
        const part = join(dirname(target), `.marmot-${randomUUID()}.part`);
        await copyFile(path, part, constants.COPYFILE_EXCL);
        try {
          await link(part, target);
        } finally { await unlink(part); }
        return { ...ack, path: resolve(directory, output) };
      });
    });
  }
}

type Access = {
  directory: string;
  shutdown: AbortSignal;
  run<T>(id: SessionID, work: () => Promise<T>): Promise<T>;
  attachedClient(id: string, groupId: string, signal: AbortSignal): Promise<MediaClient>;
};

export function addMediaTools(editor: Editor, access: Access) {
  type Input = { groupId: string; files: string[]; caption?: string; messageId: string; index?: number; output: string };
  function register(action: string, description: string, properties: Record<string, object>, required: string[],
    work: (client: MediaClient, id: string, input: Input) => Promise<unknown>) {
    editor.add({
      name: `marmot_media_${action}`, description,
      input: { type: "object", properties: { groupId: { type: "string" }, ...properties },
        required: ["groupId", ...required], additionalProperties: false },
      execute: async (args, context) => access.run(context.sessionID, async () => {
        const input = args as Input;
        if (typeof input.groupId !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(input.groupId)) throw new Error("Invalid MLS group ID.");
        const id = input.groupId.toLowerCase();
        const signal = AbortSignal.any([context.signal, access.shutdown]);
        const client = await access.attachedClient(context.sessionID, id, signal);
        return { content: JSON.stringify(await work(client, id, input), null, 2) };
      }),
    });
  }
  register("list", "List attachment metadata in an attached Marmot group.", {}, [], (client, id) => client.listMedia(id));
  register("send", "Encrypt project files and send them together to an attached group.", {
    files: { type: "array", minItems: 1, items: { type: "string" } }, caption: { type: "string" },
  }, ["files"], (client, id, { files, caption }) => client.sendMedia(id, access.directory, files, caption));
  register("download", "Decrypt an attachment to a new file in the project. The output parent must already exist.", {
    messageId: { type: "string" }, index: { type: "integer", minimum: 0 }, output: { type: "string" },
  }, ["messageId", "output"], (client, id, { messageId, index = 0, output }) => client.downloadMedia(id, access.directory, messageId, index, output));
}
