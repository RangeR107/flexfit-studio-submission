import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Each test file gets its own process, so each gets its own SQLite file
    // and its own module registry. Without this, the cached client in
    // src/db/index.ts would be shared across files.
    pool: "forks",
    poolOptions: { forks: { singleFork: false } },
    env: {
      // Must be set before src/db/index.ts is imported anywhere, otherwise it
      // falls back to "file:flexfit.db" and tests would hit the real database.
      // The per-file path is appended by tests/helpers/testDb.ts.
      DB_FILE: "file::memory:",
      NODE_ENV: "test",
    },
  },
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
    },
  },
});
