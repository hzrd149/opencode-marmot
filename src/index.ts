import { Plugin } from "@opencode/plugin";
import { Bindings } from "./bindings.ts";
import { resolveExecutable } from "./executable.ts";
import { addGroupTools, GroupClient } from "./group-tools.ts";
import { control, controlSummary, ownerKey } from "./control.ts";
import { addMediaTools, MediaClient } from "./media-tools.ts";
import { parseSettings } from "./settings.ts";
import { Marmots } from "./marmots.ts";
import { MentionWatcher } from "./mention-watcher.ts";
import { addReplyTools } from "./reply-tools.ts";
import { MarmotOperator, type SidebarStatus } from "./operator-rpc.ts";

import { commands, help } from "./commands.ts";

const groupIdSchema = { type: "string", description: "Full hex MLS group ID from marmot_groups." } as const;

function format(value: unknown) {
  return JSON.stringify(value, null, 2);
}

export default Plugin.define({
  id: "opencode-marmot",
  async setup(ctx) {
    const executable = resolveExecutable(ctx.options.binary, ctx.location.directory);
    const settings = parseSettings(ctx.options);
    const bindings = new Bindings(ctx.storage, settings.mentions, settings.trustedUsers);
    const watcher = new MentionWatcher(ctx, executable, bindings);
    const shutdown = new AbortController();
    const pending = new Map<string, Promise<unknown>>();

    // Order sends/reads with profile switches and revocations for the same session.
    function run<T>(sessionID: Parameters<typeof ctx.session.get>[0]["sessionID"], work: () => Promise<T>) {
      const task = (pending.get(sessionID) ?? Promise.resolve())
        .catch(() => {})
        .then(async () => {
          shutdown.signal.throwIfAborted();
          const session = await ctx.session.get({ sessionID }, { signal: shutdown.signal });
          if (session.location?.directory !== ctx.location.directory)
            throw new Error("Open Marmot in this session's project location.");
          return work();
        });
      pending.set(sessionID, task);
      return task.finally(() => {
        if (pending.get(sessionID) === task) pending.delete(sessionID);
      });
    }

    async function connected(sessionID: string, signal = shutdown.signal, requiredGroup?: string) {
      const { profile, pubkey, groups } = await bindings.get(sessionID);
      if (!profile) throw new Error("Select a profile first with /marmot use <profile>.");
      if (requiredGroup !== undefined && !groups.includes(requiredGroup))
        throw new Error("Group is not attached to this session.");
      const client = new MediaClient(profile, executable, signal);
      if (!pubkey || (await client.verifyProfile()).pubkey.toLowerCase() !== pubkey)
        throw new Error("The session's signer is unverified or changed. Select the profile again, then reattach its groups.");
      return { profile, pubkey, groups, client };
    }

    async function attachedClient(sessionID: string, groupId: string, signal: AbortSignal) {
      const id = groupId.toLowerCase();
      const { client } = await connected(sessionID, signal, id);
      if (!(await client.groups()).some((group) => group.groupId === id && group.status === "active"))
        throw new Error("The profile is no longer an active member of this group.");
      return client;
    }

    async function clearSessionIdentity(sessionID: string, profile: string, pubkey: string | undefined) {
      const binding = await bindings.clearIdentity(sessionID, profile, pubkey);
      await watcher.reconcile(sessionID);
      if (pubkey) {
        const prefix = `mention:${JSON.stringify([sessionID, profile, pubkey]).slice(0, -1)},`;
        let after: string | undefined;
        do {
          const page = await ctx.storage.scan({ prefix, after, limit: 100 });
          for (const { key } of page.entries) await ctx.storage.remove(key);
          after = page.next;
        } while (after);
      }
      return binding;
    }

    async function command(sessionID: string, text: string, signal: AbortSignal) {
      const [action, ...args] = text.trim().split(/\s+/);
      const [arg] = args;
      const definition = commands.find((entry) => entry.name === (action || "help"));
      if (!definition || ("argument" in definition) !== Boolean(arg)) throw new Error(help);
      if (action === "create" && args.length < 2 && !settings.relays.length)
        throw new Error("Configure default relays or use /marmot create <profile> <relay-url...>.");
      if (args.length > 1 && !["create", "relays", "name", "trusted", "control"].includes(action)) throw new Error(help);
      if (!action || action === "help") return help;
      if (action === "binding") return format(await bindings.get(sessionID));
      if (action === "profiles") {
        return format(await new Marmots("default", executable, signal).profiles());
      }
      if (action === "create" || action === "use") {
        const client = new Marmots(arg, executable, signal);
        const identity = action === "create"
          ? await client.createProfile(args.length > 1 ? args.slice(1) : settings.relays)
          : await client.verifyProfile();
        signal.throwIfAborted();
        try {
          await bindings.setProfile(sessionID, arg, identity.pubkey);
        } catch (error) {
          if (action !== "create") throw error;
          throw new Error(`Identity ${arg} was created but could not be selected. Retry /marmot use ${arg}.`, { cause: error });
        }
        await watcher.reconcile(sessionID);
        return `Using Marmot profile ${arg}. Public key: ${identity.pubkey}.`;
      }
      if (action === "control") {
        const owner = ownerKey(arg);
        if (!owner) throw new Error("Expected an npub. /marmot control resolves NIP-05 addresses and shows the key before trusting it.");
        const session = await ctx.session.get({ sessionID: sessionID as Parameters<typeof ctx.session.get>[0]["sessionID"] }, { signal });
        const title = session.title?.trim() || `OpenCode ${sessionID}`;
        const result = await control({
          sessionID, title, owner: owner.pubkey,
          relays: args.length > 1 ? args.slice(1) : settings.relays,
          mediaServers: settings.mediaServers,
          client: profile => new GroupClient(profile, executable, signal),
          profiles: () => new Marmots("default", executable, signal).profiles(),
          bindings,
          storage: ctx.storage,
          reconcile: () => watcher.reconcile(sessionID),
        });
        return controlSummary(result);
      }
      if (action === "unuse") {
        await bindings.setProfile(sessionID, null);
        await watcher.reconcile(sessionID);
        return "Disconnected this session. The identity and its group memberships are preserved.";
      }
      if (action === "detach" || action === "mentions" || action === "trusted") {
        // Session permissions live in OpenCode. Revocation must work with the daemon offline.
        const { profile, pubkey } = await bindings.get(sessionID);
        if (!profile || !pubkey) throw new Error("Select a verified profile first.");
        if (action === "trusted") {
          await bindings.setTrustedUsers(sessionID, args.length === 1 && arg === "default" ? undefined :
            args.length === 1 && arg === "none" ? [] : args, pubkey);
          return "Trusted users updated for this session.";
        }
        if (action === "mentions") {
          if (arg !== "on" && arg !== "off") throw new Error("Use /marmot mentions on or /marmot mentions off.");
          await bindings.setMentions(sessionID, arg === "on", pubkey);
          await watcher.reconcile(sessionID);
          return `Mention wake-ups ${arg} for this session.`;
        }
        await bindings.detach(sessionID, arg.toLowerCase(), profile, pubkey);
        await watcher.reconcile(sessionID);
        return `Detached ${arg}. Marmot membership is unchanged.`;
      }
      const { profile, pubkey, groups, client } = await connected(sessionID, signal);
      switch (action) {
        case "share": {
          const { relays } = await client.ensureKeyPackage();
          return format({ pubkey, relays });
        }
        case "identity":
          return format(await client.profileInfo());
        case "name":
          return format(await client.setDisplayName(text.trim().replace(/^\S+\s+/, "")));
        case "relays":
          return format(await client.setRelays(args));
        case "key-package":
          return format(await client.ensureKeyPackage());
        case "status":
          return format({ profile, identity: await client.status(), attached: groups });
        case "invites":
          return format(await client.invites());
        case "preview":
          return format(await client.preview(arg));
        case "accept":
          return format(await client.accept(arg));
        case "groups":
          return format(await client.groups(true));
        case "attach": {
          const groupId = arg.toLowerCase();
          if (!(await client.groups()).some((group) => group.groupId === groupId && group.status === "active"))
            throw new Error("No active membership for that ID. Use an MLS group ID from /marmot groups.");
          signal.throwIfAborted();
          await bindings.attach(sessionID, groupId, profile, pubkey);
          await watcher.reconcile(sessionID);
          return `Attached ${groupId} to this session.`;
        }
        default:
          throw new Error(help);
      }
    }

    await ctx.rpc.register(MarmotOperator, {
      acceptAndAttach: async (input, context) => {
        const { sessionID, inviteId, expectedProfile, expectedPubkey } = input as {
          sessionID: Parameters<typeof ctx.session.get>[0]["sessionID"];
          inviteId: string; expectedProfile: string; expectedPubkey: string;
        };
        const signal = AbortSignal.any([context.signal, shutdown.signal]);
        return run(sessionID, async () => {
          signal.throwIfAborted();
          const binding = await bindings.get(sessionID);
          if (binding.profile !== expectedProfile || binding.pubkey !== expectedPubkey)
            throw new Error("The session's identity changed. Open /marmot share again.");
          const { client } = await connected(sessionID, signal);
          const { groupId } = await client.accept(inviteId);
          // Once the Welcome is consumed, finish saving the attachment even if the dialog closes.
          try {
            await bindings.attach(sessionID, groupId, expectedProfile, expectedPubkey);
          } catch (error) {
            throw new Error(`Invitation accepted, but the attachment was not saved. Use /marmot attach ${groupId}.`, { cause: error });
          }
          await watcher.reconcile(sessionID);
          return { groupId };
        }).catch((error: unknown) => {
          throw context.error("operator_error", error instanceof Error ? error.message : "Could not accept the invitation.", {});
        });
      },
      sidebar: async (input, context): Promise<SidebarStatus> => {
        const { sessionID } = input as { sessionID: Parameters<typeof ctx.session.get>[0]["sessionID"] };
        const signal = AbortSignal.any([context.signal, shutdown.signal]);
        const session = await ctx.session.get({ sessionID }, { signal });
        if (session.location?.directory !== ctx.location.directory) throw new Error("Session location changed.");
        const { profile, pubkey, groups } = await bindings.get(sessionID);
        if (!profile) return { profile, identity: "unbound", groupsKnown: true, groups: [] };

        // A passive sidebar must never start a daemon or block a send behind its status checks.
        const client = new Marmots(profile, executable, signal, false);
        let identity: SidebarStatus["identity"] = "unavailable";
        const unbound: SidebarStatus = { profile: null, identity: "unbound", groupsKnown: true, groups: [] };
        const recoverMissing = async () => {
          // A stopped daemon is not deletion. Repair only a confirmed missing profile directory.
          if (await client.profileDirectoryMissing().catch(() => false))
            return !(await clearSessionIdentity(sessionID, profile, pubkey)).profile;
          return false;
        };
        try {
          if (!pubkey && await recoverMissing()) return unbound;
          if (pubkey && (await client.signer()).pubkey.toLowerCase() === pubkey) identity = "ready";
          if (!groups.length || identity !== "ready") return { profile, identity, groupsKnown: !groups.length, groups: [] };
          const memberships = new Map((await client.groups(groups)).map(group => [group.groupId, group]));
          const latest = await bindings.get(sessionID);
          if (!latest.profile) return unbound;
          if (latest.profile !== profile || latest.pubkey !== pubkey)
            return { profile: latest.profile, identity: "unavailable", groupsKnown: false, groups: [] };
          return {
            profile, identity, groupsKnown: true,
            groups: latest.groups.map(id => {
              const group = memberships.get(id);
              return { name: group?.name ?? null, active: group?.status === "active" };
            }),
          };
        } catch {
          signal.throwIfAborted();
          // Profiles are shared across locations. This session may have been offline
          // when another location deleted its identity. A stopped daemon alone is not deletion.
          if (await recoverMissing()) return unbound;
          return { profile, identity, groupsKnown: !groups.length, groups: [] };
        }
      },
      execute: async (input, context) => {
        const { sessionID, text, expectedProfile, expectedPubkey } = input as {
          sessionID: Parameters<typeof ctx.session.get>[0]["sessionID"];
          text: string;
          expectedProfile?: string | null;
          expectedPubkey?: string | null;
        };
        const signal = AbortSignal.any([context.signal, shutdown.signal]);
        return run(sessionID, async () => {
          signal.throwIfAborted();
          if (expectedProfile !== undefined) {
            const binding = await bindings.get(sessionID);
            if (binding.profile !== expectedProfile || (expectedPubkey !== undefined && (binding.pubkey ?? null) !== expectedPubkey))
              throw new Error("The session's Marmot profile changed. Reopen /marmot.");
          }
          if (text.trim() === "delete") {
            if (!expectedProfile || !expectedPubkey) throw new Error("Confirm the selected identity in /marmot delete.");
            const client = new Marmots(expectedProfile, executable, signal);
            await client.deleteProfile(expectedPubkey, async () => {
              // Clear the originating session directly, even if the scan only sees other sessions.
              await clearSessionIdentity(sessionID, expectedProfile, expectedPubkey);
              let after: string | undefined;
              do {
                const page = await ctx.storage.scan({ prefix: "binding:", after, limit: 100 });
                for (const { key, value } of page.entries) {
                  if (!value || typeof value !== "object" || !("profile" in value) || value.profile !== expectedProfile) continue;
                  const id = key.slice("binding:".length);
                  await bindings.clearIdentity(id, expectedProfile, expectedPubkey);
                  await watcher.reconcile(id);
                }
                after = page.next;
              } while (after);
              do {
                const page = await ctx.storage.scan({ prefix: "mention:", after, limit: 100 });
                for (const { key } of page.entries) {
                  const scope = JSON.parse(key.slice("mention:".length));
                  if (Array.isArray(scope) && scope[1] === expectedProfile && scope[2] === expectedPubkey)
                    await ctx.storage.remove(key);
                }
                after = page.next;
              } while (after);
            });
            return `Deleted local Marmot identity ${expectedProfile}.`;
          }
          return command(sessionID, text, signal);
        }).catch((error: unknown) => {
          signal.throwIfAborted();
          throw context.error("operator_error", error instanceof Error ? error.message : "Marmot operation failed.", {});
        });
      },
    });
    await ctx.tool.transform((editor) => {
      addReplyTools(editor, { run, attachedClient, shutdown: shutdown.signal });
      addMediaTools(editor, { run, attachedClient, directory: ctx.location.directory, shutdown: shutdown.signal });
      addGroupTools(editor, { run, connected, bindings, shutdown: shutdown.signal,
        reconcile: id => watcher.reconcile(id), mediaServers: settings.mediaServers });
      editor.add({
        name: "marmot_groups",
        description: "List Marmot groups attached to this session.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_, context) => {
          const signal = AbortSignal.any([context.signal, shutdown.signal]);
          return run(context.sessionID, async () => {
            const { client, groups } = await connected(context.sessionID, signal);
            const attached = groups.length
              ? (await client.groups(groups)).filter((g) => g.status === "active" && groups.includes(g.groupId))
              : [];
            return { content: format(attached.map(({ groupId, name }) => ({ groupId, name }))) };
          });
        },
      });
      editor.add({
        name: "marmot_read",
        description: "Read recent messages in one attached Marmot group, newest first.",
        input: {
          type: "object",
          properties: { groupId: groupIdSchema, limit: { type: "integer", minimum: 1, maximum: 100 } },
          required: ["groupId"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { groupId, limit = settings.readLimit } = input as { groupId: string; limit?: number };
          if (!Number.isInteger(limit) || limit < 1 || limit > 100)
            throw new Error("limit must be an integer between 1 and 100.");
          const signal = AbortSignal.any([context.signal, shutdown.signal]);
          return run(context.sessionID, async () => {
            const client = await attachedClient(context.sessionID, groupId, signal);
            return { content: format(await client.read(groupId.toLowerCase(), limit)) };
          });
        },
      });
      editor.add({
        name: "marmot_send",
        description: "Send text to one attached Marmot group. Optionally mention people by npub, nprofile, or hex public key.",
        input: {
          type: "object",
          properties: { groupId: groupIdSchema, text: { type: "string", minLength: 1 },
            mentions: { type: "array", items: { type: "string" } } },
          required: ["groupId", "text"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { groupId, text, mentions } = input as { groupId: string; text: string; mentions?: string[] };
          const signal = AbortSignal.any([context.signal, shutdown.signal]);
          return run(context.sessionID, async () => {
            const client = await attachedClient(context.sessionID, groupId, signal);
            return { content: format(await client.send(groupId.toLowerCase(), text, mentions)) };
          });
        },
      });
    });
    await watcher.restore();
    return async () => {
      shutdown.abort();
      await Promise.allSettled(pending.values());
      await watcher.close();
    };
  },
});
