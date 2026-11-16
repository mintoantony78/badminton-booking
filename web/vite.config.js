import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development the Vite server (port 5173) hands every /api request to the
// Express API (port 4280), so the browser sees one origin and the session
// cookie works exactly as it does in production, where Express serves dist/.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': 'http://localhost:4280',
    },
  },
});
