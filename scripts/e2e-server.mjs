// Fresh database + no-network externals + isolated build dir, on port 3100 (or E2E_PORT).
const PORT = process.env.E2E_PORT ?? "3100";
import { execSync, spawn } from "node:child_process";
import { rmSync } from "node:fs";

const env = {
  ...process.env,
  DATABASE_URL: "file:./e2e.db",
  EXTERNAL_APIS_FAKE: "1",
  NEXT_PUBLIC_MAP_FAKE: "1",
  // Register the offline service worker in dev for the offline e2e.
  NEXT_PUBLIC_SW: "1",
  NEXT_DIST_DIR: ".next-e2e",
  // Hide Next's dev badge (it covers the bottom-left of phone screens); see next.config.ts.
  E2E_NO_DEV_INDICATORS: "1",
  NEXTAUTH_URL: `http://localhost:${PORT}`,
  NEXTAUTH_SECRET: "e2e-only-secret",
  UPLOAD_DIR: ".e2e-uploads",
  // Every test signs up from the same address, instantly; the limiter and the signup timer have unit tests.
  RATE_LIMIT_DISABLED: "1",
  SIGNUP_MIN_SECONDS: "0",
  // Never let e2e use a real Blob store from .env.local; photos go to UPLOAD_DIR.
  BLOB_READ_WRITE_TOKEN: "",
  // Likewise never reach a real Turso database (e.g. from a pulled .env.local).
  TURSO_DATABASE_URL: "",
  TURSO_AUTH_TOKEN: "",
};

rmSync("e2e.db", { force: true });
rmSync(".e2e-uploads", { recursive: true, force: true });
execSync("npx prisma migrate deploy", { stdio: "inherit", env });

// E2E_PROD=1 runs the production build instead of the dev server, so the strict (no unsafe-eval) CSP is exercised.
// Use it with e2e/csp.spec.ts only: RATE_LIMIT_DISABLED is ignored in production, so the real signup limit (5/hour/IP) applies.
const prod = process.env.E2E_PROD === "1";
if (prod) execSync("npx next build", { stdio: "inherit", env });
const child = spawn("npx", ["next", prod ? "start" : "dev", "--port", PORT], { stdio: "inherit", env });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => process.exit(code ?? 0));
