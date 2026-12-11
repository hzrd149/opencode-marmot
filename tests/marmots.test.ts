import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Marmots } from "../src/marmots";

let directory: string;
let executable: string;
const inviteId = "a1".repeat(32);
const ref = "ab".repeat(32);
const messageText = "--help\n$(false) ' \" 🪷\n";

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "marmots-test-"));
  executable = join(directory, "fake marmots");
  await writeFile(executable, `#!/usr/bin/env bun
const [flag, profile, json, family, verb, ...args] = process.argv.slice(2);
if (flag !== "--profile" || json !== "--json") throw Error("missing globals");
if (family === "daemon" && verb === "status") {
  console.log(JSON.stringify({running:profile === "running",directory:${JSON.stringify(directory)} + "/" + profile})); process.exit(0);
}
if (["running","stopped"].includes(profile) && family === "signer" && verb === "status") {
  console.log(JSON.stringify({pubkey:"11".repeat(32)})); process.exit(0);
}
if (profile === "hang") await Bun.sleep(10000);
if (profile === "malformed") {console.log("not json"); process.exit(0);}
if (profile === "incomplete") {console.log("{}"); process.exit(0);}
if (profile === "disconnected") {
  console.error(JSON.stringify({error:{code:"ECONNRESET",message:"connection reset"}})); process.exit(1);
}
if (profile === "error") {
  console.error(JSON.stringify({warning:{code:"DAEMON_STALE"}}));
  console.error(JSON.stringify({error:{code:"NO_SIGNER",message:"No signer configured"}}));
  process.exit(1);
}
if (profile !== "agent-one") throw Error("wrong profile");
const group = {groupId:"aabb", status:"active"};
const id = ${JSON.stringify(inviteId)};
let result;
switch ([family, verb].join(" ")) {
  case "signer status": result = {pubkey:"11".repeat(32)}; break;
  case "config get": result = {relays:["wss://relay.example"]}; break;
  case "key-package list": result = [{ref:${JSON.stringify(ref)},used:false,nonCurrent:false,eventId:null}]; break;
  case "invite list": result = [{inviteId:id}]; break;
  case "invite preview":
    if (args.join() !== id) throw Error("bad invite id");
    result = {inviteId:id,relays:[],group:null}; break;
  case "invite accept":
    if (args.join() !== id) throw Error("bad invite id");
    result = {...group,name:"Dev",keyPackage:{consumed:"ff",replacement:null}}; break;
  case "group list": result = [group,{groupId:"cc",status:"disbanded"}]; break;
  case "group info":
    if (args.join() !== group.groupId) throw Error("unexpected info request");
    result = {...group,name:"Dev"}; break;
  case "message list":
    if (args.join() !== "aabb,--limit,10") throw Error("wrong message list arguments");
    result = [{groupId:"aabb",messageId:"01",author:"ff",content:"hi",createdAt:1,createdAtMs:1000,attachments:[]}]; break;
  case "message send":
    if (args.join() !== "aabb,--stdin") throw Error("text must only arrive on stdin");
    if (await Bun.stdin.text() !== ${JSON.stringify(messageText)}) throw Error("stdin content changed");
    result = {groupId:"aabb",messageId:"aa".repeat(32),relays:["wss://relay.example"],failedRelays:{}}; break;
  default: throw Error("unexpected command");
}
console.log(JSON.stringify(result));`, { mode: 0o700 });
});
afterAll(async () => { await rm(directory, { recursive: true }); });

test("profile verification checks a stopped signer before invoking an autostarting command", async () => {
  await expect(new Marmots("missing", executable).verifyProfile()).rejects.toThrow("has no configured signer");
  await Bun.write(join(directory, "stopped/signer.json"), "contents not needed for the existence check");
  expect((await new Marmots("stopped", executable).verifyProfile()).pubkey).toBe("11".repeat(32));
  expect((await new Marmots("running", executable).verifyProfile()).pubkey).toBe("11".repeat(32));
});

test("status includes signer, configured relays and key package state", async () => {
  const status = await new Marmots("agent-one", executable).status();
  expect(status).toEqual({
    profile: "agent-one", pubkey: "11".repeat(32), relays: ["wss://relay.example"],
    keyPackages: [{ ref, used: false, nonCurrent: false, eventId: null }],
  });
});

test("invite listing, preview and acceptance retain the CLI's distinct shapes", async () => {
  const cli = new Marmots("agent-one", executable);
  expect(await cli.invites()).toEqual([{ inviteId }]);
  expect(await cli.preview(inviteId.toUpperCase())).toEqual({ inviteId, relays: [], group: null });
  expect((await cli.accept(inviteId)).keyPackage).toEqual({ consumed: "ff", replacement: null });
});

test("group lists include status and load names only on request", async () => {
  const cli = new Marmots("agent-one", executable);
  const inactive = { groupId: "cc", status: "disbanded", name: null } as const;
  expect(await cli.groups()).toEqual([{ groupId: "aabb", status: "active", name: null }, inactive]);
  expect(await cli.groups(true)).toEqual([{ groupId: "aabb", status: "active", name: "Dev" }, inactive]);
  expect(await cli.groups(["AABB"])).toEqual(await cli.groups(true));
  expect(await cli.groups(["cc"])).toEqual(await cli.groups());
});

test("message list passes a limit and send preserves exact stdin", async () => {
  const cli = new Marmots("agent-one", executable);
  expect((await cli.read("AABB", 10))[0].content).toBe("hi");
  expect((await cli.send("AABB", messageText)).messageId).toBe("aa".repeat(32));
});

test("invalid arguments fail before starting a process", async () => {
  expect(() => new Marmots("../another")).toThrow("profile");
  const cli = new Marmots("agent-one", "/does/not/exist");
  await expect(cli.read("aa", 1.5)).rejects.toThrow("limit");
  await expect(cli.preview("--help")).rejects.toThrow("Invite ID");
  await expect(cli.send("--help", "msg")).rejects.toThrow("Group ID");
  await expect(cli.send("aa", "\n")).rejects.toThrow("empty");
});

test("CLI diagnostics and malformed JSON identify the failed operation", async () => {
  await expect(new Marmots("error", executable).invites()).rejects.toThrow("marmots invite list: NO_SIGNER: No signer configured");
  await expect(new Marmots("malformed", executable).groups()).rejects.toThrow("marmots group list: invalid JSON");
});

test("cancellation interrupts a running CLI and prevents subsequent calls", async () => {
  const controller = new AbortController();
  const cli = new Marmots("hang", executable, controller.signal);
  const pending = cli.invites();
  const timer = setTimeout(() => controller.abort(new Error("plugin unloaded")), 100);
  try {
    await expect(pending).rejects.toThrow("plugin unloaded");
    await expect(cli.groups()).rejects.toThrow("plugin unloaded");
  } finally {
    clearTimeout(timer);
  }
});

test("an unconfirmed send reports unknown delivery; pre-dispatch and explicit rejections do not", async () => {
  for (const profile of ["disconnected", "malformed", "incomplete"]) {
    await expect(new Marmots(profile, executable).send("aa", "hi")).rejects.toThrow("delivery unknown. Check the group before retrying");
  }
  await expect(new Marmots("error", executable).send("aa", "hi")).rejects.toThrow(/^marmots message send: NO_SIGNER/);
  await expect(new Marmots("agent-one", join(directory, "missing")).send("aa", "hi")).rejects.toThrow(/ENOENT/);
  const controller = new AbortController();
  const cli = new Marmots("hang", executable, controller.signal);
  const pending = cli.send("aa", "hi");
  const timer = setTimeout(() => controller.abort(new Error("cancelled")), 100);
  try {
    await expect(pending).rejects.toThrow("delivery unknown");
    await expect(cli.send("aa", "hi")).rejects.toThrow(/^cancelled$/);
  } finally {
    clearTimeout(timer);
  }
});
