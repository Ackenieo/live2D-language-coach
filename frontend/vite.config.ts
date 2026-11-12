import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const plugins = [react()];

  if (mode === 'video-analysis') {
    return {
      plugins,
      appType: 'mpa',
      root: fileURLToPath(new URL('./video-dev/', import.meta.url)),
      publicDir: fileURLToPath(new URL('./public/', import.meta.url)),
      server: {
        host: '127.0.0.1',
        port: 5174,
        strictPort: true,
        fs: { allow: [fileURLToPath(new URL('./', import.meta.url))] },
      },
    };
  }

  return {
    plugins,
    base: './',
    server: {
      proxy: {
        '/ws': {
          target: 'http://localhost:8520',
          ws: true,
        },
        '/api': {
          target: 'http://localhost:8520',
        },
      },
    },
  };
});
