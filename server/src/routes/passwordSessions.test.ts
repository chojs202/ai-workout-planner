import { hash } from "bcryptjs";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { app } from "../app.js";
import { User } from "../models/User.js";
import { PasswordReset } from "../models/PasswordReset.js";
import mongoose from "mongoose";

const userId = "507f191e810c19729de860ea";
const oldPassword = "OldPassword123!";
const newPassword = "NewPassword123!";
const secret = "password-session-test";
let passwordHash: string;
let tokenVersion: number | undefined;
let name: string;
let updateCount: number;
let findOneAndUpdate: ReturnType<typeof vi.spyOn>;

function cookie(version = 0) {
  return "auth_token=" + jwt.sign({ tokenVersion: version }, secret, {
    subject: userId, algorithm: "HS256",
  });
}
function readUser() {
  return { _id: { toString: () => userId }, email: "person@example.com",
    name, passwordHash, tokenVersion };
}
function matchesVersion(filter: Record<string, unknown>) {
  if ("tokenVersion" in filter) return filter.tokenVersion === tokenVersion;
  return !("$or" in filter) || tokenVersion === undefined || tokenVersion === 0;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function firstSetCookie(headers: Record<string, string>): string {
  const cookies: unknown = headers["set-cookie"];
  if (!Array.isArray(cookies) || typeof cookies[0] !== "string") {
    throw new Error("Expected a Set-Cookie header");
  }
  return cookies[0].split(";")[0];
}
beforeEach(async () => {
  vi.stubEnv("JWT_SECRET", secret);
  passwordHash = await hash(oldPassword, 4);
  tokenVersion = 0;
  name = "Original";
  updateCount = 0;
  vi.spyOn(User, "findById").mockImplementation(() => ({
    select: () => ({
      lean: async () => readUser(),
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(readUser()).then(resolve),
    }),
    then: (resolve: (value: unknown) => unknown) => Promise.resolve(readUser()).then(resolve),
  }) as never);
  findOneAndUpdate = vi.spyOn(User, "findOneAndUpdate").mockImplementation(
    (filter?: unknown, update?: unknown) => {
      if (!isRecord(filter) || !isRecord(update)) {
        throw new Error("Expected a conditional user update");
      }
      if (filter.passwordHash !== passwordHash || !matchesVersion(filter)) {
        return Promise.resolve(null) as never;
      }
      const changes = update.$set as { passwordHash?: string; name?: string };
      if (changes.passwordHash) passwordHash = changes.passwordHash;
      if (changes.name) name = changes.name;
      if (update.$inc) tokenVersion = (tokenVersion ?? 0) + 1;
      updateCount += 1;
      return Promise.resolve(readUser()) as never;
    },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  { path: "/api/users/me", body: { currentPassword: oldPassword, newPassword }, expectedName: "Original" },
  { path: "/api/users/me/profile", body: { name: "Updated", currentPassword: oldPassword, newPassword }, expectedName: "Updated" },
])("invalidates old sessions and retains the requesting session through $path", async ({ path, body, expectedName }) => {
  const before = cookie();
  const changed = await request(app).patch(path).set("Cookie", before).send(body).expect(200);
  expect(tokenVersion).toBe(1);
  expect(name).toBe(expectedName);
  expect(changed.headers["set-cookie"]).toBeDefined();
  const issued = firstSetCookie(changed.headers);
  expect(jwt.verify(issued.slice("auth_token=".length), secret)).toMatchObject({ sub: userId, tokenVersion: 1 });
  await request(app).get("/api/auth/me").set("Cookie", issued).expect(200);
  await request(app).get("/api/auth/me").set("Cookie", before).expect(401);
});

it("keeps both sessions when updating only a name", async () => {
  await request(app).patch("/api/users/me/profile").set("Cookie", cookie()).send({ name: "Updated" }).expect(200);
  expect(tokenVersion).toBe(0);
  await request(app).get("/api/auth/me").set("Cookie", cookie()).expect(200);
});

it.each([undefined, 0])("upgrades a user with tokenVersion %s", async (version) => {
  tokenVersion = version;
  const changed = await request(app).patch("/api/users/me").set("Cookie", cookie())
    .send({ currentPassword: oldPassword, newPassword }).expect(200);
  expect(tokenVersion).toBe(1);
  expect(changed.headers["set-cookie"]).toBeDefined();
});

it.each([
  { currentPassword: "WrongPassword123!", newPassword },
  { currentPassword: oldPassword, newPassword: oldPassword },
])("preserves data and session on invalid password changes", async (body) => {
  const result = await request(app).patch("/api/users/me").set("Cookie", cookie()).send(body).expect(400);
  expect(result.headers["set-cookie"]).toBeUndefined();
  expect(tokenVersion).toBe(0);
  expect(updateCount).toBe(0);
  await request(app).get("/api/auth/me").set("Cookie", cookie()).expect(200);
});

it("allows one conditional write when two changes race on the same password and version", async () => {
  const staleHash = passwordHash;
  const first = await request(app).patch("/api/users/me").set("Cookie", cookie())
    .send({ currentPassword: oldPassword, newPassword }).expect(200);
  const condition = { _id: userId, passwordHash: staleHash, tokenVersion: 0 };
  const loser = await (findOneAndUpdate as unknown as (filter: object, update: object) => Promise<unknown>)(
    condition, { $set: { passwordHash: staleHash }, $inc: { tokenVersion: 1 } });
  expect(loser).toBeNull();
  expect(updateCount).toBe(1);
  expect(first.headers["set-cookie"]).toBeDefined();
});

it("rejects a reset code issued before the password changed", async () => {
  await request(app).patch("/api/users/me").set("Cookie", cookie())
    .send({ currentPassword: oldPassword, newPassword }).expect(200);
  vi.spyOn(User, "findOne").mockReturnValue({
    select: () => ({ lean: async () => readUser() }),
  } as never);
  const resetLookup = vi.spyOn(PasswordReset, "findOneAndUpdate").mockReturnValue({
    select: async () => null,
  } as never);
  await request(app).post("/api/auth/password-reset/verify")
    .send({ email: "person@example.com", code: "123456" }).expect(400);
  expect(resetLookup).toHaveBeenCalledWith(
    expect.objectContaining({ issuedTokenVersion: 1 }),
    expect.anything(),
    expect.anything(),
  );
});

it("rejects a reset token issued before the password changed", async () => {
  await request(app).patch("/api/users/me").set("Cookie", cookie())
    .send({ currentPassword: oldPassword, newPassword }).expect(200);
  vi.spyOn(User, "findOne").mockImplementation((filter?: unknown) => {
    if (isRecord(filter) && "email" in filter) return { select: () => ({ lean: async () => readUser() }) } as never;
    return { select: () => ({ session: () => ({ lean: async () => null }) }) } as never;
  });
  vi.spyOn(PasswordReset, "exists").mockResolvedValue({ _id: userId } as never);
  vi.spyOn(PasswordReset, "findOneAndDelete").mockResolvedValue({
    issuedTokenVersion: 0,
  } as never);
  vi.spyOn(mongoose.connection, "transaction").mockImplementation(async (callback) =>
    callback({} as never));
  const response = await request(app).post("/api/auth/password-reset/complete").send({
    email: "person@example.com",
    resetToken: "a".repeat(64),
    newPassword: "AnotherPassword123!",
  }).expect(400);
  expect(response.body.code).toBe("PASSWORD_RESET_TOKEN_INVALID_OR_EXPIRED");
  expect(tokenVersion).toBe(1);
  expect(updateCount).toBe(1);
});

it("does not authorize a delayed login token issued from the old password snapshot", async () => {
  const snapshot = readUser();
  vi.spyOn(User, "findOne").mockReturnValue({
    select: async () => snapshot,
  } as never);
  await request(app).patch("/api/users/me").set("Cookie", cookie())
    .send({ currentPassword: oldPassword, newPassword }).expect(200);
  const delayedLogin = await request(app).post("/api/auth/login")
    .send({ email: "person@example.com", password: oldPassword }).expect(200);
  const oldCookie = firstSetCookie(delayedLogin.headers);
  await request(app).get("/api/auth/me").set("Cookie", oldCookie).expect(401);
});
