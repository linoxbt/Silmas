import { describe, expect, it } from "vitest";
import { cronMatches, lastDue, parseCron, parseConfig } from "../src";

describe("schedules (M5)", () => {
  it("reads cron fields, aliases, ranges and steps", () => {
    const c = parseCron("*/15 2-4 * * 1-5");
    expect(cronMatches(c, new Date("2026-03-02T03:30:00Z"))).toBe(true); // Monday
    expect(cronMatches(c, new Date("2026-03-01T03:30:00Z"))).toBe(false); // Sunday
    expect(cronMatches(c, new Date("2026-03-02T03:31:00Z"))).toBe(false);
    expect(cronMatches(parseCron("@weekly"), new Date("2026-03-01T00:00:00Z"))).toBe(true);
    expect(cronMatches(parseCron("0 0 * * 7"), new Date("2026-03-01T00:00:00Z"))).toBe(true);
    expect(() => parseCron("0 25 * * *")).toThrow(/out of range/);
    expect(() => parseCron("nightly")).toThrow(/five fields/);
  });

  it("finds the last time a schedule fell due", () => {
    expect(lastDue("0 2 * * *", new Date("2026-03-01T02:05:30Z"))!.toISOString()).toBe("2026-03-01T02:00:00.000Z");
    expect(lastDue("0 2 * * *", new Date("2026-03-01T01:59:00Z"))!.toISOString()).toBe("2026-02-28T02:00:00.000Z");
    expect(lastDue("0 2 * * *", new Date("2026-03-01T01:59:00Z"), 60_000)).toBeNull();
  });

  it("rejects a schedule the scheduler cannot read", () => {
    const yaml = (s: string) => `version: 1\nproject: x\ntarget: { mode: mock }\nsources: { spec: { path: o.yaml } }\ntriggers: { schedule: "${s}" }\nprofiles: [{ id: a, model: anthropic/x }]\n`;
    expect(parseConfig(yaml("@nightly")).triggers.schedule).toBe("@nightly");
    expect(() => parseConfig(yaml("every night"))).toThrow(/schedule/);
  });
});
