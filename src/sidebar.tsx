import type { Context } from "@opencode/plugin/tui/context";
import { createEffect, createSignal, For, onCleanup } from "solid-js";
import { MarmotOperator, type SidebarStatus } from "./operator-rpc.ts";

function label(value: string | null, fallback: string) {
  const text = value?.trim();
  if (!text) return fallback;
  const hexID = /^(?:0x)?[a-f\d]+$/i.test(text) && (text.length >= 8 || /\d/.test(text));
  if (hexID || /[\p{Cc}\p{Cf}]/u.test(text) ||
      /[a-f\d]{16,}|(?:npub|nsec|nprofile)1[a-z\d]+/i.test(text)) return fallback;
  const characters = Array.from(text);
  return characters.length > 32 ? characters.slice(0, 31).join("") + "…" : text;
}

export function sidebarLines(status: SidebarStatus | null | undefined): string[] {
  if (status === undefined) return ["Checking status…"];
  if (status === null) return ["✗ Status unavailable"];
  if (status.identity === "unbound") return ["✗ No identity selected"];
  const profile = label(status.profile, "Selected identity");
  const identity = status.identity === "ready" ? `✓ ${profile}` : `✗ ${profile} unavailable`;
  if (!status.groupsKnown) return [identity, "✗ Group status unavailable"];
  if (!status.groups.length) return [identity, "No groups attached"];
  const visible = status.groups.slice(0, 5);
  const lines = [identity, "Attached groups", ...visible.map(group =>
    `  ${group.active ? "✓" : "✗"} ${label(group.name, "Unnamed group")}`)];
  if (visible.length < status.groups.length) lines.push(`  +${status.groups.length - visible.length} more`);
  return lines;
}

export function Sidebar(props: { ctx: Context; sessionID: string; revision: () => number }) {
  const [status, setStatus] = createSignal<SidebarStatus | null>();
  createEffect(() => {
    const { ctx, sessionID } = props;
    // Re-read after an operator mutation as well as when the session changes.
    props.revision();
    const location = ctx.data.session.get(sessionID)?.location ?? ctx.location ?? ctx.data.location.default();
    const scope = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setStatus(undefined);
    async function refresh() {
      const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(12_000)]);
      try {
        const result = await ctx.client.rpc(MarmotOperator).sidebar({ sessionID }, { location, signal });
        if (!scope.signal.aborted) setStatus(signal.aborted ? null : result as SidebarStatus);
      } catch {
        if (!scope.signal.aborted) setStatus(null);
      } finally {
        if (!scope.signal.aborted) timer = setTimeout(refresh, 5_000);
      }
    }
    void refresh();
    onCleanup(() => {
      clearTimeout(timer);
      scope.abort();
    });
  });
  return (
    <box flexDirection="column" marginTop={1}>
      <text fg={props.ctx.theme.text.base}>Marmot</text>
      <For each={sidebarLines(status())}>{line => <text>{line}</text>}</For>
    </box>
  );
}

export function registerSidebar(ctx: Context, revision: () => number) {
  return ctx.ui.slot({
    append: "sidebar.content",
    render: props => <Sidebar ctx={ctx} sessionID={props.sessionID} revision={revision} />,
  });
}
