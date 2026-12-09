import { defineConfig, mergeConfig } from "vitest/config";
import baseConfig from "./vitest.config.ts";

export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      include: ["tests/oracles/**/*.oracle.test.ts"],
      testTimeout: 60_000,
    },
  })
);
