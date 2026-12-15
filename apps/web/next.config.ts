import type { NextConfig } from "next";

const config: NextConfig = {
  // workspace packages ship TypeScript source
  transpilePackages: ["@silmas/core", "@silmas/db", "@silmas/ingest", "@silmas/analysis", "@silmas/github", "@silmas/verify", "@silmas/agents", "@silmas/exec", "@silmas/recorder", "@silmas/worker"],
  serverExternalPackages: ["postgres", "@scalar/openapi-parser", "@trigger.dev/sdk", "ajv", "ajv-formats"],
  typedRoutes: false,
  // keep Next from writing AGENTS.md into the repository
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default config;
