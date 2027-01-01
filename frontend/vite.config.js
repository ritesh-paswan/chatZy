import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { renderCloudflareHeaders, validateBuildApiUrl } from './src/build-config.js';

const FRONTEND_DIR = path.dirname(fileURLToPath(import.meta.url));

function cloudflareHeadersPlugin(apiOrigin) {
  let outDir = path.join(FRONTEND_DIR, 'dist');
  return {
    name: 'chatzy-cloudflare-headers',
    apply: 'build',
    configResolved(resolved) {
      outDir = path.resolve(resolved.root, resolved.build.outDir);
    },
    writeBundle() {
      fs.writeFileSync(
        path.join(outDir, '_headers'),
        renderCloudflareHeaders({ apiOrigin }),
        'utf8'
      );
    }
  };
}

export default defineConfig(({ command, mode }) => {
  const loaded = loadEnv(mode, FRONTEND_DIR, 'VITE_');
  const rawApiUrl = process.env.VITE_API_URL !== undefined ? process.env.VITE_API_URL : loaded.VITE_API_URL;
  const resolvedApiOrigin = validateBuildApiUrl({ command, mode, apiUrl: rawApiUrl });

  return {
    ...(command === 'build'
      ? {
          define: {
            __CHATZY_PROD_API_URL__: JSON.stringify(resolvedApiOrigin)
          }
        }
      : {}),
    plugins: [
      react(),
      ...(command === 'build' ? [cloudflareHeadersPlugin(resolvedApiOrigin)] : [])
    ]
  };
});
