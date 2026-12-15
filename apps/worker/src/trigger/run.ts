import { task, queue } from "@trigger.dev/sdk";
import { executeRun } from "../pipeline/execute";
import { productionDeps, productionHandlers } from "../runtime";
import { installGitHubIntegration } from "../github";

/**
 * Trigger.dev v4 entry points (spec 11.1). One queue per provider keeps trials inside each provider's
 * rate limits; check the current concurrency option name against the installed SDK (spec 16.4).
 */
export const anthropicQueue = queue({ name: "anthropic", concurrencyLimit: 20 });
export const openaiQueue = queue({ name: "openai", concurrencyLimit: 20 });
export const googleQueue = queue({ name: "google", concurrencyLimit: 20 });

export const executeRunTask = task({
  id: "execute-run",
  retry: { maxAttempts: 2 },
  run: async (payload: { runId: string }) => {
    const deps = await productionDeps();
    installGitHubIntegrationOnce(deps.db);
    const run = await executeRun(payload.runId, deps, await productionHandlers(deps));
    return { runId: run.id, status: run.status, conclusion: run.conclusion };
  },
});

let githubInstalled = false;
function installGitHubIntegrationOnce(db: Parameters<typeof installGitHubIntegration>[0]) {
  if (!githubInstalled) githubInstalled = installGitHubIntegration(db) || true;
}
