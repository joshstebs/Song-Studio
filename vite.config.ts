import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { host: '0.0.0.0', strictPort: true, proxy: {
    '/api': { target: 'http://127.0.0.1:4174', changeOrigin: false },
    '/media': { target: 'http://127.0.0.1:4174', changeOrigin: false },
  } },
});
