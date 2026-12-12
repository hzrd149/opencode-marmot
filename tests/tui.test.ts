import { expect, mock, test } from "bun:test";
import "@opentui/solid/preload";
import type { Context, KeymapCommand, KeymapLayer } from "@opencode/plugin/tui/context";
import { MarmotOperator } from "opencode-marmot/rpc";
import { commands as menuCommands } from "../src/commands.ts";

const { default: tui } = await import("opencode-marmot/tui");
const sessionID = "ses_marmot";
const location = { directory: "/projects/marmot" };
const replies: Record<string, string> = {
  binding: JSON.stringify({ profile: "reviewer", pubkey: "12".repeat(32), groups: ["ab12"] }),
  help: "/marmot use <profile>\n/marmot status",
  status: JSON.stringify({
    profile: "reviewer",
    identity: { pubkey: "operator-pubkey", relays: ["wss://relay.example"], keyPackages: [] },
    attached: ["ab12"],
  }),
  groups: JSON.stringify([{ groupId: "ab12", name: "Review", status: "active" }, { groupId: "cd34", name: "Build", status: "active" }]),
  share: JSON.stringify({ pubkey: "12".repeat(32) }),
  "attach cd34": "Attached",
  "detach ab12": "Detached",
  "mentions on": "Mention wakes enabled",
  "mentions off": "Mention wakes disabled",
  "use builder": "Profile selected",
  profiles: JSON.stringify(["reviewer", "builder"]),
  identity: JSON.stringify({ pubkey: "operator-pubkey", eventId: null, profile: { display_name: "Build Operator" } }),
  "create builder wss://one.example wss://two.example": "Profile created",
  unuse: "Detached profile",
  delete: "Deleted local Marmot identity reviewer.",
  "name Build Operator": JSON.stringify({ pubkey: "operator-pubkey", eventId: "event-1", profile: { name: "Build Operator" } }),
  "relays wss://one.example wss://two.example": JSON.stringify({ relays: ["wss://one.example", "wss://two.example"] }),
  "key-package": JSON.stringify({ ref: "ref-1", relays: ["wss://one.example"] }),
  "accept invite-1": JSON.stringify({ name: "Build", groupId: "cd34", status: "active", members: [], relays: [] }),
  invites: JSON.stringify([{ inviteId: "invite-1" }]),
  "preview invite-1": JSON.stringify({ inviteId: "invite-1", groupId: "cd34", relays: [] }),
};

async function host(...choices: string[]) {
  const responses = { ...replies };
  const commands: KeymapCommand[] = [];
  const alert = mock(async (_options: { title: string; message: string }) => {});
  const show = mock((_render: Parameters<Context["ui"]["dialog"]["show"]>[0]) => {});
  const select = mock(async (menu: { title: string; options: { title: string; value: string; disabled?: boolean }[] }) => {
    const choice = choices.shift();
    if (choice) expect(menu.options.some(option => option.value === choice && !option.disabled)).toBe(true);
    return choice;
  });
  const confirm = mock(async (_options: { message: string }) => false);
  const prompt = mock(async (): Promise<string | undefined> => undefined);
  const toast = mock((_options: { variant: string }) => {});
  const sessionAccess = mock(() => { throw new Error("Unexpected session client access"); });
  const acceptAndAttach = mock(async (_input: unknown) => ({ groupId: "cd34" }));
  const execute = mock(async (input: { sessionID: string; text: string; expectedProfile?: string | null; expectedPubkey?: string | null }, options: { location: typeof location }) => {
    expect(input.sessionID).toBe(sessionID);
    expect(options.location).toEqual(location);
    if (!(input.text in responses)) throw new Error(`Unexpected command: ${input.text}`);
    return responses[input.text];
  });
  await tui.setup({
    keymap: { layer: (factory: () => KeymapLayer) => commands.push(...factory().commands ?? []) },
    client: {
      rpc: (definition: typeof MarmotOperator) => {
        expect(definition).toBe(MarmotOperator);
        return { execute, acceptAndAttach };
      },
      get session() { return sessionAccess(); },
    },
    data: { session: { get: () => ({ location }) } },
    theme: { text: { base: "#ffffff" } },
    ui: {
      slot: () => () => {},
      router: { current: () => ({ type: "session", sessionID }) },
      dialog: { alert, select, confirm, prompt, show, set: () => {}, clear: () => {} },
      toast: { show: toast },
    },
  } as unknown as Context);

  async function dispatch(line: string) {
    const [name, ...args] = line.slice(1).split(" ");
    const matches = commands.filter((command) => command.slash?.name === name);
    expect(matches).toHaveLength(1);
    const [command] = matches;
    expect(command.id).toBeTruthy();
    expect(command.slash?.arguments).toBe(true);
    await command.run(args.join(" "));
    expect(toast.mock.calls.every(([options]) => options.variant === "success")).toBe(true);
    expect(sessionAccess).not.toHaveBeenCalled();
    return execute.mock.calls.map(([input]) => input.text);
  }
  return { dispatch, select, alert, confirm, prompt, responses, execute, show, commands, acceptAndAttach };
}

function menuHost(action: string, ...choices: string[]) {
  const { category } = menuCommands.find(cmd => cmd.name === action)!;
  return host(category, ...(category === "Help" ? [] : [action]), ...choices);
}

test("identity deletion requires the exact profile name and pins the confirmed signer", async () => {
  const cancel = await menuHost("delete");
  expect(await cancel.dispatch("/marmot")).toEqual(["binding"]);
  const wrong = await host();
  wrong.prompt.mockResolvedValue("builder");
  expect(await wrong.dispatch("/marmot delete")).toEqual(["binding"]);
  expect(wrong.alert.mock.calls[0][0].title).toBe("Identity not deleted");
  const confirmed = await host();
  confirmed.prompt.mockResolvedValue("reviewer");
  expect(await confirmed.dispatch("/marmot delete")).toEqual(["binding", "delete"]);
  expect(confirmed.execute.mock.calls.at(-1)![0]).toEqual({
    sessionID, text: "delete", expectedProfile: "reviewer", expectedPubkey: "12".repeat(32),
  });
});

test("bare /marmot opens the session menu and dismissing it only reads the binding", async () => {
  const ui = await host();
  expect(await ui.dispatch("/marmot")).toEqual(["binding"]);
  const [[menu]] = ui.select.mock.calls;
  expect(menu.title).toContain("reviewer");
  expect(menu.options.map(({ value }) => value)).toEqual(["Identities", "Session", "Groups", "Invitations", "Help"]);
});

test("Back returns to the section list without running an action", async () => {
  const ui = await host("Identities", "back", "Groups");
  expect(await ui.dispatch("/marmot")).toEqual(["binding"]);
  expect(ui.select.mock.calls.at(-1)?.[0].title).toBe("Marmot › Groups");
});

test("mention wake controls read the binding and update only the originating session", async () => {
  const menu = await menuHost("mentions", "on");
  expect(await menu.dispatch("/marmot")).toEqual(["binding", "mentions on"]);
  expect(menu.select.mock.calls.at(-1)![0].title).toContain("currently on");
  expect(menu.execute.mock.calls.at(-1)![0]).toEqual({
    sessionID, text: "mentions on", expectedProfile: "reviewer", expectedPubkey: "12".repeat(32),
  });

  const picker = await host();
  picker.responses.binding = JSON.stringify({ ...JSON.parse(replies.binding), mentions: false });
  expect(await picker.dispatch("/marmot mentions")).toEqual(["binding"]);
  expect(picker.select.mock.calls[0][0].title).toContain("currently off");
  await picker.dispatch("/marmot binding");
  expect(picker.alert.mock.calls[0][0].message).toContain("Wake on @mentions: Off");

  for (const setting of ["off", "on"]) {
    const shortcut = await host();
    expect(await shortcut.dispatch(`/marmot mentions ${setting}`)).toEqual(["binding", `mentions ${setting}`]);
    expect(shortcut.select).not.toHaveBeenCalled();
  }
});

test("both sharing menu entries and the share shortcut open the public identity card", async () => {
  for (const section of ["Identities", "Invitations", null]) {
    const ui = section ? await host(section, "share") : await host();
    expect(await ui.dispatch(section ? "/marmot" : "/marmot share")).toEqual(["binding", "share"]);
    expect(ui.show).toHaveBeenCalledTimes(1);
  }
});

test("reviewing a pending invitation on the share card confirms and binds to the originating session", async () => {
  const { testRender } = await import("@opentui/solid");
  const ui = await host();
  ui.confirm.mockResolvedValueOnce(true);
  await ui.dispatch("/marmot share");
  const view = await testRender(ui.show.mock.calls[0][0], { width: 88, height: 42 });
  try {
    await view.waitForFrame(frame => /review/i.test(frame));
    expect(ui.acceptAndAttach).not.toHaveBeenCalled();
    await ui.commands.find(cmd => cmd.bind === "i")!.run();
    expect(ui.acceptAndAttach).toHaveBeenCalledTimes(1);
    expect(ui.acceptAndAttach.mock.calls[0][0]).toEqual({
      sessionID, inviteId: "invite-1", expectedProfile: "reviewer", expectedPubkey: "12".repeat(32),
    });
    expect(ui.confirm.mock.calls[0][0].message).toContain("read and send");
  } finally {
    await view.dispose();
  }
});

test("/marmot help and /marmot status display their RPC results directly", async () => {
  const ui = await host();
  expect(await ui.dispatch("/marmot help")).toEqual(["help"]);
  expect(ui.alert.mock.calls[0][0].message).toContain(replies.help);
  expect(await ui.dispatch("/marmot status")).toEqual(["help", "status"]);
  const message = ui.alert.mock.calls[1][0].message;
  for (const detail of ["reviewer", "operator-pubkey", "wss://relay.example", "ab12"]) {
    expect(message).toContain(detail);
  }
  expect(ui.select).not.toHaveBeenCalled();
});

test("cancelling profile entry or group selection leaves the binding untouched", async () => {
  const profile = await menuHost("use");
  expect(await profile.dispatch("/marmot")).toEqual(["binding", "profiles"]);
  expect(profile.select.mock.calls.at(-1)![0].options.map(({ value }) => value)).toEqual(["reviewer", "builder"]);
  expect(profile.prompt).not.toHaveBeenCalled();

  const groups = await menuHost("detach");
  expect(await groups.dispatch("/marmot")).toEqual(["binding", "groups"]);
  expect(groups.select.mock.calls.at(-1)![0].options[0].title).toContain("Review");
});

test("declining the visible invite preview never accepts or attaches the group", async () => {
  const ui = await menuHost("accept", "invite-1");
  expect(await ui.dispatch("/marmot")).toEqual(["binding", "invites", "preview invite-1"]);
  const [[preview]] = ui.confirm.mock.calls;
  expect(preview.message).toContain("invite-1");
  expect(preview.message).toContain("cd34");
});

test("every shortcut can be executed from the menu without typing a command or ID", async () => {
  for (const action of ["binding", "help", "status", "groups", "invites", "identity", "profiles"]) {
    const ui = await menuHost(action);
    expect(await ui.dispatch("/marmot")).toEqual(["binding", action]);
    expect(ui.alert).toHaveBeenCalledTimes(1);
  }
  const profile = await menuHost("use", "builder");
  profile.confirm.mockResolvedValueOnce(true);
  expect(await profile.dispatch("/marmot")).toEqual(["binding", "profiles", "use builder"]);
  for (const selection of ["attach cd34", "detach ab12"]) {
    const ui = await menuHost(selection.split(" ")[0], selection);
    ui.confirm.mockResolvedValueOnce(true);
    expect(await ui.dispatch("/marmot")).toEqual(["binding", "groups", selection]);
    expect(ui.select.mock.calls.at(-1)![0].options.some((option) => option.value === selection)).toBe(true);
  }
  const preview = await menuHost("preview", "invite-1");
  expect(await preview.dispatch("/marmot")).toEqual(["binding", "invites", "preview invite-1"]);
  expect(preview.confirm).not.toHaveBeenCalled();
  const accept = await menuHost("accept", "invite-1");
  accept.confirm.mockResolvedValueOnce(true);
  expect(await accept.dispatch("/marmot")).toEqual(["binding", "invites", "preview invite-1", "accept invite-1"]);
});

test("unbound sessions can list, create, or select profiles", async () => {
  const ui = await host("create");
  ui.responses.binding = JSON.stringify({ profile: null, groups: [] });
  ui.prompt.mockResolvedValueOnce("builder").mockResolvedValueOnce("wss://one.example wss://two.example");
  ui.confirm.mockResolvedValueOnce(true);
  expect(await ui.dispatch("/marmot")).toEqual(["binding", "create builder wss://one.example wss://two.example"]);
  const enabled = ui.select.mock.calls[0][0].options.filter(({ disabled }) => !disabled);
  expect(enabled.map(({ value }) => value).sort()).toEqual(["binding", "control", "create", "help", "profiles", "use"]);
  expect(ui.execute.mock.calls.at(-1)?.[0].expectedProfile).toBe(null);

  const existing = await host("builder");
  existing.responses.binding = ui.responses.binding;
  existing.confirm.mockResolvedValueOnce(true);
  expect(await existing.dispatch("/marmot use")).toEqual(["binding", "profiles", "use builder"]);
  expect(existing.execute.mock.calls.at(-1)?.[0].expectedProfile).toBe(null);

  const empty = await host();
  empty.responses.binding = ui.responses.binding;
  empty.responses.profiles = "[]";
  expect(await empty.dispatch("/marmot use")).toEqual(["binding", "profiles"]);
  expect(empty.alert.mock.calls[0][0].message).toContain("Create");
});

test("identity mutations confirm the specific change and execute only on approval", async () => {
  for (const [action, arg] of [
    ["name", "Build Operator"], ["relays", "wss://one.example wss://two.example"], ["key-package", ""], ["unuse", ""],
  ]) {
    const ui = await menuHost(action);
    if (arg) ui.prompt.mockResolvedValueOnce(arg);
    ui.confirm.mockResolvedValueOnce(true);
    const text = `${action} ${arg}`.trim();
    expect(await ui.dispatch("/marmot")).toEqual(["binding", text]);
    expect(ui.confirm.mock.calls[0][0].message).toContain(arg || (action === "unuse" ? "preserved" : "reviewer"));
    expect(ui.execute.mock.calls.at(-1)?.[0].expectedProfile).toBe("reviewer");

    const declined = await host();
    expect(await declined.dispatch(`/marmot ${text}`)).toEqual(["binding"]);
    expect(declined.confirm).toHaveBeenCalledTimes(1);
  }
});

test("cancelling create at either prompt or confirmation leaves the profile untouched", async () => {
  for (const entries of [[], ["builder"], ["builder", "wss://relay.example"]]) {
    const ui = await host();
    for (const entry of entries) ui.prompt.mockResolvedValueOnce(entry);
    expect(await ui.dispatch("/marmot create")).toEqual(["binding"]);
    expect(ui.confirm).toHaveBeenCalledTimes(entries.length === 2 ? 1 : 0);
  }
});

test("phone control resolves the owner, confirms the key and plan, and reports the result", async () => {
  const { asNpub } = await import("../src/mentions.ts");
  const owner = "ab".repeat(32);
  const npub = asNpub(owner);
  const ui = await host();
  ui.responses[`control ${npub}`] = `Invited: ${npub}\nTrusted: ${npub}`;
  ui.confirm.mockResolvedValueOnce(true);
  const original = globalThis.fetch;
  const fetcher = mock(async (_url: string) => Response.json({ names: { alice: owner } }));
  globalThis.fetch = fetcher as unknown as typeof fetch;
  try {
    expect(await ui.dispatch("/marmot control alice@example.com")).toEqual(["binding", `control ${npub}`]);
  } finally {
    globalThis.fetch = original;
  }
  expect(fetcher.mock.calls[0][0]).toBe("https://example.com/.well-known/nostr.json?name=alice");
  const message = ui.confirm.mock.calls[0][0].message;
  expect(message).toContain(`alice@example.com resolves to:\n${npub}`);
  expect(message).toContain("temporary identity opencode-marmot");
  expect(message).toContain("“OpenCode ses_marmot”");
  expect(message).toContain("This replaces reviewer");
  expect(ui.execute.mock.calls.at(-1)![0]).toMatchObject({ expectedProfile: "reviewer", expectedPubkey: "12".repeat(32) });
  expect(ui.alert.mock.calls[0][0]).toEqual({
    title: "Phone control ready", message: `Invited: ${npub} (alice@example.com)\nTrusted: ${npub}`,
  });

  const declined = await host();
  expect(await declined.dispatch(`/marmot control ${npub} wss://relay.example`)).toEqual(["binding"]);
  expect(declined.confirm.mock.calls[0][0].message).toContain("on wss://relay.example");

  const menu = await host("control");
  menu.responses.binding = JSON.stringify({ profile: null, groups: [] });
  menu.prompt.mockResolvedValueOnce(npub);
  menu.confirm.mockResolvedValueOnce(true);
  menu.execute.mockImplementationOnce(async () => menu.responses.binding)
    .mockImplementationOnce(async () => { throw new Error("/marmot control stopped while inviting"); });
  expect(await menu.dispatch("/marmot")).toEqual(["binding", `control ${npub}`]);
  expect(menu.confirm.mock.calls[0][0].message).not.toContain("This replaces");
  expect(menu.execute.mock.calls.at(-1)![0].expectedProfile).toBe(null);
  expect(menu.alert.mock.calls[0][0]).toEqual({ title: "Phone control incomplete", message: "/marmot control stopped while inviting" });
});
