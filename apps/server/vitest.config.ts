import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Server integration tests drive real Argon2 hashing, SQLite file swaps,
    // and HTTP injection. On a loaded CI runner the default 5s ceiling is too
    // tight; individual tests still fail on real deadlocks or assertions.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
