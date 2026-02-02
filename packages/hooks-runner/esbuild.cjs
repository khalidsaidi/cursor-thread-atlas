const esbuild = require('esbuild');

const production = process.argv.includes('--production');

esbuild
  .build({
    entryPoints: ['src/cli.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: true,
    minify: production,
    outfile: 'dist/thread-atlas-hook.mjs',
    banner: {
      js: '#!/usr/bin/env node',
    },
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
