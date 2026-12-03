import jwt from "jsonwebtoken";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getWorkoutPeriodSummary } from "../../../client/src/utils/workoutProgress";
import { app } from "../app.js";
import { User } from "../models/User.js";
import { Workout } from "../models/Workout.js";

const parse = vi.hoisted(() => vi.fn());
vi.mock("../config/openai.js", () => ({
    getOpenAIClient: () => ({ responses: { parse } }),
    getOpenAIModel: () => "test-model",
}));

const userId = "507f191e810c19729de860ea";
const workoutId = "507f1f77bcf86cd799439011";
const path = `/api/workouts/${workoutId}`;
const cookie = "auth_token=" + jwt.sign({ sub: userId, tokenVersion: 0 }, "completion-test");
const time = new Date("2026-11-01T09:00:00Z");

function makeSet(setNumber: number, actualReps: number | null, isCompleted: boolean) {
    return { setNumber, targetReps: 10, targetWeightKg: 20, actualReps, actualWeightKg: 20, isCompleted };
}

function makeWorkout() {
    return new Workout({
        _id: workoutId, userId, routineId: workoutId, routineName: "Routine",
        routineDayId: "day", routineDayName: "Day", workoutDate: "2026-11-01",
        startedAt: time, createdAt: time, updatedAt: time,
        exercises: [{
            routineExerciseId: "press", name: "Press", muscleGroups: ["chest"], restSeconds: 60,
            sets: [makeSet(1, 10, false), makeSet(2, 0, true), makeSet(3, 5, true)],
        }],
    });
}

let workout: ReturnType<typeof makeWorkout>;
function patchSet(actualReps: number | null, isCompleted: boolean, actualWeightKg: number | null = 20) {
    return request(app).patch(path + "/sets").set("Cookie", cookie).send({
        routineExerciseId: "press", setNumber: 1, actualReps, actualWeightKg, isCompleted,
        expectedUpdatedAt: time.toISOString(),
    });
}
beforeEach(() => {
    vi.stubEnv("JWT_SECRET", "completion-test");
    workout = makeWorkout();
    vi.spyOn(User, "findById").mockReturnValue({
        select: () => ({ lean: async () => ({ _id: userId, tokenVersion: 0 }) }),
    } as never);
    vi.spyOn(Workout, "findOne").mockResolvedValue(workout);
    const findOneAndUpdate = Workout.findOneAndUpdate.bind(Workout);
    vi.spyOn(Workout, "findOneAndUpdate").mockImplementation((filter, update, options) => {
        // Preserve this test's stable version fixture; apply the persisted fields
        // so retry assertions exercise the state returned by the atomic write.
        if (update && "$set" in update && update.$set) {
            const { updatedAt: _version, ...fields } = update.$set;
            workout.set(fields);
        }
        const query = findOneAndUpdate(filter, update, options);
        vi.spyOn(query, "exec").mockResolvedValue(workout);
        return query;
    });
    vi.spyOn(workout, "save").mockResolvedValue(workout);
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    parse.mockReset();
});

it.each([null, 0])("rejects a new completion with %s reps without saving", async (reps) => {
    await patchSet(reps, true).expect(400);
    expect(workout.save).not.toHaveBeenCalled();
    expect(Workout.findOneAndUpdate).not.toHaveBeenCalled();
});

it.each([null, 0])("completes and undoes positive reps with weight %s, then resets", async (weight) => {
    await patchSet(7, true, weight).expect(200);
    expect(workout.exercises[0].sets[0].isCompleted).toBe(true);
    await patchSet(7, false, weight).expect(200);
    expect(workout.exercises[0].sets[0]).toMatchObject({ actualReps: 7, actualWeightKg: weight, isCompleted: false });
    await request(app).delete(path + "/exercises/press/sets/1").set("Cookie", cookie).expect(200);
    expect(workout.exercises[0].sets[0]).toMatchObject({ actualReps: null, actualWeightKg: null, isCompleted: false });
});

it("finishes an all-incomplete workout and does not overwrite it on retry", async () => {
    workout.exercises[0].sets = [makeSet(1, null, false)];
    await patchSet(0, false).expect(200);
    const finish = () => request(app).post(path + "/complete").set("Cookie", cookie).send({});
    const first = await finish().expect(200);
    const retry = await finish().expect(200);
    expect(retry.body.workout).toEqual(first.body.workout);
    expect(retry.body.workout.exercises[0].sets[0]).toMatchObject({ actualReps: 0, isCompleted: false });
    expect(Workout.findOneAndUpdate).toHaveBeenCalledTimes(2);
    expect(workout.save).not.toHaveBeenCalled();
});

it("uses identical stored completions for the finish response, history, screen statistics and AI input", async () => {
    await patchSet(10, true).expect(200);
    await patchSet(10, false).expect(200);
    const finish = await request(app).post(path + "/complete").set("Cookie", cookie).send({}).expect(200);
    const detail = await request(app).get(path).set("Cookie", cookie).expect(200);
    vi.spyOn(Workout, "find").mockReturnValueOnce({ sort: async () => [workout] } as never)
        .mockReturnValueOnce({ sort: () => ({ limit: async () => [workout] }) } as never);
    const history = await request(app).get("/api/workouts").set("Cookie", cookie).expect(200);
    expect(history.body.workouts).toEqual([detail.body.workout]);
    expect(detail.body.workout).toEqual(finish.body.workout);
    const sets = workout.exercises[0].sets;
    expect(sets.map((s) => s.isCompleted)).toEqual([false, true, true]);
    expect(detail.body.workout.exercises[0].sets).toMatchObject(sets.map((s) => ({
        setNumber: s.setNumber, isCompleted: s.isCompleted, actualReps: s.actualReps,
    })));
    const summary = getWorkoutPeriodSummary(history.body.workouts, time);
    expect(summary.last30DaysCompletedSetCount).toBe(2);
    expect(summary.last30DaysVolumeKg).toBe(100);

    parse.mockResolvedValue({ output_parsed: { summary: "ok" } });
    await request(app).post("/api/ai/routines/feedback").set("Cookie", cookie).send({ language: "ko" }).expect(200);
    const exercise = JSON.parse(parse.mock.calls[0][0].input).workoutHistory[0].exercises[0];
    expect(exercise.plannedSetCount).toBe(3);
    expect(exercise.completedSetCount).toBe(summary.last30DaysCompletedSetCount);
    expect(exercise.completedSets).toMatchObject([{ setNumber: 2, actualReps: 0 }, { setNumber: 3, actualReps: 5 }]);
});

it("preserves flags on single-set and legacy metadata edits; recomputes only changed reps", async () => {
    workout.status = "completed";
    await patchSet(10, true, 0).expect(200);
    expect(workout.exercises[0].sets[0].isCompleted).toBe(false);
    const sets = workout.exercises[0].sets.map((s) => ({
        routineExerciseId: "press", setNumber: s.setNumber, actualWeightKg: null,
        actualReps: s.actualReps, isCompleted: s.isCompleted,
    }));
    await request(app).patch(path).set("Cookie", cookie).send({ sets, notes: "updated", expectedUpdatedAt: time.toISOString() }).expect(200);
    expect(workout.exercises[0].sets.map((s) => s.isCompleted)).toEqual([false, true, true]);
    await patchSet(11, false).expect(200);
    expect(workout.exercises[0].sets[0].isCompleted).toBe(true);
    await patchSet(null, false).expect(200);
    expect(workout.exercises[0].sets[0].isCompleted).toBe(false);
});

it.each([0, null])("preserves a historical completion with %s reps and rejects a new one in a batch", async (reps) => {
    workout.status = "completed";
    workout.exercises[0].sets = [makeSet(1, reps, true), makeSet(2, reps, false)];
    const send = (completeSecond: boolean) => request(app).patch(path).set("Cookie", cookie).send({
        notes: "notes only",
        expectedUpdatedAt: time.toISOString(),
        sets: [true, completeSecond].map((isCompleted, index) => ({
            routineExerciseId: "press", setNumber: index + 1, actualReps: reps, actualWeightKg: 0, isCompleted,
        })),
    });
    await send(true).expect(400);
    expect(workout.save).not.toHaveBeenCalled();
    const result = await send(false).expect(200);
    expect(result.body.workout.exercises[0].sets).toMatchObject([
        { actualReps: reps, isCompleted: true }, { actualReps: reps, isCompleted: false },
    ]);
});

it("validates snapshot edits and preserves stored flags across date and other-exercise changes", async () => {
    workout.status = "completed";
    const original = workout.toObject().exercises[0];
    const added = { ...original, routineExerciseId: "550e8400-e29b-41d4-a716-446655440000", sets: [makeSet(1, 4, false)] };
    const patch = (exerciseUpdates: typeof original[], version = time.toISOString()) =>
        request(app).patch(path).set("Cookie", cookie).send({
            exerciseUpdates, expectedUpdatedAt: version, workoutDate: "2026-11-02", sets: [], notes: "date",
        });
    const update = vi.spyOn(Workout, "findOneAndUpdate").mockResolvedValue(workout);
    await patch([added], new Date(0).toISOString()).expect(409);
    await patch([{ ...added, sets: [makeSet(1, 0, true)] }]).expect(400);
    expect(update).not.toHaveBeenCalled();
    await patch([added]).expect(200);
    expect(update.mock.calls[0][1]).toMatchObject({ $set: {
        workoutDate: "2026-11-02", exercises: [
            { sets: [{ isCompleted: false }, { isCompleted: true }, { isCompleted: true }] },
            { sets: [{ isCompleted: true }] },
        ],
    } });
    await patch([{ ...original, sets: [makeSet(1, 10, true), makeSet(2, 0, false), makeSet(3, 0, false), makeSet(4, null, false)] }]).expect(200);
    expect(update.mock.calls[1][1]).toMatchObject({ $set: { exercises: [{ sets: [
        { isCompleted: false }, { isCompleted: true }, { isCompleted: false }, { isCompleted: false },
    ] }] } });
});
