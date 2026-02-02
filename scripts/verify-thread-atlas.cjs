#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * Local verification helper (no Cursor UI required).
 *
 * Checks:
 * - Hooks config shape + that it points at Thread Atlas runner wrapper
 * - Extension globalStorage structure + runner files exist
 * - Can execute hook runner with a synthetic (internal) event and observe writes
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = os.homedir();

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function printSection(title) {
  console.log(`\n== ${title} ==`);
}

function ok(label) {
  console.log(`[OK] ${label}`);
}

function warn(label) {
  console.log(`[WARN] ${label}`);
}

function fail(label) {
  console.log(`[FAIL] ${label}`);
  process.exitCode = 1;
}

function findGlobalStorageDir() {
  const candidates = [
    path.join(home, '.cursor-server', 'data', 'User', 'globalStorage', 'khalidsaidi.cursor-thread-atlas'),
    path.join(home, '.config', 'Cursor', 'User', 'globalStorage', 'khalidsaidi.cursor-thread-atlas'),
  ];
  for (const p of candidates) {
    if (exists(p)) {
      return p;
    }
  }
  return null;
}

function findHooksFiles() {
  return [
    path.join(home, '.cursor-server', 'data', 'User', 'hooks.json'),
    path.join(home, '.config', 'Cursor', 'User', 'hooks.json'),
    path.join(home, '.cursor', 'hooks.json'),
  ].filter(exists);
}

function readFileTail(filePath, maxBytes) {
  try {
    const stat = fs.statSync(filePath);
    const size = stat.size;
    const start = Math.max(0, size - maxBytes);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function findWindowsCursorLogRoots() {
  const roots = [];
  const usersRoot = '/mnt/c/Users';
  if (!exists(usersRoot)) return roots;
  try {
    const entries = fs.readdirSync(usersRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(
        usersRoot,
        entry.name,
        'AppData',
        'Roaming',
        'Cursor',
        'logs',
      );
      if (exists(candidate)) roots.push(candidate);
    }
  } catch {
    // ignore
  }
  return roots;
}

function findLatestCursorHooksLog() {
  const roots = [
    path.join(home, '.cursor-server', 'data', 'User', 'logs'),
    path.join(home, '.config', 'Cursor', 'logs'),
    path.join(home, '.cursor', 'logs'),
    ...findWindowsCursorLogRoots(),
  ].filter(exists);

  let best = null;
  let bestMtime = 0;

  for (const root of roots) {
    try {
      const dates = fs.readdirSync(root, { withFileTypes: true });
      for (const dateDir of dates) {
        if (!dateDir.isDirectory()) continue;
        const datePath = path.join(root, dateDir.name);

        // Sometimes cursor.hooks.log may live directly under datePath (rare)
        const direct = path.join(datePath, 'cursor.hooks.log');
        if (exists(direct)) {
          const stat = fs.statSync(direct);
          if (stat.mtimeMs > bestMtime) {
            bestMtime = stat.mtimeMs;
            best = direct;
          }
        }

        const children = fs.readdirSync(datePath, { withFileTypes: true });
        for (const child of children) {
          if (!child.isDirectory()) continue;
          const childPath = path.join(datePath, child.name);

          // output_*/cursor.hooks.log
          if (child.name.startsWith('output_')) {
            const candidate = path.join(childPath, 'cursor.hooks.log');
            if (!exists(candidate)) continue;
            const stat = fs.statSync(candidate);
            if (stat.mtimeMs > bestMtime) {
              bestMtime = stat.mtimeMs;
              best = candidate;
            }
            continue;
          }

          // window*/output_*/cursor.hooks.log
          if (child.name.startsWith('window')) {
            const outputs = fs.readdirSync(childPath, { withFileTypes: true });
            for (const out of outputs) {
              if (!out.isDirectory()) continue;
              if (!out.name.startsWith('output_')) continue;
              const candidate = path.join(childPath, out.name, 'cursor.hooks.log');
              if (!exists(candidate)) continue;
              const stat = fs.statSync(candidate);
              if (stat.mtimeMs > bestMtime) {
                bestMtime = stat.mtimeMs;
                best = candidate;
              }
            }
          }
        }
      }
    } catch {
      // ignore this root
    }
  }

  return best;
}

function normalizeHooksServicePath(raw) {
  if (!raw) return null;
  const normalized = String(raw).trim().replace(/\\/g, '/');
  if (!normalized) return null;

  // WSL-style path logged from Windows often starts with "/home/..."
  if (normalized.startsWith('/')) return normalized;
  if (normalized.startsWith('home/')) return `/${normalized}`;

  // Windows drive (convert to /mnt/<drive>/...)
  const m = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  if (m) return `/mnt/${m[1].toLowerCase()}/${m[2]}`;

  // Fallback
  return normalized;
}

function parseHooksServiceUserConfigPath(logTail) {
  const m =
    /(?:^|\r?\n)\s*\[[^\]]+\]\s*User config path:\s*([^\r\n]+)/i.exec(
      logTail || '',
    );
  return m ? normalizeHooksServicePath(m[1]) : null;
}

function extractHookCommands(hooksRoot, eventName) {
  const value = hooksRoot?.[eventName];
  if (Array.isArray(value)) {
    return value
      .map((item) => (item && typeof item === 'object' ? item.command : null))
      .filter((cmd) => typeof cmd === 'string');
  }
  return [];
}

function main() {
  printSection('Thread Atlas Verify');
  const globalStorageDir = findGlobalStorageDir();
  if (!globalStorageDir) {
    fail('globalStorage dir not found for khalidsaidi.cursor-thread-atlas');
    return;
  }
  ok(`globalStorage dir: ${globalStorageDir}`);

  const runnerMjs = path.join(globalStorageDir, 'bin', 'thread-atlas-hook.mjs');
  const wrapperSh = path.join(globalStorageDir, 'bin', 'thread-atlas-hook.sh');
  if (!exists(runnerMjs)) fail(`missing runner: ${runnerMjs}`);
  else ok(`runner exists: ${runnerMjs}`);

  if (!exists(wrapperSh)) fail(`missing wrapper: ${wrapperSh}`);
  else ok(`wrapper exists: ${wrapperSh}`);

  const hooksFiles = findHooksFiles();
  if (!hooksFiles.length) {
    fail('no hooks.json files found in known locations');
    return;
  }

  printSection('Hooks Config');
  const hooksLogPath = findLatestCursorHooksLog();
  const hooksLogTail = hooksLogPath ? readFileTail(hooksLogPath, 200_000) : null;
  const activeHooksPath = hooksLogTail ? parseHooksServiceUserConfigPath(hooksLogTail) : null;
  if (hooksLogPath) ok(`hooks log: ${hooksLogPath}`);
  if (activeHooksPath) ok(`active hooks.json (from Hooks Service): ${activeHooksPath}`);

  const installedIn = [];
  for (const hooksPath of hooksFiles) {
    const cfg = readJson(hooksPath);
    if (!cfg || typeof cfg !== 'object') {
      warn(`invalid JSON: ${hooksPath}`);
      continue;
    }
    const hooksRoot = cfg.hooks && typeof cfg.hooks === 'object' ? cfg.hooks : null;
    if (!hooksRoot) {
      warn(`missing {version, hooks} shape: ${hooksPath}`);
      continue;
    }

    const expectedSubstr = 'thread-atlas-hook';
    const events = ['beforeSubmitPrompt', 'afterAgentResponse', 'afterFileEdit', 'stop'];
    let allOk = true;
    for (const eventName of events) {
      const cmds = extractHookCommands(hooksRoot, eventName);
      if (!cmds.length) {
        allOk = false;
        warn(`${hooksPath}: missing commands for ${eventName}`);
        continue;
      }
      if (!cmds.some((c) => c.includes(expectedSubstr))) {
        allOk = false;
        warn(`${hooksPath}: ${eventName} does not reference Thread Atlas runner`);
      }
    }
    if (allOk) {
      installedIn.push(hooksPath);
      ok(`hooks.json includes Thread Atlas hooks: ${hooksPath}`);
    }
  }
  if (installedIn.length === 0) {
    fail('Thread Atlas hooks not found in any hooks.json file');
  } else {
    ok(`Thread Atlas hooks detected in ${installedIn.length} location(s).`);
    if (activeHooksPath) {
      if (!installedIn.includes(activeHooksPath)) {
        fail(
          `Hooks Service active path does not include Thread Atlas hooks: ${activeHooksPath}`,
        );
      }
      if (installedIn.length > 1) {
        warn(
          `Thread Atlas hooks are installed in multiple locations. Expected only the active path: ${activeHooksPath}`,
        );
      }
    }
  }

  printSection('State Files');
  const lastEventPath = path.join(globalStorageDir, 'state', 'last-event.json');
  if (exists(lastEventPath)) {
    ok(`last-event exists: ${lastEventPath}`);
  } else {
    warn(`last-event missing (will be created on first hook): ${lastEventPath}`);
  }

  printSection('Runner Smoke Test');
  const before = exists(lastEventPath) ? fs.readFileSync(lastEventPath, 'utf8') : null;
  const conversationId = `verify-${Date.now()}`;
  const payload = {
    hook_event_name: 'self_check',
    internal_event: true,
    conversation_id: conversationId,
    ts: new Date().toISOString(),
    workspace_roots: [process.cwd()],
    prompt: { text: 'Thread Atlas verify (internal event)', length: 32 },
  };

  // Use system node to run the bundled runner. This verifies the artifact works.
  const result = spawnSync(process.execPath, [runnerMjs, '--data-dir', globalStorageDir], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });

  if (result.error) {
    fail(`runner execution failed: ${result.error.message}`);
  } else if (result.status !== 0) {
    fail(`runner exit=${result.status} stderr=${(result.stderr || '').trim()}`);
  } else {
    ok('runner executed (self_check internal event)');
  }

  if (!exists(lastEventPath)) {
    fail('last-event.json was not created by runner');
  } else {
    const after = fs.readFileSync(lastEventPath, 'utf8');
    if (before && before === after) {
      warn('last-event.json did not change (may be expected if timestamps match)');
    } else {
      ok('last-event.json updated');
    }
  }

  const verifyThreadDir = path.join(globalStorageDir, 'threads', conversationId);
  if (!exists(verifyThreadDir)) {
    fail(`verify thread dir not created: ${verifyThreadDir}`);
  } else {
    ok(`verify thread dir created: ${verifyThreadDir}`);
  }
}

main();
