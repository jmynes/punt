import path from 'node:path'
import react from '@vitejs/plugin-react'
// Load test environment variables BEFORE any other imports
// This ensures DATABASE_URL points to punt_test, not production
import { config } from 'dotenv'
import { defineConfig } from 'vitest/config'

// .env.test.local (not tracked) comes first, so that a machine whose test
// database has another name, user or password does not have to edit the
// tracked .env.test: the first file that sets a variable wins. The installer
// writes it when it needs to (scripts/installer/env-file.ts).
config({ path: ['.env.test.local', '.env.test'], quiet: true })

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'jsdom',
    // Global setup runs once before all tests - sets up isolated test database
    globalSetup: ['./src/__tests__/global-setup.ts'],
    // Per-file setup for React Testing Library, mocks, etc.
    setupFiles: ['./src/__tests__/setup.ts'],
    // next-auth imports "next/server" without a file extension, which Node's
    // ESM resolver rejects; letting Vite process it makes the real proxy
    // (src/proxy.ts) importable in tests.
    server: { deps: { inline: ['next-auth'] } },
    // File selection is handled by projects below
    projects: [
      {
        // Database tests share a test database and must run sequentially to avoid races
        extends: true,
        test: {
          name: 'db',
          include: ['src/lib/__tests__/database-backup*.test.ts', 'src/**/*.db.test.ts'],
          fileParallelism: false,
        },
      },
      {
        extends: true,
        test: {
          name: 'unit',
          include: [
            'src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
            // The installer's decisions (scripts/setup.ts is only the shell around them)
            'scripts/**/*.{test,spec}.ts',
          ],
          exclude: [
            'node_modules',
            'dist',
            '.next',
            'coverage',
            'src/generated/**',
            '**/*.d.ts',
            'src/components/tickets/__tests__/ticket-form.test.tsx',
            'src/lib/__tests__/database-backup*.test.ts',
            'src/**/*.db.test.ts',
          ],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      reportsDirectory: './coverage',
      exclude: [
        'node_modules/',
        'src/__tests__/',
        'src/generated/',
        // The MCP server is a separate package; a root test that imports one of
        // its helpers must not pull the whole package into the app's coverage.
        'mcp/',
        '**/*.d.ts',
        '**/*.config.{js,ts}',
        '**/types/**',
        'next.config.ts',
        'vitest.config.ts',
        'prisma.config.ts',
      ],
      // Ratchet floor: set ~1 point below current coverage so it passes today
      // but fails CI on any meaningful regression. Raise these as coverage
      // improves — they should only ever go UP, never down.
      // Aspirational target remains 80% global / 90% for stores/API/utils.
      thresholds: {
        lines: 67,
        functions: 65,
        branches: 52,
        statements: 66,
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
})
