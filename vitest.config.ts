// Vitest config for the filesystem server. `npm test` runs the suite;
// `npm run coverage` runs it with v8 coverage and enforces the per-file gate
// from #4854: every source file at 90% or more on lines, statements,
// functions and branches. Code that genuinely cannot run under test carries a
// `/* v8 ignore ... -- <reason> */` hint at the source instead of a lower bar.
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Pin the package's own tsconfig for Vite's oxc transform. Without this,
  // oxc's automatic discovery walks past this standalone package and fails
  // with "Failed to load tsconfig '../../../tsconfig.json': Tsconfig not found".
  tsconfig: "./tsconfig.json",
  test: {
    globals: true,
    environment: "node",
    include: ["**/__tests__/**/*.test.ts"],
    exclude: ["node_modules/**", "dist/**", "coverage/**"],
    coverage: {
      provider: "v8",
      include: ["**/*.ts"],
      exclude: ["**/__tests__/**", "**/dist/**"],
      thresholds: {
        perFile: true,
        lines: 90,
        statements: 90,
        functions: 90,
        branches: 90,
      },
    },
  },
});
