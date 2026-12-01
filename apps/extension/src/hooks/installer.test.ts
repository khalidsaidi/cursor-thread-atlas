import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installHooks, getDefaultHooksPath } from './installer';

describe('installHooks', () => {
  it('writes runner command and preserves previous hooks in chain', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-atlas-hooks-'));
    const hooksPath = path.join(tempDir, 'hooks.json');
    const dataDir = path.join(tempDir, 'data');
    const runnerCommand = 'node /path/to/thread-atlas-hook.mjs --data-dir /data';

    await fs.writeFile(
      hooksPath,
      JSON.stringify(
        {
          version: 1,
          hooks: {
            beforeSubmitPrompt: [{ command: 'echo before' }],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    await installHooks({ hooksPath, dataDir, runnerCommand });

    const updated = JSON.parse(await fs.readFile(hooksPath, 'utf8')) as {
      hooks: Record<string, { command: string }[]>;
      version: number;
    };
    expect(updated.version).toBe(1);
    expect(updated.hooks.beforeSubmitPrompt[0].command).toBe(runnerCommand);

    const chains = JSON.parse(
      await fs.readFile(path.join(dataDir, 'hook-chains.json'), 'utf8'),
    ) as { chains: Record<string, { item: { command: string } }[]> };

    expect(chains.chains.beforeSubmitPrompt[0].item.command).toBe('echo before');
  });
});

describe('getDefaultHooksPath', () => {
  async function withTempHome(
    fn: (homeDir: string) => Promise<void>,
  ): Promise<void> {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-atlas-home-'));
    const homeLookup = vi.spyOn(os, 'homedir').mockReturnValue(tempDir);
    vi.stubEnv('APPDATA', '');
    try {
      await fn(tempDir);
    } finally {
      homeLookup.mockRestore();
      vi.unstubAllEnvs();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }

  it('prefers cursor-server User hooks over legacy ~/.cursor', async () => {
    await withTempHome(async (homeDir) => {
      const legacyDir = path.join(homeDir, '.cursor');
      await fs.mkdir(legacyDir, { recursive: true });
      await fs.writeFile(path.join(legacyDir, 'hooks.json'), '{}', 'utf8');

      const serverUserDir = path.join(homeDir, '.cursor-server', 'data', 'User');
      await fs.mkdir(serverUserDir, { recursive: true });

      const selected = await getDefaultHooksPath();
      expect(selected).toBe(path.join(serverUserDir, 'hooks.json'));
    });
  });

  it('falls back to cursor user dir when cursor-server is absent', async () => {
    await withTempHome(async (homeDir) => {
      const configDir = process.platform === 'win32'
        ? path.join(homeDir, 'AppData', 'Roaming')
        : process.platform === 'darwin'
          ? path.join(homeDir, 'Library', 'Application Support')
          : path.join(homeDir, '.config');
      const cursorUserDir = path.join(configDir, 'Cursor', 'User');
      await fs.mkdir(cursorUserDir, { recursive: true });

      const selected = await getDefaultHooksPath();
      expect(selected).toBe(path.join(cursorUserDir, 'hooks.json'));
    });
  });

  it('uses legacy ~/.cursor when no cursor dirs exist', async () => {
    await withTempHome(async (homeDir) => {
      const selected = await getDefaultHooksPath();
      expect(selected).toBe(path.join(homeDir, '.cursor', 'hooks.json'));
    });
  });
});
