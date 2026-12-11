import { expect, test } from "bun:test";
import { bech32, hex } from "@scure/base";
import { Marmots } from "../src/marmots";
import { mentionsPubkey, withMentions } from "../src/mentions";

const key = "ab".repeat(32);
const other = "cd".repeat(32);
const bytes = hex.decode(key);
const npub = bech32.encode("npub", bech32.toWords(bytes));
const otherNpub = bech32.encode("npub", bech32.toWords(hex.decode(other)));

function profile(...tlv: number[]) {
  return bech32.encode("nprofile", bech32.toWords(Uint8Array.from(tlv)), 1023);
}

const nprofile = profile(1, 3, 119, 115, 115, 0, 32, ...bytes);

test("matches explicit, delimited mentions of the requested identity", () => {
  for (const ref of [`nostr:${npub}`, `@${npub}`, `nostr:${nprofile}`, `@${nprofile}`, `@${key}`]) {
    expect(mentionsPubkey(`Hello (@${otherNpub},\n${ref})!`, key.toUpperCase())).toBe(true);
  }
  expect(mentionsPubkey(`@${npub.toUpperCase()}`, key)).toBe(true);
  for (const text of [npub, nprofile, key, `@${otherNpub}`, `mail@${npub}`, `xnostr:${npub}`,
    `@${npub}b`, `@${npub}_next`, `@${npub}é`, `@@${npub}`, `nostr:${key}`]) {
    expect(mentionsPubkey(text, key)).toBe(false);
  }
});

test("malformed references neither trigger matches nor become outbound mentions", async () => {
  const badChecksum = `${npub.slice(0, -1)}${npub.endsWith("q") ? "p" : "q"}`;
  for (const invalid of [badChecksum, `N${npub.slice(1)}`, bech32.encode("npub", [0, 0]),
    profile(0, 31, ...bytes.slice(1)), profile(0, 32, ...bytes, 1),
    profile(0, 32, ...bytes, 1, 9), profile(0, 32, ...bytes, 0, 32, ...bytes),
    profile(1, 1, 0), key.slice(1), `--${key}`]) {
    expect(mentionsPubkey(`@${invalid}`, key)).toBe(false);
    // The entire list must be valid before spawning the CLI.
    await expect(new Marmots("test", "/nonexistent-cli").send("aa", "hello", [key, invalid]))
      .rejects.toThrow("Invalid mention");
  }
});

test("outbound mentions use canonical NIP-27 text, preserving order and deduplicating aliases", () => {
  const text = "--hello\n世界\n";
  expect(withMentions(text)).toBe(text);
  expect(withMentions(text, [])).toBe(text);
  const result = withMentions(text, [nprofile, key.toUpperCase(), other, npub]);
  expect(result).toBe(`${text}\nnostr:${npub} nostr:${otherNpub}`);
  expect(mentionsPubkey(result, key)).toBe(true);
  expect(mentionsPubkey(result, other)).toBe(true);
});
