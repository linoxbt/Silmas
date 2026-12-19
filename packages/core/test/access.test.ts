import { describe, expect, it } from "vitest";
import { normalizeScopes, roleForScopes, scopesForRole, tokenExpiry } from "../src";

describe("roles and token scopes (S6, S7)", () => {
  it("maps roles to abilities, reading only when unsure", () => {
    expect(scopesForRole("owner")).toEqual(["read", "run", "admin"]);
    expect(scopesForRole("member")).toEqual(["read", "run"]);
    expect(scopesForRole("viewer")).toEqual(["read"]);
    expect(scopesForRole("superuser")).toEqual(["read"]);
    expect(scopesForRole(undefined)).toEqual(["read"]);
  });

  it("normalises stored scopes and maps them back to a role", () => {
    expect(normalizeScopes(["admin"])).toEqual(["read", "admin"]);
    expect(normalizeScopes(["run", "bogus"])).toEqual(["read", "run"]);
    expect(normalizeScopes("admin")).toEqual([]);
    expect(roleForScopes(["read"])).toBe("viewer");
    expect(roleForScopes(["read", "run"])).toBe("member");
    expect(roleForScopes(["read", "run", "admin"])).toBe("admin");
  });

  it("caps token lifetimes", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    expect(tokenExpiry(undefined, now)!.toISOString()).toBe("2026-04-01T00:00:00.000Z");
    expect(tokenExpiry(10_000, now)!.getTime() - now.getTime()).toBe(365 * 86_400_000);
    expect(tokenExpiry(null, now)).toBeNull();
  });
});
