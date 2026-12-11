type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

function text(value: unknown, fallback = "Unavailable"): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function shortId(value: unknown) {
  const id = text(value);
  return id.length > 20 ? `${id.slice(0, 10)}…${id.slice(-6)}` : id;
}

function list(label: string, items: unknown, empty: string, row: (item: unknown) => string = text) {
  if (!Array.isArray(items)) return `${label}: Unavailable`;
  if (!items.length) return empty;
  return [`${label} (${items.length})`, ...items.map(item => `• ${row(item)}`)].join("\n");
}

function relays(items: unknown) {
  return list("Relays", items, "No relays listed.");
}

function attached(items: unknown) {
  return list("Attached groups", items, "No groups attached to this session.");
}

function invitation(item: unknown) {
  const invite = fields(item);
  const date = typeof invite.createdAt === "number" ? new Date(invite.createdAt * 1000) : null;
  const created = date && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : undefined;
  return [`Invitation ${shortId(invite.inviteId)}`, invite.inviter ? `from ${shortId(invite.inviter)}` : "sender unavailable", created]
    .filter(Boolean).join(" · ");
}

function keyPackage(item: unknown) {
  const key = fields(item);
  const state = key.used === true ? "used" : key.used === false ? "unused" : "usage unavailable";
  return [text(key.identifier, shortId(key.ref)), state, key.nonCurrent === true && "non-current"].filter(Boolean).join(" · ");
}

function profileDetails(data: Fields) {
  const profile = fields(data.profile);
  return [
    `Display name: ${text(profile.display_name, text(profile.name, "Not set"))}`,
    profile.name && profile.name !== profile.display_name && profile.display_name && `Name: ${text(profile.name)}`,
    `Public key: ${text(data.pubkey)}`,
    profile.about && `About: ${text(profile.about)}`,
    profile.picture && `Picture: ${text(profile.picture)}`,
    data.eventId && `Profile event: ${text(data.eventId)}`,
    data.profile === null && "No published profile metadata available.",
  ].filter(Boolean).join("\n");
}

/** Only the terminal presentation uses this projection of the operator's wire format. */
export function operatorDialog(action: string, result: string): { title: string; message: string } {
  if (action === "help") return { title: "Marmot commands", message: result };
  let value: unknown;
  try {
    value = JSON.parse(result);
  } catch {
    return { title: "Marmot result", message: "Result details unavailable." };
  }
  const data = fields(value);
  switch (action) {
    case "profiles":
      return { title: "Marmot profiles", message: list("Local profiles", value, "No existing profiles. Choose Create to get started.") };
    case "groups":
      return { title: "Group memberships", message: list("Groups", value, "No group memberships.", item => {
        const group = fields(item);
        return `${text(group.name, "Unnamed group")} · ${text(group.status)} · ${shortId(group.groupId)}`;
      }) };
    case "invites":
      return { title: "Pending invitations", message: list("Invitations", value, "No pending invitations.", invitation) };
    case "preview": {
      const group = fields(data.group);
      return { title: "Invitation preview", message: [
        `Group: ${text(group.name, data.group ? "Unnamed group" : "Details unavailable")}`,
        group.description && text(group.description),
        `Invitation ID: ${text(data.inviteId)}`,
        `Group ID: ${text(data.groupId)}`,
        list("Admins", group.adminPubkeys, "No admins listed."),
        relays(group.relays ?? data.relays),
      ].filter(Boolean).join("\n") };
    }
    case "accept":
      return { title: "Invitation accepted", message: [
        `Group: ${text(data.name, "Unnamed group")}`,
        data.description && text(data.description),
        `Group ID: ${text(data.groupId)}`,
        `Membership: ${text(data.status)}`,
        Array.isArray(data.members) && `Members: ${data.members.length}`,
        relays(data.relays),
        "Accepting an invitation does not attach the group to this session.",
      ].filter(Boolean).join("\n") };
    case "binding":
      return { title: "Session attachments", message: [
        `Profile: ${data.profile === null ? "None selected" : text(data.profile)}`,
        data.profile && `Public key: ${text(data.pubkey, "Unverified")}`,
        data.profile && `Wake on @mentions: ${data.mentions === false ? "Off" : "On"}`,
        attached(data.groups),
      ].filter(Boolean).join("\n") };
    case "status": {
      const identity = fields(data.identity);
      return { title: "Identity status", message: [
        `Profile: ${text(data.profile)}`,
        `Public key: ${text(identity.pubkey)}`,
        relays(identity.relays),
        list("Key packages", identity.keyPackages, "No key packages listed.", keyPackage),
        attached(data.attached),
      ].join("\n") };
    }
    case "identity":
    case "name":
      return { title: action === "name" ? "Display name updated" : "Public profile", message: profileDetails(data) };
    case "relays":
      return { title: "Relay configuration", message: relays(data.relays) };
    case "key-package":
      return { title: "Invitation key package", message: `Reference: ${text(data.ref)}\n${relays(data.relays)}` };
    default:
      return { title: "Marmot result", message: "Result details unavailable." };
  }
}
