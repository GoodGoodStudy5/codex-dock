import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

// Homebrew 安装的可执行文件名带有架构后缀. codex-code-mode-host 等辅助程序不得匹配.
const codexExecutable = /\/codex(-(aarch64|x86_64)-[\w-]+)?$/;

export interface WriterOwner {
  /** 占用会话的进程编号. */
  readonly pid: number;
  /** 该进程占用的全部会话编号. */
  readonly ids: readonly string[];
  /** 进程的可执行文件路径. */
  readonly executable: string;
  /** 父进程, 用户, 启动时间和参数: 用于识别进程编号被复用. */
  readonly identity: string;
}

const run = (command: string, args: string[]) =>
  promisify(execFile)(command, args, { timeout: 3000, encoding: 'utf8' });

async function findOwner(directory: string, target: string) {
  if (!/^[a-f0-9-]{36}$/i.test(target) || !existsSync(join(directory, target + '.lock'))) { return; }
  let output: string;
  try {
    output = (await run('lsof', ['-w', '-nP', '-FpRn', '+d', directory])).stdout;
  } catch (error) {
    const result = error as { code?: number | string; stdout?: string; stderr?: string };
    if (result.code === 'ENOENT') {
      console.warn('Codex Dock: lsof is unavailable. Skipping the conversation lock check.');
      return;
    }
    // macOS 的 lsof 在部分文件未打开时仍返回 1, 已打开文件的记录仍然有效.
    if (result.code !== 1 || result.stderr !== '' || result.stdout == null) { throw error; }
    output = result.stdout;
  }
  const owners = output.split(/^p/m).map(block => {
    const [pid, ...fields] = block.trim().split('\n');
    const parent = fields.find(field => field.startsWith('R'))?.slice(1);
    const ids = fields.filter(field => field.startsWith('n' + directory + '/') && field.endsWith('.lock'))
      .map(field => field.slice(directory.length + 2, -5)).filter(id => /^[a-f0-9-]{36}$/i.test(id)).sort();
    return { pid: Number(pid), parent: Number(parent), ids };
  }).filter(owner => owner.ids.includes(target));
  if (!owners.length) { return; }
  const { pid, parent, ids } = owners[0];
  if (owners.length !== 1 || !Number.isSafeInteger(pid) || pid <= 1) { throw new Error('Ambiguous writer'); }
  // 当前窗口的进程在标签页关闭后自行释放会话.
  return parent === process.pid ? undefined : { pid, ids };
}

async function inspect(directory: string, target: string): Promise<WriterOwner | undefined> {
  const owner = await findOwner(directory, target);
  if (!owner) { return; }
  const { pid, ids } = owner;
  const [status, text] = await Promise.all([
    run('ps', ['-ww', '-p', String(pid), '-o', 'ppid=,uid=,lstart=,args=']),
    run('lsof', ['-w', '-nP', '-a', '-p', String(pid), '-d', 'txt', '-Fn'])
  ]);
  const identity = status.stdout.trim();
  const executable = text.stdout.split('\n').find(line => line.startsWith('n') && codexExecutable.test(line))?.slice(1);
  if (!executable || Number(identity.split(/\s+/)[1]) !== process.getuid?.()) { throw new Error('Unverified writer'); }
  return { pid, ids, executable, identity };
}

export async function releaseWriterLock(home: string, target: string,
  confirm: (owner: WriterOwner) => Promise<boolean>): Promise<boolean> {
  const directory = join(home, 'thread-writer-locks');
  const read = () => inspect(directory, target);
  const owner = await read();
  if (!owner) { return true; }
  if (!await confirm(owner)) { return false; }
  // 确认期间进程可能重启, 也可能有其他会话开始写入.
  if (JSON.stringify(await read()) !== JSON.stringify(owner)) { throw new Error('Writer changed'); }
  process.kill(owner.pid, 'SIGTERM');
  for (let attempt = 0; attempt < 20; attempt++) {
    await delay(250);
    // 进程可能在查询期间退出, 只检查占用关系, 不重复核实身份.
    if (!await findOwner(directory, target)) { return true; }
  }
  throw new Error('Writer still active');
}
