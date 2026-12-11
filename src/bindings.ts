import type { Plugin } from "@opencode/plugin";
import { trustedNpubs } from "./mentions.ts";

type Storage = Pick<Plugin.Context["storage"], "get" | "set">;
export type Binding = { profile: string | null; pubkey?: string; groups: string[]; mentions?: boolean; mentionEpochs?: Record<string, string>; trustedUsers?: string[] };

const profileName = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/;
const groupHex = /^(?:[0-9a-fA-F]{2})+$/;
const pubkeyHex = /^[0-9a-f]{64}$/i;

// OpenCode storage has no atomic update. Share the queue across plugin instances.
const pending = new Map<string, Promise<Binding>>();

export class Bindings {
  constructor(private readonly storage: Storage, private readonly defaultMentions = true, private readonly defaultTrustedUsers: string[] = []) {}

  private async read(sessionId: string): Promise<Binding> {
    const value = await this.storage.get(`binding:${sessionId}`);
    if (value === undefined) return { profile: null, groups: [] };
    if (
      value === null || typeof value !== "object" ||
      !("profile" in value) || !("groups" in value) ||
      !(value.profile === null || (typeof value.profile === "string" && profileName.test(value.profile))) ||
      !Array.isArray(value.groups) ||
      !value.groups.every((id) => typeof id === "string" && groupHex.test(id)) ||
      (value.profile === null && value.groups.length !== 0)
    ) throw new Error("Invalid stored session binding");
    const groups = [...new Set<string>(value.groups.map((id) => id.toLowerCase()))];
    if (!("pubkey" in value)) return { profile: value.profile, groups };
    if (value.profile === null || typeof value.pubkey !== "string" || !pubkeyHex.test(value.pubkey))
      throw new Error("Invalid stored session binding");
    const binding: Binding = { profile: value.profile, pubkey: value.pubkey.toLowerCase(), groups };
    if ("trustedUsers" in value) binding.trustedUsers = trustedNpubs(value.trustedUsers);
    if ("mentions" in value && typeof value.mentions === "boolean") binding.mentions = value.mentions;
    if ("mentionEpochs" in value && value.mentionEpochs && typeof value.mentionEpochs === "object") {
      const epochs = Object.entries(value.mentionEpochs).filter((entry): entry is [string, string] =>
        groups.includes(entry[0]) && typeof entry[1] === "string");
      if (epochs.length) binding.mentionEpochs = Object.fromEntries(epochs);
    }
    return binding;
  }

  async get(sessionId: string): Promise<Binding> {
    await pending.get(sessionId)?.catch(() => {});
    const binding = await this.read(sessionId);
    if (binding.pubkey && binding.trustedUsers === undefined && this.defaultTrustedUsers.length)
      binding.trustedUsers = [...this.defaultTrustedUsers];
    if (binding.pubkey && binding.mentions === undefined && !this.defaultMentions)
      return { ...binding, mentions: false };
    return binding;
  }

  private async update(sessionId: string, change: (current: Binding) => Binding): Promise<Binding> {
    const previous = pending.get(sessionId);
    const operation = (async () => {
      await previous?.catch(() => {});
      const current = await this.read(sessionId);
      const next = change(current);
      if (next !== current) await this.storage.set(`binding:${sessionId}`, next);
      return next;
    })();
    pending.set(sessionId, operation);
    try {
      return await operation;
    } finally {
      if (pending.get(sessionId) === operation) pending.delete(sessionId);
    }
  }

  setProfile(sessionId: string, profile: string | null, pubkey?: string): Promise<Binding> {
    return this.update(sessionId, (current) => {
      if (profile !== null && (typeof profile !== "string" || !profileName.test(profile)))
        throw new Error("Invalid profile name");
      if (pubkey === undefined) return { profile, groups: [] };
      if (profile === null || typeof pubkey !== "string" || !pubkeyHex.test(pubkey))
        throw new Error("Invalid profile pubkey");
      const pin = pubkey.toLowerCase();
      if (current.profile === profile && current.pubkey === pin) return current;
      return { profile, pubkey: pin, groups: [] };
    });
  }

  clearIdentity(sessionId: string, profile: string, pubkey: string | undefined) {
    return this.update(sessionId, current => current.profile === profile &&
      (!current.pubkey || current.pubkey === pubkey) ? { profile: null, groups: [] } : current);
  }

  attach(sessionId: string, groupId: string, expectedProfile?: string, expectedPubkey?: string): Promise<Binding> {
    return this.changeGroup(sessionId, groupId, expectedProfile, true, expectedPubkey);
  }

  setMentions(sessionId: string, enabled: boolean, expectedPubkey?: string): Promise<Binding> {
    return this.update(sessionId, (current) => {
      if (!current.pubkey || !current.profile) throw new Error("Select a verified profile first.");
      if (expectedPubkey !== undefined && current.pubkey !== expectedPubkey) throw new Error("Session signer changed");
      if (current.mentions === enabled) return current;
      const { mentions: _, mentionEpochs: __, ...rest } = current;
      if (!enabled) return { ...rest, mentions: false };
      return { ...rest, mentions: true, mentionEpochs: Object.fromEntries(current.groups.map(id => [id, crypto.randomUUID()])) };
    });
  }

  setTrustedUsers(sessionId: string, users: string[] | undefined, signer: string) {
    return this.update(sessionId, current => {
      if (!current.pubkey || current.pubkey !== signer) throw new Error("Session signer changed.");
      const { trustedUsers: _, ...binding } = current;
      return users === undefined ? binding : { ...binding, trustedUsers: trustedNpubs(users) };
    });
  }

  detach(sessionId: string, groupId: string, expectedProfile?: string, expectedPubkey?: string): Promise<Binding> {
    return this.changeGroup(sessionId, groupId, expectedProfile, false, expectedPubkey);
  }

  private changeGroup(sessionId: string, groupId: string, expectedProfile: string | undefined, attach: boolean, expectedPubkey?: string) {
    return this.update(sessionId, (current) => {
      if (!current.profile) throw new Error("No profile selected for this session");
      if (expectedProfile !== undefined && expectedProfile !== current.profile)
        throw new Error("Session profile changed");
      if (expectedPubkey !== undefined && expectedPubkey !== current.pubkey)
        throw new Error("Session signer changed");
      if (typeof groupId !== "string" || !groupHex.test(groupId))
        throw new Error("Group ID must be non-empty, even-length hex");
      const id = groupId.toLowerCase();
      if (current.groups.includes(id) === attach) return current;
      const groups = attach ? [...current.groups, id] : current.groups.filter((group) => group !== id);
      const { mentionEpochs, ...rest } = current;
      const epochs = { ...mentionEpochs };
      if (attach && current.pubkey && (current.mentions ?? this.defaultMentions)) epochs[id] = crypto.randomUUID();
      else delete epochs[id];
      return { ...rest, groups, ...(Object.keys(epochs).length ? { mentionEpochs: epochs } : {}) };
    });
  }
}
