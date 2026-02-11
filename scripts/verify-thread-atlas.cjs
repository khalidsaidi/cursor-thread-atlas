#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * Local verification helper (no Cursor UI required).
 *
 * Checks:
 * - Hooks config shape + that it points at Thread Atlas runner (first hook)
 * - Extension globalStorage structure + runner files exist
 * - Can execute the installed hook command with an internal event and observe writes
 *
 * Notes:
 * - Cursor does not currently log hook execution reliably in cursor.hooks.log.
 *   This verifier uses Thread Atlas's own hook-exec.log + last-event/last-self-check files.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = os.homedir();
const jsonMode = process.argv.includes('--json');
const scanAll = process.argv.includes('--all');

const report = {
  env: {
    platform: process.platform,
    node: process.version,
    cwd: process.cwd(),
  },
  paths: {},
  hooks: {},
  state: {},
  smoke: {},
  results: { ok: [], info: [], warn: [], fail: [] },
};

// Allow piping to tools like `jq`/`head` without crashing on EPIPE.
process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') {
    process.exit(0);
  }
});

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
  if (!jsonMode) console.log(`\n== ${title} ==`);
}

function ok(label) {
  if (jsonMode) report.results.ok.push(label);
  else console.log(`[OK] ${label}`);
}

function warn(label) {
  if (jsonMode) report.results.warn.push(label);
  else console.log(`[WARN] ${label}`);
}

function info(label) {
  if (jsonMode) report.results.info.push(label);
  else console.log(`[INFO] ${label}`);
}

function fail(label) {
  if (jsonMode) report.results.fail.push(label);
  else console.log(`[FAIL] ${label}`);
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

function normalizeWorkspaceRef(value) {
  try {
    const url = new URL(value);
    if (url.pathname) {
      return url.pathname.replace(/\\/g, '/').toLowerCase();
    }
  } catch {
    // ignore
  }
  return value.replace(/\\/g, '/').toLowerCase();
}

function findWorkspaceStorageRoots() {
  const roots = [
    path.join(home, '.cursor-server', 'data', 'User', 'workspaceStorage'),
    path.join(home, '.config', 'Cursor', 'User', 'workspaceStorage'),
    path.join(home, '.cursor', 'workspaceStorage'),
  ].filter(exists);
  const usersRoot = '/mnt/c/Users';
  if (exists(usersRoot)) {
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
          'User',
          'workspaceStorage',
        );
        if (exists(candidate)) roots.push(candidate);
      }
    } catch {
      // ignore
    }
  }
  return roots;
}

function queryAiServiceCounts(dbPath) {
  const result = { prompts: null, generations: null };
  const probe = spawnSync('sqlite3', [
    dbPath,
    "select value from ItemTable where key in ('aiService.prompts','aiService.generations');",
  ]);
  if (probe.error) {
    return result;
  }
  const lines = probe.stdout.toString('utf8').split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (Array.isArray(parsed)) {
        if (result.prompts === null) {
          result.prompts = parsed.length;
        } else {
          result.generations = parsed.length;
        }
      }
    } catch {
      // ignore
    }
  }
  return result;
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

function parseHookStepRequests(logTail) {
  const lines = String(logTail || '').split(/\r?\n/);
  const now = Date.now();
  let total = 0;
  let recent5m = 0;
  let last = null;
  for (const line of lines) {
    const m =
      /^\s*\[([^\]]+)\]\s*Hook step requested:\s*([A-Za-z0-9_]+)\s*$/i.exec(
        line,
      );
    if (!m) continue;
    total += 1;
    const ts = m[1].trim();
    const step = m[2].trim();
    const ms = Date.parse(ts);
    if (Number.isFinite(ms) && now - ms <= 5 * 60 * 1000) recent5m += 1;
    last = { ts, step };
  }
  return { total, recent5m, last };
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

function isWslEnv() {
  return (
    Boolean(process.env.WSL_DISTRO_NAME) ||
    Boolean(process.env.WSL_INTEROP) ||
    String(os.release() || '').toLowerCase().includes('microsoft')
  );
}

function stripSurroundingQuotes(value) {
  const s = String(value || '');
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s.slice(1, -1);
  }
  return s;
}

function buildExpectedWslHookCommand(wrapperSh) {
  // Must match the extension's WSL runner command (uses Windows interop).
  // NOTE: keep this in sync with apps/extension/src/extension.ts buildWslRunnerCommand.
  const escaped = wrapperSh.replace(/\\/g, '\\\\');
  return `cmd.exe /c \"cd /d \\\"%TEMP%\\\" & echo ThreadAtlasHook>> \\\"%TEMP%\\\\\\\\thread-atlas-hook.log\\\" & wsl.exe -e bash ${escaped}\"`;
}

function main() {
  printSection('Thread Atlas Verify');
  const globalStorageDir = findGlobalStorageDir();
  report.paths.globalStorageDir = globalStorageDir;
  if (!globalStorageDir) {
    fail('globalStorage dir not found for khalidsaidi.cursor-thread-atlas');
    if (jsonMode) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  ok(`globalStorage dir: ${globalStorageDir}`);

  const runnerMjs = path.join(globalStorageDir, 'bin', 'thread-atlas-hook.mjs');
  const wrapperSh = path.join(globalStorageDir, 'bin', 'thread-atlas-hook.sh');
  const hookExecLog = path.join(globalStorageDir, 'hook-exec.log');
  report.paths.runnerMjs = runnerMjs;
  report.paths.wrapperSh = wrapperSh;
  report.paths.hookExecLog = hookExecLog;
  if (!exists(runnerMjs)) fail(`missing runner: ${runnerMjs}`);
  else ok(`runner exists: ${runnerMjs}`);

  if (!exists(wrapperSh)) fail(`missing wrapper: ${wrapperSh}`);
  else ok(`wrapper exists: ${wrapperSh}`);
  if (exists(hookExecLog)) ok(`hook-exec.log exists: ${hookExecLog}`);
  else info(`hook-exec.log missing (created on first hook exec): ${hookExecLog}`);

  const hooksFiles = findHooksFiles();
  if (!hooksFiles.length) {
    fail('no hooks.json files found in known locations');
    if (jsonMode) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  printSection('Hooks Config');
  const hooksLogPath = findLatestCursorHooksLog();
  const hooksLogTail = hooksLogPath ? readFileTail(hooksLogPath, 200_000) : null;
  const activeHooksPath = hooksLogTail ? parseHooksServiceUserConfigPath(hooksLogTail) : null;
  report.hooks.hooksLogPath = hooksLogPath;
  report.hooks.activeHooksPath = activeHooksPath;
  report.hooks.stepRequests = hooksLogTail ? parseHookStepRequests(hooksLogTail) : null;
  if (hooksLogPath) ok(`hooks log: ${hooksLogPath}`);
  if (activeHooksPath) ok(`active hooks.json (from Hooks Service): ${activeHooksPath}`);

  const installedIn = [];
  let activeHooksRoot = null;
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

    // Only validate non-active hook files if:
    // - user asked for full scan (--all), OR
    // - the file already references Thread Atlas (so we can catch partial installs), OR
    // - we can't determine the active path (no hooks log), OR
    // - it's the active path.
    const allCmds = events.flatMap((eventName) => extractHookCommands(hooksRoot, eventName));
    const hasAnyThreadAtlas = allCmds.some((c) => c.includes(expectedSubstr));
    const isActive = Boolean(activeHooksPath) && hooksPath === activeHooksPath;
    const shouldValidate =
      scanAll || isActive || !activeHooksPath || hasAnyThreadAtlas;

    if (!shouldValidate) {
      info(`ignoring non-active hooks.json (no Thread Atlas hooks): ${hooksPath}`);
      continue;
    }

    let allOk = true;
    for (const eventName of events) {
      const cmds = extractHookCommands(hooksRoot, eventName);
      if (!cmds.length) {
        allOk = false;
        // If this file doesn't even reference Thread Atlas, missing commands are not actionable.
        if (hasAnyThreadAtlas || isActive || !activeHooksPath || scanAll) {
          warn(`${hooksPath}: missing commands for ${eventName}`);
        }
        continue;
      }
      if ((hasAnyThreadAtlas || isActive || !activeHooksPath || scanAll) && !cmds.some((c) => c.includes(expectedSubstr))) {
        allOk = false;
        warn(`${hooksPath}: ${eventName} does not reference Thread Atlas runner`);
      }
    }
    if (allOk) {
      installedIn.push(hooksPath);
      ok(`hooks.json includes Thread Atlas hooks: ${hooksPath}`);
    }

    if (activeHooksPath && hooksPath === activeHooksPath) {
      activeHooksRoot = hooksRoot;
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
  const lastSelfCheckPath = path.join(globalStorageDir, 'state', 'last-self-check.json');
  const selfCheckJsonl = path.join(globalStorageDir, 'state', 'self-check.jsonl');
  report.state.lastEventPath = lastEventPath;
  report.state.lastSelfCheckPath = lastSelfCheckPath;
  report.state.selfCheckJsonl = selfCheckJsonl;
  if (exists(lastEventPath)) {
    ok(`last-event exists: ${lastEventPath}`);
  } else {
    warn(`last-event missing (will be created on first hook): ${lastEventPath}`);
  }
  if (exists(lastSelfCheckPath)) {
    ok(`last-self-check exists: ${lastSelfCheckPath}`);
  } else {
    info(`last-self-check missing (created by internal verify): ${lastSelfCheckPath}`);
  }
  if (exists(selfCheckJsonl)) {
    ok(`self-check.jsonl exists: ${selfCheckJsonl}`);
  } else {
    info(`self-check.jsonl missing (created by internal verify): ${selfCheckJsonl}`);
  }

  printSection('aiService Storage');
  const roots = findWorkspaceStorageRoots();
  if (!roots.length) {
    warn('workspaceStorage roots not found (aiService capture cannot be checked)');
  } else {
    const target = normalizeWorkspaceRef(process.cwd());
    let workspaceMatch = null;
    let backgroundMatch = null;
    for (const root of roots) {
      let entries = [];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dirName = entry.name;
        const workspaceJson = path.join(root, dirName, 'workspace.json');
        if (!exists(workspaceJson)) continue;
        try {
          const raw = fs.readFileSync(workspaceJson, 'utf8');
          const parsed = JSON.parse(raw);
          const ref = parsed.folder || parsed.workspace || '';
          if (!ref) continue;
          const normalized = normalizeWorkspaceRef(ref);
          if (normalized === target) {
            workspaceMatch = {
              dbPath: path.join(root, dirName, 'state.vscdb'),
              workspaceId: dirName,
              ref,
            };
          }
          if (ref.startsWith('vscode-remote://background-composer')) {
            const dbPath = path.join(root, dirName, 'state.vscdb');
            const stat = fs.statSync(dbPath);
            if (!backgroundMatch || stat.mtimeMs > backgroundMatch.mtime) {
              backgroundMatch = {
                dbPath,
                workspaceId: dirName,
                ref,
                mtime: stat.mtimeMs,
              };
            }
          }
        } catch {
          // ignore
        }
      }
    }

    if (workspaceMatch) {
      const counts = queryAiServiceCounts(workspaceMatch.dbPath);
      info(
        `workspace aiService db: ${workspaceMatch.dbPath} (prompts=${counts.prompts ?? 'n/a'}, generations=${counts.generations ?? 'n/a'})`,
      );
    } else {
      warn('workspace aiService db not found (no workspace.json match)');
    }

    if (backgroundMatch) {
      const counts = queryAiServiceCounts(backgroundMatch.dbPath);
      info(
        `background-composer aiService db: ${backgroundMatch.dbPath} (prompts=${counts.prompts ?? 'n/a'}, generations=${counts.generations ?? 'n/a'})`,
      );
    } else {
      info('background-composer aiService db not found');
    }
  }

  printSection('Runner Smoke Test');
  if (!activeHooksRoot) {
    warn('active hooks.json could not be loaded; falling back to direct runner execution');
  }

  const beforeLastEvent = exists(lastEventPath)
    ? fs.readFileSync(lastEventPath, 'utf8')
    : null;
  const beforeLastSelfCheck = exists(lastSelfCheckPath)
    ? fs.readFileSync(lastSelfCheckPath, 'utf8')
    : null;
  const beforeExecLog = exists(hookExecLog) ? readFileTail(hookExecLog, 16_000) : null;

  const conversationId = `verify-${Date.now()}`;
  const payload = {
    hook_event_name: 'self_check',
    internal_event: true,
    conversation_id: conversationId,
    ts: new Date().toISOString(),
    workspace_roots: [process.cwd()],
    prompt: { text: 'Thread Atlas verify (internal event)', length: 32 },
  };

  const runResult = (command, args) =>
    spawnSync(command, args || [], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      shell: !Array.isArray(args),
    });

  // Prefer executing the *installed* hook command (this is closest to how Cursor will run it).
  let result;
  let usedHookCommand = null;
  if (activeHooksRoot) {
    const cmd = extractHookCommands(activeHooksRoot, 'beforeSubmitPrompt')[0];
    if (cmd) {
      usedHookCommand = cmd;
      // spawnSync(commandString, options) with shell=true
      result = spawnSync(cmd, {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        shell: true,
      });
    }
  }

  if (!result) {
    // Fallback: execute runner directly.
    result = spawnSync(process.execPath, [runnerMjs, '--data-dir', globalStorageDir], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
    });
  }

  if (result.error) {
    fail(`runner execution failed: ${result.error.message}`);
  } else if (result.status !== 0) {
    fail(`runner exit=${result.status} stderr=${(result.stderr || '').trim()}`);
  } else {
    ok('runner executed (self_check internal event)');
  }
  report.smoke.runnerExit = result.status;
  report.smoke.runnerStderr = String(result.stderr || '')
    .trim()
    .slice(0, 2000);
  report.smoke.usedHookCommand = usedHookCommand;

  // New behavior: internal events must NOT update last-event.json or create thread dirs.
  if (exists(lastEventPath)) {
    const afterLastEvent = fs.readFileSync(lastEventPath, 'utf8');
    if (beforeLastEvent && beforeLastEvent !== afterLastEvent) {
      fail('last-event.json changed during internal verify (should not)');
    } else if (!beforeLastEvent && afterLastEvent.trim().length > 0) {
      fail('last-event.json was created by internal verify (should not)');
    } else {
      ok('last-event.json unchanged (internal verify does not pollute capture)');
    }
  } else {
    if (beforeLastEvent) {
      fail('last-event.json disappeared unexpectedly');
    } else {
      ok('last-event.json absent (as expected for internal verify)');
    }
  }

  if (!exists(lastSelfCheckPath)) {
    fail('last-self-check.json was not created by internal verify');
  } else {
    const afterLastSelfCheck = fs.readFileSync(lastSelfCheckPath, 'utf8');
    if (beforeLastSelfCheck && beforeLastSelfCheck === afterLastSelfCheck) {
      warn('last-self-check.json did not change (may be expected if timestamps match)');
    } else {
      ok('last-self-check.json updated');
    }
  }

  if (!exists(selfCheckJsonl)) {
    fail('self-check.jsonl was not created by internal verify');
  } else {
    ok('self-check.jsonl updated');
  }

  const verifyThreadDir = path.join(globalStorageDir, 'threads', conversationId);
  if (exists(verifyThreadDir)) {
    fail(`internal verify created a thread dir (should not): ${verifyThreadDir}`);
  } else {
    ok('internal verify did not create a thread dir');
  }

  if (exists(hookExecLog)) {
    const afterExecLog = readFileTail(hookExecLog, 16_000);
    if (beforeExecLog && afterExecLog === beforeExecLog) {
      warn('hook-exec.log did not change (hook may not have executed via wrapper)');
    } else {
      ok('hook-exec.log updated');
    }
  }

  // Environment-level expectation: in WSL, prefer the cmd.exe/wsl.exe wrapper (more robust).
  if (activeHooksRoot) {
    const cmd = extractHookCommands(activeHooksRoot, 'beforeSubmitPrompt')[0];
    if (cmd) {
      const cleaned = stripSurroundingQuotes(cmd);
      const expectedWsl = buildExpectedWslHookCommand(wrapperSh);
      if (isWslEnv()) {
        if (!cleaned.toLowerCase().includes('wsl.exe') || !cleaned.toLowerCase().includes('cmd.exe')) {
          warn(
            `WSL detected but hook command does not look like a cmd.exe/wsl.exe wrapper. Current: ${cleaned.slice(0, 160)}`,
          );
        } else {
          ok('WSL hook command shape looks correct (cmd.exe + wsl.exe wrapper)');
        }
      } else {
        if (!cleaned.includes('thread-atlas-hook')) {
          warn('hook command does not reference thread-atlas-hook');
        }
      }
      report.hooks.expectedWslCommand = expectedWsl;
    }
  }

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }
}

main();
