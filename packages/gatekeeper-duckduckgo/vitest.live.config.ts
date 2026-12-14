// Explicit opt-in only: the normal suite never sends provider requests.
import config from "./vitest.config.ts";
export default {
  ...config,
  test: { ...config.test, include: ["live/*.test.ts"], testTimeout: 30_000 },
};
