import { defineConfig, devices } from "@playwright/test";
import { E2E_API_ORIGIN, E2E_WEB_ORIGIN } from "./e2e/constants.js";

export default defineConfig({
  testDir: "./e2e/tests",
  testMatch: "*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  globalSetup: "./server/tests/e2e/globalSetup.ts",
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: E2E_WEB_ORIGIN,
    actionTimeout: 10_000,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run dev --workspace=client -- --config vite.e2e.config.ts",
    url: E2E_WEB_ORIGIN,
    reuseExistingServer: false,
    timeout: 90_000,
    env: { VITE_API_BASE_URL: E2E_API_ORIGIN },
  },
});
