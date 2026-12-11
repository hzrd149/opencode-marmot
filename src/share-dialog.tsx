import type { Context } from "@opencode/plugin/tui/context";
import { useTerminalDimensions } from "@opentui/solid";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import type { Invite } from "./marmots.ts";
import { shareIdentity } from "./share.ts";

interface InviteFlow {
  signal: AbortSignal;
  list(signal: AbortSignal): Promise<Invite[]>;
  review(invites: Invite[]): Promise<void>;
}

function ShareCard(props: { ctx: Context; identity: ReturnType<typeof shareIdentity>; flow: InviteFlow }) {
  const { ctx, identity, flow } = props;
  const controller = new AbortController();
  const { signal } = controller;
  const [pending, setPending] = createSignal<Invite[]>([]);
  const [pollFailed, setPollFailed] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reviewing = false;

  function stop() {
    controller.abort();
    clearTimeout(timer);
  }
  async function poll() {
    try {
      const invites = await flow.list(signal);
      if (signal.aborted) return;
      setPending(invites);
      setPollFailed(false);
    } catch {
      if (signal.aborted) return;
      setPending([]);
      setPollFailed(true);
    }
    if (!signal.aborted) timer = setTimeout(poll, 3000);
  }
  onMount(() => {
    if (flow.signal.aborted) return stop();
    flow.signal.addEventListener("abort", stop, { once: true });
    void poll();
  });
  onCleanup(() => {
    stop();
    flow.signal.removeEventListener("abort", stop);
  });
  async function review() {
    const invites = pending();
    if (signal.aborted || reviewing || !invites.length) return;
    reviewing = true;
    try {
      await flow.review(invites);
    } catch (error) {
      // Opening the confirmation replaces this card; failures there still belong to the operator.
      if (!flow.signal.aborted) ctx.ui.toast.show({
        message: error && typeof error === "object" && "message" in error
          ? String(error.message) : "Could not review invitations. Open /marmot share again.",
        variant: "error",
      });
    } finally {
      reviewing = false;
    }
  }
  const dimensions = useTerminalDimensions();
  // The large dialog is at most 88 columns wide, even in a wide terminal.
  const contentWidth = () => Math.max(1, Math.min(88, dimensions().width) - 8);
  const fits = () => contentWidth() >= identity.width &&
    dimensions().height >= identity.rows.length + 9 + Math.ceil(identity.nprofile.length / contentWidth());
  function copy() {
    const sent = ctx.renderer.copyToClipboardOSC52(identity.nprofile);
    ctx.ui.toast.show({
      message: sent ? "Public profile sent to terminal clipboard." : "Clipboard unavailable. Select and copy the nprofile shown here.",
      variant: sent ? "success" : "warning",
    });
  }
  ctx.keymap.layer(() => ({ mode: "global", commands: [{ bind: "c", run: copy }, { bind: "i", run: review }] }));
  return (
    <box flexDirection="column" paddingX={1}>
      <text fg={ctx.theme.text.base}>Share identity / QR code</text>
      <Show when={fits()} fallback={<text>Not enough room for the QR. Copy the nprofile below.</text>}>
        <text fg="#000000" bg="#ffffff" selectable={false} wrapMode="none"
          width={identity.width} height={identity.rows.length} flexShrink={0} content={identity.rows.join("\n")} />
      </Show>
      <text selectable wrapMode="char" content={identity.nprofile} />
      <Show when={pending().length} fallback={<text>{pollFailed() ? "Could not check invitations. Retrying…" : "Waiting for invitations…"}</text>}>
        <text onMouseUp={review}>[I] Review invitations ({pending().length})</text>
      </Show>
      <box flexDirection="row" gap={2}>
        <text onMouseUp={copy}>[C] Copy nprofile</text>
        <text onMouseUp={() => ctx.ui.dialog.clear()}>[Esc] Close</text>
      </box>
    </box>
  );
}

export function showShareDialog(ctx: Context, response: string, flow: InviteFlow) {
  const { pubkey, relays } = JSON.parse(response);
  const identity = shareIdentity(pubkey, relays);
  ctx.ui.dialog.show(() => <ShareCard ctx={ctx} identity={identity} flow={flow} />);
  ctx.ui.dialog.set({ size: "large", centered: true });
}
