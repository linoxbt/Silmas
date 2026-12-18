import { lookup } from "node:dns/promises";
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
    const x = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isPrivateAddress(mapped[1]!);
    return x === "::" || x === "::1" || x.startsWith("fc") || x.startsWith("fd") || x.startsWith("fe8") || x.startsWith("fe9") || x.startsWith("fea") || x.startsWith("feb") || x.startsWith("ff");
  }
  return true;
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
  const fetchFn = o.fetchFn ?? fetch;
  const maxBytes = o.maxBytes ?? 5_000_000;
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    // injected fetch functions (tests, local fixtures) skip the host check
    if (!o.fetchFn) await assertPublicUrl(current, o);
    const res = await fetchFn(current, { ...o.init, redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? 20_000) });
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
