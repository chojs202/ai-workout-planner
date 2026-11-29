import { defineConfig } from "vitest/config";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.MONGOMS_VERSION ??= "8.2.6";
process.env.MONGOMS_DOWNLOAD_DIR ??= join(tmpdir(), "ai-workout-planner-mongodb-binaries");

export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    setupFiles: ["tests/integration/safetySetup.ts"],
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
