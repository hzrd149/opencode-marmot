import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { Bindings } from "../src/bindings.ts";
import { addGroupTools, GroupClient } from "../src/group-tools.ts";
import { shareIdentity } from "../src/share.ts";

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
type Tool = Parameters<Editor["add"]>[0];
const signer = "11".repeat(32);
const member = "22".repeat(32);
const groupId = "00aa";

async function setup() {
  const calls: string[][] = [];
  const membership = { groupId, status: "active", adminPubkeys: [signer] };
  const profile = { signer };
  class Client extends GroupClient {
    protected override async run<T>(args: string[]) {
      calls.push(args);
      switch (args.slice(0, 2).join(" ")) {
        case "group create": return membership as T;
        case "group list": return [membership] as T;
        case "group history": return [{ epoch: "4" }, { epoch: "5", committer: member, changes: [] }] as T;
        case "group leave": return { groupId, relays: ["wss://relay.invalid"] } as T;
        case "group disband": return { kind: "pending" } as T;
        case "group disband-status": return { status: membership.status } as T;
        default: return { groupId } as T;
      }
    }
  }
  const client = new Client("test");
  const stored = new Map();
  const bindings = new Bindings({
    get: async key => stored.get(key),
    set: async (key, value) => { stored.set(key, value); },
  }, false);
  await bindings.setProfile("ses_first", "test", signer);
  await bindings.setProfile("ses_second", "test", signer);
  const tools = new Map<string, Tool>();
  const reconciled: string[] = [];
  addGroupTools({ add: (tool: Tool) => tools.set(tool.name, tool) } as unknown as Editor, {
    bindings, mediaServers: ["https://blossom.invalid/"], shutdown: new AbortController().signal,
    reconcile: async id => { reconciled.push(id); },
    run: (_, work) => work(),
    connected: async (session, _, id) => {
      if (id && !(await bindings.get(session)).groups.includes(id)) throw new Error("not attached");
      if (id && (await bindings.get(session)).pubkey !== profile.signer) throw new Error("signer changed");
      return { client, profile: "test", pubkey: signer };
    },
  });
  async function tool(name: string, input: Record<string, unknown>, sessionID = "ses_first") {
    const context = { signal: new AbortController().signal, sessionID } as Parameters<Tool["execute"]>[1];
    const output = await tools.get("marmot_group_" + name)!.execute(input, context);
    return JSON.parse(output.content as string);
  }
  return { tool, calls, bindings, membership, reconciled, profile };
}

test("create attaches only to the creator; invite preserves the recipient's relay hints", async () => {
  const { tool, calls, bindings, reconciled } = await setup();
  const name = "--profile";
  expect(await tool("create", { name })).toMatchObject({ groupId });
  expect(calls[0]).toEqual(["group", "create", "--blossom", "https://blossom.invalid/", "--", name]);
  expect((await bindings.get("ses_second")).groups).toEqual([]);
  expect(reconciled).toEqual(["ses_first"]);
  const pubkey = "nostr:" + shareIdentity(member, ["wss://invitee.invalid"]).nprofile;
  await expect(tool("invite", { groupId, pubkey }, "ses_second")).rejects.toThrow("not attached");
  await tool("invite", { groupId: groupId.toUpperCase(), pubkey });
  expect(calls.at(-1)).toEqual(["invite", "send", groupId, pubkey]);
});

test("media overrides replace defaults, including explicitly disabling media", async () => {
  const { tool, calls } = await setup();
  await tool("create", { name: "room", mediaServers: [] });
  expect(calls.at(-1)).toEqual(["group", "create", "--", "room"]);
  await tool("create", { name: "room", mediaServers: ["https://other.invalid", "https://second.invalid"] });
  expect(calls.at(-1)).toEqual(["group", "create", "--blossom", "https://other.invalid/", "--blossom", "https://second.invalid/", "--", "room"]);
  await expect(tool("create", { name: "room", mediaServers: ["https://user:pw@host"] })).rejects.toThrow();
  expect(calls).toHaveLength(2);
});

test("a create acknowledgement cannot attach under a replacement signer with the same profile name", async () => {
  const { tool, bindings } = await setup();
  // The daemon call already captured the original signer; storage has since changed.
  await bindings.setProfile("ses_first", "test", member);
  await expect(tool("create", { name: "room" })).rejects.toThrow(`Group ${groupId} was created`);
  expect((await bindings.get("ses_first")).groups).toEqual([]);
});

test("member tools and leave require active attachment; leave clears the creator's attachment", async () => {
  const { tool, calls, membership, bindings, reconciled } = await setup();
  await tool("create", { name: "room" });
  for (const action of ["remove", "promote", "demote"]) {
    await tool(action, { groupId, pubkey: member });
    expect(calls.at(-1)).toEqual(["group", action, groupId, member]);
  }
  membership.status = "removed";
  await expect(tool("remove", { groupId, pubkey: member })).rejects.toThrow(/active member/);
  expect(calls.at(-1)).toEqual(["group", "list"]);
  membership.status = "active";
  await tool("leave", { groupId });
  expect(calls.at(-1)).toEqual(["group", "leave", groupId]);
  expect((await bindings.get("ses_first")).groups).toEqual([]);
  expect(reconciled).toEqual(["ses_first", "ses_first"]);
});

test("disband requires confirmation, preserves pending state and allows final status inspection", async () => {
  const { tool, calls, membership } = await setup();
  await tool("create", { name: "room" });
  await tool("enable_disbanding", { groupId });
  expect(calls.at(-1)).toEqual(["group", "enable-disbanding", groupId]);
  await expect(tool("disband", { groupId, confirm: false })).rejects.toThrow(/confirm/);
  expect(await tool("disband", { groupId, confirm: true })).toEqual({ kind: "pending" });
  expect(calls.at(-1)).toEqual(["group", "disband", groupId, "--confirm"]);
  membership.status = "disbanded";
  expect(await tool("disband_status", { groupId })).toEqual({ status: "disbanded" });
  await expect(tool("invite", { groupId, pubkey: member })).rejects.toThrow(/active member/);
});

test("metadata updates preserve omitted fields and bind flag-like values literally", async () => {
  const { tool, calls } = await setup();
  await tool("create", { name: "room" });
  await tool("update", { groupId, name: "--profile", description: "--help", avatarUrl: "https://example.org/icon?q=x", retention: "12h" });
  expect(calls.at(-1)).toEqual(["group", "update", groupId, "--name=--profile", "--description=--help",
    "--avatar-url=https://example.org/icon?q=x", "--retention=12h"]);
  await tool("update", { groupId, description: "", avatarUrl: "", retention: "0" });
  expect(calls.at(-1)).toEqual(["group", "update", groupId, "--description=", "--avatar-url=", "--retention=0"]);
});

test("new operations check attachment, pinned signer and active membership before dispatch", async () => {
  const { tool, calls, membership, profile } = await setup();
  await tool("create", { name: "room" });
  const actions = [
    ["history", {}], ["self_update", {}], ["update", { description: "ok" }],
    ["set_relays", { relays: ["relay.invalid"] }], ["set_endpoints", { mediaServers: ["https://example.org"] }],
  ] as const;
  for (const [action, fields] of actions) {
    const input = { groupId, ...fields };
    const count = calls.length;
    await expect(tool(action, input, "ses_second")).rejects.toThrow("not attached");
    profile.signer = member;
    await expect(tool(action, input)).rejects.toThrow("signer changed");
    profile.signer = signer;
    membership.status = "removed";
    await expect(tool(action, input)).rejects.toThrow("active member");
    expect(calls.slice(count)).toEqual([["group", "list"]]);
    membership.status = "active";
  }
});

test("relay and Blossom replacements, retained epochs and MLS leaf rotation map to their CLI commands", async () => {
  const { tool, calls } = await setup();
  await tool("create", { name: "room" });
  await tool("set_relays", { groupId, relays: ["first.invalid", "ws://second.invalid", "wss://first.invalid"] });
  expect(calls.at(-1)).toEqual(["group", "set-relays", groupId, "wss://first.invalid", "ws://second.invalid"]);
  await tool("set_endpoints", { groupId, mediaServers: ["https://first.invalid", "http://127.0.0.1:8000"] });
  expect(calls.at(-1)).toEqual(["media", "set-endpoints", groupId, "https://first.invalid/", "http://127.0.0.1:8000/"]);
  expect(await tool("history", { groupId })).toEqual([{ epoch: "4" }, { epoch: "5", committer: member, changes: [] }]);
  expect(calls.at(-1)).toEqual(["group", "history", groupId]);
  await tool("self_update", { groupId });
  expect(calls.at(-1)).toEqual(["group", "self-update", groupId]);
});

test("invalid metadata, endpoint lists and group operands fail before calling the CLI", async () => {
  const { tool, calls } = await setup();
  for (const fields of [{}, { name: "  " }, { name: "é".repeat(129) }, { description: 0 }, { description: "\0" },
    { avatarUrl: "--profile" }, { avatarUrl: null }, { avatarUrl: "https://host/#" }, { avatarUrl: "https://user@host/" },
    { retention: "--help" }, { retention: -1 }, { retention: "18446744073709551616" }, { retention: "999999999999999d" }])
    await expect(tool("update", { groupId, ...fields })).rejects.toThrow();
  for (const relays of [[], null, "--profile", ["--directory"], ["wss://user@host"], ["ftp://host"]])
    await expect(tool("set_relays", { groupId, relays })).rejects.toThrow();
  for (const mediaServers of [[], null, ["--profile"], ["http://public.invalid"], ["https://user@host"]])
    await expect(tool("set_endpoints", { groupId, mediaServers })).rejects.toThrow();
  await expect(tool("self_update", { groupId: "--profile" })).rejects.toThrow();
  expect(calls).toEqual([]);
});
