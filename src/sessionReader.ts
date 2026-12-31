import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { constants, createReadStream } from 'node:fs';
import { access, readFile, readdir, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { createZstdDecompress } from 'node:zlib';
import { CodexSession } from './types';
import { readTurnStatus, TurnProgress } from './turnStatus';

const run = promisify(execFile);
const idPattern = /(?:^|-)([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.jsonl(?:\.zst)?$/i;
const metadataLimit = 1024 * 1024;

async function findSqlite(): Promise<string | undefined> {
  const windows = process.platform === 'win32';
  const dirs = [...new Set([...(windows ? [] : ['/usr/bin']), ...(process.env.PATH ?? '').split(delimiter)])];
  for (const dir of dirs.filter(isAbsolute)) {
    const file = join(dir, windows ? 'sqlite3.exe' : 'sqlite3');
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) { return file; }
    } catch { /* Continue through absolute PATH entries on this host. */ }
  }
  return undefined;
}

function fileStamp(s: import('node:fs').Stats): string {
  return [s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');
}

async function stamp(file: string): Promise<string> {
  try {
    return fileStamp(await stat(file));
  } catch { return ''; }
}

// Bound both the metadata allocation and concurrent file descriptors. Never
// retain the conversation body, even when the record is missing a newline.
export async function firstRecord(file: string): Promise<string | undefined> {
  const compressed = file.endsWith('.zst');
  if (compressed && typeof createZstdDecompress !== 'function') { return undefined; }
  const source = createReadStream(file, { highWaterMark: 8192 });
  const input = compressed ? source.pipe(createZstdDecompress()) : source;
  if (compressed) { source.on('error', error => input.destroy(error)); }
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of input) {
      const end = chunk.indexOf(10);
      const part = end < 0 ? chunk : chunk.subarray(0, end);
      size += part.length;
      if (size > metadataLimit) { return undefined; }
      parts.push(part);
      if (end >= 0) { break; }
    }
    return Buffer.concat(parts).toString('utf8');
  } finally {
    input.destroy();
    source.destroy();
    if (!source.closed) { await new Promise<void>(resolve => source.once('close', resolve)); }
  }
}

interface Metadata {
  sessionId: string;
  workspacePaths: readonly string[];
  internal: boolean;
  source?: 'user' | 'automation';
}

interface TurnSnapshot {
  readonly file: string;
  readonly stamp: string;
  readonly inode: number;
  readonly progress: TurnProgress;
}

interface ArchiveSnapshot {
  /** 列表读取时的会话属性. */
  readonly row: CodexSession;
  /** 轮次记录的文件版本. */
  readonly turn: TurnSnapshot;
}

async function readIndex(file: string): Promise<Map<string, IndexedSession>> {
  const latest = new Map<string, IndexedSession>();
  const contents = await readFile(file, 'utf8');
  for (const line of contents.split(/\r?\n/)) {
    const item = parseIndexLine(line);
    if (item && item.updatedAt >= (latest.get(item.sessionId)?.updatedAt ?? -Infinity)) {
      latest.set(item.sessionId, item);
    }
  }
  return latest;
}

export class SessionReader {
  private sqlite?: Promise<string | undefined>;
  private readonly pending = new Map<string, Promise<readonly CodexSession[]>>();
  private cache?: {
    home: string;
    stamp: string;
    rows: readonly CodexSession[];
    until: number;
    snapshots: Map<string, ArchiveSnapshot>;
    database?: string;
    indexStamp: string;
    index: Map<string, IndexedSession>;
  };
  private readonly turns = new Map<string, TurnSnapshot>();
  private readonly metadata = new Map<string, { stamp: string; value: Metadata }>();

  public async isUnchanged(row: CodexSession, home: string): Promise<boolean> {
    const cache = this.cache;
    const snapshot = cache?.snapshots.get(row.sessionId);
    if (!cache || cache.home !== home || !snapshot || snapshot.row.updatedAt !== row.updatedAt
      || snapshot.row.turnStatus !== row.turnStatus || snapshot.row.archived !== row.archived
      || JSON.stringify(snapshot.row.workspacePaths) !== JSON.stringify(row.workspacePaths)) { return false; }

    if (cache.database) {
      const exe = await this.sqlite;
      if (!exe) { return false; }
      const current = await this.database(exe, [cache.database], cache.index, row.sessionId);
      const fresh = current?.rows[0];
      if (!fresh || fresh.archived || fresh.updatedAt !== row.updatedAt
        || fresh.workspacePaths?.[0] !== row.workspacePaths?.[0]) { return false; }
    } else {
      const file = join(home, 'session_index.jsonl');
      const key = await stamp(file);
      if (!key) { return false; }
      if (key !== cache.indexStamp) {
        cache.index = await readIndex(file);
        cache.indexStamp = key;
      }
      if (cache.index.get(row.sessionId)?.updatedAt !== row.updatedAt) { return false; }
    }
    return await stamp(snapshot.turn.file) === snapshot.turn.stamp && this.cache === cache;
  }

  public list(home: string, force = false): Promise<readonly CodexSession[]> {
    const running = this.pending.get(home);
    if (running) {
      if (!force) { return running; }
      const retry = () => this.pending.get(home) ?? this.list(home, true);
      return running.then(retry, retry);
    }
    const task = this.read(home, force).finally(() => this.pending.delete(home));
    this.pending.set(home, task);
    return task;
  }

  private async read(home: string, force: boolean): Promise<readonly CodexSession[]> {
    const paths = [join(home, 'state_5.sqlite'), join(home, 'sqlite', 'state_5.sqlite')];
    const index = join(home, 'session_index.jsonl');
    const stamps = await Promise.all([...paths, ...paths.map(p => p + '-wal'), index,
      join(home, 'sessions'), join(home, 'archived_sessions')].map(stamp));
    const key = stamps.join('|');
    if (!force && this.cache?.home === home && this.cache.stamp === key && this.cache.until > Date.now()) {
      return this.cache.rows;
    }
    let latest = new Map<string, IndexedSession>();
    let failure: unknown;
    try {
      latest = await readIndex(index);
    } catch (error) { failure = error; }
    const exe = await (this.sqlite ??= findSqlite());
    const database = exe ? await this.database(exe, paths.filter((_, i) => stamps[i]), latest) : undefined;
    const db = database?.rows;
    const files = await this.rollouts(home, latest, db);
    const rows = db || await this.fallback(files, latest);
    if (!db && !rows.length && failure) {
      throw new Error(vscode.l10n.t('Unable to read Codex session index at {0}: {1}', index, String(failure)));
    }
    for (const id of this.turns.keys()) {
      if (!files.has(id)) { this.turns.delete(id); }
    }
    const snapshots = new Map<string, ArchiveSnapshot>();
    const queue = rows.entries();
    const worker = async (): Promise<void> => {
      for (const [index, row] of queue) {
        const file = files.get(row.sessionId)?.file;
        if (!file || file.endsWith('.zst') || row.archived) { continue; }
        try {
          const info = await stat(file);
          const stamp = fileStamp(info);
          const prior = this.turns.get(row.sessionId);
          const progress = prior?.file === file && prior.inode === info.ino && prior.progress.offset > 0
            && info.size > prior.progress.offset ? prior.progress : undefined;
          const snapshot = prior?.file === file && prior.stamp === stamp
            ? prior : { file, stamp, inode: info.ino, progress: await readTurnStatus(file, info.size, progress) };
          this.turns.set(row.sessionId, snapshot);
          rows[index] = { ...row, turnStatus: snapshot.progress.pending.size ? 'waiting' : snapshot.progress.status };
          snapshots.set(row.sessionId, { row: rows[index], turn: snapshot });
        } catch (error) {
          console.warn('Codex Dock: Failed to read turn status.', error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, rows.length) }, worker));
    this.cache = {
      home, stamp: key, rows, until: Date.now() + 10000, snapshots, database: database?.file,
      indexStamp: stamps[paths.length * 2], index: latest
    };
    return rows;
  }

  private async database(exe: string, paths: string[], titles: Map<string, IndexedSession>, id?: string) {
    const query = [
      'SELECT hex(id), hex(title), hex(name), hex(cwd), hex(thread_source),',
      'CASE WHEN archived THEN 1 ELSE 0 END, COALESCE(recency_at_ms, 0)',
      'FROM threads',
      "WHERE (COALESCE(thread_source, 'user') = 'user' OR (thread_source = 'automation' AND archived = 1))",
      id ? `AND id = CAST(X'${Buffer.from(id).toString('hex')}' AS TEXT)` : '',
      'ORDER BY recency_at_ms DESC, id DESC;'
    ].join(' ');
    for (const file of paths) {
      try {
        const { stdout } = await run(exe, ['-readonly', '-separator', '\t', file, query],
          { timeout: 8000, maxBuffer: 32 * 1024 * 1024 });
        const rows = stdout.split(/\r?\n/).flatMap((line): CodexSession[] => {
          const [id, title, name, cwd, source, archived, time] = line.split('\t');
          const sessionId = decodeSqliteHex(id);
          if (!sessionId) { return []; }
          const displayTitle = decodeSqliteHex(name)?.trim() || titles.get(sessionId)?.title?.trim() || decodeSqliteHex(title)?.trim();
          if (!displayTitle) { return []; }
          const folder = decodeSqliteHex(cwd);
          return [{
            sessionId, title: displayTitle,
            workspacePaths: folder ? [folder] : [], archived: archived === '1',
            updatedAt: parseEpochMilliseconds(Number(time)),
            source: decodeSqliteHex(source) === 'automation' ? 'automation' : 'user'
          }];
        });
        return { file, rows };
      } catch {
        console.warn('Codex Dock: Unable to read the session database.');
      }
    }
    return undefined;
  }

  private async rollouts(home: string, latest: Map<string, IndexedSession>, db?: CodexSession[]) {
    const ids = db ? new Set(db.map(row => row.sessionId)) : latest;
    const files = new Map<string, { file: string; archived: boolean }>();
    for (const archived of db ? [false] : [false, true]) {
      const root = join(home, archived ? 'archived_sessions' : 'sessions');
      const entries = await readdir(root, { recursive: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') {
          console.warn('Codex Dock: Failed to scan session directory.', error.code);
        }
        return [];
      });
      for (const entry of entries) {
        const id = entry.match(idPattern)?.[1];
        if (id && (archived || ids.has(id))) { files.set(id, { file: join(root, entry), archived }); }
      }
    }
    return files;
  }

  private async fallback(files: Map<string, { file: string; archived: boolean }>, latest: Map<string, IndexedSession>): Promise<CodexSession[]> {
    const live = new Set([...files.values()].map(entry => entry.file));
    for (const file of this.metadata.keys()) {
      if (!live.has(file)) { this.metadata.delete(file); }
    }
    const records = new Map<string, Metadata>();
    const queue = files.entries();
    const worker = async (): Promise<void> => {
      for (const [id, { file }] of queue) {
        try {
          const key = await stamp(file);
          if (!key) { continue; }
          const cached = this.metadata.get(file);
          const value = cached?.stamp === key ? cached.value : parseSessionMetadata(await firstRecord(file) ?? '');
          if (value?.sessionId === id) {
            this.metadata.set(file, { stamp: key, value });
            records.set(id, value);
          }
        } catch { /* A missing or corrupt rollout must not drop other workspaces. */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, files.size) }, worker));
    const rows: CodexSession[] = [];
    for (const sessionId of new Set([...latest.keys(), ...files.keys()])) {
      const item = latest.get(sessionId);
      const meta = records.get(sessionId);
      if (meta?.internal || (meta?.source === 'automation' && !item?.title?.trim()) || (item && isGuardianReview(item.title))) { continue; }
      rows.push({ sessionId, title: item?.title || vscode.l10n.t('Archived session'),
        updatedAt: item?.updatedAt, source: meta?.source, archived: files.get(sessionId)?.archived ?? false,
        workspacePaths: meta?.workspacePaths });
    }
    return rows.sort((a,b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }
}

interface IndexedSession extends CodexSession {
  readonly updatedAt: number;
}

function parseIndexLine(line: string): IndexedSession | undefined {
  try {
    const row: unknown = JSON.parse(line);
    if (!isRecord(row) || typeof row.id !== 'string' || typeof row.thread_name !== 'string') {
      return undefined;
    }
    const updatedAt = Date.parse(typeof row.updated_at === 'string' ? row.updated_at : '');
    if (!Number.isFinite(updatedAt)) {
      return undefined;
    }
    return { sessionId: row.id, title: row.thread_name, updatedAt };
  } catch {
    // The last JSONL line can be incomplete while Codex is writing it.
    return undefined;
  }
}

function parseEpochMilliseconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function decodeSqliteHex(value: string | undefined): string | undefined {
  if (!value || value.length % 2 !== 0 || !/^[\da-f]+$/i.test(value)) {
    return undefined;
  }
  return Buffer.from(value, 'hex').toString('utf8');
}

function isGuardianReview(title: string): boolean {
  return title.trim().toLocaleLowerCase() === 'guardian review';
}

function parseSessionMetadata(contents: string): Metadata | undefined {
  const firstLine = contents.split(/\r?\n/, 1)[0];
  try {
    const record: unknown = JSON.parse(firstLine);
    if (!isRecord(record) || record.type !== 'session_meta' || !isRecord(record.payload)) {
      return undefined;
    }
    const payload = record.payload;
    const sessionId = typeof payload.id === 'string' ? payload.id : undefined;
    if (!sessionId) {
      return undefined;
    }
    const roots = [
      typeof payload.cwd === 'string' ? payload.cwd : undefined,
      ...(Array.isArray(payload.runtime_workspace_roots)
        ? payload.runtime_workspace_roots.filter((root): root is string => typeof root === 'string')
        : [])
    ].filter((path): path is string => Boolean(path));
    const internal = ['guardian_review', 'subagent'].includes(String(payload.thread_source)) ||
      (isRecord(payload.source) && 'subagent' in payload.source);
    const source = payload.thread_source === 'automation' ? 'automation' : payload.thread_source === 'user' ? 'user' : undefined;
    return { sessionId, internal, source, workspacePaths: [...new Set(roots)] };
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
