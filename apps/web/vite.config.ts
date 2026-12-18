import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  base: '/releasehub/',
  // The site is served under /releasehub/, so the files must sit at that path too
  build: { outDir: 'dist/releasehub' },
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
})
