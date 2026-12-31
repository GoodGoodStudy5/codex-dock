import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import * as readline from 'node:readline';

interface PendingRequest {
  /** 请求成功时接收的响应结果. */
  readonly resolve: (value: unknown) => void;
  /** 请求失败时接收的脱敏错误. */
  readonly reject: (error: Error) => void;
  /** 对应请求的超时计时器. */
  readonly timeout: ReturnType<typeof setTimeout>;
}

type AppServerRequest = (method: string, params: Record<string, unknown>) => Promise<unknown>;

function unavailable(): Error {
  return new Error(vscode.l10n.t('Codex app server is unavailable.'));
}

async function getCodexExecutable(): Promise<string> {
  const extension = vscode.extensions.getExtension('openai.chatgpt');
  const candidates: string[] = [];
  if (extension) {
    try {
      await extension.activate();
    } catch {
      throw unavailable();
    }
    const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
    const architecture = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    candidates.push(join(extension.extensionPath, 'bin', `${platform}-${architecture}`, process.platform === 'win32' ? 'codex.exe' : 'codex'));
  }

  // macOS 工作区主机还可使用桌面应用附带的可执行文件.
  if (process.platform === 'darwin') {
    candidates.push('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex');
  }
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(vscode.l10n.t('Codex app server is unavailable.'));
      }
    }
  }
  throw new Error(vscode.l10n.t('Unable to find Codex on the workspace host. Install OpenAI Codex there.'));
}

function startServer(executable: string, home: string) {
  try {
    return spawn(executable, ['app-server'], {
      env: { ...process.env, CODEX_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
  } catch {
    throw unavailable();
  }
}

async function terminate(child: ReturnType<typeof startServer>, termination: Promise<void>): Promise<void> {
  const signal = (name: NodeJS.Signals) => {
    try {
      child.kill(name);
    } catch {
      console.warn('Codex Dock: Unable to signal the app server.');
    }
  };
  signal('SIGTERM');
  const force = setTimeout(() => signal('SIGKILL'), 1000);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => {
    deadline = setTimeout(() => {
      // 无法确认退出时只记录诊断, 已完成的写操作仍以正式响应为准.
      console.warn('Codex Dock: App server termination was not confirmed.');
      child.unref();
      resolve();
    }, 2000);
  });
  await Promise.race([termination, timeout]);
  clearTimeout(force);
  clearTimeout(deadline);
}

export async function withCodexAppServer<T>(home: string, action: (request: AppServerRequest) => Promise<T>): Promise<T> {
  const child = startServer(await getCodexExecutable(), home);
  const pending = new Map<number, PendingRequest>();
  const output = readline.createInterface({ input: child.stdout });
  let nextId = 1;
  let failure: Error | undefined;
  let exited = false;

  const stop = (error: Error) => {
    failure ??= error;
    for (const entry of pending.values()) {
      clearTimeout(entry.timeout);
      entry.reject(failure);
    }
    pending.clear();
  };

  // exit 发生时标准输出可能还有未读取的响应, 等逐行读取结束后再拒绝未完成的请求.
  const termination = new Promise<void>(resolve => {
    child.once('exit', () => { exited = true; resolve(); });
    child.once('close', () => { exited = true; resolve(); });
  });
  const fail = () => stop(unavailable());
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stderr.on('error', fail);
  child.stderr.resume();
  output.on('error', fail);
  output.once('close', () => stop(new Error(vscode.l10n.t('Codex app server exited unexpectedly.'))));

  const send = (message: unknown) => {
    if (failure || exited) { stop(failure ?? unavailable()); return; }
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      fail();
    }
  };
  const request: AppServerRequest = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timeout = setTimeout(() => stop(new Error(vscode.l10n.t('Codex request timed out: {0}', method))), 20_000);
    pending.set(id, { resolve, reject, timeout });
    send({ id, method, params });
  });

  output.on('line', line => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      stop(new Error(vscode.l10n.t('Codex request failed.')));
      return;
    }
    if (typeof message?.id !== 'number') { return; }
    if (typeof message.method === 'string') {
      send({ id: message.id, error: { code: -32601, message: 'Unsupported client request' } });
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) { return; }
    pending.delete(message.id);
    clearTimeout(entry.timeout);
    // 服务错误可能含有会话正文、账户信息或主机路径.
    if (message.error != null || !('result' in message)) {
      entry.reject(new Error(vscode.l10n.t('Codex request failed.')));
    } else {
      entry.resolve(message.result);
    }
  });

  try {
    const ownExtension = vscode.extensions.getExtension('goodgoodstudy5.codex-dock');
    await request('initialize', {
      clientInfo: { name: 'codex-dock', version: ownExtension?.packageJSON?.version ?? 'unknown' }
    });
    send({ method: 'initialized', params: {} });
    if (failure) { throw failure; }
    return await action(request);
  } finally {
    stop(new Error(vscode.l10n.t('Codex app server closed.')));
    output.close();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    if (!exited && child.pid) { await terminate(child, termination); }
  }
}
