import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// For development: `rehearse open --port 4100 --no-browser` in a project with results, then `pnpm dev` here.
export default defineConfig({ plugins: [react()], server: { proxy: { '/api': 'http://127.0.0.1:4100' } } })
