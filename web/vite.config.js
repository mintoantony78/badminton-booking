import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `npm run build` writes the app into api/public, where the API serves it
// from — so the api folder is the whole deployable site. That build is
// committed; rebuild after changing anything in web/.
//
// In development the Vite server (port 5173) hands every /api request to the
// Express API (port 4280), so the browser sees one origin and the session
// cookie works exactly as it does in production.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: '../api/public',
    // Vite will not empty a folder outside its own root unless told to.
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': 'http://localhost:4280',
    },
  },
});
