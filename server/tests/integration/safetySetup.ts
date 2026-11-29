import { vi } from "vitest";

// Integration tests use only the URI returned by their own memory replica set.
// A local, deliberately unreachable URI also prevents dotenv's default loader
// from restoring an inherited or .env production URI before the replica set starts.
process.env.MONGODB_URI = "mongodb://127.0.0.1:1/integration_connection_blocked";
delete process.env.OPENAI_API_KEY;
delete process.env.OPENAI_MODEL;
vi.stubEnv("JWT_SECRET", "local-integration-test-secret-never-use-in-production");
