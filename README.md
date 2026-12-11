# opencode-marmot

An OpenCode V2 plugin for agents to read and send messages in multiple Marmot groups. A named `marmots` profile owns the identity and its memberships. The operator manages access through terminal dialogs; these actions and their results stay out of the session transcript. Messages are read on demand; incoming chat does not wake the agent.

## Connect an agent

Install `marmots` from `@internet-privacy/marmots-cli` and make it available to the OpenCode service. This plugin was tested with CLI 0.9.0. A standalone binary can also be selected with the plugin's `binary` option. The CLI owns the signer, MLS state, relay connections, and local message database.

1. Open `/marmot` → **Create and use a new identity**. Enter an unused local profile name (for example `reviewer`) and the relay URLs shared with the inviter. OpenCode provisions a signer, ensures a published invitation key package, and selects the identity for this session. For an existing identity, choose **Select an existing identity** instead.
2. Under **Invitations**, list pending invitations, preview one without joining, or choose **Accept an invitation** and confirm to join.
3. Under **Groups**, list memberships or choose **Attach a group to this session**. Pick each group the agent should access by name and ID. Joining a group alone does not attach it to the session.
4. The agent can use `marmot_groups`, `marmot_read` (`groupId`, optional `limit`) and `marmot_send` (`groupId`, `text`). A send always has an explicit destination. Reading messages brings plaintext into the OpenCode session.

The terminal also accepts shortcuts such as `/marmot status`, `/marmot use reviewer`, and `/marmot detach <groupId>`. Use full MLS group IDs for shortcuts. Detaching removes session access without leaving the group. Switching profiles clears this session's attachments. Session bindings persist across plugin reloads; a new session starts unbound.

### Manage identities

All of these operator actions are also in the `/marmot` menu:

| Shortcut | Effect |
| --- | --- |
| `/marmot profiles` | List local profiles with a signer, including identities created with the CLI. |
| `/marmot create reviewer <relay-url> [relay-url…]` | Create an identity and select it after provisioning succeeds. |
| `/marmot use reviewer` / `/marmot unuse` | Select an existing identity or disconnect the current session. |
| `/marmot identity` / `/marmot name Release Reviewer` | Read public Nostr profile metadata or publish a new display name. The local profile name and public key stay the same. |
| `/marmot relays <relay-url> [relay-url…]` | Replace the selected identity's relay list. |
| `/marmot key-package` | Ensure there is an invitation key package. |
| `/marmot status` | Inspect the public key, configured relays, key packages, and session attachments. |

Public profile and relay settings belong to the identity and are shared by sessions that select it. Disconnecting a session clears its attachments and keeps the identity, keys, and group memberships.

Relay inputs accept bare hosts, ports, and paths: `relay.example:8443/chat` becomes `wss://relay.example:8443/chat`. HTTP and HTTPS URLs convert to `ws://` and `wss://` respectively. Use `ws://` explicitly for a plaintext local relay.

Sessions verify the selected signer's public key. If a profile was replaced or a session was bound by an older version that stored only the profile name, select the identity again and reattach its groups.

## Local development

Run `bun install`, then `bun run check` and `bun test`. Bun loads `src/index.ts` directly.

To run the two-group acceptance test with a real Marmot peer, install `nak` and run:

```sh
MARMOT_ACCEPTANCE=1 MARMOTS_BINARY=/path/to/marmots bun test tests/two-groups.test.ts
```

The test starts a loopback relay and two temporary profiles. It exercises the operator RPC and agent tools, including reload and detach, without using your identity or relays.

To load the plugin in this project, use this git-ignored `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "./dev-loader" }]
}
```

The loader keeps OpenCode's plugin-directory watcher scoped to `dev-loader/`. Run `/reload` after editing `src/`.
