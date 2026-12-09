import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    testTimeout: 30000,
    hookTimeout: 30000,
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/out/**',
      '**/.git/**',
      'Leaflets/**',
      'backups/**',
      'My_Backups/**',
      'WPR-006A-Handoff/**',
      'workspaces_uat/**'
    ]
  }
})
