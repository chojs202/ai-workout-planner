import { expect, it } from "vitest";
import { completionForSave } from "./workoutSetCompletion";
import type { WorkoutSet } from "../types/workout";

const undone: WorkoutSet = {
  setNumber: 1, targetReps: 10, targetWeightKg: 50,
  actualReps: 10, actualWeightKg: 50, isCompleted: false,
};

it("lets the user explicitly complete a previously undone set during a workout", () => {
  expect(completionForSave("in_progress", undone, 10)).toBe(true);
});

it.each([0, null])("cannot newly complete a set with %s reps", (reps) => {
  expect(completionForSave("in_progress", undone, reps)).toBe(false);
  expect(completionForSave("completed", undefined, reps)).toBe(false);
  expect(completionForSave("completed", { ...undone, isCompleted: true }, reps)).toBe(false);
});

it("retains the stored result on historical edits, including undone and legacy sets", () => {
  expect(completionForSave("completed", undone, 10)).toBe(false);
  for (const reps of [0, null]) {
    const legacy = { ...undone, actualReps: reps, isCompleted: true };
    expect(completionForSave("completed", legacy, reps)).toBe(true);
    expect(completionForSave("in_progress", legacy, reps)).toBe(true);
  }
});

it("derives completion for a changed or added set independently of weight", () => {
  expect(completionForSave("completed", undone, 11)).toBe(true);
  expect(completionForSave("completed", undefined, 1)).toBe(true);
});
