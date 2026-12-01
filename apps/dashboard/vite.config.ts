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
const platforms = JSON.parse(readFileSync(path.join(extensionDir, 'platforms.json'), 'utf8')) as {
  target: string;
  label: string;
}[];
const packages = platforms.map(({ target, label }) => {
  const filename = `cursor-thread-atlas-${version}-${target}.vsix`;
  const file = path.join(extensionDir, 'dist', filename);
  return { target, label, file, download: existsSync(file) ? `downloads/${filename}` : '' };
});

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'thread-atlas-release-download',
      configureServer(server) {
        for (const { download, file } of packages) {
          if (!download) continue;
          server.middlewares.use(`/${download}`, (_request, response) => {
            response.setHeader('Content-Type', 'application/octet-stream');
            response.end(readFileSync(file));
          });
        }
      },
      generateBundle() {
        for (const { download, file } of packages) {
          if (download) {
            this.emitFile({ type: 'asset', fileName: download, source: readFileSync(file) });
          }
        }
      },
    },
  ],
  define: {
    __ATLAS_VERSION__: JSON.stringify(version),
    __ATLAS_PLATFORMS__: JSON.stringify(
      packages.map(({ target, label, download }) => ({ target, label, download })),
    ),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
});
