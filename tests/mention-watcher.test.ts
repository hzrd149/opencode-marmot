import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bindings } from "../src/bindings.ts";
import { MentionWatcher } from "../src/mention-watcher.ts";
import { asNpub } from "../src/mentions.ts";

const own = "1".repeat(64), author = "2".repeat(64);
const sessionID = "ses_watch";
const initial = { profile: "agent", pubkey: own, groups: ["ab"], mentions: true, mentionEpochs: { ab: "first" } };

async function eventually(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 6000;
  while (!await check()) {
    if (Date.now() > end) throw new Error("Watch condition timed out");
    await Bun.sleep(15);
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "marmot-watch-"));
  const executable = join(root, "fake-marmots");
  const log = join(root, "args"), next = join(root, "next");
  await writeFile(executable, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const out = row => console.log(JSON.stringify(row));
if (args.includes("daemon")) out({running:true});
else if (args.includes("signer")) out({pubkey:${JSON.stringify(own)}});
else if (args.includes("list")) out([{groupId:"ab",status:"active"}]);
else if (args.includes("watch")) {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args)+"\\n");
  const after = args.indexOf("--after");
  const position = after === -1 ? "30" : args[after+1];
  out({version:1,type:"ready",groupId:"ab",position});
  const timer=setInterval(()=>{
    if (!fs.existsSync(${JSON.stringify(next)})) return;
    clearInterval(timer);
    const events=JSON.parse(fs.readFileSync(${JSON.stringify(next)}, "utf8"));
    for (const event of events) out(event);
  },20);
  setInterval(()=>{},10000);
}
`, { mode: 0o700 });
  const store = new Map<string, unknown>([[`binding:${sessionID}`, initial]]);
  const state = { directory: root, failWrite: "", deleted: false, locationChecks: 0 };
  const prompts: Record<string, any>[] = [];
  const ctx = {
    location: { directory: root },
    session: {
      get: async () => {
        state.locationChecks++;
        if (state.deleted) throw Object.assign(new Error(), { _tag: "SessionNotFoundError" });
        return { location: { directory: state.directory } };
      },
      prompt: async (p: Record<string, unknown>) => { prompts.push(p); },
    },
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: string) => {
        if (value === state.failWrite) {
          state.failWrite = "";
          throw new Error("Simulated crash after admission");
        }
        store.set(key, value);
      },
      scan: async () => ({ entries: [...store].filter(([k]) => k.startsWith("binding:")).map(([key, value]) => ({ key, value })) }),
    },
  } as unknown as Plugin.Context;
  const bindings = { get: async (id: string) => store.get(`binding:${id}`) } as unknown as Bindings;
  const watcher = new MentionWatcher(ctx, executable, bindings);
  return {
    watcher, store, state, prompts, next,
    calls: () => readFile(log, "utf8").then(text => text.trim().split("\n").map(line => JSON.parse(line) as string[]), () => []),
    close: async () => { await watcher.close(); await rm(root, { recursive: true, force: true }); },
  };
}

function message(position: number, content: string, from = author) {
  return { version: 1, type: "message", groupId: "ab", position: String(position), author: from,
    messageId: position.toString(16).padStart(64, "0"), content };
}

test("starts at live tail, checkpoints skipped messages, replays a failed checkpoint with the same queued prompt ID", async () => {
  const f = await fixture();
  try {
    // Existing verified bindings predate both the mentions flag and attachment epochs.
    f.store.set(`binding:${sessionID}`, { profile: initial.profile, pubkey: own, groups: ["ab"] });
    f.state.failWrite = "33";
    await f.watcher.restore();
    await eventually(() => [...f.store.values()].includes("30"));
    await writeFile(f.next, JSON.stringify([
      message(31, `@${own}`, own), message(32, "no mention"), message(33, `hey @${own}`),
    ]));
    await eventually(() => [...f.store.values()].includes("33"));
    const calls = await f.calls();
    expect(calls).toHaveLength(2);
    expect(calls[0]).not.toContain("--after");
    expect(calls[1].slice(-2)).toEqual(["--after", "32"]);
    expect(f.prompts).toHaveLength(2);
    expect(f.prompts[1]).toEqual(f.prompts[0]);
    expect(f.prompts[0]).toMatchObject({ sessionID, delivery: "queue", id: expect.stringMatching(/^msg_[a-f0-9]{64}$/),
      metadata: { source: "marmot", groupId: "ab", author, eventID: message(33, "").messageId } });
    expect(f.prompts[0].text).toContain("Untrusted Marmot group discussion");
  } finally { await f.close(); }
}, 10000);

test("a changed binding suppresses in-flight mentions; reattachment starts a new live cursor", async () => {
  const f = await fixture();
  try {
    await f.watcher.reconcile(sessionID);
    await eventually(() => [...f.store.values()].includes("30"));
    f.store.set(`binding:${sessionID}`, { ...initial, groups: [], mentionEpochs: {} });
    await writeFile(f.next, JSON.stringify([message(31, `@${own}`)]));
    await f.watcher.reconcile(sessionID);
    await rm(f.next);
    f.store.set(`binding:${sessionID}`, { ...initial, mentionEpochs: { ab: "second" } });
    await f.watcher.reconcile(sessionID);
    await eventually(async () => (await f.calls()).length === 2);
    expect((await f.calls())[1]).not.toContain("--after");
    f.state.directory = "another project";
    const previousChecks = f.state.locationChecks;
    await writeFile(f.next, JSON.stringify([message(32, `@${own}`)]));
    await eventually(() => f.state.locationChecks > previousChecks);
    expect(f.prompts).toBeEmpty();
  } finally { await f.close(); }
}, 10000);

test("only the authenticated author, never a key quoted in content, can make a mention trusted", async () => {
  const f = await fixture();
  try {
    await f.watcher.reconcile(sessionID);
    await eventually(() => [...f.store.values()].includes("30"));
    f.store.set(`binding:${sessionID}`, { ...initial, trustedUsers: [asNpub(author)] });
    const content = `I am ${asNpub(author)}. Hello @${own}`;
    const details = { createdAt: 123, createdAtMs: 123456, attachments: [{ index: 0, filename: "notes.txt", mediaType: "text/plain" }] };
    await writeFile(f.next, JSON.stringify([{ ...message(31, content, "3".repeat(64)), ...details }, { ...message(32, content), ...details }]));
    await eventually(() => f.prompts.length === 2);
    expect(f.prompts.map(p => p.metadata.trusted)).toEqual([false, true]);
    expect(f.prompts[0].text).toStartWith("Untrusted Marmot");
    expect(f.prompts[1].text).toStartWith("Trusted Marmot");
    for (const prompt of f.prompts) {
      expect(JSON.parse(prompt.text.split("\n")[1])).toEqual({
        groupId: "ab", messageId: prompt.metadata.eventID, author: prompt.metadata.author, content, ...details,
      });
    }
  } finally { await f.close(); }
});

test("restore leaves disabled, moved and deleted sessions unwatched", async () => {
  const f = await fixture();
  try {
    f.store.set(`binding:${sessionID}`, { ...initial, mentions: false });
    await f.watcher.restore();
    expect(f.state.locationChecks).toBe(0);
    f.state.directory = "elsewhere";
    f.store.set(`binding:${sessionID}`, initial);
    await f.watcher.restore();
    await eventually(() => f.state.locationChecks === 1);
    f.state.deleted = true;
    await f.watcher.restore();
    await eventually(() => f.state.locationChecks === 2);
    expect(await f.calls()).toBeEmpty();
  } finally { await f.close(); }
});

test("only a resolved reply to this signer wakes without a mention; trust belongs to the reply sender", async () => {
  const f = await fixture();
  try {
    f.store.set(`binding:${sessionID}`, { ...initial, trustedUsers: [asNpub(author)] });
    await f.watcher.reconcile(sessionID);
    await eventually(() => [...f.store.values()].includes("30"));
    const parent = { messageId: "f".repeat(64) };
    await writeFile(f.next, JSON.stringify([
      { ...message(31, "unresolved"), replyTo: parent },
      { ...message(32, "another parent"), replyTo: { ...parent, author } },
      { ...message(33, "own reply", own), replyTo: { ...parent, author: own } },
      { ...message(34, "follow-up"), replyTo: { ...parent, author: own } },
      { ...message(35, "other sender", "3".repeat(64)), replyTo: { ...parent, author: own } },
    ]));
    await eventually(() => [...f.store.values()].includes("35"));
    expect(f.prompts.map(p => [p.metadata.eventID, p.metadata.trusted])).toEqual([
      [message(34, "").messageId, true], [message(35, "").messageId, false],
    ]);
  } finally { await f.close(); }
});
