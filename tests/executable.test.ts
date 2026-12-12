import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundled, bundledEntry, resolveExecutable } from "../src/executable.ts";
import { Marmots } from "../src/marmots.ts";

const entry = () => "/plugin/node_modules/cli/dist/main.js";
const missing = () => undefined;
const bun = { execPath: "/usr/bin/opencode", bun: "1.4.4" };

test("the plugin option, then MARMOTS_BINARY, then the bundled CLI selects the executable", () => {
  const env = { MARMOTS_BINARY: "/opt/marmots" };
  expect(resolveExecutable("marmots", "/project", env, entry, bun)).toEqual({ command: "marmots", args: [], source: "external" });
  expect(resolveExecutable("./bin/marmots", "/project", env, entry, bun).command).toBe("/project/bin/marmots");
  expect(resolveExecutable(undefined, "/project", env, entry, bun)).toEqual({ command: "/opt/marmots", args: [], source: "external" });
  expect(resolveExecutable(undefined, "/project", { MARMOTS_BINARY: " " }, entry, bun).source).toBe("bundled");
  expect(resolveExecutable(undefined, "/project", {}, entry, bun)).toEqual({
    command: "/usr/bin/opencode", args: [entry()], env: { BUN_BE_BUN: "1" }, source: "bundled",
  });
  expect(resolveExecutable("bundled", "/project", env, entry, bun).source).toBe("bundled");
  expect(resolveExecutable(undefined, "/project", { MARMOTS_BINARY: "bundled" }, entry, bun).source).toBe("bundled");
});

test("without a bundled CLI the default falls back to marmots on PATH, but an explicit request fails", () => {
  expect(resolveExecutable(undefined, "/project", {}, missing)).toEqual({ command: "marmots", args: [], source: "external" });
  expect(() => resolveExecutable("bundled", "/project", {}, missing)).toThrow("bundled marmots CLI");
  for (const invalid of ["", "  ", 1, null]) expect(() => resolveExecutable(invalid, "/project", {}, entry)).toThrow();
});

test("Node runs the bundled script without the Bun CLI switch", () => {
  expect(bundled("/cli.js", { execPath: "/usr/bin/node" })).toEqual({ command: "/usr/bin/node", args: ["/cli.js"], env: undefined, source: "bundled" });
});

test("the CLI dependency is installed and runs with the current runtime", async () => {
  const script = bundledEntry();
  expect(script !== undefined && existsSync(script)).toBe(true);
  expect(bundledEntry(() => { throw new Error("not installed"); })).toBeUndefined();
  const home = await mkdtemp(join(tmpdir(), "marmots-bundled-"));
  const previous = process.env.MARMOTS_HOME;
  process.env.MARMOTS_HOME = home;
  try {
    // Without autostart, as for sidebar refreshes: reading status must not start a daemon.
    const client = new Marmots("sample", resolveExecutable(undefined, home, {}), undefined, false);
    expect(await client.profileDirectoryMissing() as boolean).toBe(true);
    expect(existsSync(join(home, "profiles", "sample"))).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.MARMOTS_HOME;
    else process.env.MARMOTS_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});
