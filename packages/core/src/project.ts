import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseConfig, type SilmasConfig } from "./config";
import { parseTask, type TaskSpec } from "./task";

export interface LoadedProject {
  root: string;
  config: SilmasConfig;
  tasks: TaskSpec[];
  /** raw YAML per task id, kept for the tasks table */
  taskYaml: Record<string, string>;
}

/** Load `.silmas/silmas.yaml` and every task under the configured tasks directory. */
export async function loadProjectDir(root: string, configPath = ".silmas/silmas.yaml"): Promise<LoadedProject> {
  const config = parseConfig(await readFile(join(root, configPath), "utf8"));
  const dir = join(root, config.tasks);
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
  return { root, config, tasks, taskYaml };
}
