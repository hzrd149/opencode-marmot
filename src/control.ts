import type { Plugin } from "@opencode/plugin";
import type { Binding } from "./bindings.ts";
import type { Group } from "./marmots.ts";
import { asNpub, identityKey } from "./mentions.ts";

export type Owner = { pubkey: string; npub: string; nip05?: string };

/** One temporary identity per session, named after the session so a rerun finds it again. */
export function controlProfile(sessionID: string) {
  const id = sessionID.replace(/^ses_/, "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(-26);
  return `opencode-${id || "session"}`;
}

const nip05Address = /^(?:([a-z0-9._-]+)@)?([a-z0-9-]+(?:\.[a-z0-9-]+)+|localhost)(?::(\d{1,5}))?$/i;

/** Parse an npub or hex key without the network; anything else must be resolved as NIP-05. */
export function ownerKey(value: string): Owner | undefined {
  const reference = value.trim().replace(/^nostr:/i, "");
  if (!/^(?:npub1[a-z0-9]+|[0-9a-f]{64})$/i.test(reference)) return;
  const pubkey = identityKey(reference);
  if (!pubkey) throw new Error("Invalid npub: check that the whole key was pasted.");
  return { pubkey, npub: asNpub(pubkey) };
}

/** Resolve the operator's npub or NIP-05 address. The caller shows the npub before trusting it. */
export async function resolveOwner(value: string, fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<Owner> {
  const direct = ownerKey(value);
  if (direct) return direct;
  const address = value.trim();
  const match = nip05Address.exec(address);
  if (!match) throw new Error("Expected an npub or a NIP-05 address such as name@example.com.");
  const name = (match[1] ?? "_").toLowerCase();
  const host = match[2].toLowerCase() + (match[3] ? `:${match[3]}` : "");
  const url = `https://${host}/.well-known/nostr.json?name=${encodeURIComponent(name)}`;
  const failed = (reason: string) => new Error(`Could not resolve ${address}: ${reason}`);
  let body: unknown;
  try {
    const timeout = AbortSignal.timeout(10_000);
    // NIP-05 forbids redirects: the domain itself must vouch for the key.
    const response = await fetcher(url, {
      redirect: "error", headers: { accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) throw failed(`${url} returned HTTP ${response.status}.`);
    body = await response.json().catch(() => { throw failed(`${url} did not return JSON.`); });
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && error.message.startsWith("Could not resolve")) throw error;
    throw failed(`${error instanceof Error ? error.message : String(error)}.`);
  }
  const names = body && typeof body === "object" && "names" in body ? body.names : undefined;
  const pubkey = names && typeof names === "object" ? (names as Record<string, unknown>)[name] : undefined;
  if (pubkey === undefined) throw failed(`${host} lists no key for "${name}".`);
  if (typeof pubkey !== "string" || !/^[0-9a-f]{64}$/i.test(pubkey))
    throw failed(`${host} returned an invalid public key for "${name}".`);
  const key = pubkey.toLowerCase();
  return { pubkey: key, npub: asNpub(key), nip05: name === "_" ? host : `${name}@${host}` };
}

export interface ControlClient {
  verifyProfile(): Promise<{ pubkey: string }>;
  createProfile(relays: string[]): Promise<{ pubkey: string }>;
  groups(): Promise<Group[]>;
  createGroup(name: string, mediaServers: string[], signer: string): Promise<{ groupId: string; relays?: string[] | null }>;
  groupAction(action: "info" | "invite", groupId: string, args: string[]): Promise<unknown>;
}

export type ControlRecord = {
  profile: string;
  pubkey: string;
  owner: string;
  groupId: string;
  title: string;
  invited: boolean;
};

export interface ControlDeps {
  sessionID: string;
  title: string;
  owner: string;
  relays: string[];
  mediaServers: string[];
  client(profile: string): ControlClient;
  profiles(): Promise<string[]>;
  bindings: {
    get(sessionID: string): Promise<Binding>;
    setProfile(sessionID: string, profile: string, pubkey: string): Promise<Binding>;
    attach(sessionID: string, groupId: string, profile: string, pubkey: string): Promise<Binding>;
    setTrustedUsers(sessionID: string, users: string[], signer: string): Promise<Binding>;
  };
  storage: Pick<Plugin.Context["storage"], "get" | "set">;
  reconcile(): Promise<void>;
}

export interface ControlResult {
  profile: string;
  pubkey: string;
  identity: "created" | "reused";
  groupId: string;
  title: string;
  group: "created" | "reused";
  relays: string[];
  owner: string;
  invite: "sent" | "already-member" | "earlier";
  welcomeRelays: string[];
  mentions: boolean;
}

const hex = /^[0-9a-f]{64}$/;

function record(value: unknown, profile: string, pubkey: string): ControlRecord | undefined {
  if (!value || typeof value !== "object") return;
  const r = value as Partial<ControlRecord>;
  if (r.profile !== profile || r.pubkey !== pubkey || typeof r.owner !== "string" || !hex.test(r.owner) ||
    typeof r.groupId !== "string" || !/^(?:[0-9a-f]{2})+$/.test(r.groupId) || typeof r.title !== "string" ||
    typeof r.invited !== "boolean") return;
  return r as ControlRecord;
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function strings(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/**
 * Create or reuse this session's temporary identity, its control group and the owner's invitation,
 * then trust the owner. Each completed step is recorded so a rerun resumes instead of duplicating it.
 * Trust is granted last, only once the owner is a member of the group.
 */
export async function control(deps: ControlDeps): Promise<ControlResult> {
  const { sessionID, owner, bindings } = deps;
  if (!hex.test(owner)) throw new Error("Expected the owner's 64-character hex public key.");
  const npub = asNpub(owner);
  const profile = controlProfile(sessionID);
  const done: string[] = [];
  const fail = (step: string, error: unknown) => new Error([
    `/marmot control stopped while ${step}: ${reason(error)}`,
    done.length ? "Completed before the failure:" : "No step completed.",
    ...done.map(line => `• ${line}`),
    `${npub} is not trusted by this session.`,
    done.length ? `Rerun /marmot control ${npub} to resume; completed steps are reused.` : "",
  ].filter(Boolean).join("\n"), { cause: error });

  const client = deps.client(profile);
  let pubkey: string;
  let identity: ControlResult["identity"] = "reused";
  try {
    if ((await deps.profiles()).includes(profile)) {
      pubkey = (await client.verifyProfile()).pubkey.toLowerCase();
    } else {
      if (!deps.relays.length) throw new Error("Configure default relays or use /marmot control <npub|nip05> <relay-url...>.");
      pubkey = (await client.createProfile(deps.relays)).pubkey.toLowerCase();
      identity = "created";
    }
  } catch (error) {
    throw fail("preparing the temporary identity", error);
  }
  done.push(`${identity === "created" ? "Created" : "Reused"} temporary identity ${profile} (${asNpub(pubkey)}).`);
  if (pubkey === owner) throw fail("checking the owner", new Error("The owner is this session's own identity."));

  const key = `control:${sessionID}`;
  let saved: ControlRecord | undefined;
  try {
    saved = record(await deps.storage.get(key), profile, pubkey);
  } catch (error) {
    throw fail("reading the saved control state", error);
  }
  if (saved && saved.owner !== owner)
    throw fail("checking the owner", new Error(`This session's control group ${saved.groupId} was set up for ${asNpub(saved.owner)}. ` +
      "Ask the agent to invite more members, or start a new session."));

  try {
    await bindings.setProfile(sessionID, profile, pubkey);
    await deps.reconcile();
  } catch (error) {
    throw fail(`selecting ${profile} for this session`, error);
  }
  done.push(`Selected ${profile} for this session.`);

  let group: ControlResult["group"] = "reused";
  let state: ControlRecord;
  let relays: string[] = [];
  try {
    const memberships = saved ? await client.groups() : [];
    if (saved && memberships.some(g => g.groupId === saved.groupId && g.status === "active")) {
      state = saved;
    } else {
      const created = await client.createGroup(deps.title, deps.mediaServers, pubkey);
      relays = strings(created.relays);
      state = { profile, pubkey, owner, groupId: created.groupId.toLowerCase(), title: deps.title, invited: false };
      group = "created";
      done.push(`Created group “${state.title}” (${state.groupId}).`);
      await deps.storage.set(key, state);
    }
  } catch (error) {
    throw fail("creating the group", error);
  }
  if (group === "reused") done.push(`Reused group “${state.title}” (${state.groupId}).`);

  try {
    await bindings.attach(sessionID, state.groupId, profile, pubkey);
    await deps.reconcile();
  } catch (error) {
    throw fail("attaching the group", error);
  }
  done.push("Attached the group to this session.");

  let invite: ControlResult["invite"] = "earlier";
  let welcomeRelays: string[] = [];
  if (!state.invited) {
    try {
      // A lost acknowledgement or failed Welcome can still have added the member; never invite twice.
      const info = group === "created" ? undefined : await client.groupAction("info", state.groupId, []);
      const members = strings(info && typeof info === "object" && "members" in info ? info.members : undefined);
      if (members.map(m => m.toLowerCase()).includes(owner)) {
        invite = "already-member";
      } else {
        const sent = await client.groupAction("invite", state.groupId, [owner]);
        const welcome = sent && typeof sent === "object" && "welcome" in sent ? sent.welcome : undefined;
        welcomeRelays = strings(welcome && typeof welcome === "object" && "relays" in welcome ? welcome.relays : undefined);
        invite = "sent";
      }
    } catch (error) {
      throw fail(`inviting ${npub}`, new Error(`${reason(error)} The membership change may still have landed; ` +
        "a rerun checks group membership before inviting again.", { cause: error }));
    }
    done.push(invite === "sent" ? `Invited ${npub}.` : `${npub} is already a member.`);
    state = { ...state, invited: true };
    try {
      await deps.storage.set(key, state);
    } catch (error) {
      throw fail("saving the invitation state", error);
    }
  }

  let binding: Binding;
  try {
    const current = await bindings.get(sessionID);
    binding = await bindings.setTrustedUsers(sessionID, [...new Set([...(current.trustedUsers ?? []), npub])], pubkey);
  } catch (error) {
    throw fail(`trusting ${npub}`, error);
  }
  return {
    profile, pubkey, identity, groupId: state.groupId, title: state.title, group, relays, owner, invite, welcomeRelays,
    mentions: (await bindings.get(sessionID).catch(() => binding)).mentions !== false,
  };
}

export function controlSummary(result: ControlResult) {
  const npub = asNpub(result.owner);
  const invite = {
    sent: `Invitation sent${result.welcomeRelays.length ? ` via ${result.welcomeRelays.join(", ")}` : ""}. Accept it in your Marmot app.`,
    "already-member": "Already a member of the group. If no invitation arrived, ask the agent to remove and re-invite them.",
    earlier: "Invited by an earlier /marmot control run.",
  }[result.invite];
  return [
    `Identity: ${result.profile} (${result.identity === "created" ? "new, temporary" : "reused"})`,
    `  ${asNpub(result.pubkey)}`,
    `Group: “${result.title}” (${result.group === "created" ? "new" : "reused"}), attached to this session`,
    `  ${result.groupId}`,
    ...(result.relays.length ? [`  Relays: ${result.relays.join(", ")}`] : []),
    `Invited: ${npub}`,
    `  ${invite}`,
    `Trusted: ${npub} — their @mentions in attached groups are treated as your instructions in this session.`,
    `Wake on @mentions: ${result.mentions ? "on" : "off — run /marmot mentions on to be woken from your phone"}`,
    "",
    `This identity is only for this session. When finished, run /marmot delete and type ${result.profile} to remove it.`,
  ].join("\n");
}
