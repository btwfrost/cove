import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import pkg from './package.json' with { type: 'json' };

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const port = env.COVE_PORT || '8787';
  const target = env.API_ORIGIN || `http://127.0.0.1:${port}`;

  return {
    plugins: [react()],
    // The version is written into the build, so the account page and the
    // status line always name the version that is running.
    define: { __COVE_VERSION__: JSON.stringify(pkg.version) },
    server: {
      host: '127.0.0.1',
      port: 5199,
      strictPort: true,
      proxy: {
        '/api': { target, changeOrigin: false },
        '/ws': { target, ws: true, changeOrigin: false },
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
      target: 'es2020',
      // React rarely changes; keep it in its own file so an app update does not
      // make returning visitors download it again.
      rollupOptions: {
        output: {
          manualChunks: {
            react: ['react', 'react-dom'],
            icons: ['lucide-react'],
          },
        },
      },
    },
  };
});
