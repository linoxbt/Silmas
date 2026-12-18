import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { insideRoot } from "./safety";
import { LIMITS, parseConfig, type SilmasConfig } from "./config";
import { parseTask, type TaskSpec } from "./task";

export interface LoadedProject {
  root: string;
  config: SilmasConfig;
  tasks: TaskSpec[];
  /** raw YAML per task id, kept for the tasks table */
  taskYaml: Record<string, string>;
}

/** Load `.silmas/silmas.yaml` and every task under the configured tasks directory. */
export async function loadProjectDir(root: string, configPath = ".silmas/silmas.yaml", trusted?: SilmasConfig): Promise<LoadedProject> {
  // `trusted` replaces the checkout's own config (a pull request's runs use the base branch's)
  const config = trusted ?? parseConfig(await readFile(insideRoot(root, configPath, "config path"), "utf8"));
  const dir = insideRoot(root, config.tasks, "tasks directory");
  const files = (await readdir(dir)).filter((f) => /\.ya?ml$/.test(f)).sort();
  const tasks: TaskSpec[] = [];
  const taskYaml: Record<string, string> = {};
  for (const f of files) {
    const text = await readFile(join(dir, f), "utf8");
    let task: TaskSpec;
    try {
      task = parseTask(text);
    } catch (e) {
      throw new Error(`invalid task ${f}: ${e instanceof Error ? e.message : e}`);
    }
    if (taskYaml[task.id]) throw new Error(`duplicate task id ${task.id}`);
    tasks.push(task);
    taskYaml[task.id] = text;
  }
  if (tasks.length > LIMITS.tasks) throw new Error(`${tasks.length} tasks found; a project may have at most ${LIMITS.tasks}`);
  return { root, config, tasks, taskYaml };
}
