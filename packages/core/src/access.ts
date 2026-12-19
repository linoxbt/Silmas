/**
 * Who may do what. People get a role in an organization; API tokens get scopes. Both map onto the
 * same three abilities, so the dashboard and the REST API apply one rule.
 *
 *   read   see projects, runs, findings and transcripts
 *   run    start, cancel and retry runs, suggest tasks, give feedback on findings
 *   admin  create projects, manage secrets, tokens and webhooks
 */
export const TOKEN_SCOPES = ["read", "run", "admin"] as const;
export type Scope = (typeof TOKEN_SCOPES)[number];

export const ROLES = ["owner", "admin", "member", "viewer"] as const;
export type Role = (typeof ROLES)[number];

const ROLE_SCOPES: Record<Role, Scope[]> = {
  owner: ["read", "run", "admin"],
  admin: ["read", "run", "admin"],
  member: ["read", "run"],
  viewer: ["read"],
};

/** Abilities of a role; an unknown role reads only. */
export const scopesForRole = (role: string | null | undefined): Scope[] => ROLE_SCOPES[(role ?? "viewer") as Role] ?? ["read"];

/** Normalise stored token scopes: unknown values are dropped, admin and run imply read. */
export function normalizeScopes(raw: unknown): Scope[] {
  const given = new Set((Array.isArray(raw) ? raw : []).filter((s): s is Scope => (TOKEN_SCOPES as readonly string[]).includes(s as string)));
  if (given.has("admin") || given.has("run")) given.add("read");
  return TOKEN_SCOPES.filter((s) => given.has(s));
}

/** The role a dashboard sign-in with an API token acts as. */
export function roleForScopes(scopes: Scope[]): Role {
  if (scopes.includes("admin")) return "admin";
  if (scopes.includes("run")) return "member";
  return "viewer";
}

export const can = (scopes: readonly Scope[], need: Scope) => scopes.includes(need);

/** Longest a token can live, and the default when none is asked for. */
export const TOKEN_MAX_DAYS = 365;
export const TOKEN_DEFAULT_DAYS = 90;

export function tokenExpiry(days: number | null | undefined, now = new Date()): Date | null {
  if (days === null) return null;
  const d = Math.min(Math.max(Math.round(days ?? TOKEN_DEFAULT_DAYS), 1), TOKEN_MAX_DAYS);
  return new Date(now.getTime() + d * 86_400_000);
}
