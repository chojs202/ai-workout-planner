// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { enTranslations } from "../i18n/locales/en";
import { jaTranslations } from "../i18n/locales/ja";
import { koTranslations } from "../i18n/locales/ko";

vi.mock("../contexts/AuthContext", () => ({
  useAuth: () => ({ setUser: vi.fn() }),
}));
vi.mock("../hooks/useTranslation", () => ({
  useTranslation: () => ({ language: "en", t: (key: keyof typeof enTranslations) => enTranslations[key] }),
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubEnv("VITE_API_BASE_URL", "http://localhost:3000");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetModules();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function response(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

it("uses generic login errors and conditional reset notices in all supported languages", () => {
  for (const locale of [koTranslations, jaTranslations, enTranslations]) {
    expect(locale.loginInvalidCredentials).toBeTruthy();
    expect(locale.passwordResetRequestAccepted).toBeTruthy();
    expect("loginEmailNotFound" in locale).toBe(false);
    expect("passwordResetEmailNotFound" in locale).toBe(false);
  }
});

it("maps every login 401 to the shared credential error and keeps validation errors", async () => {
  const { login, AuthRequestError } = await import("./auth");
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(response(401, { message: "이메일 또는 비밀번호가 올바르지 않습니다." }))
    .mockResolvedValueOnce(response(401, { code: "LOGIN_EMAIL_NOT_FOUND" }))
    .mockResolvedValueOnce(response(400, { message: "invalid email" }));
  vi.stubGlobal("fetch", fetchMock);
  for (const expected of ["loginInvalidCredentials", "loginInvalidCredentials", "loginInvalidRequest"]) {
    await expect(login({ email: "person@example.com", password: "Password123!" }))
      .rejects.toMatchObject({ name: AuthRequestError.name, translationKey: expected });
  }
  expect(enTranslations.loginInvalidCredentials).toBe("Incorrect email or password.");
});

it("accepts identical reset responses for registered, waiting, and missing emails", async () => {
  const { requestPasswordReset } = await import("./passwordReset");
  const accepted = { code: "PASSWORD_RESET_REQUEST_ACCEPTED", codeValiditySeconds: 180, resendAfterSeconds: 60 };
  const fetchMock = vi.fn().mockImplementation(async () => response(200, accepted));
  vi.stubGlobal("fetch", fetchMock);
  for (const email of ["registered@example.com", "registered@example.com", "missing@example.com"]) {
    await expect(requestPasswordReset({ email, language: "en" })).resolves.toEqual(accepted);
  }
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it("moves an accepted missing-email request to the code step with the conditional notice", async () => {
  const { default: PasswordResetPage } = await import("../pages/PasswordResetPage");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(200, {
    code: "PASSWORD_RESET_REQUEST_ACCEPTED",
    codeValiditySeconds: 180,
    resendAfterSeconds: 60,
  })));
  await act(async () => root.render(<MemoryRouter><PasswordResetPage /></MemoryRouter>));
  const input = container.querySelector<HTMLInputElement>("#reset-email")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "missing@example.com");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(container.querySelector("#reset-code")).not.toBeNull();
  expect(container.textContent).toContain(enTranslations.passwordResetRequestAccepted);
  expect(container.textContent).toContain("missing@example.com");
});
