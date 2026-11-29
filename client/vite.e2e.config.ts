import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { E2E_API_ORIGIN } from "../e2e/constants.js";

// Vite normally loads client/.env. E2E uses only the local test API address.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("VITE_")) delete process.env[key];
}
process.env.VITE_API_BASE_URL = E2E_API_ORIGIN;

export default defineConfig({
  envDir: false,
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5179,
    strictPort: true,
  },
});
