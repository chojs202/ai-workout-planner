// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "./AuthContext";
import { AUTH_EXPIRED_EVENT, authenticatedFetch } from "../api/authenticatedFetch";
import { AuthRequestError, AuthStatusError } from "../api/auth";
import type { User } from "../types/user";

const authApi = vi.hoisted(() => ({ getCurrentUser: vi.fn(), logout: vi.fn() }));
vi.mock("../api/auth", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api/auth")>(),
  getCurrentUser: authApi.getCurrentUser,
  logout: authApi.logout,
}));
vi.mock("../hooks/useTranslation", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const first: User = { id: "one", name: "First", email: "first@example.com" };
const second: User = { id: "two", name: "Second", email: "second@example.com" };
let root: Root;
let container: HTMLDivElement;
let state: ReturnType<typeof useAuth>;
function Probe() {
  state = useAuth();
  return null;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function mount(initial: Promise<{ user: User }> = Promise.resolve({ user: first })) {
  authApi.getCurrentUser.mockReturnValueOnce(initial);
  await act(async () => root.render(<AuthProvider><Probe /></AuthProvider>));
  await act(async () => { await initial.catch(() => undefined); });
}
async function expired() {
  await act(async () => { window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT)); });
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  authApi.getCurrentUser.mockReset();
  authApi.logout.mockReset().mockResolvedValue({});
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("restores a session and clears it after a confirmed 401", async () => {
  await mount();
  expect(state.user).toEqual(first);
  expect(state.isAuthLoading).toBe(false);
  authApi.getCurrentUser.mockRejectedValueOnce(new AuthStatusError("authLoginRequired", 401));
  await expired();
  expect(state.user).toBeNull();
});

it("keeps the new session when an old protected request returns 401 after a cookie change", async () => {
  await mount();
  await act(async () => state.setUser(second));
  authApi.getCurrentUser.mockResolvedValueOnce({ user: second });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status: 401 }));
  await act(async () => { await authenticatedFetch("/api/workouts"); });
  expect(state.user).toEqual(second);
  expect(authApi.getCurrentUser).toHaveBeenCalledTimes(2);
});

it("shares one pending recheck across simultaneous 401 responses", async () => {
  await mount();
  const pending = deferred<{ user: User }>();
  authApi.getCurrentUser.mockReturnValueOnce(pending.promise);
  await act(async () => {
    window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
    window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
  });
  expect(authApi.getCurrentUser).toHaveBeenCalledTimes(2);
  await act(async () => pending.resolve({ user: first }));
  expect(state.user).toEqual(first);
});

it("reports a recheck network failure without treating it as logout", async () => {
  await mount();
  authApi.getCurrentUser.mockRejectedValueOnce(new AuthRequestError("networkError"));
  await expired();
  expect(state.user).toEqual(first);
  expect(state.authErrorMessage).toBe("networkError");
  authApi.getCurrentUser.mockResolvedValueOnce({ user: first });
  await act(async () => state.retryAuth());
  expect(state.authErrorMessage).toBe("");
  expect(state.isAuthRetrying).toBe(false);
});

it("ignores recheck responses after logout or a newer login", async () => {
  await mount();
  const pending = deferred<{ user: User }>();
  authApi.getCurrentUser.mockReturnValueOnce(pending.promise);
  await act(async () => window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT)));
  await act(async () => state.logoutUser());
  await act(async () => pending.resolve({ user: first }));
  expect(state.user).toBeNull();
  const another = deferred<{ user: User }>();
  authApi.getCurrentUser.mockReturnValueOnce(another.promise);
  await expired();
  await act(async () => state.setUser(second));
  authApi.getCurrentUser.mockResolvedValueOnce({ user: second });
  await expired();
  expect(authApi.getCurrentUser).toHaveBeenCalledTimes(4);
  await act(async () => another.reject(new AuthStatusError("authLoginRequired", 401)));
  expect(state.user).toEqual(second);
});

it("does not let a delayed restore or retry overwrite a newer login", async () => {
  const restore = deferred<{ user: User }>();
  authApi.getCurrentUser.mockReturnValueOnce(restore.promise);
  await act(async () => root.render(<AuthProvider><Probe /></AuthProvider>));
  await act(async () => state.setUser(second));
  await act(async () => restore.resolve({ user: first }));
  expect(state.user).toEqual(second);
  authApi.getCurrentUser.mockRejectedValueOnce(new AuthRequestError("networkError"));
  await act(async () => state.retryAuth());
  const retry = deferred<{ user: User }>();
  authApi.getCurrentUser.mockReturnValueOnce(retry.promise);
  let retryPromise!: Promise<void>;
  await act(async () => { retryPromise = state.retryAuth(); });
  await act(async () => state.setUser(first));
  await act(async () => retry.resolve({ user: second }));
  await retryPromise;
  expect(state.user).toEqual(first);
});
