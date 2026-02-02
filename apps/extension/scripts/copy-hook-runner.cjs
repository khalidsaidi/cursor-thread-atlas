const fs = require('node:fs');
const path = require('node:path');

const source = path.resolve(
  __dirname,
  '../../../packages/hooks-runner/dist/thread-atlas-hook.mjs',
);
const destDir = path.resolve(__dirname, '../out/bin');
const dest = path.join(destDir, 'thread-atlas-hook.mjs');

if (!fs.existsSync(source)) {
  console.error(`Hook runner not found at ${source}. Build hooks-runner first.`);
  process.exit(1);
}

fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(source, dest);
fs.chmodSync(dest, 0o755);
