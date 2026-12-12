import type { ProjectDto, TaskDto } from "@prood/contracts";
import { isTaskCompleted } from "@prood/domain";
import { updateTask } from "./task-api.js";

/** Completion may come from either a timestamp or a Done status. */
export function projectCompletion(project: ProjectDto, version = (task: TaskDto) => task.version) {
  const categories = new Map(project.statuses.map(status => [status.id, status.category]));
  const reopen = [...project.statuses].sort((a, b) => a.position - b.position)
    .find(status => status.category !== "done")?.id ?? null;
  return (task: TaskDto) => {
    const category = task.statusId ? categories.get(task.statusId) ?? null : null;
    const completed = isTaskCompleted(task, category);
    return {
      completed,
      toggle: () => updateTask(task.id, {
        completedAt: completed ? null : new Date().toISOString(),
        ...(category === "done" ? { statusId: reopen } : {}),
        expectedVersion: version(task),
      }),
    };
  };
}
