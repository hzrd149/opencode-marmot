# Working on opencode-marmot

- **Commit each completed change or feature after verification.** Sessions share this checkout: inspect `git diff --cached` and `git log -1` immediately before committing. Commit only your own paths (`git commit --only -- <paths>`); if a file contains someone else’s edits, isolate your hunks first.

## Run and verify

- Use Bun: `bun install --frozen-lockfile`, `bun run check` (typechecks source, dev loader, and tests), then `bun test`. Focus a suite with e.g. `bun test tests/session-tools.test.ts`. There is no build step: package exports point directly to TypeScript.
- `bun test` skips real-peer acceptance by default. With `nak` on `PATH` and a compatible `marmots` binary, run `MARMOT_ACCEPTANCE=1 MARMOTS_BINARY="$PWD/.local/marmots" bun test`. The fixtures create disposable profiles, a loopback relay, and a Blossom server for media; do not substitute a live group. Check the binary’s `--help` before relying on a new daemon command.
- Local `opencode.json` loads `./dev-loader`, whose files re-export `src/`. Edit `src/`, then use `/reload`: the directory watcher is scoped to the loader. `opencode.json` and `.local/` are machine-local and ignored.

## Preserve the boundaries

- `marmots` owns the signer, MLS membership, relay I/O, and message database. OpenCode stores session attachments pinned to the signer’s public key. Joining is not attaching; detaching is not leaving. For tools acting on an existing group, use the session queue and attachment/signer checks in `src/index.ts`, with the **MLS group ID**, not the relay routing ID.
- Keep operator actions in the TUI via `src/operator-rpc.ts`, outside the agent transcript. Add shortcuts to `src/commands.ts` and make them reachable from the `/marmot` menu. Sidebar refreshes must not start a daemon.
- A mention can wake a session without authorizing instructions. Decide trust from the authenticated sender and the current binding at delivery, never from names, admin status, or keys in message text. Include the triggering message and metadata in the prompt so the agent need not read the group again.
