import { expect, test } from "bun:test";
import "@opentui/solid/preload";
import type { Context } from "@opencode/plugin/tui/context";
import { MarmotOperator, type SidebarStatus } from "../src/operator-rpc.ts";

const { registerSidebar, sidebarLines } = await import("../src/sidebar.tsx");
const ready: SidebarStatus = { profile: "Reviewer", identity: "ready", groupsKnown: true, groups: [] };

test("sidebar uses friendly labels even when given identifiers or control characters", () => {
  expect(sidebarLines({
    ...ready, profile: "ab12",
    groups: [{ name: "deadbeef", active: false }, { name: null, active: true },
      { name: "line\nbreak", active: true }, { name: "Team", active: true }],
  })).toEqual(["✓ Selected identity", "Attached groups", "  ✗ Unnamed group", "  ✓ Unnamed group", "  ✓ Unnamed group", "  ✓ Team"]);
  expect(sidebarLines(ready)).toEqual(["✓ Reviewer", "No groups attached"]);
  expect(sidebarLines({ ...ready, identity: "unavailable", groupsKnown: false }))
    .toEqual(["✗ Reviewer unavailable", "✗ Group status unavailable"]);
  expect(sidebarLines({ ...ready, identity: "unbound" })).toEqual(["✗ No identity selected"]);
});

test("session sidebar refreshes, discards stale responses, and aborts on disposal", async () => {
  const { testRender } = await import("@opentui/solid");
  const { createSignal } = await import("solid-js");
  const [sessionID, select] = createSignal("one");
  const [revision, refresh] = createSignal(0);
  const pending = Promise.withResolvers<SidebarStatus>();
  const calls: { id: string; signal: AbortSignal }[] = [];
  let slot!: () => ReturnType<typeof import("../src/sidebar.tsx").Sidebar>;
  const ctx = {
    theme: { text: { base: "#ffffff" } },
    ui: { slot: (entry: { append: string; render: (props: { sessionID: string }) => ReturnType<typeof slot> }) => {
      expect(entry.append).toBe("sidebar.content");
      slot = () => entry.render({ get sessionID() { return sessionID(); } });
    } },
    data: { session: { get: (id: string) => ({ location: { directory: `/${id}` } }) } },
    client: { rpc: (definition: unknown) => {
      expect(definition).toBe(MarmotOperator);
      return { sidebar: async ({ sessionID: id }: { sessionID: string }, options: { location: unknown; signal: AbortSignal }) => {
        expect(options.location).toEqual({ directory: `/${id}` });
        calls.push({ id, signal: options.signal });
        if (calls.length === 2) return pending.promise;
        if (id === "two") return { profile: null, identity: "unbound", groupsKnown: true, groups: [] };
        return { ...ready, groups: [{ name: "Review group", active: true }] };
      } };
    } },
  } as unknown as Context;
  registerSidebar(ctx, revision);
  const view = await testRender(slot, { width: 45, height: 8 });
  try {
    await view.waitForFrame(frame => frame.includes("Review group"));
    refresh(1);
    await view.waitForFrame(frame => frame.includes("Checking status"));
    select("two");
    await view.waitForFrame(frame => frame.includes("No identity selected"));
    pending.resolve(ready);
    await pending.promise;
    expect(calls.map(call => call.id)).toEqual(["one", "one", "two"]);
    expect(calls[1].signal.aborted).toBe(true);
    expect(view.captureCharFrame()).not.toMatch(/Reviewer|Attached groups|Review group/);
  } finally {
    await view.dispose();
  }
  expect(calls.at(-1)?.signal.aborted).toBe(true);
});
