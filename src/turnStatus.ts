import { open } from 'node:fs/promises';
import { TurnStatus } from './types';

export interface TurnProgress {
  /** Byte offset after the last processed event. */
  readonly offset: number;
  /** Last lifecycle state, independent of pending requests. */
  readonly status: TurnStatus;
  /** Identifier used to reject events from earlier turns. */
  readonly turnId?: string;
  /** Requests awaiting a matching response. */
  readonly pending: ReadonlySet<string>;
}

type Event = { type?: string; payload?: { type?: string; turn_id?: string; call_id?: string; name?: string } };

export async function readTurnStatus(file: string, size: number, prior?: TurnProgress): Promise<TurnProgress> {
  const events: Event[] = [];
  const handle = await open(file, 'r');
  const start = prior?.offset ?? 0;
  const buffer = Buffer.alloc(Math.min(size - start, 64 * 1024));
  const unknown: TurnProgress = { offset: 0, status: 'unknown', pending: new Set() };
  try {
    // On first read, the current turn may span many blocks of tool output.
    const fragments: Buffer[] = [];
    let end = size;
    scan: while (end > start) {
      const length = Math.min(buffer.length, end - start);
      end -= length;
      const { bytesRead } = await handle.read(buffer, 0, length, end);
      if (bytesRead !== length) { return unknown; }
      const chunk = buffer.subarray(0, length);
      const newline = chunk.indexOf(10);
      if (end > start && newline < 0) {
        fragments.push(Buffer.from(chunk));
        continue;
      }
      const split = end === start ? 0 : newline + 1;
      const lines = Buffer.concat([chunk.subarray(split), ...fragments.reverse()]).toString('utf8').split('\n');
      fragments.length = 0;
      if (split) { fragments.push(Buffer.from(chunk.subarray(0, split))); }
      for (const line of lines.reverse()) {
        if (!line.trim()) { continue; }
        let item: Event;
        try {
          item = JSON.parse(line);
        } catch {
          console.warn('Codex Dock: Invalid turn record.');
          return prior?.status === 'running' ? prior : unknown;
        }
        const kind = item?.payload?.type;
        const lifecycle = item?.type === 'event_msg' && (kind === 'task_started' || kind === 'turn_started'
          || kind === 'task_complete' || kind === 'turn_complete' || kind === 'turn_aborted' || kind === 'error');
        if (item?.payload?.call_id || lifecycle || kind === 'agent_message') {
          const { type, call_id, turn_id, name } = item.payload!;
          events.push({ type: item.type, payload: { type, call_id, turn_id, name } });
          // 迟到的结束事件可能属于前一轮, 只有开始事件能确定本轮的起点.
          if (item.type === 'event_msg' && (type === 'task_started' || type === 'turn_started')) { break scan; }
        }
      }
    }
  } finally {
    await handle.close();
  }
  let status: TurnStatus = prior?.status ?? 'unknown';
  let turnId = prior?.turnId;
  const pending = new Set(prior?.pending);
  for (const item of events.reverse()) {
    const event = item?.payload;
    const inputCall = item?.type === 'response_item' && event?.type === 'function_call' && event.name === 'request_user_input';
    const approval = item?.type === 'event_msg' && (event?.type === 'exec_approval_request'
      || event?.type === 'apply_patch_approval_request' || event?.type === 'request_user_input');
    if ((inputCall || approval) && event?.call_id) {
      if (status !== 'running') {
        turnId = event.turn_id;
        status = 'unknown';
      }
      if (!turnId || !event.turn_id || event.turn_id === turnId) { pending.add(event.call_id); }
      continue;
    }
    if (item?.type === 'event_msg' && event) {
      if (event.type === 'task_started' || event.type === 'turn_started') {
        turnId = event.turn_id;
        pending.clear();
        status = 'running';
        continue;
      }
      if (turnId && event.turn_id && turnId !== event.turn_id) { continue; }
      if (event.type === 'agent_message' && status !== 'running') { status = 'unknown'; }
      if (event.call_id) {
        if (event.type === 'exec_command_begin' || event.type === 'patch_apply_begin') { pending.delete(event.call_id); }
      }
      if (!turnId && pending.size) { continue; }
      if (event.type === 'turn_aborted' || event.type === 'error') { status = 'error'; }
      if (event.type === 'task_complete' || event.type === 'turn_complete') { status = 'ended'; }
      if (status === 'ended' || status === 'error') { pending.clear(); }
    }
    if (item?.type === 'response_item' && typeof event?.call_id === 'string') {
      if (event.type === 'function_call_output') { pending.delete(event.call_id); }
    }
  }
  return { offset: size, status, turnId, pending };
}
