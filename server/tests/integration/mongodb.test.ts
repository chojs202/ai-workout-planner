import { randomUUID } from "node:crypto";
import { compare, hash } from "bcryptjs";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server-core";
import request from "supertest";
import type { Response as TestResponse } from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../src/app.js";
import { User } from "../../src/models/User.js";
import { PasswordReset } from "../../src/models/PasswordReset.js";
import { Routine } from "../../src/models/Routine.js";
import { Workout } from "../../src/models/Workout.js";
import {
  loginRateLimiter,
  passwordResetRequestRateLimiter,
  passwordResetVerifyRateLimiter,
  signupRateLimiter,
} from "../../src/middleware/rateLimiters.js";

const mail = vi.hoisted(() => ({ sent: [] as { email: string; code: string }[] }));
vi.mock("../../src/utils/sendPasswordResetEmail.js", () => ({
  sendPasswordResetEmail: vi.fn(async (email: string, code: string) => {
    mail.sent.push({ email, code });
  }),
}));
vi.mock("../../src/config/openai.js", () => ({
  getOpenAIClient: () => { throw new Error("External AI is disabled in integration tests"); },
  getOpenAIModel: () => { throw new Error("External AI is disabled in integration tests"); },
}));

const oldPassword = "OldPassword1!";
const newPassword = "NewPassword2!";
const date = "2026-01-15";
let replSet: MongoMemoryReplSet | undefined;
let testUri: string | undefined;
let testDbName: string | undefined;

function assertTestDatabase(): void {
  if (!testUri || !testDbName || process.env.MONGODB_URI !== testUri ||
      mongoose.connection.readyState !== 1 ||
      mongoose.connection.name !== testDbName ||
      mongoose.connection.host !== "127.0.0.1") {
    throw new Error("Refusing to modify a non-test MongoDB connection");
  }
}

function cookie(userId: string, tokenVersion = 0): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("Integration JWT secret is missing");
  const token = jwt.sign({ tokenVersion }, secret, {
    subject: userId, algorithm: "HS256", expiresIn: "1d",
  });
  return `auth_token=${token}`;
}

function issuedCookie(response: { headers: Record<string, unknown> }): string {
  const header = response.headers["set-cookie"];
  if (!Array.isArray(header) || typeof header[0] !== "string") {
    throw new Error("Expected an auth cookie");
  }
  return header[0].split(";")[0] ?? "";
}

async function createUser(email = `${randomUUID()}@example.test`) {
  return User.create({ email, passwordHash: await hash(oldPassword, 12), name: "Tester" });
}

async function createPasswordReset(userId: mongoose.Types.ObjectId) {
  const now = new Date();
  return PasswordReset.create({
    userId, codeHash: "test-code-hash", codeExpiresAt: new Date(now.getTime() + 180_000),
    attempts: 0, lastSentAt: now, resetTokenHash: null, resetTokenExpiresAt: null,
    deleteAfter: new Date(now.getTime() + 600_000), issuedTokenVersion: 0,
  });
}

async function createRoutine(userId: mongoose.Types.ObjectId) {
  const dayId = randomUUID();
  const exerciseId = randomUUID();
  const routine = await Routine.create({
    userId, name: "Original routine", goal: "strength", experienceLevel: "beginner",
    weeklyFrequency: 1, sessionDurationMinutes: 30, location: "gym",
    days: [{ id: dayId, dayNumber: 1, name: "Day 1", targetMuscleGroups: ["chest"],
      exercises: [{ id: exerciseId, name: "Bench press", muscleGroups: ["chest"],
        restSeconds: 60, notes: "original", sets: [{ setNumber: 1, targetReps: 8, targetWeightKg: 20 }] }] }],
  });
  return { routine, dayId, exerciseId };
}

async function createWorkout(user: Awaited<ReturnType<typeof createUser>>) {
  const { routine, dayId, exerciseId } = await createRoutine(user._id);
  const response = await request(app).post("/api/workouts/")
    .set("Cookie", cookie(user._id.toString()))
    .send({ routineId: routine._id.toString(), routineDayId: dayId, workoutDate: date });
  expect(response.status).toBe(201);
  return { routine, exerciseId, workoutId: response.body.workout.id as string, response };
}

async function requestCode(email: string) {
  const response = await request(app).post("/api/auth/password-reset/request")
    .send({ email, language: "en" });
  expect(response.status).toBe(200);
  return response;
}

async function verifyCode(email: string, code: string) {
  return request(app).post("/api/auth/password-reset/verify").send({ email, code });
}

// Delay responses from real MongoDB reads, not the reads or writes themselves.
// This makes both HTTP handlers hold the same version before either can save.
async function raceWorkoutRequests(
  workoutId: string,
  first: () => PromiseLike<TestResponse>,
  second: () => PromiseLike<TestResponse>,
): Promise<[TestResponse, TestResponse]> {
  let firstRead!: () => void;
  let bothRead!: () => void;
  const readOne = new Promise<void>((resolve) => { firstRead = resolve; });
  const readBoth = new Promise<void>((resolve) => { bothRead = resolve; });
  const release: Array<() => void> = [];
  const gates = [0, 1].map(() => new Promise<void>((resolve) => { release.push(resolve); }));
  let reads = 0;
  const execute = mongoose.Query.prototype.exec;
  const spy = vi.spyOn(mongoose.Query.prototype, "exec").mockImplementation(async function (
    this: mongoose.Query<unknown, unknown>,
  ) {
    const result = await execute.call(this);
    if (this.model.modelName === "Workout" && "op" in this && this.op === "findOne" &&
        String(this.getFilter()._id) === workoutId && reads < 2) {
      const index = reads++;
      if (reads === 1) firstRead();
      if (reads === 2) bothRead();
      await gates[index];
    }
    return result;
  });
  const pending: Array<Promise<TestResponse>> = [];
  try {
    const a = Promise.resolve(first());
    pending.push(a);
    await readOne;
    const b = Promise.resolve(second());
    pending.push(b);
    await readBoth;
    release[0]();
    const firstResponse = await a;
    release[1]();
    return [firstResponse, await b];
  } finally {
    release.forEach((resolve) => resolve());
    spy.mockRestore();
    await Promise.allSettled(pending);
  }
}

beforeAll(async () => {
  if (process.env.MONGODB_URI !== "mongodb://127.0.0.1:1/integration_connection_blocked") {
    throw new Error("Integration MongoDB guard was not installed");
  }
  const dbName = `integration_${randomUUID().replaceAll("-", "")}`;
  try {
    replSet = new MongoMemoryReplSet({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    await replSet.start();
    const uri = replSet.getUri(dbName);
    const parsed = new URL(uri);
    if (parsed.protocol !== "mongodb:" || parsed.hostname !== "127.0.0.1" ||
        parsed.pathname !== `/${dbName}` || !parsed.searchParams.has("replicaSet")) {
      throw new Error("Refusing nonlocal or unexpected integration MongoDB URI");
    }
    testUri = uri;
    testDbName = dbName;
    process.env.MONGODB_URI = uri;
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 10_000 });
    assertTestDatabase();
    await Promise.all([User.init(), PasswordReset.init(), Routine.init(), Workout.init()]);
  } catch (error) {
    await mongoose.disconnect().catch(() => undefined);
    await replSet?.stop().catch(() => undefined);
    throw error;
  }
}, 180_000);

beforeEach(async () => {
  assertTestDatabase();
  vi.restoreAllMocks();
  mail.sent.length = 0;
  for (const limiter of [loginRateLimiter, signupRateLimiter, passwordResetRequestRateLimiter, passwordResetVerifyRateLimiter]) {
    limiter.resetKey("::ffff:127.0.0.1");
    limiter.resetKey("127.0.0.1");
  }
  await Promise.all([PasswordReset.deleteMany({}), Workout.deleteMany({}), Routine.deleteMany({}), User.deleteMany({})]);
});

afterAll(async () => {
  try { await mongoose.disconnect(); } finally {
    try { await replSet?.stop(); } finally { delete process.env.MONGODB_URI; }
  }
});

describe("MongoDB integration: authentication and users", () => {
  it("persists users, finds them, and enforces the unique email index", async () => {
    const user = await createUser("unique@example.test");
    expect((await User.findOne({ email: "unique@example.test" }))?._id.toString()).toBe(user._id.toString());
    await expect(createUser("unique@example.test")).rejects.toMatchObject({ code: 11000 });
  });

  it("authenticates a real JWT and rejects access to another user's workout", async () => {
    const owner = await createUser();
    const other = await createUser();
    const { workoutId } = await createWorkout(owner);
    expect((await request(app).get("/api/auth/me").set("Cookie", cookie(owner._id.toString()))).status).toBe(200);
    expect((await request(app).get(`/api/workouts/${workoutId}`).set("Cookie", cookie(other._id.toString()))).status).toBe(404);
    expect((await request(app).get(`/api/workouts/${workoutId}`)).status).toBe(401);
  });

  it("logs in with the stored password and rejects a wrong password", async () => {
    const user = await createUser();
    const denied = await request(app).post("/api/auth/login")
      .send({ email: user.email, password: "WrongPassword1!" });
    expect(denied.status).toBe(401);
    const loggedIn = await request(app).post("/api/auth/login")
      .send({ email: user.email, password: oldPassword });
    expect(loggedIn.status).toBe(200);
    expect((await request(app).get("/api/auth/me").set("Cookie", issuedCookie(loggedIn))).body.user.id)
      .toBe(user._id.toString());
  });

  it("changes password atomically, issues a new JWT, and invalidates the old JWT", async () => {
    const user = await createUser();
    const oldCookie = cookie(user._id.toString());
    const changed = await request(app).patch("/api/users/me").set("Cookie", oldCookie)
      .send({ currentPassword: oldPassword, newPassword });
    expect(changed.status).toBe(200);
    expect((await User.findById(user._id))?.tokenVersion).toBe(1);
    expect((await request(app).get("/api/auth/me").set("Cookie", oldCookie)).status).toBe(401);
    expect((await request(app).get("/api/auth/me").set("Cookie", issuedCookie(changed))).status).toBe(200);
    const current = await User.findById(user._id).select("+passwordHash");
    expect(await compare(newPassword, current!.passwordHash)).toBe(true);
  });

  it("keeps tokenVersion and the current JWT when changing only the name", async () => {
    const user = await createUser();
    const auth = cookie(user._id.toString());
    const changed = await request(app).patch("/api/users/me/profile").set("Cookie", auth).send({ name: "Renamed" });
    expect(changed.status).toBe(200);
    expect((await User.findById(user._id))?.tokenVersion).toBe(0);
    expect((await request(app).get("/api/auth/me").set("Cookie", auth)).body.user.name).toBe("Renamed");
  });

  it("allows only one concurrent password change to commit", async () => {
    const user = await createUser();
    const auth = cookie(user._id.toString());
    const responses = await Promise.all([newPassword, "OtherPassword3!"].map((password) =>
      request(app).patch("/api/users/me").set("Cookie", auth)
        .send({ currentPassword: oldPassword, newPassword: password })));
    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 409 || response.status === 401)).toHaveLength(1);
    const current = await User.findById(user._id).select("+passwordHash");
    expect(current?.tokenVersion).toBe(1);
    const winner = responses[0]?.status === 200 ? newPassword : "OtherPassword3!";
    expect(await compare(winner, current!.passwordHash)).toBe(true);
  });
});

describe("MongoDB integration: password reset", () => {
  it("stores a code, preserves it during resend cooldown, and does not create data for unknown email", async () => {
    const user = await createUser("reset@example.test");
    const accepted = await requestCode(user.email);
    expect(mail.sent).toHaveLength(1);
    const first = await PasswordReset.findOne({ userId: user._id }).select("+codeHash");
    expect(first?.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first!.codeExpiresAt.getTime() - first!.lastSentAt.getTime()).toBe(180_000);
    expect((await requestCode(user.email)).body).toEqual(accepted.body);
    expect(mail.sent).toHaveLength(1);
    expect((await PasswordReset.findOne({ userId: user._id }).select("+codeHash"))?.codeHash).toBe(first!.codeHash);
    expect((await requestCode("absent@example.test")).body).toEqual(accepted.body);
    expect(await PasswordReset.countDocuments()).toBe(1);
    expect(mail.sent).toHaveLength(1);
  });

  it("counts invalid code attempts and rejects the sixth attempt", async () => {
    const user = await createUser();
    await requestCode(user.email);
    const code = mail.sent[0]!.code;
    const wrong = code === "000000" ? "999999" : "000000";
    for (let i = 1; i <= 5; i++) {
      expect((await verifyCode(user.email, wrong)).status).toBe(400);
      expect((await PasswordReset.findOne({ userId: user._id }))?.attempts).toBe(i);
    }
    expect((await verifyCode(user.email, code)).status).toBe(400);
    expect((await PasswordReset.findOne({ userId: user._id }))?.attempts).toBe(5);
  });

  it("issues a fresh code after the 60-second resend interval", async () => {
    const user = await createUser();
    await requestCode(user.email);
    const first = await PasswordReset.findOne({ userId: user._id }).select("+codeHash");
    await PasswordReset.updateOne({ userId: user._id }, {
      $set: { lastSentAt: new Date(Date.now() - 61_000), attempts: 3 },
    });
    await requestCode(user.email);
    const second = await PasswordReset.findOne({ userId: user._id }).select("+codeHash");
    expect(mail.sent).toHaveLength(2);
    expect(second!.lastSentAt.getTime()).toBeGreaterThan(first!.lastSentAt.getTime());
    expect(second?.attempts).toBe(0);
    expect(second!.codeExpiresAt.getTime() - second!.lastSentAt.getTime()).toBe(180_000);
  });

  it("invalidates a previously issued reset code after a password change", async () => {
    const user = await createUser();
    await requestCode(user.email);
    const code = mail.sent[0]!.code;
    const changed = await request(app).patch("/api/users/me")
      .set("Cookie", cookie(user._id.toString()))
      .send({ currentPassword: oldPassword, newPassword });
    expect(changed.status).toBe(200);
    expect((await PasswordReset.findOne({ userId: user._id }))?.issuedTokenVersion).toBe(0);
    expect((await verifyCode(user.email, code)).status).toBe(400);
  });

  it("rejects expired codes and tokens using stored expiry dates", async () => {
    const user = await createUser();
    await requestCode(user.email);
    const code = mail.sent[0]!.code;
    await PasswordReset.updateOne({ userId: user._id }, { $set: { codeExpiresAt: new Date(Date.now() - 1000) } });
    expect((await verifyCode(user.email, code)).status).toBe(400);
    await PasswordReset.updateOne({ userId: user._id }, { $set: { codeExpiresAt: new Date(Date.now() + 180_000) } });
    const verified = await verifyCode(user.email, code);
    expect(verified.status).toBe(200);
    await PasswordReset.updateOne({ userId: user._id }, { $set: { resetTokenExpiresAt: new Date(Date.now() - 1000) } });
    const completed = await request(app).post("/api/auth/password-reset/complete")
      .send({ email: user.email, resetToken: verified.body.resetToken, newPassword });
    expect(completed.status).toBe(400);
    expect((await User.findById(user._id))?.tokenVersion).toBe(0);
  });

  it("consumes a reset token, changes password, and invalidates the previous session", async () => {
    const user = await createUser();
    const oldAuth = cookie(user._id.toString());
    await requestCode(user.email);
    const verified = await verifyCode(user.email, mail.sent[0]!.code);
    expect(verified.status).toBe(200);
    const payload = { email: user.email, resetToken: verified.body.resetToken, newPassword };
    expect((await request(app).post("/api/auth/password-reset/complete").send(payload)).status).toBe(200);
    expect(await PasswordReset.countDocuments({ userId: user._id })).toBe(0);
    expect((await User.findById(user._id))?.tokenVersion).toBe(1);
    expect((await request(app).get("/api/auth/me").set("Cookie", oldAuth)).status).toBe(401);
    expect((await request(app).post("/api/auth/password-reset/complete").send(payload)).status).toBe(400);
    expect((await request(app).post("/api/auth/login").send({ email: user.email, password: newPassword })).status).toBe(200);
  });

  it("rolls back token consumption when updating the user fails inside the transaction", async () => {
    const user = await createUser();
    await requestCode(user.email);
    const verified = await verifyCode(user.email, mail.sent[0]!.code);
    expect(verified.status).toBe(200);
    const update = vi.spyOn(User, "updateOne").mockRejectedValueOnce(new Error("injected update failure"));
    const failed = await request(app).post("/api/auth/password-reset/complete")
      .send({ email: user.email, resetToken: verified.body.resetToken, newPassword });
    update.mockRestore();
    expect(failed.status).toBe(503);
    expect(await PasswordReset.countDocuments({ userId: user._id })).toBe(1);
    expect((await User.findById(user._id))?.tokenVersion).toBe(0);
    const retried = await request(app).post("/api/auth/password-reset/complete")
      .send({ email: user.email, resetToken: verified.body.resetToken, newPassword });
    expect(retried.status).toBe(200);
  });
});

describe("MongoDB integration: account deletion", () => {
  it("deletes only the owner's User, Routine, Workout, and PasswordReset records", async () => {
    const owner = await createUser();
    const other = await createUser();
    await createWorkout(owner);
    await createWorkout(other);
    await createPasswordReset(owner._id);
    await createPasswordReset(other._id);
    const removed = await request(app).delete("/api/users/me")
      .set("Cookie", cookie(owner._id.toString())).send({ currentPassword: oldPassword });
    expect(removed.status).toBe(200);
    expect(await User.exists({ _id: owner._id })).toBeNull();
    expect(await Routine.countDocuments({ userId: owner._id })).toBe(0);
    expect(await Workout.countDocuments({ userId: owner._id })).toBe(0);
    expect(await PasswordReset.countDocuments({ userId: owner._id })).toBe(0);
    expect(await User.exists({ _id: other._id })).not.toBeNull();
    expect(await Routine.countDocuments({ userId: other._id })).toBe(1);
    expect(await Workout.countDocuments({ userId: other._id })).toBe(1);
    expect(await PasswordReset.countDocuments({ userId: other._id })).toBe(1);
  });

  it("rolls back a deleted user when routine deletion fails inside the transaction", async () => {
    const user = await createUser();
    await createWorkout(user);
    await createPasswordReset(user._id);
    const removeRoutines = vi.spyOn(Routine, "deleteMany").mockRejectedValueOnce(new Error("injected delete failure"));
    const failed = await request(app).delete("/api/users/me")
      .set("Cookie", cookie(user._id.toString())).send({ currentPassword: oldPassword });
    removeRoutines.mockRestore();
    expect(failed.status).toBe(500);
    expect(await User.exists({ _id: user._id })).not.toBeNull();
    expect(await Routine.countDocuments({ userId: user._id })).toBe(1);
    expect(await Workout.countDocuments({ userId: user._id })).toBe(1);
    expect(await PasswordReset.countDocuments({ userId: user._id })).toBe(1);
  });

  it("rolls back all four collections when PasswordReset deletion fails", async () => {
    const user = await createUser();
    await createWorkout(user);
    await createPasswordReset(user._id);
    const removeResets = vi.spyOn(PasswordReset, "deleteMany").mockRejectedValueOnce(new Error("injected reset deletion failure"));
    const failed = await request(app).delete("/api/users/me")
      .set("Cookie", cookie(user._id.toString())).send({ currentPassword: oldPassword });
    removeResets.mockRestore();
    expect(failed.status).toBe(500);
    expect(await User.exists({ _id: user._id })).not.toBeNull();
    expect(await Routine.countDocuments({ userId: user._id })).toBe(1);
    expect(await Workout.countDocuments({ userId: user._id })).toBe(1);
    expect(await PasswordReset.countDocuments({ userId: user._id })).toBe(1);
  });
});

describe("MongoDB integration: routine validation", () => {
  function routineInput() {
    const set = { setNumber: 1, targetReps: 8, targetWeightKg: 20 };
    const exercise = (name: string) => ({
      name, muscleGroups: ["chest"], restSeconds: 60, notes: "",
      sets: [{ ...set }],
    });
    return {
      name: "Validated routine", goal: "strength", experienceLevel: "beginner",
      weeklyFrequency: 1, sessionDurationMinutes: 30, location: "gym",
      days: [{ dayNumber: 1, name: "Day 1", targetMuscleGroups: ["chest"],
        exercises: [exercise("Bench press"), exercise("Incline press")] }],
    };
  }

  it("rejects supplied duplicate day IDs on creation; a direct model write can still store them", async () => {
    const user = await createUser();
    const input = routineInput();
    input.weeklyFrequency = 2;
    const dayId = randomUUID();
    const days = [
      { ...input.days[0], id: dayId, dayNumber: 1, name: "First day" },
      { ...input.days[0], id: dayId, dayNumber: 2, name: "Second day" },
    ];
    const rejected = await request(app).post("/api/routines/")
      .set("Cookie", cookie(user._id.toString())).send({ ...input, days });
    expect(rejected.status).toBe(400);
    expect(await Routine.countDocuments({ userId: user._id })).toBe(0);
    const exerciseId = randomUUID();
    const duplicateExercises = input.days[0].exercises.map((exercise) => ({ ...exercise, id: exerciseId }));
    const rejectedExercises = await request(app).post("/api/routines/")
      .set("Cookie", cookie(user._id.toString())).send({
        ...input, days: [{ ...input.days[0], exercises: duplicateExercises }],
      });
    expect(rejectedExercises.status).toBe(400);
    expect(await Routine.countDocuments({ userId: user._id })).toBe(0);
    const stored = await Routine.create({ userId: user._id, ...input, days });
    expect(stored.days.map((day) => day.id)).toEqual([dayId, dayId]);
    const started = await request(app).post("/api/workouts/")
      .set("Cookie", cookie(user._id.toString()))
      .send({ routineId: stored._id.toString(), routineDayId: dayId, workoutDate: date });
    expect(started.status).toBe(201);
    expect(started.body.workout.routineDayName).toBe("First day");
  });

  it("rejects duplicate day IDs on update and preserves the correct workout day", async () => {
    const user = await createUser();
    const input = routineInput();
    input.weeklyFrequency = 2;
    input.days.push({ ...input.days[0], dayNumber: 2, name: "Second day" });
    const created = await request(app).post("/api/routines/")
      .set("Cookie", cookie(user._id.toString())).send(input);
    expect(created.status).toBe(201);
    const { id, userId: _userId, createdAt: _createdAt, updatedAt, ...edit } = created.body.routine;
    edit.days[1].id = edit.days[0].id;
    const changed = await request(app).put(`/api/routines/${id}`)
      .set("Cookie", cookie(user._id.toString()))
      .send({ ...edit, expectedUpdatedAt: updatedAt });
    expect(changed.status).toBe(400);
    expect(changed.body.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "days.1.id" }),
    ]));
    const stored = await Routine.findById(id);
    expect(stored?.updatedAt.toISOString()).toBe(updatedAt);
    expect(stored?.days[0].id).not.toBe(stored?.days[1].id);
    const started = await request(app).post("/api/workouts/")
      .set("Cookie", cookie(user._id.toString()))
      .send({ routineId: id, routineDayId: stored?.days[1].id, workoutDate: date });
    expect(started.status).toBe(201);
    expect(started.body.workout.routineDayName).toBe("Second day");
  });

  it("rejects duplicate exercise IDs within a day and preserves the correct set target", async () => {
    const user = await createUser();
    const created = await request(app).post("/api/routines/")
      .set("Cookie", cookie(user._id.toString())).send(routineInput());
    expect(created.status).toBe(201);
    expect(created.body.routine.days[0].exercises[0].id)
      .not.toBe(created.body.routine.days[0].exercises[1].id);
    const { id, userId: _userId, createdAt: _createdAt, updatedAt, ...edit } = created.body.routine;
    const duplicateId = edit.days[0].exercises[0].id;
    edit.days[0].exercises[1].id = duplicateId;
    const changed = await request(app).put(`/api/routines/${id}`)
      .set("Cookie", cookie(user._id.toString()))
      .send({ ...edit, expectedUpdatedAt: updatedAt });
    expect(changed.status).toBe(400);
    expect(changed.body.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "days.0.exercises.1.id" }),
    ]));
    const stored = await Routine.findById(id);
    expect(stored?.updatedAt.toISOString()).toBe(updatedAt);
    expect(stored?.days[0].exercises[0].id).not.toBe(stored?.days[0].exercises[1].id);
    const started = await request(app).post("/api/workouts/")
      .set("Cookie", cookie(user._id.toString()))
      .send({ routineId: id, routineDayId: edit.days[0].id, workoutDate: date });
    expect(started.status).toBe(201);
    expect(started.body.workout.exercises.map((exercise: { routineExerciseId: string }) =>
      exercise.routineExerciseId)).toEqual(stored?.days[0].exercises.map((exercise) => exercise.id));
    const secondId = stored!.days[0].exercises[1].id;
    const recorded = await request(app).patch(`/api/workouts/${started.body.workout.id}/sets`)
      .set("Cookie", cookie(user._id.toString()))
      .send({ routineExerciseId: secondId, setNumber: 1, actualReps: 9,
        actualWeightKg: 20, isCompleted: true });
    expect(recorded.status).toBe(200);
    expect(recorded.body.workout.exercises.map((exercise: { sets: Array<{ actualReps: number | null }> }) =>
      exercise.sets[0].actualReps)).toEqual([null, 9]);
  });

  it("allows the same exercise ID in different days and keeps each day addressable", async () => {
    const user = await createUser();
    const input = routineInput();
    input.weeklyFrequency = 2;
    input.days.push({ ...input.days[0], dayNumber: 2, name: "Second day" });
    const created = await request(app).post("/api/routines/")
      .set("Cookie", cookie(user._id.toString())).send(input);
    expect(created.status).toBe(201);
    expect(created.body.routine.days[0].id).not.toBe(created.body.routine.days[1].id);
    const { id, userId: _userId, createdAt: _createdAt, updatedAt, ...edit } = created.body.routine;
    edit.days[1].exercises[0].id = edit.days[0].exercises[0].id;
    const changed = await request(app).put(`/api/routines/${id}`)
      .set("Cookie", cookie(user._id.toString()))
      .send({ ...edit, expectedUpdatedAt: updatedAt });
    expect(changed.status).toBe(200);
    const started = await request(app).post("/api/workouts/")
      .set("Cookie", cookie(user._id.toString()))
      .send({ routineId: id, routineDayId: edit.days[1].id, workoutDate: date });
    expect(started.status).toBe(201);
    expect(started.body.workout.routineDayName).toBe("Second day");
    expect(started.body.workout.exercises[0].routineExerciseId).toBe(edit.days[0].exercises[0].id);
  });

  it("creates a normal routine and permits the same set number in different exercises", async () => {
    const user = await createUser();
    const result = await request(app).post("/api/routines/")
      .set("Cookie", cookie(user._id.toString())).send(routineInput());
    expect(result.status).toBe(201);
    expect(result.body.routine.days[0].exercises.map((exercise: { sets: Array<{ setNumber: number }> }) =>
      exercise.sets[0].setNumber)).toEqual([1, 1]);
    expect(await Routine.countDocuments({ userId: user._id })).toBe(1);
  });

  it("rejects duplicate set numbers in one exercise during creation", async () => {
    const user = await createUser();
    const input = routineInput();
    input.days[0].exercises[0].sets.push({ setNumber: 1, targetReps: 10, targetWeightKg: 25 });
    const result = await request(app).post("/api/routines/")
      .set("Cookie", cookie(user._id.toString())).send(input);
    expect(result.status).toBe(400);
    expect(result.body.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "days.0.exercises.0.sets.1.setNumber" }),
    ]));
    expect(await Routine.countDocuments({ userId: user._id })).toBe(0);
  });

  it("rejects duplicate set numbers during update without changing the stored routine", async () => {
    const user = await createUser();
    const created = await request(app).post("/api/routines/")
      .set("Cookie", cookie(user._id.toString())).send(routineInput());
    expect(created.status).toBe(201);
    const { id, userId: _userId, createdAt: _createdAt, updatedAt, ...input } = created.body.routine;
    input.days[0].exercises[0].sets.push({ setNumber: 1, targetReps: 10, targetWeightKg: 25 });
    const result = await request(app).put(`/api/routines/${id}`)
      .set("Cookie", cookie(user._id.toString()))
      .send({ ...input, expectedUpdatedAt: updatedAt });
    expect(result.status).toBe(400);
    expect(result.body.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "days.0.exercises.0.sets.1.setNumber" }),
    ]));
    const saved = await Routine.findById(id);
    expect(saved?.days[0].exercises[0].sets).toHaveLength(1);
    expect(saved?.updatedAt.toISOString()).toBe(updatedAt);
  });
});

describe("MongoDB integration: workouts", () => {
  it("preserves the first completion and distinguishes an overlapping completion from a later retry", async () => {
    const user = await createUser();
    const { workoutId } = await createWorkout(user);
    const auth = cookie(user._id.toString());
    const path = `/api/workouts/${workoutId}`;
    const [first, overlapping] = await raceWorkoutRequests(workoutId,
      () => request(app).post(`${path}/complete`).set("Cookie", auth).send({ notes: "first completion" }),
      () => request(app).post(`${path}/complete`).set("Cookie", auth).send({ notes: "stale completion" }),
    );
    expect(first.status).toBe(200);
    expect(overlapping.status).toBe(409);
    const retry = await request(app).post(`${path}/complete`).set("Cookie", auth).send({ notes: "retry" });
    expect(retry.status).toBe(200);
    expect(retry.body.workout).toEqual(first.body.workout);
    const stored = await Workout.findById(workoutId);
    expect(stored?.notes).toBe("first completion");
    expect(stored?.completedAt?.toISOString()).toBe(first.body.workout.completedAt);
    expect(stored?.updatedAt.toISOString()).toBe(first.body.workout.updatedAt);
  });

  it.each([
    ["set", true], ["set", false],
    ["reset", true], ["reset", false],
    ["delete", true], ["delete", false],
  ] as const)("serializes %s versus completion (completion first: %s) without data loss", async (operation, finishFirst) => {
    const user = await createUser();
    const { workoutId, exerciseId } = await createWorkout(user);
    const auth = cookie(user._id.toString());
    const path = `/api/workouts/${workoutId}`;
    const seeded = await Workout.findById(workoutId).orFail();
    seeded.exercises[0].sets[0].actualReps = 6;
    seeded.exercises[0].sets[0].isCompleted = true;
    seeded.exercises.push({ ...seeded.toObject().exercises[0], routineExerciseId: randomUUID(), name: "Second exercise" });
    await seeded.save();
    const finish = () => request(app).post(`${path}/complete`).set("Cookie", auth).send({ notes: "finished" });
    const mutate = () => operation === "set"
      ? request(app).patch(`${path}/sets`).set("Cookie", auth).send({
        routineExerciseId: exerciseId, setNumber: 1, actualReps: 12, actualWeightKg: 30, isCompleted: true,
      })
      : request(app).delete(`${path}/exercises/${exerciseId}${operation === "reset" ? "/sets/1" : ""}`).set("Cookie", auth);
    const [winner, loser] = await raceWorkoutRequests(workoutId,
      finishFirst ? finish : mutate, finishFirst ? mutate : finish);
    expect(winner.status).toBe(200);
    expect(loser.status).toBe(409);
    const current = await request(app).get(path).set("Cookie", auth);
    expect(current.status).toBe(200);
    expect(current.body.workout).toEqual(winner.body.workout);
    expect(current.body.workout.updatedAt).not.toBe(seeded.updatedAt.toISOString());
    if (finishFirst) {
      expect(current.body.workout.status).toBe("completed");
      expect(current.body.workout.exercises).toHaveLength(2);
      expect(current.body.workout.exercises[0].sets[0].actualReps).toBe(6);
    } else {
      expect(current.body.workout.status).toBe("in_progress");
      const completed = await finish();
      expect(completed.status).toBe(200);
      expect(completed.body.workout.exercises).toEqual(winner.body.workout.exercises);
    }
  });

  it("rejects a stale routine edit and preserves the newer edit", async () => {
    const user = await createUser();
    const { routine } = await createRoutine(user._id);
    const path = `/api/routines/${routine._id}`;
    const auth = cookie(user._id.toString());
    const firstRead = (await request(app).get(path).set("Cookie", auth)).body.routine;
    const secondRead = (await request(app).get(path).set("Cookie", auth)).body.routine;
    const { id: _firstId, userId: _firstUserId, createdAt: _firstCreatedAt, updatedAt: _firstUpdatedAt, ...firstInput } = firstRead;
    const { id: _secondId, userId: _secondUserId, createdAt: _secondCreatedAt, updatedAt: _secondUpdatedAt, ...secondInput } = secondRead;
    expect((await request(app).put(path).set("Cookie", auth).send({ ...firstInput, name: "first edit", expectedUpdatedAt: firstRead.updatedAt })).status).toBe(200);
    expect((await request(app).put(path).set("Cookie", auth).send({ ...secondInput, name: "second edit", expectedUpdatedAt: secondRead.updatedAt })).status).toBe(409);
    expect((await Routine.findById(routine._id))?.name).toBe("first edit");
  });

  it("requires a routine version and retains owner-only access", async () => {
    const owner = await createUser();
    const other = await createUser();
    const { routine } = await createRoutine(owner._id);
    const path = `/api/routines/${routine._id}`;
    const read = (await request(app).get(path).set("Cookie", cookie(owner._id.toString()))).body.routine;
    const { id: _id, userId: _userId, createdAt: _createdAt, updatedAt: _updatedAt, ...input } = read;
    expect((await request(app).put(path).set("Cookie", cookie(owner._id.toString())).send(input)).status).toBe(400);
    expect((await request(app).put(path).set("Cookie", cookie(other._id.toString())).send({
      ...input, expectedUpdatedAt: read.updatedAt,
    })).status).toBe(404);
    expect((await Routine.findById(routine._id))?.name).toBe(routine.name);
  });

  it("rejects a stale completed-workout note edit and preserves the newer set", async () => {
    const user = await createUser();
    const { workoutId, exerciseId } = await createWorkout(user);
    const auth = cookie(user._id.toString());
    const path = `/api/workouts/${workoutId}`;
    expect((await request(app).post(`${path}/complete`).set("Cookie", auth).send({})).status).toBe(200);
    const firstRead = (await request(app).get(path).set("Cookie", auth)).body.workout;
    const secondRead = (await request(app).get(path).set("Cookie", auth)).body.workout;
    expect(firstRead.updatedAt).toBe(secondRead.updatedAt);
    expect((await request(app).patch(`${path}/sets`).set("Cookie", auth).send({
      routineExerciseId: exerciseId, setNumber: 1, actualReps: 11, actualWeightKg: 25, isCompleted: true,
      expectedUpdatedAt: firstRead.updatedAt,
    })).status).toBe(200);
    const staleSets = secondRead.exercises.flatMap((exercise: { routineExerciseId: string; sets: Array<{ setNumber: number; actualReps: number | null; actualWeightKg: number | null; isCompleted: boolean }> }) =>
      exercise.sets.map((set) => ({ routineExerciseId: exercise.routineExerciseId, ...set,
        targetReps: undefined, targetWeightKg: undefined })));
    expect((await request(app).patch(path).set("Cookie", auth).send({
      notes: "second request note", sets: staleSets, deletedExerciseIds: [], deletedSets: [],
      expectedUpdatedAt: secondRead.updatedAt,
    })).status).toBe(409);
    const saved = await Workout.findById(workoutId);
    expect(saved?.notes).not.toBe("second request note");
    expect(saved?.exercises[0]?.sets[0]?.actualReps).toBe(11);
  });

  it("saves notes without rewriting sets and rejects a stale set edit", async () => {
    const user = await createUser();
    const { workoutId, exerciseId } = await createWorkout(user);
    const auth = cookie(user._id.toString());
    const path = `/api/workouts/${workoutId}`;
    expect((await request(app).post(`${path}/complete`).set("Cookie", auth).send({})).status).toBe(200);
    const before = (await request(app).get(path).set("Cookie", auth)).body.workout;
    const notes = await request(app).patch(path).set("Cookie", auth).send({
      notes: "new note", sets: [], deletedExerciseIds: [], deletedSets: [],
      exerciseUpdates: [], expectedUpdatedAt: before.updatedAt,
    });
    expect(notes.status).toBe(200);
    expect(notes.body.workout.updatedAt).not.toBe(before.updatedAt);
    const staleSet = await request(app).patch(`${path}/sets`).set("Cookie", auth).send({
      routineExerciseId: exerciseId, setNumber: 1, actualReps: 12, actualWeightKg: 30,
      isCompleted: true, expectedUpdatedAt: before.updatedAt,
    });
    expect(staleSet.status).toBe(409);
    const saved = await Workout.findById(workoutId);
    expect(saved?.notes).toBe("new note");
    expect(saved?.exercises[0]?.sets[0]?.actualReps).toBeNull();
  });

  it("copies planned sets and retains the snapshot after the original routine changes", async () => {
    const user = await createUser();
    const { routine, workoutId } = await createWorkout(user);
    await Routine.updateOne({ _id: routine._id }, { $set: { name: "Changed routine", "days.0.exercises.0.name": "Changed exercise" } });
    const saved = await Workout.findById(workoutId);
    expect(saved?.routineName).toBe("Original routine");
    expect(saved?.exercises[0]?.name).toBe("Bench press");
    expect(saved?.exercises[0]?.sets[0]?.targetReps).toBe(8);
    expect(saved?.exercises[0]?.sets[0]?.actualReps).toBeNull();
  });

  it("persists completion state independently from positive reps and returns the stored value", async () => {
    const user = await createUser();
    const { workoutId, exerciseId } = await createWorkout(user);
    const auth = cookie(user._id.toString());
    const set = { routineExerciseId: exerciseId, setNumber: 1, actualReps: 8, actualWeightKg: 0, isCompleted: false };
    expect((await request(app).patch(`/api/workouts/${workoutId}/sets`).set("Cookie", auth).send(set)).status).toBe(200);
    expect((await Workout.findById(workoutId))?.exercises[0]?.sets[0]?.isCompleted).toBe(false);
    set.isCompleted = true;
    expect((await request(app).patch(`/api/workouts/${workoutId}/sets`).set("Cookie", auth).send(set)).status).toBe(200);
    expect((await request(app).post(`/api/workouts/${workoutId}/complete`).set("Cookie", auth).send({})).status).toBe(200);
    const reloaded = await request(app).get(`/api/workouts/${workoutId}`).set("Cookie", auth);
    expect(reloaded.body.workout.exercises[0].sets[0]).toMatchObject({ actualReps: 8, actualWeightKg: 0, isCompleted: true });
    expect((await Workout.findById(workoutId))?.exercises[0]?.sets[0]?.isCompleted).toBe(true);
  });

  it("rejects a completed-workout edit with a stale expectedUpdatedAt", async () => {
    const user = await createUser();
    const { workoutId, exerciseId } = await createWorkout(user);
    const auth = cookie(user._id.toString());
    const completed = await request(app).post(`/api/workouts/${workoutId}/complete`).set("Cookie", auth).send({});
    expect(completed.status).toBe(200);
    const stale = completed.body.workout.updatedAt as string;
    const current = await Workout.findById(workoutId);
    await Workout.updateOne({ _id: workoutId }, { $set: { updatedAt: new Date(Date.parse(stale) + 5_000) } });
    const update = {
      notes: "stale edit", sets: [], deletedExerciseIds: [], deletedSets: [],
      exerciseUpdates: [{ routineExerciseId: exerciseId, name: "Bench press", muscleGroups: ["chest"],
        restSeconds: 60, routineNotes: "original", notes: "", sets: [{ setNumber: 1,
          targetReps: 8, targetWeightKg: 20, actualReps: null, actualWeightKg: null, isCompleted: false }] }],
      expectedUpdatedAt: stale,
    };
    const rejected = await request(app).patch(`/api/workouts/${workoutId}`).set("Cookie", auth).send(update);
    expect(rejected.status).toBe(409);
    expect((await Workout.findById(workoutId))?.notes).toBe(current?.notes);
  });
});
