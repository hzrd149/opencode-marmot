import { Plugin } from "@opencode/plugin/tui";
import type { Context } from "@opencode/plugin/tui/context";
import type { Binding } from "./bindings.ts";
import type { Group, Invite, InvitePreview } from "./marmots.ts";
import { operatorDialog } from "./display.ts";
import { MarmotOperator } from "./operator-rpc.ts";
import { commands } from "./commands.ts";
import { controlProfile, resolveOwner } from "./control.ts";
import { showShareDialog } from "./share-dialog.tsx";
import { createSignal } from "solid-js";
import { registerSidebar } from "./sidebar.tsx";

const mutations = new Set(["use", "unuse", "create", "delete", "name", "relays", "key-package", "attach", "detach", "accept", "mentions", "trusted", "control"]);
const unboundActions = new Set(["control", "use", "create", "profiles", "binding", "help"]);

async function manage(ctx: Context, input: string, signal: AbortSignal, refreshSidebar: () => void) {
  const route = ctx.ui.router.current();
  if (route.type !== "session") throw new Error("Open a session to manage Marmot.");
  const { sessionID } = route;
  const location = ctx.data.session.get(sessionID)?.location ?? ctx.location ?? ctx.data.location.default();
  const { dialog } = ctx.ui;
  let expectedPubkey: string | null;
  function checkSession() {
    signal.throwIfAborted();
    const current = ctx.ui.router.current();
    if (current.type !== "session" || current.sessionID !== sessionID)
      throw new Error("Session changed. Open /marmot again.");
  }
  async function execute(text: string, expectedProfile?: string | null, requestSignal = signal) {
    checkSession();
    const result = await ctx.client.rpc(MarmotOperator).execute(
      { sessionID, text, ...(expectedProfile === undefined ? {} : { expectedProfile, expectedPubkey }) },
      { location, signal: requestSignal },
    );
    checkSession();
    if (typeof result !== "string") throw new Error("Unexpected Marmot response.");
    return result;
  }
  async function show(text: string, profile?: string | null) {
    const result = await execute(text, profile);
    const [action] = text.split(/\s+/);
    if (mutations.has(action)) refreshSidebar();
    if (["create", "delete", "use", "unuse", "attach", "detach", "mentions", "trusted"].includes(action)) {
      ctx.ui.toast.show({ title: "Marmot", message: result, variant: "success" });
    } else {
      await dialog.alert(operatorDialog(action, result));
    }
  }
  const [shortcut, ...args] = input.split(/\s+/);
  if (shortcut && shortcut !== "share" && !mutations.has(shortcut) && !(shortcut === "preview" && !args.length)) return show(input);

  const { profile, pubkey, groups: attached, mentions = true, trustedUsers = [] }: Binding = JSON.parse(await execute("binding"));
  expectedPubkey = pubkey ?? null;
  async function pickAction() {
    const title = `Marmot · ${profile ?? "no profile selected"}`;
    if (!profile) {
      return dialog.select({
        title,
        options: commands.filter(({ name }) => unboundActions.has(name)).map(cmd => ({ title: cmd.title, value: cmd.name })),
      });
    }
    const sections = [...new Set(commands.map(cmd => cmd.category))];
    while (true) {
      const section = await dialog.select({ title, options: sections.map(value => ({ title: value, value })) });
      if (!section) return;
      checkSession();
      const actions = commands.filter(cmd => cmd.category === section ||
        (cmd.name === "share" && (section === "Identities" || section === "Invitations")));
      if (actions.length === 1) return actions[0].name;
      const choice = await dialog.select({
        title: `Marmot › ${section}`,
        options: [...actions.map(cmd => ({ title: cmd.title, value: cmd.name })), { title: "‹ Back", value: "back" }],
      });
      if (choice !== "back") return choice;
      checkSession();
    }
  }
  const action = shortcut || await pickAction();
  if (!action) return;
  checkSession();
  if (!profile && !unboundActions.has(action)) {
    await dialog.alert({ title: "No profile selected", message: "Choose Create or Select an existing profile first." });
    return;
  }
  async function confirmChange(command: string, title: string, message: string) {
    checkSession();
    if (await dialog.confirm({ title, message })) await show(command, profile);
  }
  async function ask(title: string, placeholder: string, value?: string) {
    checkSession();
    return (await dialog.prompt({ title, placeholder, value }))?.trim();
  }
  function chooseInvite(invites: Invite[]) {
    return dialog.select({
      title: "Review an invitation",
      options: invites.map(invite => ({
        title: invite.inviteId,
        value: invite.inviteId,
        description: invite.inviter ? `From ${invite.inviter}` : undefined,
      })),
    });
  }
  async function confirmInvite(id: string, attach: boolean) {
    const preview: InvitePreview = JSON.parse(await execute(`preview ${id}`, profile));
    if (preview.inviteId !== id) throw new Error("Invitation changed. Open /marmot again.");
    const name = preview.group?.name || "Marmot group";
    const confirmed = await dialog.confirm({
      title: `Join ${name}?`,
      message: [
        preview.group?.description,
        `Invitation: ${id}`,
        `Group: ${preview.groupId ?? "unknown"}`,
        `Admins: ${preview.group?.adminPubkeys.join(", ") || "unknown"}`,
        `Relays: ${(preview.group?.relays ?? preview.relays).join(", ") || "none listed"}`,
        attach ? `Join as ${profile} and allow this session to read and send in the group?`
          : `Accept as ${profile}? The group will not be attached to this session.`,
      ].filter(Boolean).join("\n"),
      label: { confirm: attach ? "Accept & attach" : "Accept invitation", cancel: "Cancel" },
    });
    if (!confirmed) return;
    if (!attach) return show(`accept ${id}`, profile);
    checkSession();
    await ctx.client.rpc(MarmotOperator).acceptAndAttach({
      sessionID, inviteId: id, expectedProfile: profile, expectedPubkey,
    }, { location, signal });
    checkSession();
    refreshSidebar();
    ctx.ui.toast.show({ title: "Marmot", message: `${name} joined and attached to this session.`, variant: "success" });
  }
  const switchNotice = profile ? ` This replaces ${profile} in this session and clears its group attachments.` : "";
  switch (action) {
    case "trusted": {
      const value = args.join(" ") || await ask("Trusted users for this session",
        "Space-separated npubs, none, or default", trustedUsers.join(" ") || "none");
      if (!value) return;
      const description = value === "none" ? "No group sender will be trusted." :
        value === "default" ? "Use the plugin’s configured trusted users." :
        `Replace this session’s trusted users with:\n${value}`;
      return confirmChange(`trusted ${value}`, "Change trusted users?",
        `${description}\nMentions from trusted senders are treated as instructions from you.`);
    }
    case "mentions": {
      const setting = args.length ? args.join(" ") : await dialog.select({
        title: `Wake on @mentions · currently ${mentions ? "on" : "off"}`,
        options: [
          { title: "Off", description: "Read group messages on demand", value: "off" },
          { title: "On", description: `Wake this session when ${profile} is mentioned in any attached group`, value: "on" },
        ],
      });
      if (!setting) return;
      if (setting !== "on" && setting !== "off") throw new Error("Use /marmot mentions on or /marmot mentions off.");
      return show(`mentions ${setting}`, profile);
    }
    case "control": {
      const value = args[0] ?? await ask("Control this session from your phone", "Your npub1… or name@example.com");
      if (!value) return;
      const owner = await resolveOwner(value, fetch, signal);
      checkSession();
      const relays = args.slice(1).join(" ");
      const name = controlProfile(sessionID);
      const title = ctx.data.session.get(sessionID)?.title?.trim() || `OpenCode ${sessionID}`;
      const confirmed = await dialog.confirm({
        title: "Control this session from your phone?",
        message: [
          owner.nip05 ? `${owner.nip05} resolves to:` : "Owner:",
          owner.npub,
          "Check that this is the key of your phone's Marmot app.",
          "",
          `1. Create a temporary identity ${name} for this session${relays ? ` on ${relays}` : ""} (reused if it exists).`,
          `2. Create the group “${title}”, attach it, and invite this key.`,
          "3. Trust this key: its @mentions will be treated as your instructions in this session.",
          profile && profile !== name ? `\nThis replaces ${profile} in this session and clears its group attachments.` : "",
        ].filter(line => line !== "").join("\n"),
        label: { confirm: "Connect", cancel: "Cancel" },
      });
      if (!confirmed) return;
      let result: string;
      try {
        result = await execute(`control ${owner.npub}${relays ? ` ${relays}` : ""}`, profile);
      } catch (error) {
        refreshSidebar();
        checkSession();
        await dialog.alert({ title: "Phone control incomplete", message: error instanceof Error ? error.message : String(error) });
        return;
      }
      refreshSidebar();
      await dialog.alert({ title: "Phone control ready", message: owner.nip05 ? result.replace(owner.npub, `${owner.npub} (${owner.nip05})`) : result });
      return;
    }
    case "share":
      if (args.length) throw new Error("Use /marmot share to show this session’s identity.");
      return showShareDialog(ctx, await execute("share", profile), {
        signal,
        list: async (pollSignal) => JSON.parse(await execute("invites", profile, pollSignal)) as Invite[],
        review: async (invites) => {
          checkSession();
          const id = invites.length === 1 ? invites[0].inviteId : await chooseInvite(invites);
          if (id) await confirmInvite(id, true);
        },
      });
    case "create": {
      const name = args[0] ?? await ask("Create a Marmot profile", "Profile name");
      if (!name) return;
      if (/\s/.test(name)) throw new Error("Profile names cannot contain spaces.");
      const defaults = ctx.options?.relays;
      const relays = args.slice(1).join(" ") || await ask("Relays for the new profile", "relay.example (space-separated hosts or URLs)",
        Array.isArray(defaults) ? defaults.join(" ") : undefined);
      if (relays) await confirmChange(`create ${name} ${relays}`, `Create ${name}?`, `Create and select ${name} using ${relays}.${switchNotice}`);
      return;
    }
    case "use": {
      let name = args.join(" ");
      if (!name) {
        const names: string[] = JSON.parse(await execute("profiles", profile));
        if (!names.length) {
          await dialog.alert({ title: "No existing profiles", message: "Choose Create to make a Marmot profile." });
          return;
        }
        name = await dialog.select({
          title: "Select an existing Marmot profile",
          options: names.map((value) => ({ title: value, value })),
        }) ?? "";
      }
      if (name === profile) return show(`use ${name}`, profile);
      if (name) await confirmChange(`use ${name}`, `Use ${name}?`, `Select ${name} for this session.${switchNotice}`);
      return;
    }
    case "unuse":
      return confirmChange(input || action, `Detach ${profile}?`, "Clear this session’s profile and group attachments. The identity and its memberships are preserved.");
    case "delete": {
      if (args.length || !profile || !pubkey) throw new Error("Select the identity to delete, then use /marmot delete.");
      const confirmation = await dialog.prompt({
        title: `Permanently delete ${profile}?`,
        description: `Delete this local signer, group state, messages, and cached files for all sessions using ${profile}. Relay data and other devices are unaffected. Type the profile name to confirm.`,
        placeholder: profile,
      });
      if (confirmation === profile) await show("delete", profile);
      else if (confirmation !== undefined) await dialog.alert({
        title: "Identity not deleted", message: `The name did not match ${profile}. Its group attachments are unchanged.`,
      });
      return;
    }
    case "name": {
      const name = input.slice(action.length).trim() || await ask(`Rename ${profile}`, "Nostr display name");
      if (name) await confirmChange(`name ${name}`, "Publish display name?", `Publish “${name}” on the Nostr profile for ${profile}.`);
      return;
    }
    case "relays": {
      const urls = args.join(" ") || await ask(`Configure relays for ${profile}`, "relay.example (space-separated hosts or URLs)");
      if (urls) await confirmChange(`relays ${urls}`, "Configure relays?", `Set the relays for ${profile} to: ${urls}`);
      return;
    }
    case "key-package":
      return confirmChange(input || action, "Ensure key package is published?", `Publish a key package for ${profile} if needed.`);
    case "attach":
    case "detach": {
      const confirmGroup = (command: string) => {
        const [, id] = command.split(/\s+/);
        return confirmChange(command, `Marmot ${action}`, action === "attach"
          ? `Allow this session to read and send as ${profile} in group ${id}?`
          : `Detach group ${id} from this session? Membership is preserved.`);
      };
      if (args.length) return confirmGroup(input);
      let memberships: Group[] = [];
      try {
        memberships = JSON.parse(await execute("groups", profile));
      } catch (error) {
        if (action !== "detach") throw error;
        checkSession();
        // Local attachment IDs remain usable when the daemon cannot resolve names.
      }
      const byID = new Map(memberships.map((group) => [group.groupId, group]));
      const options = action === "detach"
        ? attached.map((id) => {
          const group = byID.get(id);
          return {
            title: `Detach ${group?.name || id}`,
            description: `${id} · ${group?.status ?? "no longer listed"}`,
            value: `detach ${id}`,
          };
        })
        : memberships.filter((group) => group.status === "active" && !attached.includes(group.groupId))
          .map((group) => ({
            title: `Attach ${group.name || group.groupId}`,
            description: `${group.groupId} · allow this session to read and send`,
            value: `attach ${group.groupId}`,
          }));
      if (!options.length) {
        await dialog.alert({ title: "Marmot groups", message: action === "attach" ? "No unattached active memberships." : "No attached groups." });
        return;
      }
      const command = await dialog.select({ title: "Marmot groups", options });
      if (command) await confirmGroup(command);
      return;
    }
    case "preview":
    case "accept": {
      let id = args.join(" ");
      if (!id) {
        const invites: Invite[] = JSON.parse(await execute("invites", profile));
        if (!invites.length) {
          await dialog.alert({ title: "Marmot invitations", message: "No pending invitations." });
          return;
        }
        id = await chooseInvite(invites) ?? "";
      }
      if (!id) return;
      if (action === "preview") return show(`preview ${id}`, profile);
      return confirmInvite(id, false);
    }
    case "status":
    case "identity":
    case "profiles":
    case "groups":
    case "invites":
    case "binding":
    case "help":
      await show(action, profile);
  }
}

export default Plugin.define({
  id: "opencode-marmot",
  setup(ctx) {
    const shutdown = new AbortController();
    const [revision, setRevision] = createSignal(0);
    const removeSidebar = registerSidebar(ctx, revision);
    let busy = false;
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "marmot.manage",
        title: "Manage Marmot",
        group: "Marmot",
        palette: true,
        slash: { name: "marmot", arguments: true },
        run: async (input) => {
          if (busy) return;
          busy = true;
          try {
            await manage(ctx, input?.trim() ?? "", shutdown.signal, () => setRevision(value => value + 1));
          } catch (error) {
            if (!shutdown.signal.aborted) ctx.ui.toast.show({
              title: "Marmot unavailable",
              message: error && typeof error === "object" && "message" in error ? String(error.message) : String(error),
              variant: "error",
            });
          } finally {
            busy = false;
          }
        },
      }],
    }));
    return () => {
      shutdown.abort();
      removeSidebar();
    };
  },
});
