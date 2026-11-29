import express from "express";
import cookieParser from "cookie-parser";
import { createHmac } from "node:crypto";
import { compare, hash } from "bcryptjs";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { login } from "../controllers/authController.js";
import {
  requestPasswordReset,
  verifyPasswordReset,
  resetPassword,
} from "../controllers/passwordResetController.js";
import { User } from "../models/User.js";
import { PasswordReset } from "../models/PasswordReset.js";
import { sendPasswordResetEmail } from "../utils/sendPasswordResetEmail.js";
import { requireAuth } from "../middleware/requireAuth.js";

vi.mock("bcryptjs", async (importOriginal) => {
  const original = await importOriginal<typeof import("bcryptjs")>();
  return { ...original, compare: vi.fn(original.compare) };
});
vi.mock("../utils/sendPasswordResetEmail.js", () => ({
  sendPasswordResetEmail: vi.fn().mockResolvedValue(undefined),
}));

const app = express();
app.use(express.json());
app.use(cookieParser());
app.post("/login", login);
app.post("/request", requestPasswordReset);
app.post("/verify", verifyPasswordReset);
app.post("/complete", resetPassword);
app.get("/me", requireAuth, (_request, response) => response.status(200).json({ ok: true }));

const userId = "507f191e810c19729de860ea";
const registered = "registered@example.com";
const missing = "missing@example.com";
const password = "CorrectPassword123!";
const user = { _id: { toString: () => userId }, email: registered, name: "Person", tokenVersion: 0 };

function resetLookup(found: boolean) {
  vi.spyOn(User, "findOne").mockImplementation((filter?: unknown) => ({
    select: () => ({ lean: async () =>
      filter !== null && typeof filter === "object" && "email" in filter &&
      filter.email === registered && found ? user : null }),
  }) as never);
}

function firstSetCookie(headers: Record<string, string>): string {
  const cookies: unknown = headers["set-cookie"];
  if (!Array.isArray(cookies) || typeof cookies[0] !== "string") {
    throw new Error("Expected a Set-Cookie header");
  }
  return cookies[0];
}

beforeEach(() => {
  vi.stubEnv("JWT_SECRET", "enumeration-test-secret");
  vi.mocked(compare).mockClear();
  vi.mocked(sendPasswordResetEmail).mockClear();
  vi.spyOn(PasswordReset, "init").mockResolvedValue(PasswordReset as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("returns the identical 401 body and performs bcrypt for both login failures", async () => {
  const realHash = await hash(password, 12);
  vi.spyOn(User, "findOne").mockImplementation((filter?: unknown) => ({
    select: async () =>
      filter !== null && typeof filter === "object" && "email" in filter &&
      filter.email === registered ? { ...user, passwordHash: realHash } : null,
  }) as never);

  const unknown = await request(app).post("/login").send({ email: missing, password }).expect(401);
  const wrong = await request(app).post("/login").send({ email: registered, password: "WrongPassword123!" }).expect(401);
  expect(unknown.body).toEqual({ message: "이메일 또는 비밀번호가 올바르지 않습니다." });
  expect(unknown.body).toEqual(wrong.body);
  expect(vi.mocked(compare)).toHaveBeenCalledTimes(2);
  expect(vi.mocked(compare).mock.calls[0]?.[1]).toMatch(/^\$2[aby]\$12\$/);
  expect(vi.mocked(compare).mock.calls[1]?.[1]).toBe(realHash);
  expect(unknown.headers["set-cookie"]).toBeUndefined();
});

it("keeps missing-user login at 401 even if dummy comparison rejects", async () => {
  vi.spyOn(User, "findOne").mockReturnValue({ select: async () => null } as never);
  vi.mocked(compare).mockRejectedValueOnce(new Error("dummy compare failure"));
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const result = await request(app).post("/login").send({ email: missing, password }).expect(401);
  expect(result.body).toEqual({ message: "이메일 또는 비밀번호가 올바르지 않습니다." });
  expect(log).toHaveBeenCalled();
});

it("preserves a successful login and rejects malformed email before lookup", async () => {
  const realHash = await hash(password, 12);
  const lookup = vi.spyOn(User, "findOne").mockReturnValue({
    select: async () => ({ ...user, passwordHash: realHash }),
  } as never);
  const invalid = await request(app).post("/login").send({ email: "invalid", password }).expect(400);
  expect(invalid.body).toHaveProperty("message");
  expect(lookup).not.toHaveBeenCalled();
  const success = await request(app).post("/login").send({ email: registered, password }).expect(200);
  expect(success.body.user).toEqual({ id: userId, email: registered, name: "Person" });
  const cookie = firstSetCookie(success.headers);
  expect(jwt.verify(cookie.split(";")[0].slice("auth_token=".length), "enumeration-test-secret"))
    .toMatchObject({ sub: userId, tokenVersion: 0 });
});

it("makes registered, cooldown, and missing reset request bodies identical without creating missing-user state", async () => {
  resetLookup(true);
  const update = vi.spyOn(PasswordReset, "findOneAndUpdate")
    .mockResolvedValueOnce({} as never)
    .mockRejectedValueOnce({ code: 11000 });
  const first = await request(app).post("/request").send({ email: registered }).expect(200);
  const waiting = await request(app).post("/request").send({ email: registered }).expect(200);
  const absent = await request(app).post("/request").send({ email: missing }).expect(200);
  expect(first.body).toEqual({
    code: "PASSWORD_RESET_REQUEST_ACCEPTED",
    codeValiditySeconds: 180,
    resendAfterSeconds: 60,
  });
  expect(waiting.body).toEqual(first.body);
  expect(absent.body).toEqual(first.body);
  expect(update).toHaveBeenCalledTimes(2);
  expect(update.mock.calls[0]?.[1]).toMatchObject({
    $set: { attempts: 0, resetTokenHash: null, issuedTokenVersion: 0 },
  });
  const updateCall = update.mock.calls[0]!;
  const set = (updateCall[1] as { $set: { codeExpiresAt: Date; lastSentAt: Date } }).$set;
  expect(set.codeExpiresAt.getTime() - set.lastSentAt.getTime()).toBe(180_000);
  expect((updateCall[0] as { lastSentAt: { $lte: Date } }).lastSentAt.$lte.getTime())
    .toBe(set.lastSentAt.getTime() - 60_000);
  await vi.waitFor(() => expect(sendPasswordResetEmail).toHaveBeenCalledTimes(1));
  expect(sendPasswordResetEmail).toHaveBeenCalledWith(registered, expect.stringMatching(/^\d{6}$/), "ko");
});

it("does not create a reset document or email for an unregistered address", async () => {
  resetLookup(false);
  const update = vi.spyOn(PasswordReset, "findOneAndUpdate");
  const result = await request(app).post("/request").send({ email: missing }).expect(200);
  expect(result.body.code).toBe("PASSWORD_RESET_REQUEST_ACCEPTED");
  expect(update).not.toHaveBeenCalled();
  expect(sendPasswordResetEmail).not.toHaveBeenCalled();
});

it("retains reset request validation and rejects invalid or expired codes and tokens", async () => {
  const lookup = vi.spyOn(User, "findOne").mockReturnValue({
    select: () => ({ lean: async () => user }),
  } as never);
  const invalid = await request(app).post("/request").send({ email: "invalid" }).expect(400);
  expect(invalid.body).toEqual({ code: "PASSWORD_RESET_INVALID_REQUEST", fields: ["email"] });
  expect(lookup).not.toHaveBeenCalled();
  const update = vi.spyOn(PasswordReset, "findOneAndUpdate").mockReturnValue({
    select: async () => null,
  } as never);
  const code = await request(app).post("/verify").send({ email: registered, code: "123456" }).expect(400);
  expect(code.body).toEqual({ code: "PASSWORD_RESET_CODE_INVALID_OR_EXPIRED" });
  expect(update.mock.calls[0]?.[0]).toMatchObject({
    issuedTokenVersion: 0,
    attempts: { $lt: 5 },
    codeExpiresAt: { $gt: expect.any(Date) },
  });
  vi.spyOn(PasswordReset, "exists").mockResolvedValue(null);
  const token = await request(app).post("/complete").send({
    email: registered, resetToken: "a".repeat(64), newPassword: "AnotherPassword123!",
  }).expect(400);
  expect(token.body).toEqual({ code: "PASSWORD_RESET_TOKEN_INVALID_OR_EXPIRED" });
});

it("rejects an incorrect code and verifies a valid code only with a current reset record", async () => {
  resetLookup(true);
  const codeHash = createHmac("sha256", "enumeration-test-secret")
    .update(JSON.stringify(["password-reset", userId, "123456"]))
    .digest("hex");
  const reset = {
    _id: "reset-id", codeHash, issuedTokenVersion: 0,
    lastSentAt: new Date(),
  };
  const lookup = vi.spyOn(PasswordReset, "findOneAndUpdate").mockReturnValue({
    select: async () => reset,
  } as never);
  const wrong = await request(app).post("/verify").send({ email: registered, code: "654321" }).expect(400);
  expect(wrong.body.code).toBe("PASSWORD_RESET_CODE_INVALID_OR_EXPIRED");
  const update = vi.spyOn(PasswordReset, "updateOne").mockResolvedValue({ modifiedCount: 1 } as never);
  const good = await request(app).post("/verify").send({ email: registered, code: "123456" }).expect(200);
  expect(good.body).toMatchObject({ code: "PASSWORD_RESET_CODE_VERIFIED", expiresInSeconds: 300 });
  expect(good.body.resetToken).toMatch(/^[0-9a-f]{64}$/);
  expect(good.headers["cache-control"]).toBe("no-store");
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({ codeHash, issuedTokenVersion: 0, codeExpiresAt: { $gt: expect.any(Date) } }),
    expect.objectContaining({ $set: expect.objectContaining({ resetTokenHash: expect.any(String) }) }),
    expect.anything(),
  );
});

it("retains reset completion and invalidates the old JWT after a successful password change", async () => {
  let version = 0;
  const oldHash = await hash(password, 12);
  const oldCookie = "auth_token=" + jwt.sign({ tokenVersion: 0 }, "enumeration-test-secret", {
    subject: userId, algorithm: "HS256",
  });
  vi.spyOn(User, "findById").mockReturnValue({
    select: () => ({ lean: async () => ({ ...user, tokenVersion: version }) }),
  } as never);
  vi.spyOn(User, "findOne").mockImplementation((filter?: unknown) => ({
    select: () => filter !== null && typeof filter === "object" && "email" in filter
      ? { lean: async () => user }
      : { session: () => ({ lean: async () => ({ ...user, passwordHash: oldHash }) }) },
  }) as never);
  vi.spyOn(PasswordReset, "exists").mockResolvedValue({ _id: "reset-id" } as never);
  vi.spyOn(PasswordReset, "findOneAndDelete").mockResolvedValue({ issuedTokenVersion: 0 } as never);
  vi.spyOn(mongoose.connection, "transaction").mockImplementation(async (callback) =>
    callback({} as never));
  const update = vi.spyOn(User, "updateOne").mockImplementation(() => {
    version += 1;
    return Promise.resolve({ modifiedCount: 1 }) as never;
  });
  await request(app).get("/me").set("Cookie", oldCookie).expect(200);
  const result = await request(app).post("/complete").send({
    email: registered, resetToken: "a".repeat(64), newPassword: "AnotherPassword123!",
  }).expect(200);
  expect(result.body).toEqual({ code: "PASSWORD_RESET_COMPLETED" });
  expect(result.headers["set-cookie"]).toEqual(expect.arrayContaining([expect.stringContaining("auth_token=;")]));
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({ _id: user._id }),
    expect.objectContaining({ $set: { passwordHash: expect.any(String) }, $inc: { tokenVersion: 1 } }),
    expect.anything(),
  );
  await request(app).get("/me").set("Cookie", oldCookie).expect(401);
});
