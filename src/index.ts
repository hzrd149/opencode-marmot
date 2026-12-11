import { Plugin } from "@opencode/plugin";
import { resolve } from "node:path";
import { Bindings } from "./bindings.ts";
import { Marmots } from "./marmots.ts";
import { MarmotOperator } from "./operator-rpc.ts";

import { commands, help } from "./commands.ts";

const groupIdSchema = { type: "string", description: "Full hex MLS group ID from marmot_groups." } as const;

function format(value: unknown) {
  return JSON.stringify(value, null, 2);
}

export default Plugin.define({
  id: "opencode-marmot",
  async setup(ctx) {
    const binary = ctx.options.binary ?? "marmots";
    if (typeof binary !== "string" || !binary.trim()) throw new Error("binary must be an executable name or path.");
    const executable = binary.includes("/") ? resolve(ctx.location.directory, binary) : binary;
    const bindings = new Bindings(ctx.storage);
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
      const client = new Marmots(profile, executable, signal);
      if (!pubkey || (await client.verifyProfile()).pubkey.toLowerCase() !== pubkey)
        throw new Error("The session's signer is unverified or changed. Select the profile again, then reattach its groups.");
      return { profile, groups, client };
    }

    async function attachedClient(sessionID: string, groupId: string, signal: AbortSignal) {
      const id = groupId.toLowerCase();
      const { client } = await connected(sessionID, signal, id);
      if (!(await client.groups()).some((group) => group.groupId === id && group.status === "active"))
        throw new Error("The profile is no longer an active member of this group.");
      return client;
    }

    async function command(sessionID: string, text: string, signal: AbortSignal) {
      const [action, ...args] = text.trim().split(/\s+/);
      const [arg] = args;
      const definition = commands.find((entry) => entry.name === (action || "help"));
      if (!definition || ("argument" in definition) !== Boolean(arg)) throw new Error(help);
      if (action === "create" && args.length < 2) throw new Error("Use /marmot create <profile> <relay-url...>.");
      if (args.length > 1 && !["create", "relays", "name"].includes(action)) throw new Error(help);
      if (!action || action === "help") return help;
      if (action === "binding") return format(await bindings.get(sessionID));
      if (action === "profiles") {
        return format(await new Marmots("default", executable, signal).profiles());
      }
      if (action === "create" || action === "use") {
        const client = new Marmots(arg, executable, signal);
        const identity = action === "create" ? await client.createProfile(args.slice(1)) : await client.verifyProfile();
        signal.throwIfAborted();
        try {
          await bindings.setProfile(sessionID, arg, identity.pubkey);
        } catch (error) {
          if (action !== "create") throw error;
          throw new Error(`Identity ${arg} was created but could not be selected. Retry /marmot use ${arg}.`, { cause: error });
        }
        return `Using Marmot profile ${arg}. Public key: ${identity.pubkey}.`;
      }
      if (action === "unuse") {
        await bindings.setProfile(sessionID, null);
        return "Disconnected this session. The identity and its group memberships are preserved.";
      }
      const { profile, groups, client } = await connected(sessionID, signal);
      switch (action) {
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
          await bindings.attach(sessionID, groupId, profile);
          return `Attached ${groupId} to this session.`;
        }
        case "detach":
          await bindings.detach(sessionID, arg.toLowerCase(), profile);
          return `Detached ${arg}. Marmot membership is unchanged.`;
        default:
          throw new Error(help);
      }
    }

    await ctx.rpc.register(MarmotOperator, {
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
          return command(sessionID, text, signal);
        }).catch((error: unknown) => {
          signal.throwIfAborted();
          throw context.error("operator_error", error instanceof Error ? error.message : "Marmot operation failed.", {});
        });
      },
    });
    await ctx.tool.transform((editor) => {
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
          const { groupId, limit = 20 } = input as { groupId: string; limit?: number };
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
        description: "Send text as this session's Marmot identity to the specified attached group.",
        input: {
          type: "object",
          properties: { groupId: groupIdSchema, text: { type: "string", minLength: 1 } },
          required: ["groupId", "text"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { groupId, text } = input as { groupId: string; text: string };
          const signal = AbortSignal.any([context.signal, shutdown.signal]);
          return run(context.sessionID, async () => {
            const client = await attachedClient(context.sessionID, groupId, signal);
            return { content: format(await client.send(groupId.toLowerCase(), text)) };
          });
        },
      });
    });
    return async () => {
      shutdown.abort();
      await Promise.allSettled(pending.values());
    };
  },
});
