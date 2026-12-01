import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(__dirname, '../extension');
const { version } = JSON.parse(readFileSync(path.join(extensionDir, 'package.json'), 'utf8')) as {
  version: string;
};
const vsix = path.join(extensionDir, 'dist/cursor-thread-atlas.vsix');
const download = existsSync(vsix) ? `downloads/cursor-thread-atlas-${version}.vsix` : '';

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'thread-atlas-release-download',
      configureServer(server) {
        if (!download) return;
        server.middlewares.use(`/${download}`, (_request, response) => {
          response.setHeader('Content-Type', 'application/octet-stream');
          response.end(readFileSync(vsix));
        });
      },
      generateBundle() {
        if (download) {
          this.emitFile({ type: 'asset', fileName: download, source: readFileSync(vsix) });
        }
      },
    },
  ],
  define: {
    __ATLAS_VERSION__: JSON.stringify(version),
    __ATLAS_DOWNLOAD__: JSON.stringify(download),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
});
