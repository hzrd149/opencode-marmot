import { expect, mock, test } from "bun:test";
import type { Context, KeymapCommand, KeymapLayer } from "@opencode/plugin/tui/context";
import { MarmotOperator } from "opencode-marmot/rpc";
import tui from "opencode-marmot/tui";

const sessionID = "ses_marmot";
const location = { directory: "/projects/marmot" };
const replies: Record<string, string> = {
  binding: JSON.stringify({ profile: "reviewer", groups: ["ab12"] }),
  help: "/marmot use <profile>\n/marmot status",
  status: JSON.stringify({
    profile: "reviewer",
    identity: { pubkey: "operator-pubkey", relays: ["wss://relay.example"], keyPackages: [] },
    attached: ["ab12"],
  }),
  groups: JSON.stringify([{ groupId: "ab12", name: "Review", status: "active" }, { groupId: "cd34", name: "Build", status: "active" }]),
  "attach cd34": "Attached",
  "detach ab12": "Detached",
  "use builder": "Profile selected",
  profiles: JSON.stringify(["reviewer", "builder"]),
  identity: JSON.stringify({ display_name: "Build Operator" }),
  "create builder wss://one.example wss://two.example": "Profile created",
  unuse: "Detached profile",
  "name Build Operator": "Name published",
  "relays wss://one.example wss://two.example": "Relays updated",
  "key-package": "Key package published",
  "accept invite-1": "{}",
  invites: JSON.stringify([{ inviteId: "invite-1" }]),
  "preview invite-1": JSON.stringify({ inviteId: "invite-1", groupId: "cd34", relays: [] }),
};

async function host(...choices: string[]) {
  const responses = { ...replies };
  const commands: KeymapCommand[] = [];
  const alert = mock(async (_options: { title: string; message: string }) => {});
  const select = mock(async (_options: { title: string; options: { title: string; value: string; disabled?: boolean }[] }) => choices.shift());
  const confirm = mock(async (_options: { message: string }) => false);
  const prompt = mock(async (): Promise<string | undefined> => undefined);
  const toast = mock((_options: { variant: string }) => {});
  const sessionAccess = mock(() => { throw new Error("Unexpected session client access"); });
  const execute = mock(async (input: { sessionID: string; text: string; expectedProfile?: string | null }, options: { location: typeof location }) => {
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
        return { execute };
      },
      get session() { return sessionAccess(); },
    },
    data: { session: { get: () => ({ location }) } },
    ui: {
      router: { current: () => ({ type: "session", sessionID }) },
      dialog: { alert, select, confirm, prompt },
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
  return { dispatch, select, alert, confirm, prompt, responses, execute };
}

test("bare /marmot opens the session menu and dismissing it only reads the binding", async () => {
  const ui = await host();
  expect(await ui.dispatch("/marmot")).toEqual(["binding"]);
  const [[menu]] = ui.select.mock.calls;
  expect(menu.title).toContain("reviewer");
  expect(menu.options.map(({ value }) => value).sort()).toEqual(["accept", "attach", "binding", "create", "detach", "groups", "help", "identity", "invites", "key-package", "name", "preview", "profiles", "relays", "status", "unuse", "use"]);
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
  const profile = await host("use");
  expect(await profile.dispatch("/marmot")).toEqual(["binding", "profiles"]);
  expect(profile.select.mock.calls[1][0].options.map(({ value }) => value)).toEqual(["reviewer", "builder"]);
  expect(profile.prompt).not.toHaveBeenCalled();

  const groups = await host("detach");
  expect(await groups.dispatch("/marmot")).toEqual(["binding", "groups"]);
  expect(groups.select.mock.calls[1][0].options[0].title).toContain("Review");
});

test("declining the visible invite preview never accepts or attaches the group", async () => {
  const ui = await host("accept", "invite-1");
  expect(await ui.dispatch("/marmot")).toEqual(["binding", "invites", "preview invite-1"]);
  const [[preview]] = ui.confirm.mock.calls;
  expect(preview.message).toContain("invite-1");
  expect(preview.message).toContain("cd34");
});

test("every shortcut can be executed from the menu without typing a command or ID", async () => {
  for (const action of ["binding", "help", "status", "groups", "invites", "identity", "profiles"]) {
    const ui = await host(action);
    expect(await ui.dispatch("/marmot")).toEqual(["binding", action]);
    expect(ui.alert).toHaveBeenCalledTimes(1);
  }
  const profile = await host("use", "builder");
  profile.confirm.mockResolvedValueOnce(true);
  expect(await profile.dispatch("/marmot")).toEqual(["binding", "profiles", "use builder"]);
  for (const selection of ["attach cd34", "detach ab12"]) {
    const ui = await host(selection.split(" ")[0], selection);
    ui.confirm.mockResolvedValueOnce(true);
    expect(await ui.dispatch("/marmot")).toEqual(["binding", "groups", selection]);
    expect(ui.select.mock.calls[1][0].options.some((option) => option.value === selection)).toBe(true);
  }
  const preview = await host("preview", "invite-1");
  expect(await preview.dispatch("/marmot")).toEqual(["binding", "invites", "preview invite-1"]);
  expect(preview.confirm).not.toHaveBeenCalled();
  const accept = await host("accept", "invite-1");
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
  expect(enabled.map(({ value }) => value).sort()).toEqual(["binding", "create", "help", "profiles", "use"]);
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
    const ui = await host(action);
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
