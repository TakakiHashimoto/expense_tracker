import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
// F1.6 real PostgreSQL/PostgREST integration. Runs only inside the dedicated
// disposable database network namespace (see the F1.6 evidence runner).
export default defineConfig({
  resolve: { alias: {
    "@": fileURLToPath(new URL("./src", import.meta.url)),
    "server-only": fileURLToPath(new URL("./tests/server-only.ts", import.meta.url)),
  } },
  test: { environment: "node", include: ["tests/**/*.dbtest.ts"], fileParallelism: false, testTimeout: 60_000, hookTimeout: 30_000 },
});
