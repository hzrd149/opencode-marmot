import type { Plugin } from "@opencode/plugin";
import { Marmots, relayUrls, type Group } from "./marmots.ts";
import type { Bindings } from "./bindings.ts";
import { parseSettings } from "./settings.ts";

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
type Tool = Parameters<Editor["add"]>[0];
type SessionID = Parameters<Tool["execute"]>[1]["sessionID"];
type GroupAction = "info" | "invite" | "promote" | "demote" | "remove" | "leave" | "enable-disbanding" | "disband" | "disband-status"
  | "update" | "set-relays" | "set-endpoints" | "history" | "self-update";

function validateName(name: unknown) {
  if (typeof name !== "string" || !name.trim() || name.includes("\0") || Buffer.byteLength(name) > 256)
    throw new Error("Specify a nonblank group name of at most 256 UTF-8 bytes.");
}

function blossomUrls(values: unknown) {
  const urls = parseSettings({ mediaServers: values }).mediaServers;
  for (const value of urls) {
    const url = new URL(value);
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      throw new Error("Blossom servers require HTTPS except on loopback.");
  }
  return urls;
}

function updateArgs({ name, description, avatarUrl, retention }: Record<string, unknown>) {
  const args: string[] = [];
  // Keep arbitrary text, including leading dashes, bound to its option.
  if (name !== undefined) {
    validateName(name);
    args.push(`--name=${name}`);
  }
  if (description !== undefined) {
    if (typeof description !== "string" || description.includes("\0") || Buffer.byteLength(description) > 4096)
      throw new Error("Expected a description of at most 4096 UTF-8 bytes.");
    args.push(`--description=${description}`);
  }
  if (avatarUrl !== undefined) {
    if (typeof avatarUrl !== "string") throw new Error("Expected an avatar URL.");
    if (avatarUrl !== "") {
      const url = URL.canParse(avatarUrl) ? new URL(avatarUrl) : undefined;
      if (!url || !/^https:\/\/[^/]/i.test(avatarUrl) || /[\s\\#\x00-\x1f\x7f]/.test(avatarUrl) ||
        url.username || url.password || Buffer.byteLength(avatarUrl) > 2048 || Buffer.byteLength(url.href) > 2048)
        throw new Error("Expected an HTTPS avatar URL without credentials or a fragment.");
    }
    args.push(`--avatar-url=${avatarUrl}`);
  }
  if (retention !== undefined) {
    const match = typeof retention === "string" && /^(\d{1,20})([smhd]?)$/.exec(retention.trim());
    const units: Record<string, bigint> = { "": 1n, s: 1n, m: 60n, h: 3600n, d: 86400n };
    if (!match || BigInt(match[1]!) * units[match[2]!]! > 0xffffffffffffffffn)
      throw new Error("Expected retention in whole seconds or a duration such as 30d, within unsigned 64-bit seconds.");
    args.push(`--retention=${match[0]}`);
  }
  if (!args.length) throw new Error("Specify at least one metadata field to update.");
  return args;
}

export class GroupClient extends Marmots {
  async createGroup(name: string, mediaServers: string[], signer: string) {
    validateName(name);
    const options = blossomUrls(mediaServers).flatMap(server => ["--blossom", server]);
    const group = await this.run<Group & { adminPubkeys: string[] }>(["group", "create", ...options, "--", name])
      .catch((error: Error) => { throw new Error(`${error.message}. Check /marmot groups before retrying creation.`, { cause: error }); });
    if (!group || typeof group.groupId !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(group.groupId) ||
      group.status !== "active" || !Array.isArray(group.adminPubkeys) || !group.adminPubkeys.includes(signer))
      throw new Error("Could not verify the created group. Inspect /marmot groups before retrying.");
    return group;
  }

  groupAction(action: GroupAction, id: string, args: string[]) {
    const command = action === "invite" ? ["invite", "send"]
      : action === "set-endpoints" ? ["media", "set-endpoints"] : ["group", action];
    return this.run<unknown>([...command, id, ...args]);
  }
}

type Scope = {
  client: GroupClient;
  profile: string;
  pubkey: string;
};

type Access = {
  run<T>(id: SessionID, work: () => Promise<T>): Promise<T>;
  connected(id: string, signal: AbortSignal, groupId?: string): Promise<Scope>;
  bindings: Bindings;
  reconcile(id: string): Promise<void>;
  shutdown: AbortSignal;
  mediaServers: string[];
};

export function addGroupTools(editor: Editor, access: Access) {
  const groupId = { type: "string", description: "Full MLS group ID attached to this session." } as const;
  const pubkey = { type: "string", description: "Member's 64-character hex public key." } as const;
  const result = (value: unknown) => ({ content: JSON.stringify(value, null, 2) });
  editor.add({
    name: "marmot_group_create",
    description: "Create a group as the selected signer on its configured relays and attach it to this session. Use marmot_group_invite for the first member.",
    input: { type: "object", properties: { name: { type: "string", minLength: 1 },
      mediaServers: { type: "array", items: { type: "string" }, description: "Override default Blossom servers; [] disables encrypted media." } },
      required: ["name"], additionalProperties: false },
    execute: async (input, context) => access.run(context.sessionID, async () => {
      const { name, mediaServers = access.mediaServers } = input as { name: string; mediaServers?: string[] };
      const signal = AbortSignal.any([context.signal, access.shutdown]);
      const { client, profile, pubkey } = await access.connected(context.sessionID, signal);
      const group = await client.createGroup(name, mediaServers, pubkey);
      try {
        await access.bindings.attach(context.sessionID, group.groupId, profile, pubkey);
      } catch (error) {
        throw new Error(`Group ${group.groupId} was created. Select the creating signer and use /marmot attach ${group.groupId}.`, { cause: error });
      }
      await access.reconcile(context.sessionID);
      return result(group);
    }),
  });

  function register(action: GroupAction, description: string,
    properties: Record<string, Tool["input"]> = {}, required: string[] = [],
    operands: (input: Record<string, unknown>) => string[] = () => []) {
    const member = ["invite", "remove", "promote", "demote"].includes(action);
    editor.add({
      name: `marmot_group_${action.replaceAll("-", "_")}`,
      description,
      input: { type: "object", properties: {
        groupId,
        ...properties,
        ...(member ? { pubkey: action === "invite" ? { type: "string", description: "Recipient hex public key, npub or nprofile with relay hints." } : pubkey } : {}),
        ...(action === "disband" ? { confirm: { type: "boolean", description: "Must be true to request permanent disbanding." } } : {}),
      }, required: ["groupId", ...required, ...(member ? ["pubkey"] : []), ...(action === "disband" ? ["confirm"] : [])], additionalProperties: false },
      execute: async (input, context) => access.run(context.sessionID, async () => {
        const { groupId, pubkey, confirm } = input as { groupId: string; pubkey?: string; confirm?: boolean };
        if (typeof groupId !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(groupId)) throw new Error("Expected a hex MLS group ID.");
        const args = operands(input as Record<string, unknown>);
        if (member) {
          const valid = action === "invite" ? /^(?:nostr:)?(?:[0-9a-f]{64}|(?:npub|nprofile)1[a-z0-9]+)$/i : /^[0-9a-f]{64}$/i;
          if (typeof pubkey !== "string" || !valid.test(pubkey)) throw new Error("Invalid public key.");
          args.push(pubkey);
        }
        if (action === "disband") {
          if (confirm !== true) throw new Error("Permanent disbanding requires confirm: true.");
          args.push("--confirm");
        }
        const id = groupId.toLowerCase();
        const signal = AbortSignal.any([context.signal, access.shutdown]);
        const scope = await access.connected(context.sessionID, signal, id);
        const group = (await scope.client.groups()).find(group => group.groupId === id);
        if (group?.status !== "active" && !(action === "disband-status" && group?.status === "disbanded"))
          throw new Error("The profile is no longer an active member of this group.");
        const response = await scope.client.groupAction(action, id, args);
        if (action === "leave") {
          if (!response || typeof response !== "object" || !("groupId" in response) || response.groupId !== id ||
              !("relays" in response) || !Array.isArray(response.relays) || !response.relays.length)
            throw new Error("Leave acknowledgement is unclear. Check /marmot groups before retrying.");
          try {
            await access.bindings.detach(context.sessionID, id, scope.profile, scope.pubkey);
          } catch (error) {
            throw new Error(`Left group ${id}, but the session attachment could not be cleared. Check /marmot binding.`, { cause: error });
          }
          await access.reconcile(context.sessionID);
        }
        return result(response);
      }),
    });
  }
  register("info", "Inspect members, admins and metadata of an attached group.");
  register("history", "List retained MLS epochs oldest first, including committers and changes. The oldest changes may have been pruned.");
  register("self-update", "Rotate the selected signer's MLS leaf in this group.");
  register("update", "As admin, update one or more group metadata fields. Omitted fields are preserved.", {
    name: { type: "string", minLength: 1 },
    description: { type: "string", description: "Use an empty string to clear." },
    avatarUrl: { type: "string", description: "HTTPS avatar image URL; empty clears it." },
    retention: { type: "string", description: "Message retention in whole seconds or with suffix s/m/h/d; 0 keeps indefinitely." },
  }, [], updateArgs);
  register("set-relays", "As admin, replace the entire group relay list.", {
    relays: { type: "array", minItems: 1, items: { type: "string" } },
  }, ["relays"], ({ relays }) => {
    if (!Array.isArray(relays) || relays.some(relay => typeof relay !== "string" || relay.startsWith("-")))
      throw new Error("Specify relay hosts or URLs.");
    return relayUrls(relays);
  });
  register("set-endpoints", "As admin, enable encrypted media or replace the entire group Blossom endpoint list.", {
    mediaServers: { type: "array", minItems: 1, items: { type: "string" } },
  }, ["mediaServers"], ({ mediaServers }) => {
    const urls = blossomUrls(mediaServers);
    if (!urls.length) throw new Error("Specify at least one Blossom server.");
    return urls;
  });
  register("invite", "As admin, add a recipient with a published eligible key package and send their Welcome. Relay delivery does not confirm acceptance. If delivery fails, check membership before retrying.");
  register("remove", "As admin, remove a member. Removal does not prevent a future invitation; Marmot has no persistent ban.");
  register("promote", "As admin, promote an existing member to admin.");
  register("demote", "As admin, demote an admin to member. At least one admin must remain.");
  register("leave", "Leave as the selected signer across sessions and purge local group data. Admins must be demoted first.");
  register("enable-disbanding", "As admin, enable disbanding for a legacy group if all members support it.");
  register("disband", "As admin, request permanent disbanding. Pending or relay-acknowledged requests are not final; check marmot_group_disband_status.");
  register("disband-status", "Inspect disband request and group status for an attached group.");
}
