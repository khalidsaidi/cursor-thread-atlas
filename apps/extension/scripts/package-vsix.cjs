const { spawnSync } = require('node:child_process');
const { mkdirSync } = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const platforms = require('../platforms.json');
const { name, version } = require('../package.json');

const { values } = parseArgs({ options: { target: { type: 'string' } } });
const requested = values.target ?? `${process.platform}-${process.arch}`;
const targets = platforms.map(({ target }) => target);
if (requested !== 'all' && !targets.includes(requested)) {
  throw new Error(`Unknown VSIX target: ${requested}. Choose ${targets.join(', ')}, or all.`);
}

const cwd = path.resolve(__dirname, '..');
const output = path.join(cwd, 'dist');
mkdirSync(output, { recursive: true });

const pnpm = process.env.npm_execpath;
if (!pnpm) {
  throw new Error('Run packaging through pnpm package:vsix.');
}
const pnpmIsExecutable = /\.exe$/i.test(pnpm);
for (const target of requested === 'all' ? targets : [requested]) {
  const filename = path.join(output, `${name}-${version}-${target}.vsix`);
  const result = spawnSync(pnpmIsExecutable ? pnpm : process.execPath, [
    ...(pnpmIsExecutable ? [] : [pnpm]),
    'dlx', '@vscode/vsce@4.1.1', 'package',
    '--target', target,
    '--no-dependencies',
    '--baseImagesUrl', 'https://raw.githubusercontent.com/khalidsaidi/cursor-thread-atlas/main/apps/extension',
    '--out', filename,
  ], { cwd, stdio: 'inherit' });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
  console.log(`VSIX: ${filename}`);
}
