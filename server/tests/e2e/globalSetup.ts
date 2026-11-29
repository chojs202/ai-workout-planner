import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server-core";
import type { FullConfig } from "@playwright/test";
import {
  E2E_API_ORIGIN,
  E2E_API_PORT,
  E2E_BLOCKED_URI,
  E2E_WEB_ORIGIN,
} from "../../../e2e/constants.js";

export default async function globalSetup(_config: FullConfig): Promise<() => Promise<void>> {
  // Never import server.ts: it loads the existing .env and uses its MONGODB_URI.
  process.env.NODE_ENV = "test";
  process.env.MONGODB_URI = E2E_BLOCKED_URI;
  process.env.CLIENT_URL = E2E_WEB_ORIGIN;
  process.env.JWT_SECRET = randomBytes(32).toString("hex");
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_MODEL;
  delete process.env.BREVO_API_KEY;
  delete process.env.BREVO_SENDER_EMAIL;
  delete process.env.E2E_MONGODB_URI;
  delete process.env.E2E_MONGODB_NAME;
  process.env.MONGOMS_VERSION ??= "8.2.6";
  process.env.MONGOMS_DOWNLOAD_DIR ??= join(tmpdir(), "ai-workout-planner-mongodb-binaries");

  let replicaSet: MongoMemoryReplSet | undefined;
  let httpServer: Server | undefined;
  let cleanupPromise: Promise<void> | undefined;

  function cleanup(): Promise<void> {
    cleanupPromise ??= (async () => {
      if (httpServer?.listening) {
        await new Promise<void>((resolve, reject) => {
          httpServer!.close((error) => error ? reject(error) : resolve());
          httpServer!.closeAllConnections();
        }).catch(() => undefined);
      }
      await mongoose.disconnect().catch(() => undefined);
      await replicaSet?.stop().catch(() => undefined);
      delete process.env.E2E_MONGODB_URI;
      delete process.env.E2E_MONGODB_NAME;
      process.env.MONGODB_URI = E2E_BLOCKED_URI;
    })();
    return cleanupPromise;
  }

  const stopOnSignal = () => { void cleanup().finally(() => process.exit(1)); };

  try {
    // Fail before starting MongoDB when another local API already owns the port.
    const portProbe = createServer();
    await new Promise<void>((resolve, reject) => {
      portProbe.once("error", reject);
      portProbe.listen(E2E_API_PORT, "127.0.0.1", resolve);
    });
    await new Promise<void>((resolve, reject) => {
      portProbe.close((error) => error ? reject(error) : resolve());
    });
    const dbName = `e2e_${randomUUID().replaceAll("-", "")}`;
    replicaSet = new MongoMemoryReplSet({
      replSet: { count: 1, storageEngine: "wiredTiger" },
    });
    await replicaSet.start();
    const uri = replicaSet.getUri(dbName);
    const parsed = new URL(uri);
    if (parsed.protocol !== "mongodb:" || parsed.hostname !== "127.0.0.1" ||
        parsed.pathname !== `/${dbName}` || !parsed.searchParams.has("replicaSet")) {
      throw new Error("Refusing a nonlocal E2E MongoDB URI");
    }
    process.env.MONGODB_URI = uri;
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 10_000 });
    if (mongoose.connection.readyState !== 1 || mongoose.connection.name !== dbName ||
        mongoose.connection.host !== "127.0.0.1") {
      throw new Error("E2E MongoDB connected to an unexpected database");
    }
    // Dynamic import ensures app.ts reads only the test CORS origin and NODE_ENV.
    const { app } = await import("../../src/app.js");
    await Promise.all(["User", "PasswordReset", "Routine", "Workout"].map((name) =>
      mongoose.connection.model(name).init()));
    httpServer = await new Promise<Server>((resolve, reject) => {
      const listener = app.listen(E2E_API_PORT, "127.0.0.1", () => resolve(listener));
      listener.once("error", reject);
    });
    const health = await fetch(`${E2E_API_ORIGIN}/api/health`);
    if (!health.ok || (await health.json()).status !== "ok") {
      throw new Error("E2E API health check failed");
    }
    process.env.E2E_MONGODB_URI = uri;
    process.env.E2E_MONGODB_NAME = dbName;
    process.once("SIGINT", stopOnSignal);
    process.once("SIGTERM", stopOnSignal);
    return async () => {
      process.off("SIGINT", stopOnSignal);
      process.off("SIGTERM", stopOnSignal);
      await cleanup();
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
