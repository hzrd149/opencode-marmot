import { bech32, hex } from "@scure/base";

const hexKey = /^[0-9a-f]{64}$/i;
const referenceLimit = 1023;

export function asNpub(key: string) {
  return bech32.encode("npub", bech32.toWords(hex.decode(key)));
}

export function trustedNpubs(values: unknown): string[] {
  if (!Array.isArray(values)) throw new Error("trustedUsers must be an array of npubs.");
  return [...new Set(values.map(value => {
    const key = typeof value === "string" && /^npub1/i.test(value) && identityKey(value);
    if (!key) throw new Error("Trusted users must be valid npub public keys.");
    return asNpub(key);
  }))];
}

export function identityKey(value: string): string | undefined {
  if (hexKey.test(value)) return value.toLowerCase();
  if (!/^(?:npub|nprofile)1/i.test(value) || value.length > referenceLimit) return;
  const decoded = bech32.decodeUnsafe(value, referenceLimit);
  if (!decoded) return;
  const bytes = bech32.fromWordsUnsafe(decoded.words);
  if (!bytes) return;
  if (decoded.prefix === "npub") return bytes.length === 32 ? hex.encode(bytes) : undefined;
  if (decoded.prefix !== "nprofile") return;

  let key: string | undefined;
  for (let offset = 0; offset < bytes.length;) {
    if (offset + 2 > bytes.length) return;
    const type = bytes[offset++];
    const length = bytes[offset++];
    if (offset + length > bytes.length) return;
    if (type === 0) {
      if (length !== 32 || key !== undefined) return;
      key = hex.encode(bytes.subarray(offset, offset + length));
    }
    offset += length;
  }
  return key;
}

export function mentionsPubkey(content: string, pubkey: string): boolean {
  if (!hexKey.test(pubkey)) return false;
  const target = pubkey.toLowerCase();
  const references = /(?<![\p{L}\p{M}\p{N}_@])(?:[nN][oO][sS][tT][rR]:([A-Za-z0-9]+)|@([A-Za-z0-9]+))(?![\p{L}\p{M}\p{N}_])/gu;
  for (const match of content.matchAll(references)) {
    if (match[1] && hexKey.test(match[1])) continue; // Raw hex is not a NIP-27 URI.
    if (identityKey(match[1] ?? match[2]) === target) return true;
  }
  return false;
}

export function withMentions(text: string, mentions: string[] = []): string {
  const references = new Set<string>();
  for (const mention of mentions) {
    const key = identityKey(mention);
    if (!key) throw new Error("Invalid mention: expected an npub, nprofile or 64-character hex public key");
    references.add(`nostr:${asNpub(key)}`);
  }
  return references.size ? `${text}\n${[...references].join(" ")}` : text;
}
