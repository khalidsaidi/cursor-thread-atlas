import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installHooks } from './installer';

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
