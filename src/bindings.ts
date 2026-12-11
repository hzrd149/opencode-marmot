import type { Plugin } from "@opencode/plugin";

type Storage = Pick<Plugin.Context["storage"], "get" | "set">;
export type Binding = { profile: string | null; pubkey?: string; groups: string[] };

const profileName = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/;
const groupHex = /^(?:[0-9a-fA-F]{2})+$/;
const pubkeyHex = /^[0-9a-f]{64}$/i;

// OpenCode storage has no atomic update. Share the queue across plugin instances.
const pending = new Map<string, Promise<Binding>>();

export class Bindings {
  constructor(private readonly storage: Storage) {}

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
    return { profile: value.profile, pubkey: value.pubkey.toLowerCase(), groups };
  }

  async get(sessionId: string): Promise<Binding> {
    await pending.get(sessionId)?.catch(() => {});
    return this.read(sessionId);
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

  attach(sessionId: string, groupId: string, expectedProfile?: string): Promise<Binding> {
    return this.changeGroup(sessionId, groupId, expectedProfile, true);
  }

  detach(sessionId: string, groupId: string, expectedProfile?: string): Promise<Binding> {
    return this.changeGroup(sessionId, groupId, expectedProfile, false);
  }

  private changeGroup(sessionId: string, groupId: string, expectedProfile: string | undefined, attach: boolean) {
    return this.update(sessionId, (current) => {
      if (!current.profile) throw new Error("No profile selected for this session");
      if (expectedProfile !== undefined && expectedProfile !== current.profile)
        throw new Error("Session profile changed");
      if (typeof groupId !== "string" || !groupHex.test(groupId))
        throw new Error("Group ID must be non-empty, even-length hex");
      const id = groupId.toLowerCase();
      if (current.groups.includes(id) === attach) return current;
      const groups = attach ? [...current.groups, id] : current.groups.filter((group) => group !== id);
      return { ...current, groups };
    });
  }
}
