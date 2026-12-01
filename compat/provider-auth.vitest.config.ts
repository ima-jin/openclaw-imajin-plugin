import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["compat/provider-auth.compat.ts"],
    maxWorkers: 1,
    minWorkers: 1,
  },
});
