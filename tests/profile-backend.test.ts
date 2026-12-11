import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Marmots } from "../src/marmots";

const relays = ["ws://127.0.0.1:7777", "wss://relay.test"];
const pubkey = "aa".repeat(32);
const ref = "bb".repeat(32);
let scratch: string, executable: string, root: string;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "marmot-provision-"));
  root = join(scratch, "wrapper home", "profiles");
  executable = join(scratch, "wrapped cli");
  await writeFile(executable, `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [flag, profile, json, family, verb, ...args] = process.argv.slice(2);
if (flag !== "--profile" || json !== "--json") throw Error("wrong globals");
const directory = join(${JSON.stringify(root)}, profile);
const command = family + " " + verb;
appendFileSync(${JSON.stringify(join(scratch, "calls"))}, command + "\\n");
const config = join(directory, "config.json");
const signer = join(directory, "signer.json");
const pubkey = ${JSON.stringify(pubkey)};
const secretKey = "never expose this";
let result;
switch (command) {
  case "daemon status": result = {directory, running: false}; break;
  case "signer generate":
    if (readFileSync(config, "utf8") !== JSON.stringify({relays:${JSON.stringify(relays)}})) throw Error("incorrect initial relays");
    if (profile === "failed" && !existsSync(join(directory, "external.data"))) {
      writeFileSync(join(directory, "external.data"), "preserve");
      throw Error(secretKey);
    }
    writeFileSync(signer, secretKey, {flag:"wx"});
    result = {pubkey, created:!existsSync(${JSON.stringify(join(scratch, "foreign"))})}; break;
  case "signer status":
    if (!existsSync(signer)) throw Error("missing signer"); result = {pubkey}; break;
  case "key-package ensure":
    if (existsSync(${JSON.stringify(join(scratch, "offline"))})) throw Error(secretKey);
    result = {ref:${JSON.stringify(ref)}, relays:${JSON.stringify(relays)}}; break;
  case "profile set":
    if (args[0] !== "--name" || args[1] !== "Code Reviewer") throw Error("wrong name");
  case "profile get":
    result = {pubkey, eventId:null, profile:{name:"Code Reviewer",secretKey}}; break;
  case "config set-relays": result = {relays:args}; break;
  case "config get": result = JSON.parse(readFileSync(config, "utf8")); break;
  default: throw Error("unexpected command");
}
console.log(JSON.stringify({...result, secretKey}));`, { mode: 0o700 });
});
afterEach(async () => { await rm(scratch, { recursive: true }); });

test("discovery uses the CLI directory without reading keys or autostarting", async () => {
  const cli = new Marmots("default", executable);
  expect(await cli.profiles()).toEqual([]);
  for (const name of ["bob", "a", "not ready", ".hidden", "empty", "linked-key"]) {
    await mkdir(join(root, name), { recursive: true });
    if (name !== "empty" && name !== "linked-key") await writeFile(join(root, name, "signer.json"), "");
  }
  await symlink(join(root, "a"), join(root, "alias"));
  await symlink(join(root, "a/signer.json"), join(root, "linked-key/signer.json"));
  expect(await cli.profiles()).toEqual(["a", "bob"]);
  expect(await readFile(join(scratch, "calls"), "utf8")).toBe("daemon status\ndaemon status\n");
});

test("exclusive private creation seeds selected relays before signer autostart", async () => {
  const cli = new Marmots("worker", executable);
  const shorthand = ["http://127.0.0.1:7777", "relay.test"];
  const attempts = await Promise.allSettled([cli.createProfile(shorthand), cli.createProfile(shorthand)]);
  expect(attempts.filter(a => a.status === "fulfilled")).toEqual([{ status: "fulfilled", value: { pubkey } }]);
  expect(attempts.some(a => a.status === "rejected" && /already exists/.test(a.reason.message))).toBe(true);
  const directory = join(root, "worker");
  expect((await stat(directory)).mode & 0o777).toBe(0o700);
  expect((await stat(join(directory, "config.json"))).mode & 0o777).toBe(0o600);
  expect(await cli.verifyProfile()).toEqual({ pubkey });
  expect(await cli.profiles()).toEqual(["worker"]);
});

test("key-package failure leaves the public identity selectable and publication retryable", async () => {
  const cli = new Marmots("partial", executable);
  const offline = join(scratch, "offline");
  await writeFile(offline, "");
  await expect(cli.createProfile(relays)).rejects.toThrow(/\/marmot use partial.*\/marmot key-package/);
  expect(await cli.verifyProfile()).toEqual({ pubkey });
  await rm(offline);
  expect(await cli.ensureKeyPackage()).toEqual({ ref, relays });
  expect((await readFile(join(scratch, "calls"), "utf8")).split("signer generate")).toHaveLength(2);
});

test("signer failure allows an exclusive plugin retry and preserves external data", async () => {
  const cli = new Marmots("failed", executable);
  await expect(cli.createProfile(relays)).rejects.toThrow(/Retry \/marmot create failed ws:\/\//);
  expect(await cli.profiles()).toEqual([]);
  await expect(cli.createProfile(["ws://other"])).rejects.toThrow("original relay configuration");
  const attempts = await Promise.allSettled([cli.createProfile(relays), cli.createProfile(relays)]);
  expect(attempts.filter(a => a.status === "fulfilled")).toEqual([{ status: "fulfilled", value: { pubkey } }]);
  expect(await readFile(join(root, "failed/external.data"), "utf8")).toBe("preserve");
  expect(await cli.profiles()).toEqual(["failed"]);
});

test("a preexisting directory or concurrently generated signer is never adopted or published", async () => {
  const preexisting = new Marmots("old", executable);
  await mkdir(join(root, "old"), { recursive: true });
  await expect(preexisting.createProfile(relays)).rejects.toThrow("already exists");
  const retry = new Marmots("failed", executable);
  await expect(retry.createProfile(relays)).rejects.toThrow("Retry /marmot create failed");
  await writeFile(join(scratch, "foreign"), "");
  for (const cli of [retry, new Marmots("fresh", executable)]) {
    await expect(cli.createProfile(relays)).rejects.toThrow(`/marmot use ${cli.profile}`);
    expect(await cli.verifyProfile()).toEqual({ pubkey });
  }
  expect(await readFile(join(scratch, "calls"), "utf8")).not.toContain("key-package ensure");
});

test("key-package does not publish query strings from an existing CLI configuration", async () => {
  const cli = new Marmots("old", executable);
  await mkdir(join(root, "old"), { recursive: true });
  await writeFile(join(root, "old/config.json"), JSON.stringify({ relays: ["ws://example.com/path?token=secret"] }));
  await expect(cli.ensureKeyPackage()).rejects.toThrow("without a query");
  expect(await readFile(join(scratch, "calls"), "utf8")).not.toContain("key-package ensure");
});

test("profile operations expose only public fields and reject malformed inputs before mutation", async () => {
  const cli = new Marmots("worker", executable);
  for (const invalid of [[], [""], ["ftp://host"], ["wss:/host"], ["/path"], ["ws://"], ["ws://a b"], ["wss://a:99999"], ["ws://user:pass@host"], ["ws://host?"], ["host?a=b"], ["host/path#fragment"]]) {
    await expect(cli.setRelays(invalid)).rejects.toThrow();
    await expect(cli.createProfile(invalid)).rejects.toThrow();
  }
  await expect(cli.setDisplayName("  ")).rejects.toThrow("empty");
  expect(await Bun.file(join(scratch, "calls")).exists()).toBe(false);
  const metadata = { pubkey, eventId: null, profile: { name: "Code Reviewer" } };
  expect(await cli.profileInfo()).toEqual(metadata);
  expect(await cli.setDisplayName("Code Reviewer")).toEqual(metadata);
  expect(await cli.setRelays(relays)).toEqual({ relays });
  expect(await cli.setRelays(["relay.test", "https://relay.test", "wss://relay.test", "host.test:8443/path", "http://[::1]:8080"])).toEqual({
    relays: ["wss://relay.test", "wss://host.test:8443/path", "ws://[::1]:8080"],
  });
});
