import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "../proxy";

const FILE = "public/.well-known/security.txt";
const text = () => readFileSync(FILE, "utf8");
const field = (name: string) => text().split("\n").find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);

/** The date the file was last written (RFC 9116 allows an Expires at most one year ahead). */
const WRITTEN = Date.parse("2026-12-06T00:00:00Z");
const DAY = 86_400_000;

describe("/.well-known/security.txt (RFC 9116)", () => {
  it("names the GitHub private advisory page as Contact, never an email address", () => {
    expect(field("Contact")).toBe("https://github.com/gene500/Photo-App/security/advisories/new");
    expect(text()).not.toMatch(/mailto:|@/);
  });

  it("has an Expires that is valid and at most one year after it was written", () => {
    const raw = field("Expires");
    expect(raw).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const t = Date.parse(raw!);
    expect(Number.isNaN(t)).toBe(false);
    expect(t).toBeGreaterThan(WRITTEN);
    expect(t - WRITTEN).toBeLessThanOrEqual(366 * DAY);
  });

  // Built-in renewal reminder: this fails once fewer than 30 days remain, a month before the file expires.
  // Renew by moving Expires about 11 months ahead (and WRITTEN above to the renewal date).
  it("does not expire within the next 30 days (renew Expires yearly)", () => {
    expect(Date.parse(field("Expires")!) - Date.now()).toBeGreaterThanOrEqual(30 * DAY);
  });

  it("has the canonical address and language, and no Policy or Encryption line", () => {
    expect(field("Canonical")).toBe("https://photo-app-pi2o.vercel.app/.well-known/security.txt");
    expect(field("Preferred-Languages")).toBe("en");
    expect(text()).not.toMatch(/^(Policy|Encryption):/m);
  });

  it("uses LF line ends and ends with a newline", () => {
    expect(text()).not.toContain("\r");
    expect(text().endsWith("\n")).toBe(true);
  });

  it("is let through by the proxy for an unauthenticated GET (no redirect, no rewrite)", async () => {
    const res = await proxy(new NextRequest("https://photo-app-pi2o.vercel.app/.well-known/security.txt"));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
  });
});
