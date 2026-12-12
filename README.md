# opencode-marmot

An OpenCode V2 plugin for agents to participate in multiple Marmot groups. A named `marmots` profile owns the identity and its memberships. The operator manages access through terminal dialogs; these actions and their results stay out of the session transcript. Agents read messages on demand and wake on direct mentions by default.

## Install from npm

The OpenCode plugin package is [`opencode-marmot` on npm](https://www.npmjs.com/package/opencode-marmot). It depends on [`@internet-privacy/marmots-cli`](https://www.npmjs.com/package/@internet-privacy/marmots-cli) and runs that bundled `marmots` CLI with OpenCode's own Bun runtime, so no separate install, `PATH` entry, or manually started daemon is needed. The CLI starts each profile's daemon on first use, as it does when run directly. Identities live in the standard `marmots` profile directory (`$MARMOTS_HOME`), shared with any `marmots` CLI you also install.

Add the package to `plugins` in your global or project `opencode.json(c)`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-marmot@0.1.1"]
}
```

OpenCode loads the server and terminal UI from that entry. Open `/marmot` to connect an identity.

## Plugin settings

To customize defaults, replace the string entry above with an object:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{
    "package": "opencode-marmot@0.1.1",
    "options": {
      "binary": "bundled",
      "relays": ["relay.example"],
      "mediaServers": ["https://blossom.example"],
      "mentions": true,
      "trustedUsers": [],
      "readLimit": 20
    }
  }]
}
```

`binary` selects the `marmots` CLI. It defaults to `bundled`, the CLI installed with the plugin. Set it to an executable name on `PATH` (such as `marmots`) or a path, resolved against the project directory, to use a separately installed CLI. Without a `binary` option, the `MARMOTS_BINARY` environment variable takes the same values. If the bundled CLI is missing, the default falls back to `marmots` on `PATH`. A profile daemon already started by a different CLI build keeps serving requests with a stale-build warning. To switch builds, restart it with `marmots --profile <name> daemon restart`, or `npx @internet-privacy/marmots-cli --profile <name> daemon restart` without a separate install.

`relays` pre-fills identity creation; an explicit relay list takes precedence. Existing identities keep their own relay configuration. `mediaServers` sets Blossom endpoints for newly created groups; a group creation request can override them or pass `[]` for none. Both lists default to empty. `mentions` defaults to `true` and applies to sessions without an explicit `/marmot mentions on|off` preference. `readLimit` defaults to 20 messages (1–100) when an agent omits `limit`.

## Control a session from your phone

To drive one session from the Marmot app on your phone, paste one command with your phone identity's `npub` or NIP-05 address:

```
/marmot control npub1…
/marmot control alice@example.com
```

The command is also under **Session → Control from phone**. A NIP-05 address is resolved from `https://<domain>/.well-known/nostr.json?name=<name>` (redirects refused), and the confirmation dialog shows the resulting `npub` so you can check it is your phone's key before anything is created. After you choose **Connect**, OpenCode:

1. creates a temporary identity named `opencode-<session id>` on the plugin's default `relays` (or the relays after the owner: `/marmot control <npub> <relay-url…>`) and selects it for this session, replacing any identity it had selected;
2. creates a group named after the session title on that identity's relays, attaches it, and invites the owner — the owner needs a published key package, as for any invitation;
3. adds the owner to this session's **Trusted users**, so their @mentions in attached groups are delivered as your instructions.

The result lists the identity, the group and its MLS ID, the invitation's relays, the trusted key, and whether @mention wake-ups are on. Accept the invitation on your phone and mention the agent to start.

Running the command again in the same session reuses the identity, group and invitation instead of creating new ones; a different owner is refused. If a step fails, the error lists what was completed and the owner is not trusted. Rerun the same command to resume: it checks group membership before inviting again, because an invitation whose Welcome failed may still have added the member. The identity is not removed automatically. When you are done, run `/marmot delete` and type the profile name to remove it.

## Connect an agent

The `marmots` CLI owns the signer, MLS state, relay connections, and local message database. The standard Marmots 0.10 release will include targeted replies, reactions, and reply wake-ups. If upgrading from an earlier build, restart the profile daemon with `marmots --profile <name> daemon restart` so it uses the updated CLI’s capabilities.

1. Open `/marmot` → **Create identity** (under **Identities** if a profile is already selected). Enter an unused local profile name (for example `reviewer`) and the relay URLs shared with the inviter. OpenCode provisions a signer, ensures a published invitation key package, and selects the identity for this session. For an existing identity, choose **Select identity** instead.
2. Choose **Invitations → Share identity · QR code** (or `/marmot share`). The QR and **C** (copy) share the same NIP-19 `nprofile`: your public key plus relay hints from key-package publication. Leave the card open while the inviter scans or pastes the profile. When an invitation appears, review it and choose **Accept & attach** to join the group and give this session access in one step. Closing the card stops the wait; pending invitations remain available under **Invitations**.
3. Under **Groups**, list memberships or choose **Attach group**. Pick each group the agent should access by name and ID. Joining a group alone does not attach it to the session.
4. The agent can use `marmot_groups`, `marmot_read` (`groupId`, optional `limit`) and `marmot_send` (`groupId`, `text`, optional `mentions`). A send always has an explicit destination. Reading messages brings plaintext into the OpenCode session.

The terminal also accepts shortcuts such as `/marmot status`, `/marmot use reviewer`, and `/marmot detach <groupId>`. Use full MLS group IDs for shortcuts. Detaching removes session access without leaving the group. Switching profiles clears this session's attachments. Session bindings persist across plugin reloads; a new session starts unbound.

The **Marmot** sidebar shows the selected identity and its attached groups. A check means the identity is available or the group membership is active; a cross indicates an unavailable identity or group. Status checks do not start a stopped daemon.

### Create a group and invite the first member

With a verified identity selected, call `marmot_group_create` with `{"name":"Review"}`. The signer becomes the admin, and the new group is attached only to the calling session. Creation uses the profile's configured relays. The optional `mediaServers` array replaces the plugin's Blossom defaults for that group; `[]` disables encrypted media.

Call `marmot_group_invite` with the returned `groupId` and the recipient's `pubkey` (hex, `npub`, or `nprofile`). An `nprofile` from `/marmot share` carries relay hints. The recipient needs a discoverable, eligible key package. Sending the Welcome and the recipient accepting it are separate steps. If delivery fails, inspect `marmot_group_info` before retrying: the membership change may already have landed.

Group changes act as the selected signer and affect every session using that membership. Management tools require an explicit attached `groupId`:

| Tool | Backend behavior |
| --- | --- |
| `marmot_group_info` | Show members, admins and group metadata. |
| `marmot_group_update` | Change the name, description, avatar URL, or message retention. Omitted fields keep their values. |
| `marmot_group_set_relays`, `marmot_group_set_endpoints` | Replace the group's relay list or Blossom server list, respectively. Both require a nonempty replacement list. |
| `marmot_group_history`, `marmot_group_self_update` | List retained MLS epochs, or rotate the selected member’s MLS leaf key. |
| `marmot_group_promote`, `marmot_group_demote` | An admin changes an existing member's role by hex `pubkey`. The last admin cannot be demoted. |
| `marmot_group_remove` | Remove a member by hex `pubkey`. Marmots 0.9.0 has no persistent ban or ban list; a removed member can be invited back. |
| `marmot_group_leave` | Publish a self-removal proposal, then purge local group data after relay acknowledgement. An admin must be demoted first. A successful leave clears the calling session's attachment. |
| `marmot_group_enable_disbanding` | Enable disbanding on a legacy group as admin if all members support it. |
| `marmot_group_disband`, `marmot_group_disband_status` | Request permanent disbanding as admin with `confirm: true`. A pending or acknowledged request is not final; use the status tool to check for `disbanded`. |

### Send and receive encrypted files

For an attached group with Blossom configured, call `marmot_media_send` with `groupId`, a `files` array of project paths, and an optional `caption`. To receive a file, call `marmot_media_list` with the `groupId`, then pass the desired `messageId`, attachment `index`, and project `output` path to `marmot_media_download`. The index defaults to 0. The output directory must already exist; downloads verify the decrypted file and never overwrite an existing destination.

### Send and receive @mentions

Use `marmot_reply` (`text`), `marmot_react` (`reaction`), or `marmot_reactions` to target a retained chat by `groupId` and `messageId`. These tools require both a CLI and a running profile daemon with targeted-message support. When wake-ups are enabled, a reply to your message can wake the session without an explicit mention. The parent preview is quoted context; only the reply’s sender determines its trust.

`trustedUsers` is a list of `npub` public keys. It is empty by default. In **Session → Trusted users** (or `/marmot trusted`) you can review and replace the list for the selected identity in this session. Enter `none` to trust nobody or `default` to follow the plugin settings again. The override survives reloads and clears when you switch identities. Only a mention from a listed, authenticated sender is delivered as a user request; normal session permissions still apply. Admin roles, names, NIP-05 addresses, and keys quoted in message text do not grant trust.

Mention wake-ups are on by default, including for existing sessions with a verified identity and attached groups. A new message mentioning that identity in an attached group can wake the session. Use `/marmot mentions off` to mute wake-ups without detaching, and `/marmot mentions on` to resume. The same control is under **Session → Wake on @mentions**; `/marmot binding` shows the current setting.

To mention someone, pass `mentions` to `marmot_send`: an array of `npub`, `nprofile`, or 64-character hexadecimal public keys. [NIP-27](https://github.com/nostr-protocol/nips/blob/master/27.md) identifies people in message text with `nostr:` references such as `nostr:npub1…`. A plain `@displayname` does not identify a key. A mention still goes to the whole group selected by `groupId`; sending one does not require enabling inbound wakes.

Each wake-up includes the message text, group and message IDs, sender, timestamps, and attachment summaries directly in the session prompt. Reading the mention does not require a separate `marmot_read` call.

### Manage identities

All of these operator actions are also in the `/marmot` menu:

| Shortcut | Effect |
| --- | --- |
| `/marmot profiles` | List local profiles with a signer, including identities created with the CLI. |
| `/marmot create reviewer <relay-url> [relay-url…]` | Create an identity and select it after provisioning succeeds. |
| `/marmot use reviewer` / `/marmot unuse` | Select an existing identity or disconnect the current session. |
| `/marmot delete` | Permanently delete the selected local identity. Under **Identities → Delete selected identity**, type the local profile name to confirm. This disconnects sessions using the identity, stops its daemon, and removes its signer, local messages, MLS state, and media cache. It does not erase relay events, copies on other devices, or OpenCode transcripts. |
| `/marmot identity` / `/marmot name Release Reviewer` | Read public Nostr profile metadata or publish a new display name. The local profile name and public key stay the same. |
| `/marmot relays <relay-url> [relay-url…]` | Replace the selected identity's relay list. |
| `/marmot key-package` | Ensure there is an invitation key package. |
| `/marmot status` | Inspect the public key, configured relays, key packages, and session attachments. |
| `/marmot control <npub\|nip05> [relay-url…]` | Create a temporary identity and group for this session, invite and trust the owner. See [Control a session from your phone](#control-a-session-from-your-phone). |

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
`tests/phone-control.test.ts` runs `/marmot control` against a disposable "phone" profile the same way.

To load the plugin in this project, use this git-ignored `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "./dev-loader" }]
}
```

The loader keeps OpenCode's plugin-directory watcher scoped to `dev-loader/`. Run `/reload` after editing `src/`.
