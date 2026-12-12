import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** How to start the `marmots` CLI: a command, the arguments before the CLI's own, and extra environment. */
export interface Executable {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** `bundled` runs the CLI installed with this plugin; `external` runs a configured or `PATH` executable. */
  readonly source: "bundled" | "external";
}

export const BUNDLED = "bundled";
const cliPackage = "@internet-privacy/marmots-cli";

export function external(command: string): Executable {
  return { command, args: [], source: "external" };
}

/** Locates the `marmots` entry script of the CLI package installed as this plugin's dependency. */
export function bundledEntry(require: (id: string) => string = createRequire(import.meta.url).resolve) {
  let manifest: string;
  try {
    manifest = require(`${cliPackage}/package.json`);
  } catch {
    return undefined;
  }
  const { bin } = JSON.parse(readFileSync(manifest, "utf8")) as { bin?: string | Record<string, string> };
  const entry = typeof bin === "string" ? bin : bin?.marmots;
  return typeof entry === "string" ? join(dirname(manifest), entry) : undefined;
}

/**
 * Runs a CLI script with the current runtime. OpenCode is a compiled Bun executable whose
 * `process.execPath` is `opencode` itself; `BUN_BE_BUN=1` makes it behave as the `bun` CLI.
 * The CLI starts its daemon with its own `process.execPath`, which inherits this environment.
 */
export function bundled(entry: string, runtime: { execPath: string; bun?: string } = {
  execPath: process.execPath, bun: process.versions.bun,
}): Executable {
  return { command: runtime.execPath, args: [entry], env: runtime.bun ? { BUN_BE_BUN: "1" } : undefined, source: "bundled" };
}

/**
 * Resolution order: the `binary` plugin option, then `MARMOTS_BINARY`, then the bundled CLI.
 * Either setting may name `bundled` explicitly. A bare name is looked up on `PATH`; a path is
 * resolved against the project directory. Without a bundled CLI, `marmots` on `PATH` is used.
 */
export function resolveExecutable(option: unknown, directory: string, env: Readonly<Record<string, string | undefined>> = process.env,
  entry: () => string | undefined = () => bundledEntry(), runtime?: { execPath: string; bun?: string }): Executable {
  if (option !== undefined && (typeof option !== "string" || !option.trim()))
    throw new Error("binary must be an executable name or path, or \"bundled\".");
  const configured = option ?? (env.MARMOTS_BINARY?.trim() || undefined);
  if (configured !== undefined && configured !== BUNDLED)
    return external(configured.includes("/") && !isAbsolute(configured) ? resolve(directory, configured) : configured);
  const script = entry();
  if (script) return bundled(script, runtime);
  if (configured === BUNDLED) throw new Error(`The bundled marmots CLI (${cliPackage}) is not installed.`);
  return external("marmots");
}
