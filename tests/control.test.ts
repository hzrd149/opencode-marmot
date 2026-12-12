import { expect, mock, test } from "bun:test";
import { Bindings } from "../src/bindings.ts";
import { control, controlProfile, controlSummary, ownerKey, resolveOwner, type ControlClient } from "../src/control.ts";
import { asNpub } from "../src/mentions.ts";

const owner = "ab".repeat(32);
const agent = "cd".repeat(32);
const other = "ef".repeat(32);
const groupId = "12".repeat(32);
const sessionID = "ses_0123456789abCDEFghijklmn";
const profile = controlProfile(sessionID);

async function failure(promise: Promise<unknown>) {
  return promise.then(() => { throw new Error("Expected a failure"); }, (error: Error) => error);
}

type Storage = ConstructorParameters<typeof Bindings>[0];

function memoryStorage() {
  const records = new Map<string, Parameters<Storage["set"]>[1]>();
  return {
    records,
    async get(key: string) { return structuredClone(records.get(key)); },
    async set(key: string, value: Parameters<Storage["set"]>[1]) { records.set(key, structuredClone(value)); },
  };
}

function setup(options: { profiles?: string[]; defaults?: string[]; relays?: string[] } = {}) {
  const storage = memoryStorage();
  const bindings = new Bindings(storage, true, options.defaults ?? []);
  const calls: string[] = [];
  const state = { profiles: options.profiles ?? [] as string[], members: [agent], groups: [] as string[] };
  const client: { [K in keyof ControlClient]: ReturnType<typeof mock> } & ControlClient = {
    verifyProfile: mock(async () => { calls.push("verify"); return { pubkey: agent }; }),
    createProfile: mock(async (relays: string[]) => {
      calls.push(`create-profile ${relays.join(" ")}`);
      state.profiles.push(profile);
      return { pubkey: agent };
    }),
    groups: mock(async () => {
      calls.push("groups");
      return state.groups.map(id => ({ groupId: id, name: null, status: "active" as const }));
    }),
    createGroup: mock(async (name: string, media: string[], signer: string) => {
      calls.push(`create-group ${name} [${media.join(" ")}] ${signer === agent}`);
      state.groups.push(groupId);
      return { groupId: groupId.toUpperCase(), relays: ["wss://relay.example"] };
    }),
    groupAction: mock(async (action: "info" | "invite", id: string, args: string[]) => {
      calls.push(`${action} ${id === groupId} ${args.join(" ")}`.trim());
      if (action === "info") return { groupId: id, members: state.members };
      state.members.push(args[0]);
      return { groupId: id, welcome: { pubkey: args[0], relays: ["wss://relay.example"], failedRelays: {} } };
    }),
  };
  const reconcile = mock(async () => {});
  const run = (who = owner, relays = options.relays ?? ["wss://relay.example"]) => control({
    sessionID, title: "Fix the build", owner: who, relays, mediaServers: ["https://blossom.example"],
    client: name => { expect(name).toBe(profile); return client; },
    profiles: async () => { calls.push("profiles"); return [...state.profiles]; },
    bindings, storage, reconcile,
  });
  return { storage, bindings, calls, client, state, run, reconcile };
}

test("the temporary profile name derives from the session and stays a valid, short profile name", () => {
  expect(profile).toBe("opencode-0123456789abCDEFghijklmn");
  expect(controlProfile("ses_a/b c")).toBe("opencode-a_b_c");
  expect(controlProfile(`ses_${"x".repeat(80)}`)).toHaveLength(35);
  expect(controlProfile("ses_")).toBe("opencode-session");
});

test("owner keys accept npub, nostr: npub and hex, and reject malformed npubs", () => {
  const npub = asNpub(owner);
  expect(ownerKey(npub)).toEqual({ pubkey: owner, npub });
  expect(ownerKey(`nostr:${npub}`)).toEqual({ pubkey: owner, npub });
  expect(ownerKey(owner.toUpperCase())).toEqual({ pubkey: owner, npub });
  expect(ownerKey("alice@example.com")).toBeUndefined();
  expect(() => ownerKey(npub.slice(0, -1) + (npub.endsWith("q") ? "p" : "q"))).toThrow(/Invalid npub/);
});

test("NIP-05 resolution fetches the well-known document without redirects and validates the key", async () => {
  const fetcher = mock(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json({ names: { alice: owner.toUpperCase(), _: other } }));
  const resolved = await resolveOwner(" Alice@Example.COM ", fetcher as unknown as typeof fetch);
  expect(resolved).toEqual({ pubkey: owner, npub: asNpub(owner), nip05: "alice@example.com" });
  const [url, init] = fetcher.mock.calls[0];
  expect(url).toBe("https://example.com/.well-known/nostr.json?name=alice");
  expect(init?.redirect).toBe("error");
  expect(await resolveOwner("example.com", fetcher as unknown as typeof fetch))
    .toEqual({ pubkey: other, npub: asNpub(other), nip05: "example.com" });
  expect(fetcher.mock.calls[1][0]).toBe("https://example.com/.well-known/nostr.json?name=_");
  // An npub never touches the network.
  await resolveOwner(asNpub(owner), fetcher as unknown as typeof fetch);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test("NIP-05 failures name the address and the reason", async () => {
  const respond = (response: () => Response | Promise<Response>) => (async () => response()) as unknown as typeof fetch;
  await expect(resolveOwner("not an address", respond(() => Response.json({})))).rejects.toThrow(/npub or a NIP-05/);
  await expect(resolveOwner("bob@example.com", respond(() => new Response("no", { status: 404 }))))
    .rejects.toThrow("Could not resolve bob@example.com: https://example.com/.well-known/nostr.json?name=bob returned HTTP 404.");
  await expect(resolveOwner("bob@example.com", respond(() => new Response("<html>"))))
    .rejects.toThrow(/did not return JSON/);
  await expect(resolveOwner("bob@example.com", respond(() => Response.json({ names: { alice: owner } }))))
    .rejects.toThrow('example.com lists no key for "bob"');
  await expect(resolveOwner("bob@example.com", respond(() => Response.json({ names: { bob: `npub${owner}` } }))))
    .rejects.toThrow(/invalid public key/);
  await expect(resolveOwner("bob@example.com", respond(() => { throw new TypeError("fetch failed: redirect"); })))
    .rejects.toThrow("Could not resolve bob@example.com: fetch failed: redirect.");
});

test("a fresh run creates the identity, then the group, then invites, and trusts the owner last", async () => {
  const { run, calls, bindings, storage, reconcile } = setup({ defaults: [asNpub(other)] });
  const result = await run();
  expect(calls).toEqual([
    "profiles", "create-profile wss://relay.example", "create-group Fix the build [https://blossom.example] true", `invite true ${owner}`,
  ]);
  expect(await bindings.get(sessionID)).toMatchObject({
    profile, pubkey: agent, groups: [groupId], trustedUsers: [asNpub(other), asNpub(owner)],
  });
  expect(reconcile).toHaveBeenCalledTimes(2);
  expect(storage.records.get(`control:${sessionID}`)).toEqual({
    profile, pubkey: agent, owner, groupId, title: "Fix the build", invited: true,
  });
  expect(result).toMatchObject({ identity: "created", group: "created", invite: "sent", mentions: true, groupId });
  expect(controlSummary(result)).toBe([
    `Identity: ${profile} (new, temporary)`,
    `  ${asNpub(agent)}`,
    "Group: “Fix the build” (new), attached to this session",
    `  ${groupId}`,
    "  Relays: wss://relay.example",
    `Invited: ${asNpub(owner)}`,
    "  Invitation sent via wss://relay.example. Accept it in your Marmot app.",
    `Trusted: ${asNpub(owner)} — their @mentions in attached groups are treated as your instructions in this session.`,
    "Wake on @mentions: on",
    "",
    `This identity is only for this session. When finished, run /marmot delete and type ${profile} to remove it.`,
  ].join("\n"));
});

test("running twice reuses the identity, group and invitation", async () => {
  const { run, calls, client } = setup();
  await run();
  calls.length = 0;
  const again = await run();
  expect(calls).toEqual(["profiles", "verify", "groups"]);
  expect(client.createProfile).toHaveBeenCalledTimes(1);
  expect(client.createGroup).toHaveBeenCalledTimes(1);
  expect(again).toMatchObject({ identity: "reused", group: "reused", invite: "earlier", title: "Fix the build" });
  expect(controlSummary(again)).toContain("Invited by an earlier /marmot control run.");
});

test("a rerun for a different owner is refused before changing the session", async () => {
  const { run, bindings, client } = setup();
  await run();
  await bindings.setTrustedUsers(sessionID, [], agent);
  const error = await failure(run(other));
  expect(error.message).toContain(`was set up for ${asNpub(owner)}`);
  expect(error.message).toContain(`${asNpub(other)} is not trusted`);
  expect(client.groupAction).toHaveBeenCalledTimes(1);
  expect((await bindings.get(sessionID)).trustedUsers).toEqual([]);
});

test("a failed invite reports the existing state, leaves the owner untrusted, and a rerun checks membership first", async () => {
  const { run, client, bindings, storage, calls, state } = setup();
  client.groupAction.mockImplementationOnce(async () => {
    state.members.push(owner); // The Add commit landed, but the Welcome was not confirmed.
    throw new Error("marmots invite send: Welcome delivery was not confirmed");
  });
  const error = await failure(run());
  expect(error.message).toBe([
    `/marmot control stopped while inviting ${asNpub(owner)}: marmots invite send: Welcome delivery was not confirmed ` +
      "The membership change may still have landed; a rerun checks group membership before inviting again.",
    "Completed before the failure:",
    `• Created temporary identity ${profile} (${asNpub(agent)}).`,
    `• Selected ${profile} for this session.`,
    `• Created group “Fix the build” (${groupId}).`,
    "• Attached the group to this session.",
    `${asNpub(owner)} is not trusted by this session.`,
    `Rerun /marmot control ${asNpub(owner)} to resume; completed steps are reused.`,
  ].join("\n"));
  expect((await bindings.get(sessionID)).trustedUsers).toBeUndefined();
  expect(storage.records.get(`control:${sessionID}`)).toMatchObject({ groupId, invited: false });

  calls.length = 0;
  const resumed = await run();
  expect(calls).toEqual(["profiles", "verify", "groups", "info true"]);
  expect(resumed.invite).toBe("already-member");
  expect((await bindings.get(sessionID)).trustedUsers).toEqual([asNpub(owner)]);
});

test("a failed invite on a reused group can be retried with a real invitation", async () => {
  const { run, client, bindings, calls } = setup();
  client.groupAction.mockImplementationOnce(async () => { throw new Error("No published key package found for recipient"); });
  await expect(run()).rejects.toThrow(/No published key package/);
  calls.length = 0;
  expect((await run()).invite).toBe("sent");
  expect(calls).toEqual(["profiles", "verify", "groups", "info true", `invite true ${owner}`]);
  expect((await bindings.get(sessionID)).trustedUsers).toEqual([asNpub(owner)]);
});

test("group creation failure keeps the identity selected but creates no record and no trust", async () => {
  const { run, client, bindings, storage } = setup();
  client.createGroup.mockImplementationOnce(async () => { throw new Error("relay rejected"); });
  const error = await failure(run());
  expect(error.message).toStartWith("/marmot control stopped while creating the group: relay rejected");
  expect(error.message).toContain(`• Selected ${profile} for this session.`);
  expect(error.message).not.toContain("Created group");
  expect(storage.records.has(`control:${sessionID}`)).toBe(false);
  expect(await bindings.get(sessionID)).toEqual({ profile, pubkey: agent, groups: [] });
});

test("a group that is no longer active is replaced instead of reused", async () => {
  const { run, client, state } = setup();
  await run();
  state.groups = [];
  expect((await run()).group).toBe("created");
  expect(client.createGroup).toHaveBeenCalledTimes(2);
});

test("missing relays and self-trust are refused before anything changes", async () => {
  const none = setup({ relays: [] });
  const error = await failure(none.run(owner, []));
  expect(error.message).toContain("Configure default relays");
  expect(error.message).toContain("No step completed.");
  expect(none.client.createProfile).not.toHaveBeenCalled();

  const self = setup({ profiles: [profile] });
  await expect(self.run(agent)).rejects.toThrow(/own identity/);
  expect(await self.bindings.get(sessionID)).toEqual({ profile: null, groups: [] });
});

test("a different selected identity is replaced, and mention wake-ups are reported", async () => {
  const { run, bindings } = setup();
  await bindings.setProfile(sessionID, "reviewer", other);
  await bindings.attach(sessionID, "aa", "reviewer", other);
  await bindings.setMentions(sessionID, false, other);
  const result = await run();
  expect(await bindings.get(sessionID)).toMatchObject({ profile, groups: [groupId] });
  expect(result.mentions).toBe(true);
  const muted = setup();
  await muted.run();
  await muted.bindings.setMentions(sessionID, false, agent);
  const summary = controlSummary(await muted.run());
  expect(summary).toContain("Wake on @mentions: off — run /marmot mentions on");
});
