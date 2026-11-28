import type { WorkoutSet, WorkoutStatus } from "../types/workout";

export function completionForSave(
  status: WorkoutStatus,
  previous: WorkoutSet | undefined,
  reps: number | null,
): boolean {
  if (previous && previous.actualReps === reps && (status === "completed" || previous.isCompleted)) {
    return previous.isCompleted;
  }
  return reps !== null && reps > 0;
}
