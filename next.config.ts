import type { NextConfig } from "next";
import { API_CONTENT_SECURITY_POLICY, securityHeaders } from "./src/lib/security-headers";

// For the HTML "not found" page under the prefixes src/proxy.ts skips, which therefore gets no nonce CSP: it may show its
// own styles, images and fonts, but run no script and submit nothing.
const STATIC_MISS_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self'",
  "font-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
// `/_next/static` is exact on purpose: the build files under it keep their headers as they are.
const PROXY_SKIPPED_PAGES = ["/icons/:path*", "/fonts/:path*", "/_next/image/:path*", "/_next/static"];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Inlined into the client at build time: the service worker's address carries it, so each deploy installs a fresh worker.
  // Empty outside Vercel.
  env: { NEXT_PUBLIC_BUILD_ID: process.env.VERCEL_GIT_COMMIT_SHA ?? "" },
  // Test environment only (scripts/e2e-server.mjs): hide the dev-mode "N" badge, which sits bottom-left and covers the last button of a
  // scrolled drawer (Save) on phone sizes. Errors still show in the dev overlay. Has no effect on `next build` / production.
  ...(process.env.E2E_NO_DEV_INDICATORS === "1" ? { devIndicators: false as const } : {}),
  // Lets the e2e server use its own build dir alongside a normal `next dev`.
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  // Native module; must not be bundled.
  serverExternalPackages: ["better-sqlite3"],
  // next/image is not used, so the optimizer is off: /_next/image answers 404.
  images: { unoptimized: true },
  // Share links carry a secret in the URL: keep them out of caches, search indexes and Referer headers.
  async headers() {
    return [
      // Hardening headers for everything. Later rules override earlier ones for the same key (e.g. /s below).
      // (The page Content-Security-Policy carries a per-request nonce, so src/proxy.ts sets it.)
      { source: "/:path*", headers: securityHeaders() },
      { source: "/api/:path*", headers: [{ key: "Content-Security-Policy", value: API_CONTENT_SECURITY_POLICY }] },
      ...PROXY_SKIPPED_PAGES.map((source) => ({ source, headers: [{ key: "Content-Security-Policy", value: STATIC_MISS_CONTENT_SECURITY_POLICY }] })),
      // This app has no data URLs of its own. Next unwraps one level before these rules are read, so what still matches is a
      // nested address, which can reach an API route or a share page under a name the rules above and below miss. Pages
      // reached this way still get the proxy's nonce CSP, which replaces this one.
      {
        source: "/_next/data/:path*",
        headers: [
          { key: "Content-Security-Policy", value: API_CONTENT_SECURITY_POLICY },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
      // The worker script itself must always be revalidated so an update reaches users.
      { source: "/sw.js", headers: [{ key: "Cache-Control", value: "no-cache, no-store, must-revalidate" }] },
      // An invite link's token is in its address: keep it out of Referer headers, search engines and caches.
      {
        source: "/invite/:path*",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "Cache-Control", value: "private, no-store" },
        ],
      },
      // The login and sign-up pages' addresses can carry a return path that holds an invite token: no Referer, no caching, no indexing.
      {
        source: "/:page(login|signup)",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "Cache-Control", value: "private, no-store" },
        ],
      },
      {
        source: "/s/:path*",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "Cache-Control", value: "private, no-store" },
        ],
      },
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
