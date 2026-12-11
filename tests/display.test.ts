import { expect, test } from "bun:test";
import { operatorDialog } from "../src/display.ts";

const id = "abcdef01".repeat(8);
const relay = "wss://relay.example";
const render = (action: string, data: unknown) => operatorDialog(action, JSON.stringify(data)).message;

test("membership and invitation lists show compact, distinguishable entries", () => {
  const groups = render("groups", [
    { name: "Workshop", status: "active", groupId: id, epoch: 42 },
    { name: null, status: "removed", groupId: "bead" },
  ]);
  expect(groups).toContain("Workshop · active · abcdef01ab…cdef01");
  expect(groups).toContain("Unnamed group · removed · bead");
  expect(groups).not.toContain("epoch");
  expect(groups).not.toContain(id);
  const invites = render("invites", [{ inviteId: id, inviter: "alice", createdAt: 1704067200 }]);
  expect(invites).toContain("Invitation abcdef01ab…cdef01 · from alice · 2024-01-01");
});

test("invitation detail and join receipt retain the actionable IDs", () => {
  const group = { name: "Workshop", description: "Discuss builds", adminPubkeys: ["alice"], relays: [relay] };
  const preview = render("preview", { inviteId: id, groupId: "bead", group, relays: [] });
  for (const detail of [id, "Group ID: bead", "Workshop", "Discuss builds", "alice", relay]) expect(preview).toContain(detail);
  const partial = render("preview", { inviteId: id, group: null, relays: [relay] });
  for (const detail of ["Details unavailable", "Group ID: Unavailable", relay]) expect(partial).toContain(detail);
  const receipt = render("accept", { ...group, groupId: id, members: ["alice"], status: "active", keyPackage: { consumed: "internal" } });
  for (const detail of [id, "Workshop", "Members: 1", "Membership: active", "does not attach"]) expect(receipt).toContain(detail);
  expect(receipt).not.toContain("internal");
});

test("identity detail dialogs display nested public metadata and profile results", () => {
  const identity = { profile: { name: "alice", display_name: "Alice B", about: "Builder" }, pubkey: id, eventId: "event" };
  for (const action of ["identity", "name"]) {
    const details = render(action, identity);
    for (const detail of ["Display name: Alice B", "Name: alice", "About: Builder", "Profile event: event", id]) expect(details).toContain(detail);
  }
  expect(render("name", { ...identity, profile: { name: "Alice" } })).toContain("Display name: Alice");
  expect(render("identity", { ...identity, profile: null })).toContain("No published profile metadata");
  expect(render("profiles", ["alice", "bob"])).toContain("Local profiles (2)\n• alice\n• bob");
  expect(render("relays", { relays: [relay] })).toContain(`Relays (1)\n• ${relay}`);
  expect(render("key-package", { ref: id, relays: [relay] })).toContain(`Reference: ${id}\nRelays (1)\n• ${relay}`);
});

test("session details preserve exact attachments and distinguish unavailable from empty", () => {
  const identity = { pubkey: id, relays: [relay], keyPackages: [{ identifier: "device", used: true, nonCurrent: true }] };
  const status = render("status", { profile: "reviewer", identity, attached: [id] });
  for (const detail of ["Profile: reviewer", relay, "device · used · non-current", `Attached groups (1)\n• ${id}`]) expect(status).toContain(detail);
  expect(render("binding", { profile: "alice", groups: [id] })).toContain(`Attached groups (1)\n• ${id}`);
  expect(render("binding", { profile: null, groups: [] })).toBe("Profile: None selected\nNo groups attached to this session.");
  expect(render("groups", [])).toBe("No group memberships.");
  expect(render("invites", [])).toBe("No pending invitations.");
  expect(render("profiles", [])).toContain("Choose Create");
  expect(render("status", { identity: { relays: [], keyPackages: [] } })).toContain("No key packages listed.");
  expect(render("status", {})).toContain("Key packages: Unavailable");
  expect(render("groups", { error: "private" })).toBe("Groups: Unavailable");
  expect(operatorDialog("status", "{broken").message).toBe("Result details unavailable.");
});
