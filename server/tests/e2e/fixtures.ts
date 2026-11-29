import { randomUUID } from "node:crypto";
import { hash } from "bcryptjs";
import mongoose from "mongoose";
import type { Connection } from "mongoose";
import { test as base, expect } from "@playwright/test";
import { E2E_API_ORIGIN, E2E_WEB_ORIGIN } from "../../../e2e/constants.js";

interface TestAccount {
  email: string;
  password: string;
  db: Connection;
  seedUser: (email?: string) => Promise<string>;
  seedRoutine: (userId: string, name: string) => Promise<{
    routineId: string;
    dayId: string;
    exerciseId: string;
  }>;
  seedCompletedWorkout: (userId: string, routine: {
    routineId: string;
    dayId: string;
    exerciseId: string;
  }) => Promise<string>;
}

function checkedUri(): { uri: string; name: string } {
  const uri = process.env.E2E_MONGODB_URI;
  const name = process.env.E2E_MONGODB_NAME;
  if (!uri || !name || uri !== process.env.MONGODB_URI ||
      !/^e2e_[0-9a-f]{32}$/.test(name)) {
    throw new Error("Missing generated E2E MongoDB connection");
  }
  const parsed = new URL(uri);
  if (parsed.protocol !== "mongodb:" || parsed.hostname !== "127.0.0.1" ||
      parsed.pathname !== `/${name}` || !parsed.searchParams.has("replicaSet")) {
    throw new Error("Refusing nonlocal E2E MongoDB URI");
  }
  return { uri, name };
}

function assertTestConnection(connection: Connection, name: string): void {
  if (connection.readyState !== 1 || connection.name !== name ||
      connection.host !== "127.0.0.1") {
    throw new Error("Refusing to write outside the E2E test database");
  }
}

export const test = base.extend<{ account: TestAccount }>({
  account: async ({ context }, use) => {
    // This also blocks external fonts and any accidental browser-side API call.
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === E2E_WEB_ORIGIN || url.origin === E2E_API_ORIGIN) {
        return route.continue();
      }
      return route.abort();
    });
    await context.addInitScript(() => {
      localStorage.setItem("ai-workout-language", "en");
    });

    const { uri, name } = checkedUri();
    const connection = mongoose.createConnection(uri, {
      serverSelectionTimeoutMS: 10_000,
    });
    const users = connection.collection("users");
    const resets = connection.collection("passwordresets");
    const routines = connection.collection("routines");
    const workouts = connection.collection("workouts");
    const email = `e2e-${randomUUID()}@example.test`;
    const password = "E2ePassword1!";
    const emails = new Set([email]);

    try {
      await connection.asPromise();
      assertTestConnection(connection, name);
      await use({
        email,
        password,
        db: connection,
        seedUser: async (nextEmail = email) => {
          assertTestConnection(connection, name);
          emails.add(nextEmail);
          const result = await users.insertOne({
            email: nextEmail,
            name: "E2E User",
            passwordHash: await hash(password, 12),
            tokenVersion: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          return result.insertedId.toString();
        },
        seedRoutine: async (userId, routineName) => {
          assertTestConnection(connection, name);
          const dayId = randomUUID();
          const exerciseId = randomUUID();
          const result = await routines.insertOne({
            userId: new mongoose.Types.ObjectId(userId),
            name: routineName,
            goal: "strength",
            experienceLevel: "beginner",
            weeklyFrequency: 1,
            sessionDurationMinutes: 30,
            location: "gym",
            days: [{
              id: dayId, dayNumber: 1, name: "Strength day",
              targetMuscleGroups: ["chest"],
              exercises: [{
                id: exerciseId, name: "Bench press", muscleGroups: ["chest"],
                restSeconds: 60, notes: "Original plan",
                sets: [{ setNumber: 1, targetReps: 8, targetWeightKg: 20 }],
              }],
            }],
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          return { routineId: result.insertedId.toString(), dayId, exerciseId };
        },
        seedCompletedWorkout: async (userId, routine) => {
          assertTestConnection(connection, name);
          const now = new Date();
          const result = await workouts.insertOne({
            userId: new mongoose.Types.ObjectId(userId),
            routineId: new mongoose.Types.ObjectId(routine.routineId),
            routineName: "Original routine",
            routineDayId: routine.dayId,
            routineDayName: "Strength day",
            workoutDate: now.toISOString().slice(0, 10),
            status: "completed",
            exercises: [{
              routineExerciseId: routine.exerciseId,
              name: "Bench press",
              muscleGroups: ["chest"],
              restSeconds: 60,
              routineNotes: "Original plan",
              notes: "",
              sets: [{
                setNumber: 1, targetReps: 8, targetWeightKg: 20,
                actualReps: 8, actualWeightKg: 22, isCompleted: true,
              }],
            }],
            startedAt: now,
            completedAt: now,
            notes: "Original note",
            createdAt: now,
            updatedAt: now,
          });
          return result.insertedId.toString();
        },
      });
    } finally {
      try {
        if (connection.readyState === 1) {
          assertTestConnection(connection, name);
          for (const nextEmail of emails) {
            const user = await users.findOne({ email: nextEmail });
            if (!user) continue;
            await resets.deleteMany({ userId: user._id });
            await workouts.deleteMany({ userId: user._id });
            await routines.deleteMany({ userId: user._id });
            await users.deleteOne({ _id: user._id });
          }
        }
      } finally {
        await connection.close();
      }
    }
  },
});

export { expect };
