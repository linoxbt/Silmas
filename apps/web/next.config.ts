import type { NextConfig } from "next";

/**
 * Security headers for every page and route. Next's hydration uses inline scripts, so scripts allow
 * 'unsafe-inline' from this origin only; nothing is loaded from other origins. Framing is refused,
 * and forms may only post here or to GitHub (the App registration hands GitHub a manifest form).
 */
const CSP = [
  "default-src 'self'",
  // React's dev build needs eval for its callstacks; production never uses it
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === "production" ? "" : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https://avatars.githubusercontent.com",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self' https://github.com",
  "frame-ancestors 'none'",
].join("; ");

const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: CSP },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

const config: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
  // workspace packages ship TypeScript source
  transpilePackages: ["@silmas/core", "@silmas/db", "@silmas/ingest", "@silmas/analysis", "@silmas/github", "@silmas/verify", "@silmas/agents", "@silmas/exec", "@silmas/recorder", "@silmas/worker"],
  serverExternalPackages: ["postgres", "@scalar/openapi-parser", "@trigger.dev/sdk", "ajv", "ajv-formats"],
  typedRoutes: false,
  // keep Next from writing AGENTS.md into the repository
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default config;
