import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app.js";
import { User } from "../models/User.js";
import { loginRateLimiter, signupRateLimiter } from "../middleware/rateLimiters.js";

beforeEach(() => {
  for (const limiter of [loginRateLimiter, signupRateLimiter]) {
    limiter.resetKey("::ffff:127.0.0.1");
    limiter.resetKey("127.0.0.1");
  }
  vi.spyOn(User, "findOne");
  vi.spyOn(User, "create");
});
afterEach(() => vi.restoreAllMocks());

describe.each(["/api/auth/login", "/api/users"])("%s request body validation", (path) => {
  it.each([
    "missing", "text", "form", "array", "null", "number", "string", "malformed-json", "object",
  ])("rejects %s with 400 before database access or cookie issuance", async (kind) => {
    const pending = request(app).post(path);
    if (kind === "text") pending.type("text").send("email=test@example.test&password=Password1!");
    else if (kind === "form") pending.type("form").send({ email: "test@example.test", password: "Password1!" });
    else if (kind !== "missing") {
      const body = kind === "array" ? "[]" : kind === "null" ? "null" : kind === "number" ? "123"
        : kind === "string" ? '"text"' : kind === "malformed-json" ? "{" : '{"email":{},"password":[]}';
      pending.type("json").send(body);
    }
    const response = await pending;
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ message: expect.any(String) });
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(User.findOne).not.toHaveBeenCalled();
    expect(User.create).not.toHaveBeenCalled();
  });
});
