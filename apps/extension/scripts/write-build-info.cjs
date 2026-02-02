const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const extensionDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(extensionDir, '..', '..');
let commit = 'unknown';
try {
  commit = execSync('git rev-parse --short HEAD', {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
    .toString('utf8')
    .trim();
} catch {
  commit = 'unknown';
}

const buildInfo = {
  version: require(path.join(extensionDir, 'package.json')).version,
  commit,
  builtAt: new Date().toISOString(),
  buildId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
};

const outputPath = path.join(extensionDir, 'build-info.json');
fs.writeFileSync(outputPath, JSON.stringify(buildInfo, null, 2));
