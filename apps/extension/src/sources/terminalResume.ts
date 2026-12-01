import { execFile } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { toWslPath } from './localStore';
import { CHAT_UUID, type OriginalChat } from '../state/types';
import type { OpenOriginalResult } from './registry';

const exec = promisify(execFile);

type TerminalSource = {
  name: string;
  executable: string;
  homeVariable: string;
  homeDirectory: string;
  args: (id: string) => string[];
  binaryDirectories: (
    home: string,
    store: string,
    join: typeof path.join,
    native: boolean,
  ) => string[];
  version?: RegExp;
};

type Launch = {
  executable: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
};

async function executableFile(file: string): Promise<boolean> {
  try {
    await fs.access(file, constants.X_OK);
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

async function matchesVersion(launch: Launch, version?: RegExp): Promise<boolean> {
  if (!version) {
    return true;
  }
  try {
    const { stdout } = await exec(launch.executable, [...launch.args, '--version'], {
      timeout: 2000,
      maxBuffer: 4096,
      windowsHide: true,
    });
    return version.test(stdout.trim());
  } catch {
    return false;
  }
}

async function nativeLaunch(
  chat: OriginalChat,
  source: TerminalSource,
): Promise<Launch | undefined> {
  const store = chat.metadata?.store;
  if (!store || !path.isAbsolute(store) || !chat.root || !path.isAbsolute(chat.root)) {
    return undefined;
  }
  if (!(await fs.stat(chat.root)).isDirectory()) {
    return undefined;
  }
  const name = process.platform === 'win32' ? `${source.executable}.exe` : source.executable;
  const directories = [
    ...source.binaryDirectories(os.homedir(), store, path.join, true),
    ...(process.env.PATH ?? '').split(path.delimiter),
  ];
  for (const directory of new Set(directories.filter((item) => path.isAbsolute(item)))) {
    const executable = path.join(directory, name);
    if (
      (await executableFile(executable)) &&
      (await matchesVersion({ executable, args: [] }, source.version))
    ) {
      return {
        executable,
        args: source.args(chat.id),
        cwd: chat.root,
        env: { [source.homeVariable]: store },
      };
    }
  }
  return undefined;
}

async function wslLaunch(chat: OriginalChat, source: TerminalSource): Promise<Launch | undefined> {
  const { store, wslDistro, wslHome } = chat.metadata ?? {};
  if (
    process.platform !== 'win32' ||
    !wslDistro ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(wslDistro) ||
    !wslHome ||
    !/^(\/home\/[^/\\]+|\/root)$/.test(wslHome)
  ) {
    return undefined;
  }
  const linuxStore = path.posix.join(wslHome, source.homeDirectory);
  if (store !== toWslPath(wslDistro, linuxStore)) {
    return undefined;
  }
  const prefix = toWslPath(wslDistro, '/').replace(/\\$/, '') + '\\';
  const windowsRoot = path.win32.normalize(chat.root ?? '');
  if (!windowsRoot.toLowerCase().startsWith(prefix.toLowerCase())) {
    return undefined;
  }
  if (!(await fs.stat(windowsRoot)).isDirectory()) {
    return undefined;
  }
  const cwd = '/' + windowsRoot.slice(prefix.length).replace(/\\/g, '/');
  const wsl = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe');
  const session = ['--distribution', wslDistro, '--cd', cwd, '--exec'];
  const directories = [
    ...source.binaryDirectories(wslHome, linuxStore, path.posix.join, false),
    '/usr/local/bin',
    '/usr/bin',
  ];
  for (const directory of new Set(directories)) {
    const binary = path.posix.join(directory, source.executable);
    try {
      // Linux package managers can install the CLI as a symlink that Windows cannot stat.
      await exec(wsl, [...session, '/usr/bin/test', '-x', binary], {
        timeout: 2000,
        windowsHide: true,
      });
    } catch {
      continue;
    }
    const launch = {
      executable: wsl,
      args: [...session, 'env', `${source.homeVariable}=${linuxStore}`, binary],
    };
    if (await matchesVersion(launch, source.version)) {
      return { ...launch, args: [...launch.args, ...source.args(chat.id)] };
    }
  }
  return undefined;
}

export async function openInTerminal(
  chat: OriginalChat,
  source: TerminalSource,
): Promise<OpenOriginalResult> {
  if (!CHAT_UUID.test(chat.id)) {
    return 'unavailable';
  }
  const launch = chat.metadata?.wslDistro
    ? await wslLaunch(chat, source)
    : await nativeLaunch(chat, source);
  if (!launch) {
    return 'unavailable';
  }
  const terminal = vscode.window.createTerminal({
    name: source.name,
    shellPath: launch.executable,
    shellArgs: launch.args,
    cwd: launch.cwd,
    env: launch.env,
  });
  terminal.show();
  return 'opened';
}
