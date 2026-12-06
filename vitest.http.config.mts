import { defineConfig } from "vitest/config";
// F1.7 full local HTTP integration (actual Next.js server over loopback).
// Runs only inside the dedicated disposable network namespace (F1.7 runner).
export default defineConfig({
  test: {
    environment: "node", include: ["tests/**/*.httptest.ts"], fileParallelism: false,
    testTimeout: 300_000, hookTimeout: 600_000, sequence: { shuffle: false },
  },
});
