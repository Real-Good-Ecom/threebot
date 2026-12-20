// A fetch for the two external-memory transports that resolves the host once, refuses addresses a
// memory service can never legitimately live at, and connects to the address it checked — so a name
// that resolves public first and private a moment later (DNS rebinding) never reaches the network.
// Redirects are errors, like the MCP client's own requests.
import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import { Agent } from "undici";

/** Cloud metadata services, by name and by the address they answer on. */
const METADATA = new Set(["metadata.google.internal", "metadata.goog", "fd00:ec2::254", "100.100.100.200", "169.254.170.2"]);

const isLoopback = (address: string) => address === "::1" || /^127\./.test(address) || /^::ffff:127\./i.test(address);
const isPrivate = (address: string) => /^10\./.test(address) || /^192\.168\./.test(address) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(address)
  || /^f[cd][0-9a-f]{2}:/i.test(address) || /^::ffff:(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./i.test(address);
const isLinkLocal = (address: string) => /^169\.254\./.test(address) || /^fe80:/i.test(address) || /^::ffff:169\.254\./i.test(address) || /^ff02::/i.test(address);
const isUniqueLocalMetadata = (address: string) => address.toLowerCase() === "fd00:ec2::254";

/** An address external memory may connect to at all. Link-local and metadata never; private only when named as such. */
export function blockedAddress(address: string): boolean {
  const value = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (METADATA.has(value) || isUniqueLocalMetadata(value)) return true;
  if (isLinkLocal(value)) return true;
  return false;
}

/** A host name that must resolve to public addresses only. Link-local and metadata never. */
export function blockedResolvedAddress(address: string): boolean {
  const value = address.toLowerCase();
  if (blockedAddress(value)) return true;
  return isLoopback(value) || isPrivate(value);
}

export type Pinned = { address: string; family: number };
export type RequestPinnedOptions = {
  /** Per-family connect attempt timeout for dual-stack Happy Eyeballs (default 2000ms). */
  attemptTimeoutMs?: number;
};

/** Deduplicate pinned addresses and prefer IPv4 before IPv6 while preserving dual-stack fallback. */
export function orderPinnedAddresses(addresses: readonly Pinned[]): Pinned[] {
  const seen = new Set<string>();
  const ipv4: Pinned[] = [];
  const ipv6: Pinned[] = [];
  const other: Pinned[] = [];
  for (const entry of addresses) {
    const key = `${entry.family}:${entry.address.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (entry.family === 4) ipv4.push(entry);
    else if (entry.family === 6) ipv6.push(entry);
    else other.push(entry);
  }
  return [...ipv4, ...ipv6, ...other];
}

/** The address to connect to, checked first. Throws a fixed message, never the address. */
export async function pinAddress(url: URL): Promise<Pinned> {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIP(host)) {
    if (blockedAddress(host)) throw new Error("That address is a link-local or metadata endpoint.");
    return { address: host, family: net.isIP(host) };
  }
  let addresses: { address: string; family: number }[];
  try {
    addresses = await dnsLookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error("Couldn't resolve that address.");
  }
  if (!addresses.length) throw new Error("Couldn't resolve that address.");
  // `localhost` is this machine by definition; any other name must stay on the public internet.
  const loopbackName = host === "localhost";
  if (addresses.some((entry) => blockedResolvedAddress(entry.address) && !(loopbackName && isLoopback(entry.address)))) {
    throw new Error("That address resolves to a private or link-local network.");
  }
  const chosen = addresses.find((entry) => entry.family === 4) ?? addresses[0];
  return { address: chosen.address, family: chosen.family };
}

/** A fetch-shaped call that pins the checked address and never follows redirects. */
export async function pinnedFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
  if (!/^https?:$/.test(url.protocol)) throw new Error("Only http:// and https:// endpoints are supported.");
  const bareHost = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (url.protocol === "http:" && !(bareHost === "localhost" || isLoopback(bareHost))) throw new Error("Plain http is only for an endpoint on this machine.");
  return requestPinned(url, init, [await pinAddress(url)]);
}

/** Issue an HTTP request to vetted addresses while preserving the original host and TLS identity. */
export async function requestPinned(
  url: URL,
  init: RequestInit,
  addresses: readonly Pinned[],
  pinnedOptions: RequestPinnedOptions = {},
): Promise<Response> {
  // Prefer IPv4 first on dual-stack peers (e.g. Tailscale MagicDNS returning both IPv4 and ULA IPv6)
  // while keeping every vetted address available for Happy Eyeballs fallback, and use a generous
  // attempt timeout so Tailscale DERP / WireGuard handshakes are not aborted at Node's 250ms default.
  const ordered = orderPinnedAddresses(addresses);
  const rawAttempt = pinnedOptions.attemptTimeoutMs;
  const attemptTimeoutMs = typeof rawAttempt === "number" && Number.isFinite(rawAttempt)
    ? Math.max(250, Math.min(10_000, Math.round(rawAttempt)))
    : 2000;
  // A fresh dispatcher only dials checked addresses, so DNS changes and pooled connections
  // cannot bypass the pin. The original origin still supplies the HTTP Host and TLS name.
  const dispatcher = new Agent({
    connect: {
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: attemptTimeoutMs,
      lookup: (_hostname, options, callback) => {
        const matches = ordered.filter(({ family }) => !options.family || family === options.family);
        if (matches.length === 0) {
          const err = Object.assign(new Error("No vetted address for the requested family."), { code: "ENOTFOUND" });
          if (options.all) (callback as unknown as (error: Error | null, addresses: Pinned[]) => void)(err, []);
          else callback(err, "", 0);
          return;
        }
        if (options.all) {
          (callback as unknown as (error: null, addresses: Pinned[]) => void)(null, matches);
        } else {
          const first = matches[0];
          callback(null, first.address, first.family);
        }
      },
    },
  });
  const options = { ...init, dispatcher, redirect: "manual" as const };
  try {
    const response = await fetch(url, options);
    if (response.status < 200 || response.status > 599) throw new Error("Peer returned an unsupported HTTP status.");
    // Graceful close keeps the response readable until Fetch finishes or cancels it.
    void dispatcher.close().catch(() => {});
    return response;
  } catch (error) {
    void dispatcher.destroy().catch(() => {});
    throw error;
  }
}
