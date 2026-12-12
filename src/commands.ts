// Keep text shortcuts, argument requirements, and the terminal menu in sync.
export const commands = [
  { name: "profiles", title: "List identities", category: "Identities" },
  { name: "create", argument: "<profile> [relay-url...]", title: "Create identity", category: "Identities" },
  { name: "use", argument: "<profile>", title: "Select identity", category: "Identities" },
  { name: "delete", title: "Delete selected identity", category: "Identities" },
  { name: "control", argument: "<npub|nip05> [relay-url...]", title: "Control from phone", category: "Session" },
  { name: "unuse", title: "Disconnect identity", category: "Session" },
  { name: "identity", title: "View public profile", category: "Identities" },
  { name: "name", argument: "<display name>", title: "Edit display name", category: "Identities" },
  { name: "relays", argument: "<relay-url...>", title: "Edit relays", category: "Identities" },
  { name: "key-package", title: "Publish invitation key package", category: "Identities" },
  { name: "binding", title: "View session attachments", category: "Session" },
  { name: "mentions", argument: "on|off", title: "Wake on @mentions", category: "Session" },
  { name: "trusted", argument: "<npub…|none|default>", title: "Trusted users", category: "Session" },
  { name: "status", title: "View identity status", category: "Session" },
  { name: "groups", title: "List memberships", category: "Groups" },
  { name: "attach", argument: "<groupId>", title: "Attach group", category: "Groups" },
  { name: "detach", argument: "<groupId>", title: "Detach group", category: "Groups" },
  { name: "invites", title: "List pending invitations", category: "Invitations" },
  { name: "share", title: "Share identity · QR code", category: "Invitations" },
  { name: "preview", argument: "<inviteId>", title: "Preview an invitation", category: "Invitations" },
  { name: "accept", argument: "<inviteId>", title: "Accept invitation", category: "Invitations" },
  { name: "help", title: "Show command help", category: "Help" },
] as const;

export const help = [
  "Marmot session commands:",
  ...commands.map((cmd) => `/marmot ${cmd.name}${"argument" in cmd ? ` ${cmd.argument}` : ""} — ${cmd.title}`),
  "Use full MLS group IDs, not names or relay routing IDs.",
].join("\n");
