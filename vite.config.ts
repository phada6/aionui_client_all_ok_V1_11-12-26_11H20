import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '0.0.0.0',
    port: 3000,
    hmr: false,
    ws: false,
    allowedHosts: true,
    watch: {
      ignored: [
        '**/.eaudit-store.json',
        '**/aionui.db*',
        '**/.aistudio/**',
        '**/.git/**',
        '**/n8n-server/**',
        '**/n8n-server-multi-workflow/**',
        '**/py_backend/**',
        '**/public/assets/login-videos/**',
        '**/*.py',
        '**/*.md',
        '**/*.txt',
      ],
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
