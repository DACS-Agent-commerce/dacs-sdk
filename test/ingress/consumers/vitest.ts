import { aroundAll, it, type RunnerTask } from "vitest";

function passed(task: RunnerTask): boolean {
  return task.result?.state === "pass" && (task.type !== "suite" || task.tasks.every(passed));
}

export function sdkTest(name: string, runExamples: () => Promise<() => void>) {
  let publish: (() => void) | undefined;
  aroundAll(async run => {
    await run();
    publish?.();
  });
  it(name, async ({ task }) => {
    const write = await runExamples();
    publish = () => {
      if (task.file.result?.state !== "fail" && task.file.tasks.every(passed)) write();
    };
  });
}
