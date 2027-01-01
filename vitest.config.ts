import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['packages/**/*.test.ts', 'apps/**/*.test.ts', 'bench/**/*.test.ts'], testTimeout: 30_000 } },
      { test: { name: 'e2e', include: ['tests/**/*.test.ts'], maxWorkers: 1, maxConcurrency: 2, testTimeout: 180_000, hookTimeout: 120_000 } },
    ],
  },
})
