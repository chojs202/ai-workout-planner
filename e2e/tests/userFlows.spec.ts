import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { E2E_API_ORIGIN, E2E_WEB_ORIGIN } from "../constants.js";
import { test, expect } from "../../server/tests/e2e/fixtures.js";

async function login(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(`${E2E_WEB_ORIGIN}/calendar`);
}

async function chooseChest(page: Page, buttonName: string): Promise<void> {
  await page.getByRole("button", { name: buttonName, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Choose muscle groups" });
  await dialog.getByRole("checkbox", { name: "Chest" }).check();
  await dialog.getByRole("button", { name: "Apply" }).click();
}

test("signup, login, refresh, and logout", async ({ page, account }) => {
  await page.goto("/signup");
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await page.getByLabel("Confirm password").fill(account.password);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "OK" }).click();
  await expect(page).toHaveURL(`${E2E_WEB_ORIGIN}/login`);
  await login(page, account.email, account.password);
  await page.reload();
  await expect(page).toHaveURL(`${E2E_WEB_ORIGIN}/calendar`);
  await expect.poll(async () => account.db.collection("users").countDocuments({ email: account.email }))
    .toBe(1);
  await page.goto("/profile");
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page).toHaveURL(`${E2E_WEB_ORIGIN}/login`);
  await page.goto("/routines");
  await expect(page).toHaveURL(`${E2E_WEB_ORIGIN}/login`);
});

test("create, edit, and reload a manual routine", async ({ page, account }) => {
  const userId = await account.seedUser();
  const routineName = `Manual routine ${randomUUID().slice(0, 8)}`;
  await login(page, account.email, account.password);
  await page.goto("/routines/new");
  await page.getByLabel("Routine name").fill(routineName);
  await page.getByLabel("Workouts per week").fill("1");
  await page.getByRole("button", { name: /Add training day/ }).click();
  await page.getByLabel("Training day name").fill("Chest day");
  await chooseChest(page, "Target muscle groups: Change");
  await page.getByRole("button", { name: "Add exercise" }).click();
  await page.getByLabel("Exercise name").fill("Bench press");
  await chooseChest(page, "Muscle groups: Change");
  await page.getByRole("button", { name: "Add set" }).click();
  await page.getByLabel("Target reps").fill("8");
  await page.getByLabel("Target weight (kg)").fill("20");
  await page.getByRole("button", { name: "Save routine" }).click();
  await expect(page).toHaveURL(`${E2E_WEB_ORIGIN}/routines`);
  const saved = await account.db.collection("routines").findOne({ name: routineName });
  expect(saved?.userId.toString()).toBe(userId);
  expect(saved?.days[0].exercises[0].sets[0].targetReps).toBe(8);

  await page.getByRole("link", { name: new RegExp(routineName) }).click();
  await page.getByRole("link", { name: "Edit routine" }).click();
  await page.getByLabel("Routine name").fill(`${routineName} edited`);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page).toHaveURL(new RegExp(`/routines/${saved?._id.toString()}$`));
  await page.reload();
  await expect(page.getByRole("heading", { name: `${routineName} edited` })).toBeVisible();
  expect((await account.db.collection("routines").findOne({ _id: saved?._id }))?.name)
    .toBe(`${routineName} edited`);
});

test("two browsers cannot silently overwrite the same routine edit", async ({ page, browser, account }) => {
  const userId = await account.seedUser();
  const routine = await account.seedRoutine(userId, "Shared routine");
  const secondContext = await browser.newContext();
  try {
    await secondContext.route("**/*", (route) => {
      const origin = new URL(route.request().url()).origin;
      return origin === E2E_WEB_ORIGIN || origin === E2E_API_ORIGIN
        ? route.continue() : route.abort();
    });
    await secondContext.addInitScript(() => localStorage.setItem("ai-workout-language", "en"));
    const secondPage = await secondContext.newPage();
    await login(page, account.email, account.password);
    await login(secondPage, account.email, account.password);
    await page.goto(`/routines/${routine.routineId}/edit`);
    await secondPage.goto(`/routines/${routine.routineId}/edit`);
    await expect(page.getByLabel("Routine name")).toHaveValue("Shared routine");
    await expect(secondPage.getByLabel("Routine name")).toHaveValue("Shared routine");
    await page.getByLabel("Routine name").fill("First browser edit");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page).toHaveURL(`${E2E_WEB_ORIGIN}/routines/${routine.routineId}`);
    await secondPage.getByLabel("Routine name").fill("Second browser edit");
    await secondPage.getByRole("button", { name: "Save changes" }).click();
    await expect(secondPage.getByRole("alert")).toContainText("This content changed elsewhere");
    await expect(secondPage.getByRole("button", { name: "Reload latest version" })).toBeVisible();
    expect((await account.db.collection("routines").findOne({ name: "First browser edit" }))?.userId.toString())
      .toBe(userId);
    expect(await account.db.collection("routines").countDocuments({ name: "Second browser edit" }))
      .toBe(0);
  } finally {
    await secondContext.close();
  }
});

test("start a workout, record and undo a set, then finish", async ({ page, account }) => {
  const userId = await account.seedUser();
  const routine = await account.seedRoutine(userId, "Workout routine");
  await login(page, account.email, account.password);
  await page.goto(`/routines/${routine.routineId}`);
  await page.getByRole("heading", { name: /Day 1.*Strength day/ }).first().click();
  await page.getByRole("button", { name: "Start workout" }).click();
  await expect(page).toHaveURL(/\/workouts\/[0-9a-f]{24}$/);
  const workoutId = new URL(page.url()).pathname.split("/").at(-1)!;
  await page.getByLabel("Actual weight (kg)").fill("25");
  await page.getByLabel("Actual reps").fill("10");
  await page.getByRole("button", { name: "Complete set" }).click();
  await expect(page.getByRole("button", { name: "Undo completion" })).toBeVisible();
  await expect.poll(async () =>
    (await account.db.collection("workouts").findOne({ _id: new account.db.base.Types.ObjectId(workoutId) }))
      ?.exercises[0].sets[0].isCompleted,
  ).toBe(true);
  await page.getByRole("button", { name: "Undo completion" }).click();
  await expect.poll(async () =>
    (await account.db.collection("workouts").findOne({ _id: new account.db.base.Types.ObjectId(workoutId) }))
      ?.exercises[0].sets[0].isCompleted,
  ).toBe(false);
  await page.getByRole("button", { name: "Complete workout" }).click();
  await page.getByRole("dialog", { name: "Complete this workout?" })
    .getByRole("button", { name: "Complete with current records" }).click();
  await expect(page.getByText("This workout is completed.", { exact: false })).toBeVisible();
  const saved = await account.db.collection("workouts")
    .findOne({ _id: new account.db.base.Types.ObjectId(workoutId) });
  expect(saved?.status).toBe("completed");
  expect(saved?.exercises[0].sets[0]).toMatchObject({
    actualReps: 10, actualWeightKg: 25, isCompleted: false,
  });
});

test("edit workout history and retain its snapshot after changing the routine", async ({ page, account }) => {
  const userId = await account.seedUser();
  const routine = await account.seedRoutine(userId, "Original routine");
  const workoutId = await account.seedCompletedWorkout(userId, routine);
  await login(page, account.email, account.password);
  await page.goto("/workouts");
  await page.getByRole("link", { name: /Original routine/ }).click();
  await expect(page).toHaveURL(`${E2E_WEB_ORIGIN}/workouts/${workoutId}`);
  await page.getByRole("button", { name: "Edit entire record" }).click();
  await page.getByLabel("Today's workout notes").fill("Updated through browser");
  await page.getByRole("button", { name: "Save all changes" }).click();
  await expect.poll(async () =>
    (await account.db.collection("workouts").findOne({ _id: new account.db.base.Types.ObjectId(workoutId) }))?.notes,
  ).toBe("Updated through browser");
  await page.reload();
  await expect(page.getByText("Updated through browser")).toBeVisible();

  await page.goto(`/routines/${routine.routineId}/edit`);
  await page.getByLabel("Routine name").fill("Changed source routine");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page).toHaveURL(`${E2E_WEB_ORIGIN}/routines/${routine.routineId}`);
  await page.goto(`/workouts/${workoutId}`);
  await expect(page.getByText("Original routine", { exact: true })).toBeVisible();
  const saved = await account.db.collection("workouts")
    .findOne({ _id: new account.db.base.Types.ObjectId(workoutId) });
  expect(saved?.routineName).toBe("Original routine");
  expect(saved?.exercises[0].name).toBe("Bench press");
});

test("protect pages, expire old sessions, and deny another user's data", async ({ page, browser, account }) => {
  const ownerId = await account.seedUser();
  const otherEmail = `e2e-other-${randomUUID()}@example.test`;
  const otherId = await account.seedUser(otherEmail);
  const otherRoutine = await account.seedRoutine(otherId, "Private routine");
  const otherWorkoutId = await account.seedCompletedWorkout(otherId, otherRoutine);

  await page.goto("/routines");
  await expect(page).toHaveURL(`${E2E_WEB_ORIGIN}/login`);
  await login(page, account.email, account.password);

  const secondContext = await browser.newContext();
  try {
    await secondContext.route("**/*", (route) => {
      const origin = new URL(route.request().url()).origin;
      return origin === E2E_WEB_ORIGIN || origin === E2E_API_ORIGIN
        ? route.continue()
        : route.abort();
    });
    await secondContext.addInitScript(() => localStorage.setItem("ai-workout-language", "en"));
    const secondPage = await secondContext.newPage();
    await login(secondPage, account.email, account.password);
    const change = await secondContext.request.patch(`${E2E_API_ORIGIN}/api/users/me`, {
      data: { currentPassword: account.password, newPassword: "ChangedE2ePassword2!" },
    });
    expect(change.status()).toBe(200);
    await page.reload();
    await expect(page).toHaveURL(`${E2E_WEB_ORIGIN}/login`);
  } finally {
    await secondContext.close();
  }

  await login(page, account.email, "ChangedE2ePassword2!");
  await page.goto(`/routines/${otherRoutine.routineId}`);
  await expect(page.getByRole("alert")).toBeVisible();
  expect((await page.request.get(`${E2E_API_ORIGIN}/api/routines/${otherRoutine.routineId}`)).status())
    .toBe(404);
  await page.goto(`/workouts/${otherWorkoutId}`);
  await expect(page.getByRole("alert")).toBeVisible();
  expect((await page.request.get(`${E2E_API_ORIGIN}/api/workouts/${otherWorkoutId}`)).status())
    .toBe(404);
  expect((await account.db.collection("users").findOne({ _id: new account.db.base.Types.ObjectId(ownerId) }))?.tokenVersion)
    .toBe(1);
});
