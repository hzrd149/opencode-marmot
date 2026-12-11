import { expect, test } from "bun:test";
import { parseSettings } from "../src/settings.ts";

test("plugin settings supply validated creation and session defaults", () => {
  expect(parseSettings({})).toEqual({ relays: [], mediaServers: [], mentions: true, readLimit: 20, trustedUsers: [] });
  expect(parseSettings({ relays: ["r.example", "wss://r.example"], mediaServers: ["https://media.example"],
    mentions: false, readLimit: 5 })).toEqual({ relays: ["wss://r.example"],
    mediaServers: ["https://media.example/"], mentions: false, readLimit: 5, trustedUsers: [] });
  for (const invalid of [{ relays: "relay.example" }, { mediaServers: ["file:///tmp"] },
    { mediaServers: ["https://me:password@host"] }, { readLimit: 101 }, { mentions: "off" }, { trustedUsers: ["npub1invalid"] }])
    expect(() => parseSettings(invalid)).toThrow();
});
