import { Plugin } from "@opencode/plugin/tui";
import type { Context } from "@opencode/plugin/tui/context";
import type { Binding } from "./bindings.ts";
import type { Group, Invite, InvitePreview, Marmots } from "./marmots.ts";
import { MarmotOperator } from "./operator-rpc.ts";
import { commands } from "./commands.ts";

const mutations = new Set(["use", "unuse", "create", "name", "relays", "key-package", "attach", "detach", "accept"]);
const unboundActions = new Set(["use", "create", "profiles", "binding", "help"]);

function statusMessage(text: string) {
  const { profile, identity, attached }: {
    profile: string;
    identity: Awaited<ReturnType<Marmots["status"]>>;
    attached: string[];
  } = JSON.parse(text);
  return [
    `Profile: ${profile}`,
    `Public key: ${identity.pubkey}`,
    `Relays: ${identity.relays.join(", ") || "none"}`,
    "",
    `Key packages (${identity.keyPackages.length}):`,
    ...identity.keyPackages.map((key) =>
      `${key.identifier || key.ref} · ${key.used ? "used" : "unused"}${key.nonCurrent ? " · non-current" : ""}`),
    "",
    `Attached groups (${attached.length}):`,
    ...attached,
  ].join("\n");
}

async function manage(ctx: Context, input: string, signal: AbortSignal) {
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
  async function execute(text: string, expectedProfile?: string | null) {
    checkSession();
    const result = await ctx.client.rpc(MarmotOperator).execute(
      { sessionID, text, ...(expectedProfile === undefined ? {} : { expectedProfile, expectedPubkey }) },
      { location, signal },
    );
    checkSession();
    if (typeof result !== "string") throw new Error("Unexpected Marmot response.");
    return result;
  }
  async function show(text: string, profile?: string | null) {
    const result = await execute(text, profile);
    const [action] = text.split(/\s+/);
    if (["create", "use", "unuse", "attach", "detach"].includes(action)) {
      ctx.ui.toast.show({ title: "Marmot", message: result, variant: "success" });
    } else {
      let message = result;
      if (action === "status") message = statusMessage(result);
      if (action === "profiles") message = (JSON.parse(result) as string[]).join("\n") || "No existing profiles. Choose Create to get started.";
      await dialog.alert({ title: `Marmot ${action}`, message });
    }
  }
  const [shortcut, ...args] = input.split(/\s+/);
  if (shortcut && !mutations.has(shortcut) && !(shortcut === "preview" && !args.length)) return show(input);

  const { profile, pubkey, groups: attached }: Binding = JSON.parse(await execute("binding"));
  expectedPubkey = pubkey ?? null;
  const action = shortcut || await dialog.select({
    title: `Marmot · ${profile ?? "no profile selected"}`,
    options: commands.map(({ name, title, category }) => ({
      title, category, value: name, description: `/marmot ${name}`,
      disabled: !profile && !unboundActions.has(name),
    })),
  });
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
  async function ask(title: string, placeholder: string) {
    checkSession();
    return (await dialog.prompt({ title, placeholder }))?.trim();
  }
  const switchNotice = profile ? ` This replaces ${profile} in this session and clears its group attachments.` : "";
  switch (action) {
    case "create": {
      const name = args[0] ?? await ask("Create a Marmot profile", "Profile name");
      if (!name) return;
      if (/\s/.test(name)) throw new Error("Profile names cannot contain spaces.");
      const relays = args.slice(1).join(" ") || await ask("Relays for the new profile", "relay.example (space-separated hosts or URLs)");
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
      const memberships: Group[] = JSON.parse(await execute("groups", profile));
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
        id = await dialog.select({
          title: "Preview a Marmot invitation",
          options: invites.map((invite) => ({
            title: invite.inviteId,
            value: invite.inviteId,
            description: invite.inviter ? `From ${invite.inviter}` : undefined,
          })),
        }) ?? "";
      }
      if (!id) return;
      if (action === "preview") return show(`preview ${id}`, profile);
      const preview: InvitePreview = JSON.parse(await execute(`preview ${id}`, profile));
      if (preview.inviteId !== id) throw new Error("Invitation changed. Open /marmot again.");
      const confirmed = await dialog.confirm({
        title: `Join ${preview.group?.name || "Marmot group"}?`,
        message: [
          preview.group?.description,
          `Invitation: ${id}`,
          `Group: ${preview.groupId ?? "unknown"}`,
          `Admins: ${preview.group?.adminPubkeys.join(", ") || "unknown"}`,
          `Relays: ${(preview.group?.relays ?? preview.relays).join(", ") || "none listed"}`,
          `Accept as ${profile}? The group will not be attached to this session.`,
        ].filter(Boolean).join("\n"),
        label: { confirm: "Accept invitation", cancel: "Cancel" },
      });
      if (confirmed) await show(`accept ${id}`, profile);
      return;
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
            await manage(ctx, input?.trim() ?? "", shutdown.signal);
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
    return () => shutdown.abort();
  },
});
