import { stringify as toYaml } from "yaml";

/** A starting task for an uncovered operation; the owner edits the prompt before committing it. */
export function suggestTask(o: { operationId: string; method: string; pathTemplate: string; summary?: string; params: { name: string; in: string; required: boolean }[] }, server?: string) {
  const what = (o.summary ?? o.operationId.replace(/([a-z])([A-Z])/g, "$1 $2")).replace(/\.$/, "");
  const spec = {
    id: o.operationId.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase(),
    title: what,
    prompt: `Using the API${server ? ` at ${server}` : ""}, ${what.charAt(0).toLowerCase()}${what.slice(1)}. The API key is in API_KEY.`,
    tags: ["suggested"],
    expect: {
      steps: [
        {
          operation: o.operationId,
          ...(o.params.some((p) => p.in === "path") ? { path: Object.fromEntries(o.params.filter((p) => p.in === "path").map((p) => [p.name, { exists: true }])) } : {}),
        },
      ],
      max_requests: 4,
    },
  };
  return { operation: o.operationId, method: o.method, path: o.pathTemplate, yaml: toYaml(spec) };
}


/** Suggestions for every operation no existing task covers. */
export function suggestTasks(
  ops: Parameters<typeof suggestTask>[0][],
  covered: Set<string>,
  server?: string,
  limit = 50,
) {
  return ops.filter((o) => !covered.has(o.operationId)).slice(0, limit).map((o) => suggestTask(o, server));
}
