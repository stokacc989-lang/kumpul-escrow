import { defineConfig } from "vitest/config";

// The devnet integration tests share one local chain and its faucet account,
// so test files run one at a time rather than in parallel workers.
export default defineConfig({
  test: {
    fileParallelism: false,
  },
});
