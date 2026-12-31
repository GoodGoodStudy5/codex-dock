const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { randomUUID } = require('node:crypto');
const Module = require('node:module');
const load = Module._load;
const vscode = {
  EventEmitter: class { event() {} fire() {} },
  l10n: { t: value => value },
  env: { language: 'en' },
  workspace: {}
};
Module._load = function (id, ...args) {
  return id === 'vscode' ? vscode : load.call(this, id, ...args);
};
const { SessionReader } = require('../.output/dist/sessionReader');
const { SessionControlsWebviewProvider } = require('../.output/dist/sessionControlsWebviewProvider');
const { WorkspaceBindingStore } = require('../.output/dist/workspaceBindingStore');
Module._load = load;

test('session list reports the latest turn without confusing stale events and concurrent requests', async t => {
  const home = fs.mkdtempSync(join(tmpdir(), 'turn-status-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(join(home, 'sessions'));
  const id = randomUUID();
  const path = join(home, 'sessions', 'rollout-' + id + '.jsonl');
  fs.writeFileSync(join(home, 'session_index.jsonl'),
    JSON.stringify({ id, thread_name: 'Synthetic', updated_at: new Date().toISOString() }));
  const reader = new SessionReader();
  const check = async (expected, payload, type = 'event_msg') => {
    fs.appendFileSync(path, JSON.stringify({ type, payload }) + '\n');
    assert.equal((await reader.list(home, true))[0].turnStatus, expected);
  };
  await check('unknown', { id, cwd: '/demo' }, 'session_meta');
  await check('ended', { type: 'task_complete', turn_id: 'first' });
  await check('running', { type: 'task_started', turn_id: 'second' });
  await check('running', { type: 'task_complete', turn_id: 'first' });
  await check('running', { type: 'agent_message', message: 'Continue?' });
  for (const call_id of ['a', 'b']) {
    await check('waiting', { type: 'function_call', name: 'request_user_input', call_id }, 'response_item');
  }
  await check('waiting', { type: 'function_call_output', call_id: 'a' }, 'response_item');
  await check('running', { type: 'function_call_output', call_id: 'b' }, 'response_item');
  await check('error', { type: 'turn_aborted', turn_id: 'second' });
  await check('running', { type: 'task_started', turn_id: 'third' });
  await check('error', { type: 'error', turn_id: 'third' });
  await check('running', { type: 'task_started', turn_id: 'fourth' });
  await check('waiting', { type: 'exec_approval_request', turn_id: 'fourth', call_id: 'c' });
  await check('running', { type: 'exec_command_begin', turn_id: 'fourth', call_id: 'c' });
  await check('ended', { type: 'task_complete', turn_id: 'fourth' });
  await check('ended', { type: 'turn_aborted', turn_id: 'first' });
  const [snapshot] = await reader.list(home);
  assert.equal(await reader.isUnchanged(snapshot, home), true);
  assert.equal(await reader.isUnchanged({ ...snapshot }, home), true);
  assert.equal(await reader.isUnchanged({ ...snapshot, updatedAt: 1 }, home), false);
  await check('unknown', { type: 'agent_message', message: 'x'.repeat(70000) });
  await check('waiting', { type: 'exec_approval_request', turn_id: 'fifth', call_id: 'd' });
  await check('waiting', { type: 'task_complete', turn_id: 'fourth' });
  await check('unknown', { type: 'exec_command_begin', turn_id: 'fifth', call_id: 'd' });
  await check('ended', { type: 'task_complete', turn_id: 'fifth' });
  await check('waiting', { type: 'function_call', name: 'request_user_input', call_id: 'e' }, 'response_item');
  await check('unknown', { type: 'function_call_output', call_id: 'e' }, 'response_item');
  const diagnostics = [];
  t.mock.method(console, 'warn', (...args) => diagnostics.push(args.join(' ')));
  fs.appendFileSync(path, '{"type":"event_msg","private-text"');
  assert.equal(await reader.isUnchanged(snapshot, home), false);
  assert.equal((await reader.list(home, true))[0].turnStatus, 'unknown');
  assert.equal(diagnostics.length, 1);
  assert.doesNotMatch(diagnostics[0], /private-text/);
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (dir, options) => {
    if (dir === join(home, 'sessions')) { throw Object.assign(Error('restricted'), {code:'EACCES'}); }
    return readdir(dir, options);
  });
  await reader.list(home, true);
  assert.equal(diagnostics.length, 2);
  assert.match(diagnostics[1], /EACCES/);
});

test('long parallel turns keep independent state across refreshes and a cold start', async t => {
  const home = fs.mkdtempSync(join(tmpdir(), 'parallel-turns-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(join(home, 'sessions'));
  const ids = [randomUUID(), randomUUID()];
  const append = (id, payload) => fs.appendFileSync(join(home, 'sessions', 'rollout-' + id + '.jsonl'),
    JSON.stringify({ type: 'event_msg', payload }) + '\n');
  for (const id of ids) {
    fs.appendFileSync(join(home, 'session_index.jsonl'), JSON.stringify({
      id, thread_name: id, updated_at: new Date().toISOString()
    }) + '\n');
    append(id, { type: 'task_started', turn_id: id });
  }
  const reader = new SessionReader();
  const states = async client => {
    const rows = await client.list(home, true);
    return ids.map(id => rows.find(row => row.sessionId === id).turnStatus);
  };
  assert.deepEqual(await states(reader), ['running', 'running']);
  for (const id of ids) { append(id, { type: 'agent_message', message: '长'.repeat(55000) }); }
  assert.deepEqual(await states(reader), ['running', 'running']);
  assert.deepEqual(await states(new SessionReader()), ['running', 'running']);
  append(ids[0], { type: 'exec_approval_request', call_id: 'one' });
  for (const type of ['task_complete', 'turn_aborted', 'error']) {
    for (const id of ids) { append(id, { type, turn_id: 'older' }); }
    assert.deepEqual(await states(reader), ['waiting', 'running']);
    assert.deepEqual(await states(new SessionReader()), ['waiting', 'running']);
  }
  append(ids[1], { type: 'task_complete', turn_id: ids[1] });
  assert.deepEqual(await states(reader), ['waiting', 'ended']);
  append(ids[0], { type: 'exec_command_begin', call_id: 'one' });
  assert.deepEqual(await states(reader), ['running', 'ended']);
  const file = join(home, 'sessions', 'rollout-' + ids[0] + '.jsonl');
  const end = JSON.stringify({type:'event_msg', payload:{type:'turn_aborted', turn_id:ids[0]}});
  t.mock.method(console, 'warn', () => {});
  fs.appendFileSync(file, end.slice(0, 17));
  assert.deepEqual(await states(reader), ['running', 'ended']);
  fs.appendFileSync(file, end.slice(17) + '\n');
  assert.deepEqual(await states(reader), ['error', 'ended']);
  fs.writeFileSync(file, JSON.stringify({type:'event_msg', payload:{type:'task_started', turn_id:'replacement'}}) + '\n');
  assert.deepEqual(await states(reader), ['running', 'ended']);
});

test('turn labels and filtering are independent of the current tab', () => {
  const state = { get: (_, fallback) => fallback, update: async () => {} };
  const provider = new SessionControlsWebviewProvider(true, new WorkspaceBindingStore(state), state);
  const messages = [];
  let receive;
  const webview = { onDidReceiveMessage: fn => { receive = fn; }, postMessage: msg => messages.push(msg) };
  provider.resolveWebviewView({ webview, visible: true, onDidDispose() {}, onDidChangeVisibility() {} });
  receive({command:'ready'});
  provider.setSessions(['waiting','running','ended','error','unknown'].map(turnStatus =>
    ({ sessionId: turnStatus, title: 'test ' + turnStatus, turnStatus })));
  const list = messages.at(-1).list;
  assert.deepEqual([...list.matchAll(/<span class="turn [^"]+">([^<]+)<\/span>/g)].map(match => match[1]).sort(),
    ['Action required', 'Error', 'Running']);
  for (const [status, label] of [['ended', 'Turn ended'], ['unknown', 'Unknown']]) {
    assert.match(list, new RegExp(`data-tooltip="test ${status}[^"]*${label}`));
    provider.setStatus(status);
    assert.ok(messages.at(-1).list.includes(`test ${status}`));
    assert.doesNotMatch(messages.at(-1).list, /test running/);
  }
  provider.setStatus('waiting');
  assert.match(messages.at(-1).list, /test waiting/);
  assert.doesNotMatch(messages.at(-1).list, /test running/);
});
