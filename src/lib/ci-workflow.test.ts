import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ci = readFileSync(".github/workflows/ci.yml", "utf8");
/** Job name to its block of the workflow (two-space indented keys under `jobs:`). */
const jobs = new Map(
  ci.split(/^jobs:$/m)[1].split(/^ {2}(?=[\w-]+:$)/m).slice(1).map((block) => [block.slice(0, block.indexOf(":")), block]),
);
const projects = (job: string) => [...jobs.get(job)!.matchAll(/--project=([\w-]+)/g)].map((m) => m[1]);

describe("CI workflow", () => {
  it("keeps the check and e2e jobs, with the phone projects in their own job beside them", () => {
    expect([...jobs.keys()]).toEqual(["check", "e2e", "e2e-phone"]);
    expect(jobs.get("e2e-phone")).not.toContain("needs:");
  });

  it("runs every regular Playwright project in exactly one job", () => {
    const config = readFileSync("playwright.config.ts", "utf8").split("const regularProjects")[1].split("const screenshotProjects")[0];
    const all = [...config.matchAll(/name: "([\w-]+)"/g)].map((m) => m[1]);
    expect(projects("e2e")).toEqual(["chromium"]);
    expect([...projects("e2e"), ...projects("e2e-phone")].sort()).toEqual(all.sort());
  });

  it("caches the Playwright browsers, still installs their system packages, and keeps artifacts apart", () => {
    for (const job of ["e2e", "e2e-phone"]) {
      expect(jobs.get(job)).toContain("path: ~/.cache/ms-playwright");
      expect(jobs.get(job)).toContain("npx playwright install --with-deps chromium");
    }
    expect(jobs.get("e2e")).toContain("name: e2e-test-results\n");
    expect(jobs.get("e2e-phone")).toContain("name: e2e-phone-test-results\n");
    expect(jobs.get("e2e")).toContain("npm run e2e:screenshots");
  });

  it("pins every action to a commit and only reads the repository", () => {
    const uses = [...ci.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
    expect(ci).toContain("permissions:\n  contents: read\n");
    expect(ci.match(/permissions:/g)).toHaveLength(1);
  });
});

describe("CodeQL workflow", () => {
  const codeql = readFileSync(".github/workflows/codeql.yml", "utf8");
  const workflows = readdirSync(".github/workflows").filter((f) => f.endsWith(".yml"));

  it("pins every action in every workflow to a full commit SHA with a version comment", () => {
    for (const file of workflows) {
      const text = readFileSync(`.github/workflows/${file}`, "utf8");
      for (const m of text.matchAll(/uses: (\S+)(.*)/g)) {
        expect(m[1], file).toMatch(/@[0-9a-f]{40}$/);
        expect(m[2], file).toMatch(/ # \S/);
      }
    }
  });

  it("never uses pull_request_target", () => {
    for (const file of workflows) expect(readFileSync(`.github/workflows/${file}`, "utf8")).not.toContain("pull_request_target");
  });

  it("runs on pushes and pull requests to main and weekly", () => {
    expect(codeql).toMatch(/push:\n\s+branches: \[main\]/);
    expect(codeql).toMatch(/pull_request:\n\s+branches: \[main\]/);
    expect(codeql).toMatch(/schedule:\n\s+- cron: /);
  });

  it("scans javascript-typescript with security-extended, without a build", () => {
    expect(codeql).toContain("languages: javascript-typescript");
    expect(codeql).toContain("queries: security-extended");
    expect(codeql).not.toMatch(/npm (ci|install)|autobuild/);
    expect(codeql).toContain("persist-credentials: false");
  });

  it("limits permissions to read plus what CodeQL needs, at job level only", () => {
    expect(codeql).toMatch(/^permissions: \{\}$/m);
    const perms = [...codeql.matchAll(/^ {6}([\w-]+): (read|write)$/gm)].map((m) => `${m[1]}: ${m[2]}`);
    expect(perms.sort()).toEqual(["actions: read", "contents: read", "security-events: write"]);
    expect(codeql).toMatch(/timeout-minutes: \d+/);
    expect(codeql).toMatch(/concurrency:\n\s+group: .+\n\s+cancel-in-progress: true/);
  });
});
