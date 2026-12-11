import { expect, test } from "bun:test";
import { Bindings } from "../src/bindings.ts";

const pubkey = "ab".repeat(32);

function memoryStorage() {
  type Storage = ConstructorParameters<typeof Bindings>[0];
  type Value = Parameters<Storage["set"]>[1];
  const records = new Map<string, Value>();
  return {
    async get(key: string) { return structuredClone(records.get(key)); },
    async set(key: string, value: Value) { records.set(key, structuredClone(value)); },
  };
}

test("bindings survive new instances and remain scoped to a session and profile", async () => {
  const storage = memoryStorage();
  const bindings = new Bindings(storage);
  expect(await bindings.get("one")).toEqual({ profile: null, groups: [] });
  await expect(bindings.attach("one", "00")).rejects.toThrow("No profile");
  await bindings.setProfile("one", "_bot-1.dev", pubkey);
  await bindings.attach("one", "00Ab");
  await bindings.attach("one", "00ab");
  await bindings.setProfile("one", "_bot-1.dev", pubkey.toUpperCase());
  expect(await new Bindings(storage).get("one")).toEqual({ profile: "_bot-1.dev", pubkey, groups: ["00ab"] });
  expect(await bindings.detach("one", "00ab")).toEqual({ profile: "_bot-1.dev", pubkey, groups: [] });
  expect(await bindings.get("two")).toEqual({ profile: null, groups: [] });
  expect(await bindings.setProfile("one", "other")).toEqual({ profile: "other", groups: [] });
  await bindings.attach("one", "11");
  expect(await bindings.setProfile("one", null)).toEqual({ profile: null, groups: [] });
});

test("legacy selections and same-name signer changes cannot inherit attached groups", async () => {
  const storage = memoryStorage();
  await storage.set("binding:one", { profile: "alice", groups: ["aa"] });
  const bindings = new Bindings(storage);
  expect(await bindings.get("one")).toEqual({ profile: "alice", groups: ["aa"] });
  expect(await bindings.setProfile("one", "alice", pubkey)).toEqual({ profile: "alice", pubkey, groups: [] });
  await bindings.attach("one", "aa");
  const replacement = "cd".repeat(32);
  expect(await bindings.setProfile("one", "alice", replacement)).toEqual({ profile: "alice", pubkey: replacement, groups: [] });
  await bindings.attach("one", "bb");
  expect(await bindings.setProfile("one", null)).toEqual({ profile: null, groups: [] });
});

test("invalid signer pins are rejected rather than treated as legacy bindings", async () => {
  const storage = memoryStorage();
  const bindings = new Bindings(storage);
  for (const pin of ["", "aa", "gg".repeat(32), pubkey + "00"]) {
    await expect(bindings.setProfile("one", "alice", pin)).rejects.toThrow(/pubkey/i);
    await storage.set("binding:invalid", { profile: "alice", pubkey: pin, groups: [] });
    await expect(bindings.get("invalid")).rejects.toThrow(/invalid stored/i);
  }
  await expect(bindings.setProfile("one", null, pubkey)).rejects.toThrow(/pubkey/i);
});

test("validates profile and group inputs before changing storage", async () => {
  const bindings = new Bindings(memoryStorage());
  await bindings.setProfile("one", "default");
  for (const name of ["", ".hidden", "..", "a/b", "one two", "a\n"])
    await expect(bindings.setProfile("one", name)).rejects.toThrow("Invalid profile");
  for (const id of ["", "a", "abc", "gg", "0x11", "11\n"]) {
    await expect(bindings.attach("one", id)).rejects.toThrow("even-length hex");
    await expect(bindings.detach("one", id)).rejects.toThrow("even-length hex");
  }
  expect(await bindings.get("one")).toEqual({ profile: "default", groups: [] });
});

test("concurrent mutations compose and stale operations cannot change the new profile's groups", async () => {
  const storage = memoryStorage();
  const first = new Bindings(storage);
  const second = new Bindings(storage);
  await Promise.all([
    first.setProfile("one", "alice"),
    second.attach("one", "aa", "alice"),
    first.attach("one", "bb", "alice"),
    second.detach("one", "AA", "alice"),
    first.detach("one", "aa", "alice"),
  ]);
  expect((await first.get("one")).groups).toEqual(["bb"]);
  const results = await Promise.allSettled([
    second.setProfile("one", "bob"),
    first.attach("one", "cc", "alice"),
    second.attach("one", "dd", "bob"),
    first.detach("one", "dd", "alice"),
  ]);
  expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected", "fulfilled", "rejected"]);
  expect(await first.get("one")).toEqual({ profile: "bob", groups: ["dd"] });
});

test("a failed storage write leaves queued operations usable", async () => {
  const storage = memoryStorage();
  const bindings = new Bindings(storage);
  await bindings.setProfile("one", "alice");
  const set = storage.set;
  storage.set = async () => {
    storage.set = set;
    throw new Error("write failed");
  };
  const failed = bindings.attach("one", "aa");
  const succeeded = bindings.attach("one", "bb");
  await expect(failed).rejects.toThrow("write failed");
  expect(await succeeded).toEqual({ profile: "alice", groups: ["bb"] });
});
