import { bech32, hex } from "@scure/base";
import { encode } from "uqr";

export function shareIdentity(pubkey: unknown, relays: string[] = []) {
  if (typeof pubkey !== "string" || !/^[\da-f]{64}$/i.test(pubkey)) {
    throw new Error("Cannot share this identity: invalid public key.");
  }
  // NIP-19: type 0 carries the 32-byte public key; each type 1 is one UTF-8 relay hint.
  const tlv = [0, 32, ...hex.decode(pubkey)];
  const encoder = new TextEncoder();
  for (const relay of new Set(relays)) {
    const bytes = encoder.encode(relay);
    // Keep whole hints that fit both the one-byte TLV length and MDK's
    // 1023-character reference limit (630 payload bytes plus Bech32 framing).
    if (bytes.length > 255 || tlv.length + 2 + bytes.length > 630) continue;
    tlv.push(1, bytes.length, ...bytes);
  }
  const nprofile = bech32.encode("nprofile", bech32.toWords(Uint8Array.from(tlv)), 1023);
  const { data, size } = encode(nprofile, { border: 4, ecc: "M" });
  const rows: string[] = [];
  // Two square modules per terminal cell. Pad the odd last row with white.
  for (let y = 0; y < size; y += 2) {
    rows.push(data[y].map((top, x) => {
      const bottom = data[y + 1]?.[x];
      return top ? (bottom ? "█" : "▀") : (bottom ? "▄" : " ");
    }).join(""));
  }
  return { nprofile, rows, width: size };
}
