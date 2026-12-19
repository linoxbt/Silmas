import { lookup } from "node:dns/promises";
import { lookup as lookupCb, type LookupAddress } from "node:dns";
import { Agent, fetch as undiciFetch } from "undici";
import { isIP } from "node:net";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { onNetlify } from "./blob";

/**
 * The hosted service (Netlify, or any deployment that sets SILMAS_HOSTED=1) runs other people's
 * repositories. Local runs (the CLI, development) run the user's own and may do more.
 */
export const hostedMode = (env: NodeJS.ProcessEnv = process.env) => env.SILMAS_HOSTED === "1" || (env.SILMAS_HOSTED !== "0" && onNetlify(env));

/**
 * Join a repository-relative path to a checkout root, refusing absolute paths and anything that
 * leaves the root (`../`). Paths in repository config are untrusted: a pull request writes them.
 */
export function insideRoot(root: string, rel: string, what = "path"): string {
  if (typeof rel !== "string" || rel.includes("\0")) throw new Error(`${what} is not a valid path`);
  if (isAbsolute(rel) || /^[a-zA-Z]:[\\/]/.test(rel)) throw new Error(`${what} must be relative to the repository root: ${rel}`);
  const base = resolve(root);
  const full = resolve(base, rel);
  const r = relative(base, full);
  if (r === ".." || r.startsWith(`..${sep}`) || isAbsolute(r)) throw new Error(`${what} leaves the repository: ${rel}`);
  return full;
}

/* -------------------------------------- outbound URLs -------------------------------------- */

const v4 = (ip: string) => ip.split(".").map(Number) as [number, number, number, number];

/** Loopback, private, link-local, CGNAT, multicast, reserved and cloud metadata addresses. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const [a, b] = v4(ip);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (kind === 6) {
    const h = ipv6Hextets(ip);
    if (!h) return true;
    const embedded = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    const zero = (from: number, to: number) => h.slice(from, to).every((x) => x === 0);
    if (zero(0, 8)) return true; // ::
    if (zero(0, 7) && h[7] === 1) return true; // ::1
    if (zero(0, 5) && h[5] === 0xffff) return isPrivateAddress(embedded(h[6]!, h[7]!)); // ::ffff:a.b.c.d (mapped)
    if (zero(0, 6)) return isPrivateAddress(embedded(h[6]!, h[7]!)); // ::a.b.c.d (compatible)
    if (zero(0, 4) && h[4] === 0xffff && h[5] === 0) return isPrivateAddress(embedded(h[6]!, h[7]!)); // ::ffff:0:a.b.c.d
    if (h[0] === 0x64 && h[1] === 0xff9b) return isPrivateAddress(embedded(h[6]!, h[7]!)); // NAT64 64:ff9b::/96 and /48
    if (h[0] === 0x2002) return isPrivateAddress(embedded(h[1]!, h[2]!)); // 6to4
    if (h[0] === 0x2001 && h[1] === 0) return true; // Teredo tunnels to anything
    if (h[0] === 0x2001 && h[1] === 0xdb8) return true; // documentation
    if (h[0] === 0x100 && zero(1, 4)) return true; // discard 100::/64
    const top = h[0]!;
    return (top & 0xfe00) === 0xfc00 || (top & 0xffc0) === 0xfe80 || (top & 0xffc0) === 0xfec0 || (top & 0xff00) === 0xff00;
  }
  return true;
}

/** The eight 16-bit groups of an IPv6 address (an embedded dotted IPv4 tail included), or null. */
function ipv6Hextets(ip: string): number[] | null {
  let x = ip.toLowerCase().replace(/%.*$/, "");
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(x);
  if (tail) {
    const [a, b, c, d] = tail.slice(1).map(Number) as [number, number, number, number];
    x = x.slice(0, tail.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = x.split("::");
  if (halves.length > 2) return null;
  const part = (p: string) => (p ? p.split(":").map((g) => parseInt(g, 16)) : []);
  const head = part(halves[0]!);
  const rest = halves.length === 2 ? part(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const out = [...head, ...Array(Math.max(0, fill)).fill(0), ...rest];
  return out.length === 8 && out.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? out : null;
}

export interface UrlPolicy {
  /** allow http:// and private or loopback hosts (local runs, tests). Default: allowed unless hosted. */
  allowPrivate?: boolean;
  /** resolve host names (injectable for tests) */
  resolve?: (host: string) => Promise<string[]>;
}

const defaultResolve = async (host: string) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/**
 * Throws unless `url` is safe for the server to fetch: https, a public host, and every address it
 * resolves to public. On local runs (not hosted) any http(s) URL is allowed.
 */
export async function assertPublicUrl(url: string, policy: UrlPolicy = {}): Promise<URL> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`not a valid URL: ${url}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`only http(s) URLs are allowed: ${url}`);
  if (u.username || u.password) throw new Error(`URLs with credentials are not allowed: ${u.host}`);
  const allowPrivate = policy.allowPrivate ?? !hostedMode();
  if (allowPrivate) return u;
  if (u.protocol !== "https:") throw new Error(`only https URLs are allowed: ${url}`);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) throw new Error(`private hosts are not allowed: ${host}`);
  const addrs = isIP(host) ? [host] : await (policy.resolve ?? defaultResolve)(host).catch(() => [] as string[]);
  if (!addrs.length) throw new Error(`could not resolve ${host}`);
  if (addrs.some(isPrivateAddress)) throw new Error(`private addresses are not allowed: ${host}`);
  return u;
}

/**
 * A connection pool that checks each address again at connect time, the one actually dialled. A host
 * that resolved to a public address when assertPublicUrl looked can't switch to a private one between
 * the check and the request (DNS rebinding).
 */
let pinnedAgent: Agent | undefined;
type LookupCb = (err: Error | null, address: string | LookupAddress[], family?: number) => void;
/** The connect-time lookup: resolves as usual, then refuses if any address is private. */
export function publicOnlyLookup(dnsLookup: typeof lookupCb = lookupCb) {
  return (host: string, opts: object, cb: LookupCb) =>
    dnsLookup(host, { ...opts, all: true, verbatim: true }, (err, addrs) => {
      if (err) return cb(err, []);
      const list = addrs as unknown as LookupAddress[];
      const bad = list.find((a) => isPrivateAddress(a.address));
      if (bad) return cb(new Error(`private addresses are not allowed: ${host} resolved to ${bad.address}`), []);
      if ((opts as { all?: boolean }).all) return cb(null, list);
      return cb(null, list[0]!.address, list[0]!.family);
    });
}
function publicOnlyAgent(): Agent {
  return (pinnedAgent ??= new Agent({ connect: { lookup: publicOnlyLookup() } as never }));
}

/**
 * fetch() for URLs that come from untrusted config, on the hosted service: the URL is checked, and the
 * connection is pinned to public addresses. Outside hosted mode (or with allowPrivate) it is plain fetch.
 */
export async function publicFetch(url: string, init: RequestInit = {}, policy: UrlPolicy = {}): Promise<Response> {
  await assertPublicUrl(url, policy);
  if (policy.allowPrivate ?? !hostedMode()) return fetch(url, init);
  return (await undiciFetch(url, { ...(init as object), dispatcher: publicOnlyAgent() } as never)) as unknown as Response;
}

export interface SafeFetchOptions extends UrlPolicy {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  init?: RequestInit;
}

/**
 * GET a URL from untrusted config with a host check, a timeout, a size cap and no redirects to
 * private hosts. Returns the body text; non-2xx responses throw.
 */
export async function safeFetchText(url: string, o: SafeFetchOptions = {}): Promise<string> {
  const maxBytes = o.maxBytes ?? 5_000_000;
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    // injected fetch functions (tests, local fixtures) skip the host check
    const init: RequestInit = { ...o.init, redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? 20_000) };
    const res = o.fetchFn ? await o.fetchFn(current, init) : await publicFetch(current, init, o);
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      current = new URL(res.headers.get("location")!, current).toString();
      continue;
    }
    if (!res.ok) throw new Error(`GET ${current} returned ${res.status}`);
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > maxBytes) throw new Error(`${current} is larger than ${maxBytes} bytes`);
    if (!res.body) return await res.text();
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`${current} is larger than ${maxBytes} bytes`);
      }
      parts.push(value);
    }
    return new TextDecoder().decode(Buffer.concat(parts));
  }
  throw new Error(`too many redirects fetching ${url}`);
}
