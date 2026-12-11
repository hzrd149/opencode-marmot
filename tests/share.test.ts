import { expect, mock, test } from "bun:test";
import "@opentui/solid/preload";
import type { Context, Dialog, KeymapLayer } from "@opencode/plugin/tui/context";
import { shareIdentity } from "../src/share.ts";
import type { Invite } from "../src/marmots.ts";
import type { showShareDialog } from "../src/share-dialog.tsx";

// Independent vectors from MDK's identity_reference_vectors.rs.
const pubkey = "aa4fc8665f5696e33db7e1a572e3b0f5b3d615837b0f362dcb1c8068b098c7b4";
const relays = ["wss://relay.eu.whitenoise.chat", "wss://relay.us.whitenoise.chat"];
const nprofile = "nprofile1qqs25n7gve04d9hr8km7rftjuwc0tv7kzkphkrek9h93eqrgkzvv0dqpremhxue69uhhyetvv9ujuet49emks6t5v4hx76tnv5hxx6rpwsq3uamnwvaz7tmjv4kxz7fww4ejuamgd96x2mn0d9ek2tnrdpshggcu28s";

test("encodes the public key and published relay hints as an interoperable nprofile", () => {
  const { rows, width, nprofile: encoded } = shareIdentity(pubkey.toUpperCase(), [...relays, relays[0]]);
  expect(encoded).toBe(nprofile);
  expect(shareIdentity(pubkey).nprofile).toBe("nprofile1qqs25n7gve04d9hr8km7rftjuwc0tv7kzkphkrek9h93eqrgkzvv0dq7r0nz9");
  for (const row of rows) {
    expect(row.length).toBe(width);
    expect(row.startsWith("    ") && row.endsWith("    ")).toBe(true);
  }
  for (const row of [...rows.slice(0, 2), ...rows.slice(-2)]) expect(row.trim()).toBe("");
  for (const invalid of [null, { pubkey }, nprofile, "nsec1example", pubkey + "00"]) {
    expect(() => shareIdentity(invalid)).toThrow("invalid public key");
  }
});

async function shareCard(flow: Parameters<typeof showShareDialog>[2]) {
  const { testRender } = await import("@opentui/solid");
  const { showShareDialog } = await import("../src/share-dialog.tsx");
  let render!: Parameters<Dialog["show"]>[0];
  let layer!: KeymapLayer;
  const copyToClipboardOSC52 = mock((_text: string) => true);
  const toast = mock((_options: { variant: string }) => {});
  const ctx = {
    renderer: { copyToClipboardOSC52 },
    ui: {
      dialog: { show: (card: typeof render) => { render = card; }, set() {} },
      toast: { show: toast },
    },
    theme: { text: { base: "#ffffff" } },
    keymap: { layer: (get: () => KeymapLayer) => { layer = get(); } },
  } as unknown as Context;
  showShareDialog(ctx, JSON.stringify({ pubkey, relays, secret: "private-field" }), flow);
  return {
    mount: () => testRender(render, { width: 85, height: 52 }),
    command: (bind: string) => layer.commands!.find(cmd => cmd.bind === bind)!,
    toast,
    copyToClipboardOSC52,
  };
}

test("share card resizes between QR and copyable text; copy uses the terminal clipboard", async () => {
  const { mount, command, toast, copyToClipboardOSC52 } = await shareCard({
    signal: new AbortController().signal, list: async () => [], review: async () => {},
  });
  const view = await mount();
  try {
    await view.waitForFrame(frame => frame.includes("▀") && frame.replace(/\s/g, "").includes(nprofile));
    expect(view.captureCharFrame()).not.toContain("private-");
    expect(copyToClipboardOSC52).not.toHaveBeenCalled();
    view.resize(50, 20);
    await view.waitForFrame(frame => frame.includes("Not enough room") && !frame.includes("▀"));
    const copy = command("c");
    await copy.run();
    expect(copyToClipboardOSC52.mock.calls).toEqual([[nprofile]]);
    expect(toast.mock.calls[0][0].variant).toBe("success");
    copyToClipboardOSC52.mockReturnValue(false);
    await copy.run();
    expect(toast.mock.calls[1][0].variant).toBe("warning");
  } finally {
    view.renderer.destroy();
  }
});

test("a mounted card retries failed polls and hands all pending invites to explicit review", async () => {
  const invites = [{ inviteId: "one" }, { inviteId: "two" }];
  const list = mock(async (_signal: AbortSignal) => invites);
  list.mockRejectedValueOnce(new Error("offline"));
  const review = mock(async (_invites: Invite[]) => {});
  review.mockRejectedValueOnce(new Error("picker unavailable"));
  const plugin = new AbortController();
  const { mount, command, toast } = await shareCard({ signal: plugin.signal, list, review });
  expect(list).not.toHaveBeenCalled();
  const view = await mount();
  try {
    await view.waitForFrame(frame => frame.includes("Retrying"));
    await command("i").run();
    expect(review).not.toHaveBeenCalled();
    await Bun.sleep(3100);
    await view.waitForFrame(frame => frame.includes("[I] Review invitations (2)"));
    expect(review).not.toHaveBeenCalled();
    await command("i").run();
    expect(toast.mock.calls[0][0].variant).toBe("error");
    await command("i").run();
    expect(review.mock.calls).toEqual([[invites], [invites]]);
    plugin.abort();
    expect(list.mock.calls[0][0].aborted).toBe(true);
    await command("i").run();
    expect(review).toHaveBeenCalledTimes(2);
  } finally {
    view.renderer.destroy();
  }
}, 10000);

test("a slow poll never overlaps; disposing the card cancels it and ignores its late result", async () => {
  let resolve!: (invites: Invite[]) => void;
  const list = mock((_signal: AbortSignal) => new Promise<Invite[]>(done => { resolve = done; }));
  const review = mock(async (_invites: Invite[]) => {});
  const { mount, command } = await shareCard({ signal: new AbortController().signal, list, review });
  const view = await mount();
  try {
    await Bun.sleep(3100);
    expect(list).toHaveBeenCalledTimes(1);
  } finally {
    view.renderer.destroy();
  }
  expect(list.mock.calls[0][0].aborted).toBe(true);
  resolve([{ inviteId: "late" }]);
  await Promise.resolve();
  await command("i").run();
  expect(review).not.toHaveBeenCalled();
}, 10000);
