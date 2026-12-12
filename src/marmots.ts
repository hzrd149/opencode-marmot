import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { external, type Executable } from "./executable.ts";
import { withMentions } from "./mentions.ts";

export interface KeyPackage {
  ref: string;
  identifier?: string;
  eventId: string | null;
  used: boolean;
  nonCurrent: boolean;
}

export interface Invite {
  inviteId: string;
  createdAt?: number;
  inviter?: string;
}

export interface InvitePreview {
  inviteId: string;
  groupId?: string;
  welcomeEpoch?: string;
  relays: string[];
  keyPackageEventId?: string;
  recipientCount?: number;
  cipherSuite?: number;
  group: { name: string; description: string; adminPubkeys: string[]; relays: string[] } | null;
}

export interface Group {
  groupId: string;
  name: string | null;
  status: "active" | "removed" | "disbanded" | "left";
}

export interface AcceptedGroup extends Group {
  nostrGroupId: string | null;
  description: string | null;
  avatarUrl: string | null;
  retentionSeconds: string | null;
  members: string[];
  adminPubkeys: string[] | null;
  relays: string[] | null;
  mediaEndpoints: string[] | null;
  epoch: string;
  convergence: string;
  keyPackage: { consumed: string | null; replacement: string | null };
}

export interface Message {
  replyTo?: { messageId: string; author?: string; preview?: string };
  groupId: string;
  messageId: string;
  author: string;
  createdAt: number;
  createdAtMs: number;
  content: string;
  attachments: ({ index: number; filename: string; mediaType: string } | { index: number; invalid: string })[];
}

export interface SendResult {
  groupId: string;
  messageId: string;
  relays: string[];
  failedRelays: Record<string, string>;
}

function groupOperand(id: string) {
  if (!/^(?:[a-f0-9]{2})+$/i.test(id)) throw new Error("Group ID must be non-empty, even-length hex");
  return id.toLowerCase();
}

function inviteOperand(id: string) {
  if (!/^[a-f0-9]{64}$/i.test(id)) throw new Error("Invite ID must be 64 hex characters");
  return id.toLowerCase();
}

function diagnostic(stderr: string) {
  // A stale-daemon warning can precede the actual JSON error.
  const last = stderr.trim().split("\n").at(-1) ?? "";
  try {
    const { error } = JSON.parse(last);
    if (typeof error?.message === "string" && typeof error.code === "string") {
      return { code: error.code, message: `${error.code}: ${error.message}` };
    }
  } catch { /* Older executables can report plain text. */ }
  return { code: "", message: last.slice(0, 2048) };
}

const beforeSendErrors = new Set(["USAGE", "BAD_REQUEST", "NO_SIGNER", "DAEMON_UNAVAILABLE"]);
const profileName = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/;

function publicKey(pubkey: unknown) {
  if (typeof pubkey !== "string" || !/^[0-9a-f]{64}$/i.test(pubkey)) {
    throw new Error("Invalid Marmot public key");
  }
  return pubkey;
}

export function relayUrls(relays: string[]) {
  if (!Array.isArray(relays) || !relays.length) throw new Error("Specify at least one relay host or URL");
  const normalized = relays.map((relay) => {
    const invalid = "Expected a relay host or WebSocket URL without a query string or fragment";
    if (typeof relay !== "string" || !relay || /[\s\\?#\x00-\x1f\x7f]/.test(relay)) throw new Error(invalid);
    const scheme = /^(wss?|https?):\/\//i.exec(relay);
    const address = scheme ? relay.slice(scheme[0].length) : relay;
    if (!address || address.startsWith("/") || (!scheme && /^[a-z][\w+.-]*:\//i.test(address))) throw new Error(invalid);
    const protocol = /^(ws|http)$/i.test(scheme?.[1] ?? "") ? "ws" : "wss";
    const value = `${protocol}://${address}`;
    if (!URL.canParse(value)) throw new Error(invalid);
    const url = new URL(value);
    if (url.username || url.password) throw new Error("Relay URLs must not contain credentials");
    return value;
  });
  return [...new Set(normalized)];
}

interface ProfileMetadata {
  pubkey: string;
  eventId: string | null;
  profile: { name?: string; display_name?: string; about?: string; picture?: string } | null;
}

function publicMetadata({ pubkey, eventId, profile }: ProfileMetadata) {
  const metadata: NonNullable<ProfileMetadata["profile"]> = {};
  for (const field of ["name", "display_name", "about", "picture"] as const) {
    if (typeof profile?.[field] === "string") metadata[field] = profile[field];
  }
  return { pubkey: publicKey(pubkey), eventId: eventId === null ? null : publicKey(eventId), profile: profile ? metadata : null };
}

function deliveryUnknown(detail: string) {
  return new Error(`Message delivery unknown. Check the group before retrying. ${detail}`);
}

export class Marmots {
  readonly executable: Executable;

  constructor(
    readonly profile: string,
    executable: string | Executable = "marmots",
    private readonly signal?: AbortSignal,
    private readonly autostart = true,
  ) {
    if (!profileName.test(profile)) throw new Error("Invalid profile name");
    this.executable = typeof executable === "string" ? external(executable) : executable;
  }

  protected async run<T>(args: string[], input?: string): Promise<T> {
    const timeout = AbortSignal.timeout(60_000);
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const command = `marmots ${args.slice(0, 2).join(" ")}`;
    return new Promise<T>((resolve, reject) => {
      const globals = this.autostart ? [] : ["--no-autostart"];
      const { command: file, args: prefix, env } = this.executable;
      const child = execFile(file, [...prefix, ...globals, "--profile", this.profile, "--json", ...args], {
        signal, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, encoding: "utf8",
        env: env && { ...process.env, ...env },
      }, (error, stdout, stderr) => {
        const dispatchedSend = input !== undefined && !!child.pid;
        if (signal.aborted) {
          return reject(dispatchedSend ? deliveryUnknown(String(signal.reason)) : signal.reason);
        }
        if (error) {
          const { code, message } = diagnostic(stderr);
          const detail = `${command}: ${message || error.message}`;
          return reject(dispatchedSend && !beforeSendErrors.has(code) ? deliveryUnknown(detail) : new Error(detail));
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          const detail = `${command}: invalid JSON output`;
          reject(dispatchedSend ? deliveryUnknown(detail) : new Error(detail));
        }
      });
      child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
        // An early CLI exit closes stdin before its error diagnostic arrives.
        if (error.code !== "EPIPE") {
          reject(input !== undefined && child.pid ? deliveryUnknown(error.message) : error);
        }
      });
      child.stdin?.end(input);
    });
  }

  async signer() {
    const result = await this.run<{ pubkey: string }>(["signer", "status"]);
    return { pubkey: publicKey(result?.pubkey) };
  }

  private daemonStatus() {
    return this.run<{ running: boolean; directory: string }>(["daemon", "status"]);
  }

  private async namedProfileLocation() {
    const daemon = await this.daemonStatus();
    if (typeof daemon?.running !== "boolean" || typeof daemon.directory !== "string" ||
      !isAbsolute(daemon.directory) || basename(normalize(daemon.directory)) !== this.profile ||
      normalize(daemon.directory) !== daemon.directory) {
      throw new Error("marmots daemon status: invalid profile response");
    }
    return daemon;
  }

  async profiles(): Promise<string[]> {
    const { directory } = await this.namedProfileLocation();
    const root = dirname(directory);
    const entries = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !profileName.test(entry.name)) continue;
      const signer = await lstat(join(root, entry.name, "signer.json")).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw error;
      });
      if (signer?.isFile()) names.push(entry.name);
    }
    return names.sort();
  }

  async profileDirectoryMissing() {
    const { running, directory } = await this.namedProfileLocation();
    return !running && basename(dirname(directory)) === "profiles" &&
      !await lstat(directory, { throwIfNoEntry: false });
  }

  async deleteProfile(pubkey: string, disconnect: () => Promise<void>) {
    const { directory } = await this.namedProfileLocation();
    if (basename(dirname(directory)) !== "profiles") throw new Error("Expected a named Marmot profile directory.");
    const original = await lstat(directory);
    const signerPath = join(directory, "signer.json");
    const signer = await lstat(signerPath);
    if (!original.isDirectory() || !signer.isFile() || (await this.verifyProfile()).pubkey.toLowerCase() !== pubkey)
      throw new Error("The local identity changed. Refusing to delete it.");
    await disconnect();
    const stopped = await this.run<{ running: boolean; directory: string }>(["daemon", "stop"]);
    const current = await lstat(directory);
    const currentSigner = await lstat(signerPath);
    if (stopped.running !== false || stopped.directory !== directory || current.dev !== original.dev ||
      current.ino !== original.ino || currentSigner.dev !== signer.dev || currentSigner.ino !== signer.ino)
      throw new Error("Could not confirm the stopped identity. No profile files were deleted.");
    // Release the profile name atomically; a new same-name profile must never be removed by cleanup.
    const trash = await mkdtemp(join(dirname(directory), ".deleting-"));
    try {
      await rename(directory, join(trash, "profile"));
    } catch (error) {
      await rmdir(trash);
      throw error;
    }
    try {
      await rm(trash, { recursive: true });
    } catch (cause) {
      throw new Error(`Profile removed from use, but local cleanup did not finish at ${trash}.`, { cause });
    }
  }

  async createProfile(relays: string[]) {
    const config = { relays: relayUrls(relays) };
    const { directory, running } = await this.namedProfileLocation();
    const configFile = join(directory, "config.json");
    const marker = join(directory, ".opencode-marmot-create-retry");
    const ticket = JSON.stringify({ version: 1, profile: this.profile, ...config });
    const collision = `Marmot profile ${this.profile} already exists. To select its identity, run /marmot use ${this.profile}.`;
    await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
    const fresh = !running && await mkdir(directory, { mode: 0o700 })
      .then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") return false;
        throw error;
      });
    if (fresh) {
      try {
        // Even config set-relays autostarts a daemon with the previous configuration.
        await writeFile(configFile, JSON.stringify(config), { flag: "wx", mode: 0o600 });
      } catch {
        // Remove only an empty reservation. Never remove foreign or partial files.
        const released = await rmdir(directory).then(() => true, () => false);
        throw new Error(`Could not initialize relays for ${this.profile}. ${released ? "Retry profile creation." : `Inspect ${directory} before retrying.`}`);
      }
    } else {
      if (!(await lstat(directory)).isDirectory() || !(await lstat(marker, { throwIfNoEntry: false }))?.isFile() ||
        await lstat(join(directory, "signer.json"), { throwIfNoEntry: false })) throw new Error(collision);
      const savedTicket = await readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") throw new Error(collision);
        throw error;
      });
      if (savedTicket !== ticket || await readFile(configFile, "utf8") !== JSON.stringify(config)) {
        throw new Error(`Retry /marmot create ${this.profile} with the original relay configuration.`);
      }
      // Only one invocation can claim the retry. Never adopt an unmarked directory.
      await unlink(marker).catch(() => { throw new Error(collision); });
    }
    let pubkey: string;
    let created: boolean;
    try {
      const result = await this.run<{ pubkey: string; created: boolean }>(["signer", "generate"]);
      pubkey = publicKey(result?.pubkey);
      created = result.created;
    } catch {
      // The daemon may have persisted a signer even if its response was lost.
      if (await lstat(join(directory, "signer.json"), { throwIfNoEntry: false })) throw new Error(collision);
      await writeFile(marker, ticket, { flag: "wx", mode: 0o600 });
      throw new Error(`Could not confirm the signer for ${this.profile}. Retry /marmot create ${this.profile} ${config.relays.join(" ")}.`);
    }
    if (created !== true) throw new Error(collision);
    try {
      await this.ensureKeyPackage();
    } catch {
      throw new Error(`Created profile ${this.profile} (${pubkey}), but key-package ensure failed. Run /marmot use ${this.profile}, check its relays, then retry /marmot key-package.`);
    }
    return { pubkey };
  }

  async profileInfo() {
    return publicMetadata(await this.run<ProfileMetadata>(["profile", "get"]));
  }

  async setDisplayName(name: string) {
    if (typeof name !== "string" || !name.trim()) throw new Error("Display name must not be empty");
    return publicMetadata(await this.run<ProfileMetadata>(["profile", "set", "--name", name]));
  }

  async setRelays(relays: string[]) {
    const result = await this.run<{ relays: string[] }>(["config", "set-relays", ...relayUrls(relays)]);
    return { relays: relayUrls(result.relays) };
  }

  async ensureKeyPackage() {
    const config = await this.run<{ relays: string[] }>(["config", "get"]);
    relayUrls(config.relays);
    if (!config.relays.every((relay) => /^wss?:\/\//.test(relay)))
      throw new Error("Save the relay list with /marmot relays before publishing a key package.");
    const { ref, relays } = await this.run<{ ref: string; relays: string[] }>(["key-package", "ensure"]);
    if (typeof ref !== "string" || !/^(?:[0-9a-f]{2}){32,64}$/i.test(ref)) throw new Error("Invalid key package reference");
    return { ref, relays: relayUrls(relays) };
  }

  /** Check before autostart so a mistyped profile name cannot create a profile. */
  async verifyProfile() {
    const daemon = await this.daemonStatus();
    if (daemon?.running !== true) {
      if (daemon?.running !== false || typeof daemon.directory !== "string" || !isAbsolute(daemon.directory)) {
        throw new Error("marmots daemon status: invalid profile response");
      }
      const signer = await stat(join(daemon.directory, "signer.json")).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw error;
      });
      if (!signer?.isFile()) throw new Error(`Marmot profile ${this.profile} has no configured signer`);
    }
    return this.signer();
  }

  async status() {
    const { pubkey } = await this.signer();
    const [{ relays }, keyPackages] = await Promise.all([
      this.run<{ relays: string[] }>(["config", "get"]),
      this.run<KeyPackage[]>(["key-package", "list"]),
    ]);
    return { profile: this.profile, pubkey, relays, keyPackages };
  }

  invites() {
    return this.run<Invite[]>(["invite", "list"]);
  }

  async preview(inviteId: string) {
    return this.run<InvitePreview>(["invite", "preview", inviteOperand(inviteId)]);
  }

  async accept(inviteId: string) {
    return this.run<AcceptedGroup>(["invite", "accept", inviteOperand(inviteId)]);
  }

  /** `group list` omits names; hydrate active names for all or only the supplied IDs. */
  async groups(includeNames: boolean | readonly string[] = false): Promise<Group[]> {
    const list = await this.run<Omit<Group, "name">[]>(["group", "list"]);
    const selected = typeof includeNames === "boolean" ? undefined : new Set(includeNames.map(groupOperand));
    const groups: Group[] = [];
    for (const row of list) {
      const id = groupOperand(row.groupId);
      let name = null;
      if (row.status === "active" && (includeNames === true || selected?.has(id))) {
        name = (await this.run<Group>(["group", "info", id])).name;
      }
      groups.push({ ...row, name });
    }
    return groups;
  }

  async read(groupId: string, limit: number) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("Message limit must be between 1 and 1000");
    return this.run<Message[]>(["message", "list", groupOperand(groupId), "--limit", String(limit)]);
  }

  async send(groupId: string, text: string, mentions?: string[]) {
    if (!text.trim()) throw new Error("Message must not be empty");
    const id = groupOperand(groupId);
    return this.sendContent(id, ["message", "send", id], withMentions(text, mentions));
  }

  async targeted(action: "reply" | "react" | "reactions", groupId: string, messageId: string, content?: string) {
    const id = groupOperand(groupId);
    if (!/^[a-f0-9]{64}$/i.test(messageId)) throw new Error("Expected a full message ID.");
    const args = ["message", action, id, messageId.toLowerCase()];
    try {
      if (action === "reactions") return await this.run<unknown[]>(args);
      if (!content?.trim()) throw new Error("Expected nonempty content.");
      return await this.sendContent(id, args, content);
    } catch (error) {
      if (error instanceof Error && /: (?:USAGE: Unknown (?:command|option '--stdin')|BAD_REQUEST: Invalid RPC request or unknown method)/i.test(error.message))
        throw new Error(`message ${action} requires an updated marmots CLI and profile daemon.`, { cause: error });
      throw error;
    }
  }

  private async sendContent(id: string, args: string[], content: string) {
    const result = await this.run<SendResult>([...args, "--stdin"], content);
    if (result?.groupId !== id || typeof result.messageId !== "string" || !/^[0-9a-f]{64}$/i.test(result.messageId) ||
      !Array.isArray(result.relays) || !result.relays.length || !result.relays.every(r => typeof r === "string") ||
      !result.failedRelays || typeof result.failedRelays !== "object" || Array.isArray(result.failedRelays) ||
      !Object.values(result.failedRelays).every(reason => typeof reason === "string")) {
      throw deliveryUnknown(`marmots message ${args[1]}: invalid acknowledgement`);
    }
    return result;
  }
}
