const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { fileURLToPath, pathToFileURL } = require('node:url');

const [target, verificationDirectory] = process.argv.slice(2);
const verification = path.resolve(verificationDirectory);
const version = '0.0.56';
const archive = path.join(verification, `cursor-thread-atlas-${version}.vsix`);
const extensionDirectory = path.join(verification, 'package', 'extension');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sha256 = hash(fs.readFileSync(archive));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const manifest = readJson(path.join(extensionDirectory, 'package.json'));

assert.equal(`${process.platform}-${process.arch}`, target);
assert.equal(sha256, 'b6eaf1d39f2073f4b367819de6baaf95fea5da6b00f8bbf45c4d5e63c0924521');
assert.equal(manifest.version, version);
assert.equal(`${manifest.publisher}.${manifest.name}`, 'khalidsaidi.cursor-thread-atlas');
assert.doesNotMatch(fs.readFileSync(path.join(verification, 'package', 'extension.vsixmanifest'), 'utf8'), /TargetPlatform=/);

const cursorId = 'a0000000-0000-4000-8000-000000000001';
const secondId = 'a0000000-0000-4000-8000-000000000002';
const claudeId = 'local_b0000000-0000-4000-8000-000000000001';
const at = Date.UTC(2026, 10, 30);
const onWindows = process.platform === 'win32';

async function verify(root) {
  const data = path.join(root, 'globalStorage', 'khalidsaidi.cursor-thread-atlas');
  const workspace = path.join(root, 'project');
  const appData = path.join(root, 'appdata');
  const dbPath = path.join(path.dirname(data), 'state.vscdb');
  const snapshotPath = path.join(data, 'state', 'snapshot.json');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(workspace);
  process.env.APPDATA = appData;

  const uri = { scheme: 'file', path: pathToFileURL(workspace).pathname };
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE composerHeaders (composerId TEXT, workspaceId TEXT, createdAt INTEGER,
    lastUpdatedAt INTEGER, value TEXT, isSubagent INTEGER);
    CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);`);
  for (const [id, title] of [[cursorId, 'Review changes'], [secondId, 'Check release notes']]) {
    const metadata = JSON.stringify({ name: title, status: 'completed', workspaceIdentifier: { uri } });
    db.prepare('INSERT INTO composerHeaders VALUES (?, NULL, ?, ?, ?, 0)').run(id, at, at, metadata);
    db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(`composerData:${id}`, metadata);
    db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(`bubbleId:${id}:reply`,
      JSON.stringify({ type: 2, text: 'The release checklist is available.', createdAt: at }));
  }
  db.close();
  const before = hash(fs.readFileSync(dbPath));

  if (onWindows) {
    const profile = path.join(appData, 'Claude', 'claude-code-sessions', 'sample-org', 'sample-user');
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(path.join(profile, `${claudeId}.json`), JSON.stringify({
      sessionId: claudeId,
      cliSessionId: 'b0000000-0000-4000-8000-000000000002',
      cwd: workspace,
      title: 'Review scope',
      createdAt: at,
      lastActivityAt: at,
      completedTurns: 1,
    }));
  }

  // Only the editor interface is stubbed. The published Atlas code and SQLite are loaded on this host.
  const commands = new Map();
  const opened = [];
  const errors = [];
  let message, clipboard, pickLabel, sourceRows;
  const disposable = () => ({ dispose() {} });
  const vscode = {
    EventEmitter: class { event() {} fire() {} dispose() {} },
    StatusBarAlignment: { Left: 1 },
    ProgressLocation: { Window: 10 },
    ViewColumn: { One: 1 },
    Uri: {
      from: ({ path: pathname }) => ({ fsPath: fileURLToPath(new URL(`file://${pathname}`)) }),
      parse: (url) => ({ toString: () => url }),
    },
    workspace: {
      workspaceFolders: [{ uri }],
      getConfiguration: () => ({ get: (_key, fallback) => fallback }),
    },
    env: {
      clipboard: { writeText: async (value) => { clipboard = value; } },
      openExternal: async (value) => { opened.push(value.toString()); return true; },
    },
    window: {
      createOutputChannel: disposable,
      createTreeView: disposable,
      createStatusBarItem: () => ({ ...disposable(), show() {} }),
      createWebviewPanel: () => ({
        ...disposable(),
        onDidDispose() {},
        webview: {
          onDidReceiveMessage: (listener) => { message = listener; },
          postMessage: async () => true,
        },
      }),
      withProgress: (_options, task) => task(),
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async (error) => { errors.push(error); },
      showQuickPick: async (items) => {
        sourceRows = items;
        return items.find(({ label }) => label === pickLabel);
      },
    },
    commands: {
      registerCommand: (id, handler) => { commands.set(id, handler); return disposable(); },
      getCommands: async () => ['composer.openComposer'],
      executeCommand: async (id, ...args) => { opened.push([id, ...args]); },
    },
  };
  const load = Module._load;
  let extension;
  try {
    Module._load = function (name, ...args) {
      return name === 'vscode' ? vscode : load.call(this, name, ...args);
    };
    extension = require(path.join(extensionDirectory, manifest.main));
  } finally {
    Module._load = load;
  }
  const context = {
    globalStorageUri: { fsPath: data },
    globalState: { get: (_key, fallback) => fallback },
    subscriptions: [],
  };
  const run = (command, ...args) => commands.get(`threadAtlas.${command}`)(...args);
  await extension.activate(context);
  assert.equal(fs.existsSync(snapshotPath), false);
  await run('historySources');
  assert.equal(sourceRows.find(({ label }) => label === 'Cursor').status.availability, 'available');
  assert.equal(sourceRows.find(({ label }) => label === 'Claude Code').status.availability, onWindows ? 'available' : 'unsupported');
  await run('refresh');
  const imported = readJson(snapshotPath);
  assert.equal(imported.sessions.length, onWindows ? 3 : 2);
  assert.equal(hash(fs.readFileSync(dbPath)), before);
  const original = imported.sessions.find((item) => item.originalChat.id === cursorId);
  const work = imported.threads.find((item) => item.threadId === original.threadId);
  assert.ok(original.originalChat.root);
  pickLabel = onWindows ? 'Review scope' : 'Check release notes';
  await run('linkConversation', work.threadId);
  await run('openThreadDetails', work.threadId);
  const saved = {
    goal: 'Verify the release archive',
    established: 'The checklist was reviewed',
    decisions: 'Use the published archive',
    references: 'docs/release.md',
    nextActions: 'Compare the downloaded archive',
  };
  await message({ command: 'saveWork', fields: saved, version: work.plan.updatedAt });
  await run('refresh');
  const refreshed = readJson(snapshotPath);
  assert.equal(refreshed.sessions.length, imported.sessions.length);
  assert.equal(hash(fs.readFileSync(dbPath)), before);
  const linked = refreshed.sessions.filter(({ threadId }) => threadId === work.threadId);
  assert.equal(linked.length, 2);
  assert.equal(refreshed.threads.find(({ threadId }) => threadId === work.threadId).plan.goal, saved.goal);
  await message({ command: 'copyRecap' });
  for (const item of [saved.goal, saved.decisions, saved.nextActions, cursorId]) {
    assert.ok(clipboard.includes(item), `Recap missing ${item}`);
  }
  await run('openOriginal', work.threadId, original.sessionId);
  assert.deepEqual(opened.at(-1), ['composer.openComposer', cursorId, { openInNewTab: true }]);
  if (onWindows) {
    const claude = linked.find((item) => item.originalChat.id === claudeId);
    await run('openOriginal', work.threadId, claude.sessionId);
    assert.equal(opened.at(-1), `claude://claude.ai/epitaxy/${claudeId}`);
  }
  assert.deepEqual(errors, []);
  return {
    target, version, sha256, runtime: process.version,
    sourceCommit: 'c5869094336c3311f5c3e02d618fa7484b22d2c2',
    hostInterface: 'test double for Cursor editor APIs',
    checks: {
      readOnlyOpen: true, nativeSqliteImport: true, repeatRefresh: true,
      linkedConversations: true, savedWork: true, recap: true, originalDispatch: true,
      claudeDesktopHistory: onWindows ? 'fixture passed' : 'unsupported status verified',
    },
  };
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-native-verification-'));
verify(root).then((receipt) => {
  fs.writeFileSync(path.join(verification, `${target}.vsix.verified.json`), JSON.stringify(receipt, null, 2) + '\n');
  console.log(`Packaged Thread Atlas ${version} verified on ${target} under Node ${process.version}.`);
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => fs.rmSync(root, { recursive: true, force: true }));
