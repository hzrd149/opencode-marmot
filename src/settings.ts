import { relayUrls } from "./marmots.ts";
import { trustedNpubs } from "./mentions.ts";

export function parseSettings(options: Readonly<Record<string, unknown>>) {
  const { relays = [], mediaServers = [], mentions = true, readLimit = 20 } = options;
  if (!Array.isArray(relays) || !relays.every(url => typeof url === "string"))
    throw new Error("relays must be an array of relay hosts or URLs.");
  if (!Array.isArray(mediaServers)) throw new Error("mediaServers must be an array of Blossom URLs.");
  const endpoints = mediaServers.map(value => {
    if (typeof value !== "string" || !/^https?:\/\/[^/]/i.test(value) ||
      /[\s\\?#]/.test(value) || !URL.canParse(value))
      throw new Error("mediaServers must contain HTTP(S) URLs without queries or fragments.");
    const url = new URL(value);
    if (url.username || url.password) throw new Error("mediaServers must not contain credentials.");
    return url.href;
  });
  if (typeof mentions !== "boolean") throw new Error("mentions must be true or false.");
  if (typeof readLimit !== "number" || !Number.isInteger(readLimit) || readLimit < 1 || readLimit > 100)
    throw new Error("readLimit must be an integer from 1 to 100.");
  return { relays: relays.length ? relayUrls(relays) : [], mediaServers: [...new Set(endpoints)], mentions, readLimit,
    trustedUsers: trustedNpubs(options.trustedUsers === undefined ? [] : options.trustedUsers) };
}
