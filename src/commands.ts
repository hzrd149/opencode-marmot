// Keep text shortcuts, argument requirements, and the terminal menu in sync.
export const commands = [
  { name: "profiles", title: "List local identities", category: "Identities" },
  { name: "create", argument: "<profile> <relay-url...>", title: "Create and use a new identity", category: "Identities" },
  { name: "use", argument: "<profile>", title: "Select an existing identity", category: "Identities" },
  { name: "unuse", title: "Disconnect this session from its identity", category: "Identities" },
  { name: "identity", title: "View public profile metadata", category: "Identities" },
  { name: "name", argument: "<display name>", title: "Set public display name", category: "Identities" },
  { name: "relays", argument: "<relay-url...>", title: "Change identity relays", category: "Identities" },
  { name: "key-package", title: "Ensure an invitation key package is published", category: "Identities" },
  { name: "binding", title: "Show session profile and attachments", category: "Session" },
  { name: "status", title: "Show identity and key package status", category: "Session" },
  { name: "groups", title: "List all group memberships", category: "Groups" },
  { name: "attach", argument: "<groupId>", title: "Attach a group to this session", category: "Groups" },
  { name: "detach", argument: "<groupId>", title: "Detach a group without leaving", category: "Groups" },
  { name: "invites", title: "List pending invitations", category: "Invitations" },
  { name: "preview", argument: "<inviteId>", title: "Preview an invitation", category: "Invitations" },
  { name: "accept", argument: "<inviteId>", title: "Accept an invitation and join the group", category: "Invitations" },
  { name: "help", title: "Show command help", category: "Help" },
] as const;

export const help = [
  "Marmot session commands:",
  ...commands.map((cmd) => `/marmot ${cmd.name}${"argument" in cmd ? ` ${cmd.argument}` : ""} — ${cmd.title}`),
  "Use full MLS group IDs, not names or relay routing IDs.",
].join("\n");
