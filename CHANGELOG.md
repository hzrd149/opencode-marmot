# Unreleased

- Connect a session to your phone in one step with `/marmot control <npub|nip05>` (**Session → Control from phone**): create a temporary per-session identity and a group named after the session, invite the owner, and trust them. NIP-05 addresses are resolved and shown as an `npub` for confirmation. Reruns resume or reuse earlier steps, and a partial failure reports what exists without trusting the owner.
- Bundle the `marmots` CLI: the plugin depends on `@internet-privacy/marmots-cli` and runs it with OpenCode's Bun runtime, so `/marmot` works without installing `marmots` or starting its daemon. The default changes from `marmots` on `PATH` to `bundled`. To keep a separately installed CLI, set the `binary` option or `MARMOTS_BINARY` to `marmots` or its path.

# 0.1.1

- Delete the selected local identity from **Identities → Delete selected identity** or `/marmot delete`. Type the profile name to confirm removal of its signer, local messages, group state, and cached media.
- Deletion clears session attachments and mention cursors. Sessions that missed the deletion recover on sidebar refresh, without mistaking a stopped daemon for a deleted identity.

# 0.1.0

- Manage persistent Marmot identities and session-specific group attachments through `/marmot`. Share a relay-hinted `nprofile` by QR or clipboard, review invitations, and accept and attach in one step.
- Create and administer groups, configure their metadata, relays and Blossom servers, and exchange encrypted project files.
- Wake a session on mentions or direct replies with inline message context. Trusted senders are opt-in; an unlisted sender's message remains group discussion.
- Reply to individual messages and send or inspect reactions with the standard Marmots 0.10 release. When upgrading, [restart the profile daemon](README.md#connect-an-agent) to pick up the new commands.
