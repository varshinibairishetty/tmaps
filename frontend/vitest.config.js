// vitest.config.js
// Frontend component and helper tests (D9, T7.4). Dev-only. Run: npm --prefix frontend test
// Test files are *.spec.js / *.spec.jsx. The older node:test file src/utils/displayValue.test.js keeps running
// with `node --test` and is excluded here.
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.spec.{js,jsx}'],
    restoreMocks: true,
  },
})
