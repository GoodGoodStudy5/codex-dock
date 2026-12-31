const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { zstdCompressSync } = require('node:zlib');
const { execFileSync } = require('node:child_process');
const vm = require('node:vm');
const Module = require('node:module');

class Uri {
  constructor(path, fragment = '') { this.scheme = 'openai-codex'; this.path = path; this.fragment = fragment; }
  static from(obj) { return Object.assign(new Uri(obj.path), obj); }
  toString() { return this.path + '#' + this.fragment; }
}
const disposable = () => ({ dispose() {} });
const vs = {
  Uri, ViewColumn: { One: 1, Active: -1 },
  EventEmitter: class {
    event = fn => { this.listener = fn; return disposable(); };
    fire = arg => this.listener?.(arg);
  },
  l10n: { t: (s, v) => s.replace('{0}', v) },
  env: { language: 'en' },
  extensions: { getExtension: () => ({ activate: async () => {} }) },
  window: {}, commands: {}, workspace: { getConfiguration: () => ({get: (_, fallback) => fallback}) }
};
const load = Module._load;
Module._load = function (id, ...args) {
  return id === 'vscode' ? vs : load.call(this, id, ...args);
};
const { SessionReader, firstRecord } = require('../.output/dist/sessionReader');
const { CodexSessionClient: Client } = require('../.output/dist/codexCompanionClient');
const { SessionControlsWebviewProvider: Provider } = require('../.output/dist/sessionControlsWebviewProvider');
const { WorkspaceBindingStore: Store } = require('../.output/dist/workspaceBindingStore');
const { activate } = require('../.output/dist/extension');
Module._load = load;

function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'codex-dock-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const dir of ['sessions', 'archived_sessions']) fs.mkdirSync(join(home, dir));
  const index = join(home, 'session_index.jsonl');
  fs.writeFileSync(index, '');
  function add(title, archived = false, compressed = false) {
    const id = randomUUID();
    const file = join(home, archived ? 'archived_sessions' : 'sessions', 'rollout-' + id + '.jsonl' + (compressed ? '.zst' : ''));
    const header = JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/demo' } });
    fs.writeFileSync(file, compressed ? zstdCompressSync(header + '\n') : header + '\n');
    if (title) fs.appendFileSync(index, JSON.stringify({ id, thread_name: title, updated_at: new Date().toISOString() }) + '\n');
    return { id, file, header };
  }
  return { home, add, index };
}

test('metadata-only reads, bounded concurrency, coalescing and cache invalidation', async t => {
  const { home, add } = fixture(t);
  const files = Array.from({length:12}, (_, n) => add('sample ' + n));
  for (const row of files) fs.truncateSync(row.file, 4 * 1024 * 1024);
  let bytes = 0, opens = 0, pending = 0, peak = 0;
  const create = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (...args) => {
    const stream = create(...args);
    opens++;
    peak = Math.max(peak, ++pending);
    stream.once('close', () => { bytes += stream.bytesRead; pending--; });
    return stream;
  });
  const reader = new SessionReader();
  const one = reader.list(home);
  assert.equal(reader.list(home), one);
  assert.equal((await one).length, files.length);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opens, 12);
  assert.equal((await reader.list(home, true)).length, 12);
  assert.equal(opens, 12);
  assert.ok(peak <= 6, 'peak open streams: ' + peak);
  assert.ok(bytes > 0 && bytes <= files.length * 16384);
  t.diagnostic(JSON.stringify({datasetBytes: files.length * 4 * 1024 * 1024, bytes, peak, warmRolloutOpens: 0}));
  fs.writeFileSync(files[0].file, files[0].header.replace('/demo','/changed') + '\n');
  const rows = await reader.list(home, true);
  assert.equal(opens, 13);
  assert.deepEqual(rows.find(s => s.sessionId === files[0].id).workspacePaths, ['/changed']);
});

test('archived, archive-only, malformed, oversized and multibyte records', async t => {
  const {home, add, index} = fixture(t);
  const archived = add('归档', true);
  const only = add(null, true);
  const bad = add('malformed');
  const internal = add('Guardian review', true);
  const zipped = zstdCompressSync && add('compressed', true, true);
  fs.writeFileSync(bad.file, '{');
  fs.appendFileSync(index, '{"broken"');
  const rows = await new SessionReader().list(home);
  for (const row of [archived, only, zipped].filter(Boolean)) {
    const found = rows.find(s => s.sessionId === row.id);
    assert.equal(found.archived, true);
    assert.deepEqual(found.workspacePaths, ['/demo']);
  }
  assert.equal(rows.find(s => s.sessionId === internal.id), undefined);
  assert.equal(rows.find(s => s.sessionId === bad.id).workspacePaths, undefined);
  fs.writeFileSync(bad.file, '好'.repeat(30000) + '\nsecond');
  assert.equal(await firstRecord(bad.file), '好'.repeat(30000));
  fs.writeFileSync(bad.file, 'x'.repeat(1048577));
  assert.equal(await firstRecord(bad.file), undefined);
});

test('read-only SQLite filters internal sources, supports automation and falls back on schema change', t => {
  try { execFileSync('sqlite3', ['-version']); } catch { return t.skip('sqlite3 CLI unavailable'); }
  return (async () => {
    const { home, add } = fixture(t);
    const file = join(home, 'state_5.sqlite');
    execFileSync('sqlite3', [file, "CREATE TABLE threads(id,title,name,cwd,archived,recency_at_ms,thread_source);" +
      "INSERT INTO threads VALUES ('a','x','任务','/demo',1,133,'automation'),('b','x','','',0,120,'subagent')," +
      "('c','x','','',0,119,'guardian_review'),('e','','','',0,1,'automation'),('d','y','','',0,2,NULL);"]);
    const reader = new SessionReader();
    const rows = await reader.list(home);
    assert.deepEqual(rows.map(s => [s.sessionId,s.archived,s.title]), [['a',true,'任务'],['d',false,'y']]);
    execFileSync('sqlite3', [file, 'ALTER TABLE threads RENAME TO old_threads;']);
    add('fallback');
    assert.equal((await reader.list(home))[0].title, 'fallback');
  })();
});

function tabs(paths, mode = 'manual') {
  const group = {viewColumn: 2};
  const closed = [], opened = [];
  group.tabs = paths.map(path => ({group, input:{uri:path}, isDirty:false}));
  group.activeTab = group.tabs[0];
  vs.window.tabGroups = { all:[group], activeTabGroup:group, close: async tab => { closed.push(tab); return true; } };
  vs.window.showWarningMessage = async () => 'Reload';
  vs.window.showInformationMessage = async () => undefined;
  vs.workspace.getConfiguration = () => ({get: () => mode});
  vs.commands.executeCommand = async (command,uri,editor,opts) => {
    assert.notEqual(command, 'workbench.action.lockEditorGroup');
    opened.push([uri.path, opts.viewColumn]);
  };
  return {group, closed, opened};
}

test('two ambiguous drafts never auto-claim a thread or close another tab', async () => {
  const a = new Uri('/extension/panel/new','A'), b = new Uri(a.path,'B');
  const { closed, opened } = tabs([a,b,new Uri('/local/B')]);
  const client = new Client(memory());
  client.listSessions = async () => ['B','A'].map(sessionId => ({ sessionId, title:'same' }));
  vs.window.showQuickPick = async items => items[0];
  await client.reloadSessionTab({...b});
  vs.window.showQuickPick = async items => items[1];
  await client.reloadSessionTab(a);
  assert.deepEqual(opened, [['/local/B',2],['/local/A',2]]);
  assert.equal(closed.length,0);
});

test('wake requires consent, rechecks tab and handles a cancelled close', async () => {
  const {group,closed,opened} = tabs([new Uri('/local/a'),new Uri('/local/b')]);
  const client = new Client(memory());
  await client.recoverConversationTabsAfterSleep();
  assert.equal(closed.length,0);
  vs.window.showInformationMessage = async () => { group.activeTab = group.tabs[1]; return 'Reload'; };
  await client.recoverConversationTabsAfterSleep();
  assert.equal(closed.length,0);
  group.activeTab.isDirty = true;
  await client.recoverConversationTabsAfterSleep();
  assert.equal(closed.length,0);
  group.activeTab.isDirty = false;
  await client.recoverConversationTabsAfterSleep();
  assert.deepEqual(closed,[group.tabs[1]]);
  assert.deepEqual(opened,[['/local/b',2]]);
  vs.window.tabGroups.close = async () => false;
  await client.reloadSessionTab(group.tabs[0].input.uri);
  assert.equal(opened.length,1);
});

function memory() {
  const map = new Map();
  return { get: (k,d) => map.get(k) ?? d, update: async (k,v) => map.set(k,v) };
}

test('wake, startup and manual focus share a reopen while the closed tab is absent', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const uri = new Uri('/local/shared');
  const { group } = tabs([uri]);
  const client = new Client(memory());
  client.syncWindowTabs();
  client.listSessions = async () => [{sessionId:'shared'}];
  const startup = client.startRestoring();
  t.after(() => startup.dispose());
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  let finishClose;
  vs.window.showInformationMessage = async () => 'Reload';
  vs.window.tabGroups.close = async () => {
    group.tabs.length = 0;
    group.activeTab = undefined;
    client.syncWindowTabs();
    return new Promise(resolve => { finishClose = resolve; });
  };
  const opens = [];
  vs.commands.executeCommand = async (command, source, editor, options) => {
    assert.equal(command, 'vscode.openWith');
    opens.push([source.path, options.viewColumn, options.preserveFocus]);
    group.activeTab = {group, input:{uri:source}};
    group.tabs.push(group.activeTab);
  };
  const wake = client.recoverConversationTabsAfterSleep();
  await tick();
  t.mock.timers.tick(5000);
  await tick();
  const focus = client.openSession({sessionId:'shared'});
  await tick();
  assert.deepEqual(client.openIds(), []);
  assert.equal(client.isOpenOrOpening('shared'), true);
  assert.deepEqual(opens, []);
  finishClose(true);
  await Promise.all([wake, focus]);
  assert.deepEqual(opens, [[uri.path, 2, false]]);
  assert.deepEqual(client.openIds(), ['shared']);
});

test('an existing copy in a different group does not replace the reloaded tab', async () => {
  const uri = new Uri('/local/shared');
  const {opened} = tabs([uri]);
  const other = {viewColumn: 1, tabs: []};
  other.tabs.push({group:other, input:{uri}});
  vs.window.tabGroups.all.unshift(other);
  await new Client(memory()).reloadSessionTab(uri);
  assert.deepEqual(opened, [[uri.path, 2]]);
});

test('reload retries once unless a replacement appears during the delay', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const warnings = t.mock.method(console, 'warn', () => {});
  for (const replaced of [true, false]) {
    const uri = new Uri('/local/retry');
    const {group} = tabs([uri]);
    const client = new Client(memory());
    let attempts = 0;
    vs.commands.executeCommand = async () => {
      if (++attempts === 1) { throw new Error('transient'); }
    };
    vs.window.tabGroups.close = async () => {
      group.tabs.length = 0;
      return true;
    };
    const reload = client.reloadSessionTab(uri);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(client.isOpenOrOpening('retry'), true);
    if (replaced) { group.tabs.push({group,input:{uri}}); }
    t.mock.timers.tick(750);
    await reload;
    assert.equal(attempts, replaced ? 1 : 2);
  }
  assert.equal(warnings.mock.callCount(), 2);
});

test('concurrent opens share failure, leave other sessions independent and allow retry', async () => {
  tabs([new Uri('/local/other')]);
  const client = new Client(memory());
  const opens = [];
  let fail;
  vs.commands.executeCommand = async (_, uri) => {
    opens.push(uri.path);
    if (uri.path === '/local/shared' && !fail) {
      await new Promise((resolve, reject) => { fail = reject; });
    }
  };
  const first = client.openSession({sessionId:'shared'});
  const second = client.openSession({sessionId:'shared'});
  assert.equal(client.isOpenOrOpening('shared'), true);
  await client.openSession({sessionId:'other'});
  assert.deepEqual(opens, ['/local/shared', '/local/other']);
  fail(new Error('failed open'));
  await Promise.all([assert.rejects(first, /failed open/), assert.rejects(second, /failed open/)]);
  assert.equal(client.isOpenOrOpening('shared'), false);
  await client.openSession({sessionId:'shared'});
  assert.equal(opens.length, 3);
});

test('manual focus follows background restoration in the restored column', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {group} = tabs([new Uri('/local/other')]);
  const state = memory();
  await state.update('sessionControls.openOrder', ['/local/shared']);
  await state.update('sessionControls.columns', {'/local/shared': 2});
  const client = new Client(state);
  client.listSessions = async () => [{sessionId:'shared'}];
  const opens = [];
  let finishOpen;
  vs.commands.executeCommand = async (_, uri, editor, options) => {
    opens.push([uri.path, options.viewColumn, options.preserveFocus]);
    if (options.preserveFocus) {
      await new Promise(resolve => { finishOpen = resolve; });
      group.tabs.push({group,input:{uri}});
    } else {
      group.activeTab = group.tabs[1];
    }
  };
  const startup = client.startRestoring();
  t.after(() => startup.dispose());
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(5000);
  await new Promise(resolve => setImmediate(resolve));
  const focus = client.openSession({sessionId:'shared'});
  assert.deepEqual(opens, [['/local/shared', 2, true]]);
  finishOpen();
  await focus;
  assert.deepEqual(opens, [['/local/shared', 2, true], ['/local/shared', 2, false]]);
  assert.equal(client.activeId(), 'shared');
});

test('opens the first draft in a locked right group and reuses it', async () => {
  const { group } = tabs([]);
  group.viewColumn = 1;
  const right = { viewColumn: 2, tabs: [] };
  const commands = [];
  vs.commands.executeCommand = async (command, uri, editor, options) => {
    commands.push(command);
    if (command === 'workbench.action.newGroupRight') {
      vs.window.tabGroups.all.push(right);
      vs.window.tabGroups.activeTabGroup = right;
    } else if (command === 'workbench.action.lockEditorGroup') {
      assert.equal(vs.window.tabGroups.activeTabGroup, right);
    } else {
      assert.equal(options.viewColumn, 2);
      right.tabs.push({ group: right, input: { uri } });
    }
  };
  const client = new Client(memory());
  await client.createSession();
  await client.createSession();
  assert.deepEqual(commands, ['workbench.action.newGroupRight', 'workbench.action.lockEditorGroup',
    'vscode.openWith', 'vscode.openWith']);
  assert.deepEqual(client.openIds(), []);
});

test('history and drafts lock only the newly created group and preserve its lock state on reuse', async () => {
  const { group: left } = tabs([]);
  left.viewColumn = 1;
  left.tabs.push({group:left, input:{}});
  const groups = vs.window.tabGroups;
  const right = {viewColumn:2, tabs:[]};
  const locks = [];
  vs.commands.executeCommand = async (command, uri, editor, options) => {
    if (command === 'workbench.action.newGroupRight') {
      assert.equal(groups.all.length, 1);
      groups.all.push(right);
      groups.activeTabGroup = right;
    } else if (command === 'workbench.action.lockEditorGroup') {
      locks.push(groups.activeTabGroup.viewColumn);
    } else {
      assert.equal(options.viewColumn, 2);
      groups.activeTabGroup = right;
      right.tabs.push({group:right, input:{uri}});
    }
  };
  const client = new Client(memory());
  await client.openSession({sessionId:'first'});
  groups.activeTabGroup = left;
  await client.openSession({sessionId:'second'});
  await client.createSession();
  assert.deepEqual(locks, [2]);
  assert.deepEqual(right.tabs.map(tab => tab.input.uri.path),
    ['/local/first','/local/second','/extension/panel/new']);
});

test('startup reopens only missing saved threads, respecting late tabs and manual closes', async t => {
  const { group } = tabs([new Uri('/local/closed')]);
  const state = memory();
  await state.update('sessionControls.openOrder', ['/local/closed', '/local/late', '/local/missing',
    '/local/archived', '/local/deleted', '/extension/panel/new#draft']);
  await state.update('sessionControls.columns', { '/local/missing': 2 });
  const client = new Client(state);
  const opened = [];
  vs.commands.executeCommand = async (_, uri, editor, options) => {
    opened.push([uri.path, options.viewColumn, options.preserveFocus]);
    group.tabs.push({group, input: {uri}});
  };
  client.listSessions = async () => {
    group.tabs.push({group, input: {uri: new Uri('/local/late')}});
    return ['closed', 'late', 'missing', 'archived'].map(sessionId =>
      ({sessionId, archived: sessionId === 'archived'}));
  };
  const startup = client.startRestoring();
  t.after(() => startup.dispose());
  await new Promise(resolve => setImmediate(resolve));
  group.tabs.length = 0;
  client.syncConversationTabs();
  await client.reopenMissingTabs(client.restoration);
  client.syncConversationTabs();
  assert.deepEqual(opened, [['/local/missing', 2, true]]);
  assert.deepEqual(client.openIds(), ['late', 'missing']);
});

test('startup locks only restored dedicated groups once without switching focus', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const uri = new Uri('/local/restored');
  const { group } = tabs([uri]);
  const groups = vs.window.tabGroups;
  const shared = new Uri('/local/shared');
  const code = {viewColumn: 1, tabs: [{input: {uri: shared}}, {input: {uri: Uri.from({scheme:'file', path:'/code'})}}]};
  for (const tab of code.tabs) tab.group = code;
  groups.all.unshift(code);
  groups.activeTabGroup = code;
  const duplicate = {viewColumn: 3, tabs: []};
  duplicate.tabs.push({group: duplicate, input: {uri: shared}});
  groups.all.push(duplicate, {viewColumn: 4, tabs: []});
  const commands = [];
  vs.commands.executeCommand = async (...args) => { commands.push(args); };
  const client = new Client(memory());
  const startup = client.startRestoring();
  t.after(() => startup.dispose());
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(5000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(commands, [['workbench.action.lockEditorGroup', uri]]);
  assert.equal(groups.activeTabGroup, code);
  group.locked = false;
  client.syncWindowTabs();
  client.syncConversationTabs();
  assert.equal(commands.length, 1);
});

test('restores an open conversation before the startup lock step', async t => {
  const uri = new Uri('/local/first');
  const { group: left } = tabs([uri]);
  left.viewColumn = 1;
  const right = { viewColumn: 2, tabs: [], locked: true };
  vs.window.tabGroups.all.push(right);
  const [tab] = left.tabs;
  const state = memory();
  await state.update('sessionControls.openOrder', [uri.path, '/local/closed']);
  await state.update('sessionControls.columns', { [uri.path]: 2, '/local/closed': 2 });
  const client = new Client(state);
  const restored = [];
  vs.commands.executeCommand = async (_, source, editor, options) => {
    restored.push({ source, editor, options });
    right.tabs.push(left.tabs.pop());
    tab.group = right;
  };
  const restoration = client.startRestoring();
  t.after(() => restoration.dispose());
  client.syncConversationTabs();
  assert.deepEqual(restored, []);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(restored.length, 1);
  assert.equal(restored[0].source, uri);
  assert.equal(restored[0].options.viewColumn, 2);
  assert.equal(restored[0].options.preserveFocus, true);
  assert.equal(right.locked, true);

  left.tabs.push(right.tabs.pop());
  tab.group = left;
  client.syncConversationTabs();
  assert.equal(restored.length, 1);
  assert.equal(state.get('sessionControls.columns')[uri.path], 1);
});

test('history reuses a mixed group but focuses an existing conversation in its own group', async () => {
  const draft = new Uri('/extension/panel/new', 'draft');
  const { group: left, opened, closed } = tabs([draft]);
  left.viewColumn = 1;
  left.tabs.unshift({ group: left, input: {} });
  const original = [...left.tabs];
  const right = { viewColumn: 2, tabs: [] };
  right.tabs.push({ group: right, input: { uri: new Uri('/local/existing') } });
  vs.window.tabGroups.all.push(right);
  const client = new Client(memory());
  await client.openSession({ sessionId: 'fresh' });
  await client.openSession({ sessionId: 'existing' });
  assert.deepEqual(opened, [['/local/fresh', 1], ['/local/existing', 2]]);
  assert.deepEqual(left.tabs, original);
  assert.deepEqual(closed, []);
});

test('reuses an open conversation and follows the oldest remaining Codex tab', async () => {
  const draft = new Uri('/extension/panel/new', 'draft');
  const existing = new Uri('/local/other', 'original');
  const { group: left, opened } = tabs([existing]);
  left.viewColumn = 1;
  const right = { viewColumn: 2, tabs: [] };
  const tab = { group: right, input: { uri: draft } };
  right.tabs.push(tab);
  vs.window.tabGroups.all.push(right);
  const state = memory();
  await state.update('sessionControls.openOrder', [draft.toString(), existing.path]);
  const client = new Client(state);
  await client.openSession({ sessionId: 'other' });
  await client.openSession({ sessionId: 'fresh' });
  await client.createSession();
  assert.deepEqual(opened, [[existing.path, 1], ['/local/fresh', 2], [draft.path, 2]]);

  tab.input.uri = new Uri('/local/sent');
  client.syncConversationTabs();
  await client.openSession({ sessionId: 'next' });
  assert.deepEqual(opened.at(-1), ['/local/next', 2]);
  right.tabs.length = 0;
  client.syncConversationTabs();
  await client.openSession({ sessionId: 'after-close' });
  assert.deepEqual(opened.at(-1), ['/local/after-close', 1]);
});

for (const path of ['/local/recent', '/extension/panel/new']) {
  test('routes a newly activated ' + path + ' back to the focused Codex group', () => {
    const { group, opened } = tabs([new Uri('/local/source')]);
    group.locked = true;
    const other = { viewColumn: 1, tabs: [] };
    const groups = vs.window.tabGroups;
    groups.all.unshift(other);
    const client = new Client(memory());
    client.syncWindowTabs();
    const tab = { group: other, input: { uri: new Uri(path) } };
    other.tabs.push(tab);
    client.syncWindowTabs([tab]);
    assert.deepEqual(opened, []);
    groups.activeTabGroup = other;
    other.activeTab = tab;
    client.syncWindowTabs();
    client.syncWindowTabs();
    assert.deepEqual(opened, [[path, 2]]);
    assert.equal(group.locked, true);
  });
}

test('native drafts follow the oldest Codex group even when focus changes before the open event', () => {
  for (const earlyFocus of [false, true]) {
    const { group, opened } = tabs([new Uri('/local/oldest')]);
    group.viewColumn = 1;
    group.tabs.unshift({ group, input: {} });
    const other = { viewColumn: 2, tabs: [] };
    other.activeTab = { group: other, input: { uri: new Uri('/local/newer') } };
    other.tabs.push(other.activeTab);
    const groups = vs.window.tabGroups;
    groups.all.push(other);
    groups.activeTabGroup = other;
    const client = new Client(memory());
    client.syncWindowTabs();
    const draft = { group: other, input: { uri: new Uri('/extension/panel/new') } };
    other.tabs.push(draft);
    other.activeTab = draft;
    if (earlyFocus) { client.syncWindowTabs(); }
    client.syncWindowTabs([draft]);
    client.syncWindowTabs();
    assert.deepEqual(opened, [[draft.input.uri.path, group.viewColumn]]);
  }
});

test('ignores existing conversations, background tabs and Codex Dock opens', async () => {
  const { group, opened } = tabs([new Uri('/local/source')]);
  const other = { viewColumn: 1, tabs: [] };
  const groups = vs.window.tabGroups;
  groups.all.unshift(other);
  const client = new Client(memory());
  client.syncWindowTabs();
  function add(uri, focus) {
    const tab = { group: other, input: { uri } };
    other.tabs.push(tab);
    if (focus) {
      groups.activeTabGroup = other;
      other.activeTab = tab;
    }
    client.syncWindowTabs([tab]);
  }
  add(new Uri('/local/background'), false);
  add(new Uri('/local/source'), true);
  assert.deepEqual(opened, []);
  groups.activeTabGroup = group;
  client.syncWindowTabs();
  vs.commands.executeCommand = async (command, uri, editor, opts) => {
    assert.notEqual(command, 'workbench.action.lockEditorGroup');
    opened.push([uri.path, opts.viewColumn]);
    if (opened.length === 1) { add(uri, true); }
  };
  await client.openSession({ sessionId: 'own' });
  assert.equal(opened.length, 1);
});

function fakeServer(t, onRequest, onInitialize = () => {}) {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const extensionPath = fs.mkdtempSync(join(tmpdir(), 'test-codex-extension-'));
  t.after(() => fs.rmSync(extensionPath, {recursive:true, force:true}));
  const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
  const bin = join(extensionPath, 'bin', platform + (process.arch === 'arm64' ? '-aarch64' : '-x86_64'));
  fs.mkdirSync(bin, {recursive:true});
  const executable = join(bin, process.platform === 'win32' ? 'codex.exe' : 'codex');
  fs.writeFileSync(executable, '', {mode:0o755});
  t.mock.method(vs.extensions, 'getExtension', id => id === 'openai.chatgpt'
    ? {extensionPath, activate:async () => {}} : {packageJSON:{version:'0.7.0'}});
  const processes = [];
  t.mock.method(require('node:child_process'), 'spawn', (file, args, options) => {
    assert.equal(file, executable);
    assert.deepEqual(args, ['app-server']);
    const child = Object.assign(new EventEmitter(), {
      pid: 1000 + processes.length, stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(),
      messages:[], signals:[], home:options.env.CODEX_HOME,
      kill(signal = 'SIGTERM') {
        this.signals.push(signal);
        if (signal === 'SIGKILL' || !this.ignoreTerm) { this.emit('exit', null, signal); }
        return true;
      },
      reply(id, result = {}) { this.stdout.write(JSON.stringify({id, result}) + '\n'); }
    });
    processes.push(child);
    child.stdin.on('data', bytes => {
      const message = JSON.parse(bytes.toString());
      child.messages.push(message);
      if (message.method === 'initialize') {
        Promise.resolve(onInitialize(child)).then(() => child.reply(message.id));
      } else if (message.method !== 'initialized') {
        onRequest(message, child);
      }
    });
    return child;
  });
  return processes;
}

test('workspace Codex server matches out-of-order responses and drains the last line after exit', async t => {
  const client = new Client(memory());
  const home = join(tmpdir(), 'workspace-home');
  t.mock.method(vs.workspace, 'getConfiguration', () => ({get: () => home}));
  const children = fakeServer(t, ({id, method}, child) => {
    if (method !== 'account/read') { return; }
    child.reply(999, {});
    child.reply(id, {account:{email:'workspace@example.com', planType:'plus'}});
    child.emit('exit', 0);
    child.stdout.end(JSON.stringify({id:child.messages[2].id, result:{
      rateLimitsByLimitId:{codex:{primary:{usedPercent:25, windowDurationMins:300, resetsAt:123}}}
    }}));
  });
  const usage = await client.readUsage();
  assert.equal(children.length, 1);
  const [child] = children;
  assert.equal(child.home, home);
  assert.deepEqual(child.messages.map(m => m.method), ['initialize','initialized','account/rateLimits/read','account/read']);
  assert.deepEqual(child.messages[0].params.clientInfo, {name:'codex-dock', version:'0.7.0'});
  assert.deepEqual(child.messages.slice(2).map(m => m.params), [{}, {}]);
  assert.equal(usage.accountEmail, 'workspace@example.com');
  assert.equal(usage.planType, 'plus');
  assert.deepEqual(usage.windows, [{ id: 'codex:primary', label: 'codex · 5h', remainingPercent: 75, resetsAt: 123000 }]);
  assert.deepEqual(child.signals, []);
});

test('each mutation runs once and releases its process even on failure', async t => {
  const client = new Client(memory());
  const session = {sessionId:'s',title:'before'};
  vs.window.showInputBox = async () => 'after';
  const children = fakeServer(t, ({method, id}, child) => {
    if (method === 'thread/name/set') {
      child.stderr.write('private text');
      child.stdout.write(JSON.stringify({id,error:{message:'private text /path email@example.org'}}) + '\n');
    } else if (method === 'thread/archive') {
      child.stdin.emit('error', new Error('private write failure'));
    } else {
      child.emit('exit', 1);
      child.stdout.end();
    }
  });
  await assert.rejects(client.renameSession(session), {message:'Codex request failed.'});
  await assert.rejects(client.archiveSession(session, 'manual'), {message:'Codex app server is unavailable.'});
  await assert.rejects(client.restoreArchivedSession(session), {message:'Codex app server exited unexpectedly.'});
  assert.deepEqual(children.map(c => c.messages.slice(2).map(m => [m.method, m.params])), [
    [['thread/name/set', {threadId:'s', name:'after'}]],
    [['thread/archive', {threadId:'s'}]],
    [['thread/unarchive', {threadId:'s'}]]
  ]);
  assert.deepEqual(children.map(c => c.signals), [['SIGTERM'], ['SIGTERM'], []]);
  for (const child of children) {
    assert.ok(child.stdin.destroyed && child.stdout.destroyed && child.stderr.destroyed);
  }
});

test('timeout cancels both usage requests and force-stops an unresponsive process', async t => {
  const client = new Client(memory());
  const started = Promise.withResolvers();
  t.mock.timers.enable({apis:['setTimeout']});
  const children = fakeServer(t, ({method}, child) => {
    child.ignoreTerm = true;
    if (method === 'account/read') { started.resolve(); }
  });
  const result = assert.rejects(client.readUsage(), {message:'Codex request timed out: account/rateLimits/read'});
  await started.promise;
  t.mock.timers.tick(20000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(children[0].signals, ['SIGTERM']);
  t.mock.timers.tick(1000);
  await result;
  assert.deepEqual(children[0].signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(children.length, 1);
});

test('failed server startup does not dispatch a mutation or expose the executable path', async t => {
  const children = fakeServer(t, () => assert.fail('unexpected request'), child => {
    child.pid = undefined;
    child.emit('error', new Error('spawn /private/path ENOENT'));
  });
  await assert.rejects(new Client(memory()).archiveSession({sessionId:'s'}, 'manual'),
    {message:'Codex app server is unavailable.'});
  assert.equal(children.length, 1);
  assert.deepEqual(children[0].messages.map(m => m.method), ['initialize']);
  assert.deepEqual(children[0].signals, []);
  assert.ok(children[0].stdin.destroyed);
});

test('missing process termination events do not block or repeat a confirmed write', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const warnings = [];
  t.mock.method(console, 'warn', message => warnings.push(message));
  const sent = Promise.withResolvers();
  const children = fakeServer(t, ({id}, child) => {
    child.kill = signal => { child.signals.push(signal); return false; };
    child.unref = () => { child.unreferenced = true; };
    child.reply(id);
    sent.resolve();
  });
  const result = new Client(memory()).archiveSession({sessionId:'s'}, 'manual');
  await sent.promise;
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(2000);
  assert.equal(await result, true);
  assert.equal(children.length, 1);
  assert.deepEqual(children[0].signals, ['SIGTERM', 'SIGKILL']);
  assert.ok(children[0].unreferenced);
  assert.equal(warnings.length, 1);
});

function attach(provider) {
  let receive;
  const messages = [];
  const webview = {onDidReceiveMessage: f => { receive=f; }, postMessage: msg => messages.push(msg)};
  provider.resolveWebviewView({webview,visible:true,onDidDispose:disposable,onDidChangeVisibility:disposable});
  receive({command:'ready'});
  return {webview,receive,messages};
}
test('workspace scope, archive group state and stale usage survive independent updates', () => {
  vs.workspace.workspaceFolders = [{uri:{fsPath:'/demo',toString:()=> 'file:///demo'}}];
  const state = memory();
  const make = () => new Provider(false,new Store(state),state);
  const provider = make();
  const {webview,messages,receive} = attach(provider);
  const original = webview.html;
  assert.deepEqual(webview.options.localResourceRoots, []);
  provider.setSessions([{title:'local',sessionId:'1',workspacePaths:['/demo']},
    {title:'<b>elsewhere</b>',sessionId:'2',workspacePaths:['/another'],archived:true}]);
  assert.doesNotMatch(messages.at(-1).list,/elsewhere/);
  provider.setShowAll(true);
  assert.match(messages.at(-1).list,/&lt;b&gt;elsewhere/);
  receive({command:'groupState',key:'archived',open:true});
  receive({command:'toggleSection',section:'account',collapsed:true});
  provider.setUsage({windows:[{remainingPercent:61,label:'Weekly'}],fetchedAt:Date.now()});
  provider.setUsageError(Error('offline'));
  assert.match(messages.at(-1).account,/61% remaining/);
  assert.match(messages.at(-1).account,/Refresh failed/);
  provider.setUsage({windows:[],usageBlocked:true,fetchedAt:Date.now()});
  assert.match(messages.at(-1).account,/currently unavailable/);
  assert.equal(webview.html,original);
  const next = attach(make());
  assert.match(next.messages[0].list,/data-key="archived" data-expanded="true"/);
  assert.match(next.webview.html,/account-panel section is-collapsed/);
  assert.notEqual(next.webview.html.match(/nonce="([^"]+)"/)[1], original.match(/nonce="([^"]+)"/)[1]);
});

test('sorts within pin groups, stores the preference and displays the matching timestamp', async () => {
  const state = memory();
  const store = new Store(state);
  await store.markOpened('a');
  await store.togglePinned('p');
  const rows = [
    {sessionId:'p', title:'Z', updatedAt:1},
    {sessionId:'a', title:'B', updatedAt:2},
    {sessionId:'b', title:'A', updatedAt:3},
    {sessionId:'c', title:'C', updatedAt:4}
  ];
  const ids = mode => store.sortSessions(rows, mode).map(row => row.sessionId);
  assert.deepEqual(ids(), ['p','c','b','a']);
  assert.deepEqual(ids('opened'), ['p','a','c','b']);
  assert.deepEqual(ids('title'), ['p','b','a','c']);
  const provider = new Provider(true,store,state);
  await provider.setSort('opened');
  const next = new Provider(true,store,state);
  const { messages } = attach(next);
  next.setActive('a', ['a','b']);
  next.setSessions([...rows, {sessionId:'auto', title:'Task', archived:true, source:'automation'}]);
  const message = messages.at(-1);
  assert.equal(message.sort, 'opened');
  assert.deepEqual(message.opened, ['a','b']);
  assert.match(message.list, /Pinned/);
  assert.match(message.list, /Automation/);
  assert.ok(message.list.includes('data-time="' + store.getLastOpened('a') + '"'));
  assert.doesNotMatch(message.list, /data-time="2"/);
});

test('pins and recent status ordering are workspace-local', async () => {
  const state = memory();
  const store = new Store(state);
  await store.markOpened('old');
  await new Promise(resolve => setTimeout(resolve, 2));
  await store.markOpened('new');
  await store.togglePinned('old');
  const rows = store.sortSessions([
    {sessionId:'new', title:'New', updatedAt:100},
    {sessionId:'old', title:'Old', updatedAt:200}
  ]);
  assert.deepEqual(rows.map(row => row.sessionId), ['old','new']);
  assert.equal(store.isPinned('old'), true);
  assert.equal(store.isRecent('new'), true);
});

test('run the actual sidebar search and clear handlers with active and archived rows', () => {
  const state = memory();
  const {webview} = attach(new Provider(true,new Store(state),state));
  const listeners = {};
  const sent = [];
  const make = name => ({addEventListener:(event,fn)=>{listeners[name+event]=fn;}});
  const search = {...make('search'), value:'', closest:()=>({classList:{toggle(){}}}),
    dispatchEvent:event=>listeners.searchinput(event),focus(){}};
  const group = (title,expanded) => {
    const row = {querySelector:()=>({textContent:title})};
    const count = {};
    return {dataset:{expanded},row,count,querySelectorAll:()=>[row],querySelector:()=>count};
  };
  const groups = [group('First','true'),group('Archived 你好','false')];
  const main = {...make('main'),querySelectorAll:()=>groups};
  const elements = {main,'#search':search,'.clear':make('clear')};
  const script = webview.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  vm.runInNewContext(script,{document:{...make('document'),querySelector:k=>elements[k]},
    window:make('window'), setInterval(){}, Event, acquireVsCodeApi:()=>({postMessage:m=>sent.push(m)})});
  search.value='你好';
  listeners.searchinput();
  assert.equal(groups[0].row.hidden,true);
  assert.equal(groups[1].open,true);
  assert.equal(groups[1].count.textContent,1);
  listeners.clearclick();
  assert.equal(groups[0].row.hidden,false);
  assert.equal(groups[1].open,false);
  assert.equal(sent.at(-1).query,'');
});

test('all commands registered, usage never blocks sessions and All sessions never binds', async t => {
  tabs([]);
  let provider, finishUsage;
  const state = memory();
  const commands = new Map();
  const ctx = {subscriptions:[],workspaceState:state};
  t.after(() => ctx.subscriptions.forEach(d=>d?.dispose?.()));
  vs.commands.registerCommand = (name,fn) => { commands.set(name,fn); return disposable(); };
  vs.commands.executeCommand = async () => {};
  vs.workspace.getConfiguration = () => ({get:(_,d)=>d});
  vs.workspace.workspaceFolders = [{uri:{fsPath:'/demo',toString:()=> 'file:///demo'}}];
  vs.workspace.onDidChangeConfiguration = vs.workspace.onDidChangeWorkspaceFolders = disposable;
  vs.window.onDidChangeWindowState = disposable;
  vs.window.tabGroups.onDidChangeTabs = vs.window.tabGroups.onDidChangeTabGroups = disposable;
  vs.window.registerWebviewViewProvider = (_,p) => { provider = p; return disposable(); };
  t.mock.method(Client.prototype,'listSessions',async()=>[{sessionId:'s',title:'Session',workspacePaths:['/elsewhere']}]);
  t.mock.method(Client.prototype,'openSession',async()=>{});
  t.mock.method(Client.prototype,'readUsage',()=>new Promise(resolve=>{finishUsage=resolve;}));
  activate(ctx);
  const {messages} = attach(provider);
  for (const {command} of require('../package.json').contributes.commands) assert.ok(commands.has(command),command);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(provider.scopedSessions().length, 0);
  await commands.get('codexSessionManager.showAllSessions')();
  assert.ok(messages.some(m=>m.list?.includes('data-open-session="s"')));
  await commands.get('codexSessionManager.openSession')('s');
  assert.equal(state.get('sessionWorkspaceBindings'),undefined);
  activate(ctx);
  attach(provider);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(provider.scopedSessions().length, 1);
  await commands.get('codexSessionManager.toggleSessionScope')();
  assert.equal(provider.scopedSessions().length,0);
  assert.ok(!('codexSessionManager.showAllSessions' in require('../package.json').contributes.configuration.properties));
  finishUsage({windows:[],fetchedAt:Date.now()});
});

test('refresh follows a draft gaining a thread ID without marking a background run as open', async t => {
  const {group} = tabs([new Uri('/extension/panel/new','draft'), new Uri('/local/other')]);
  const commands = new Map();
  let provider;
  vs.commands.registerCommand = (name, fn) => { commands.set(name, fn); return disposable(); };
  vs.workspace.getConfiguration = () => ({get: (_, fallback) => fallback});
  vs.workspace.workspaceFolders = [{uri:{fsPath:'/demo',toString:()=> 'file:///demo'}}];
  vs.workspace.onDidChangeConfiguration = vs.workspace.onDidChangeWorkspaceFolders = disposable;
  vs.window.onDidChangeWindowState = disposable;
  vs.window.tabGroups.onDidChangeTabs = vs.window.tabGroups.onDidChangeTabGroups = disposable;
  vs.window.registerWebviewViewProvider = (_, p) => { provider = p; return disposable(); };
  const rows = ['sent','background'].map(sessionId => ({
    sessionId, title:'same', turnStatus:'running', workspacePaths:['/demo']
  }));
  t.mock.method(Client.prototype,'listSessions',async () => rows);
  t.mock.method(Client.prototype,'readUsage',async () => ({windows:[],fetchedAt:Date.now()}));
  const ctx = {subscriptions:[],workspaceState:memory()};
  t.after(() => ctx.subscriptions.forEach(d => d?.dispose?.()));
  activate(ctx);
  const {messages} = attach(provider);
  const refresh = commands.get('codexSessionManager.refreshSessions');
  await refresh();
  const opened = () => messages.filter(m => m.opened).at(-1).opened;
  assert.deepEqual(opened(), ['other']);
  group.activeTab.input.uri = new Uri('/local/sent');
  await refresh();
  assert.deepEqual(opened(), ['sent','other']);
  assert.equal(messages.filter(m => 'active' in m).at(-1).active, 'sent');
  group.tabs.shift();
  group.activeTab = group.tabs[0];
  await refresh();
  assert.deepEqual(opened(), ['other']);
});

test('new and saved sessions share the oldest Codex group with other editors', async () => {
  const { group: left, opened, closed } = tabs([new Uri('/local/first')]);
  left.viewColumn = 1;
  left.tabs.unshift({ group: left, input: {} });
  const right = { viewColumn: 2, tabs: [] };
  right.tabs.push({ group: right, input: { uri: new Uri('/local/other') } });
  vs.window.tabGroups.all.push(right);
  vs.window.tabGroups.activeTabGroup = right;
  const client = new Client(memory());
  const first = await client.createSession();
  left.tabs.push({ group: left, input: { uri: first } });
  const second = await client.createSession();
  await client.openSession({ sessionId: 'third' });
  await client.openSession({ sessionId: 'other' });
  assert.notEqual(first.toString(), second.toString());
  assert.deepEqual(opened, [[first.path, 1], [second.path, 1], ['/local/third', 1], ['/local/other', 2]]);
  assert.deepEqual(closed, []);
});

test('restart reopens two drafts sent in reverse order by saved ID even when the index arrives late', async t => {
  const state = memory();
  const { group: left } = tabs([new Uri('/extension/panel/new', 'A')]);
  left.viewColumn = 1;
  const right = { viewColumn: 2, tabs: [] };
  right.tabs.push({group:right, input:{uri:new Uri('/extension/panel/new', 'B')}});
  vs.window.tabGroups.all.push(right);
  const prior = new Client(state);
  prior.syncWindowTabs();
  right.tabs[0].input.uri = new Uri('/local/second');
  prior.syncWindowTabs();
  left.tabs[0].input.uri = new Uri('/local/first');
  prior.syncWindowTabs();

  const { opened } = tabs([]);
  const restart = new Client(state);
  let loaded = false;
  restart.listSessions = async () => {
    if (loaded) { return ['second', 'first'].map(sessionId => ({ sessionId, title:'same' })); }
    loaded = true;
    return [];
  };
  const timers = [];
  t.mock.method(global, 'setTimeout', fn => { timers.push(fn); return {}; });
  const startup = restart.startRestoring();
  t.after(() => startup.dispose());
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; timers.length && i < 5; i++) {
    timers.shift()();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(opened, [['/local/first', 1], ['/local/second', 2]]);
});

test('automatic archive skips a long active turn and a tab opened during initialization', async t => {
  const { createAutomaticArchive } = require('../.output/dist/automaticArchive');
  const { home, add, index } = fixture(t);
  const active = add(), opening = add(), idle = add();
  for (const { id, file } of [active, opening, idle]) {
    fs.appendFileSync(index, JSON.stringify({id,thread_name:'test',updated_at:id === idle.id ? '2000-01-01' : '2001-01-01'}) + '\n');
    const write = payload => fs.appendFileSync(file, JSON.stringify({type:'event_msg',payload}) + '\n');
    write({type:'task_started',turn_id:id});
    if (id === active.id) { write({type:'agent_message',message:'x'.repeat(70000)}); }
    write({type:'task_complete',turn_id:id === active.id ? 'older' : id});
  }
  const { group } = tabs([]);
  vs.workspace.workspaceFolders = [{uri:{fsPath:'/demo',toString:()=> 'file:///demo'}}];
  const state = memory();
  const client = new Client(state);
  client.getCodexHome = () => home;
  const requests = [], errors = [];
  let started = 0;
  fakeServer(t, ({method, params, id}, child) => {
    requests.push([method, params.threadId]);
    child.reply(id);
  }, () => {
    if (++started === 1) {
      group.tabs.push({group, input:{uri:new Uri('/local/' + opening.id)}});
      client.syncWindowTabs();
    }
  });
  const archive = createAutomaticArchive(client, new Store(state), state, () => 7, async () => {}, e => errors.push(e));
  await archive.check();
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, [['thread/archive', idle.id]]);
  assert.equal(started, 2);
});

for (const sqlite of [false, true]) {
  test('automatic archive rechecks ' + (sqlite ? 'SQLite' : 'index') + ' after initialization', async t => {
    const { home, add, index } = fixture(t);
    const db = join(home, 'state_5.sqlite');
    if (sqlite) {
      try { execFileSync('sqlite3', ['-version']); } catch { return t.skip('sqlite3 CLI unavailable'); }
      execFileSync('sqlite3', [db, 'CREATE TABLE threads(id TEXT PRIMARY KEY,title,name,cwd,archived,recency_at_ms,thread_source);']);
    }
    const updated = add(), changed = add(), stable = add();
    const old = Date.now() - 10 * 86400000;
    const write = (id, time) => {
      if (sqlite) {
        execFileSync('sqlite3', [db, `INSERT OR REPLACE INTO threads VALUES ('${id}','test','','/demo',0,${time},'user');`]);
      } else {
        fs.appendFileSync(index, JSON.stringify({id,thread_name:'test',updated_at:new Date(time).toISOString()}) + '\n');
      }
    };
    for (const { id, file } of [updated, changed, stable]) {
      write(id, old);
      fs.appendFileSync(file, JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:id}}) + '\n');
    }
    const client = new Client(memory());
    client.getCodexHome = () => home;
    const rows = await client.listSessions(true);
    const requests = [];
    let initialize;
    fakeServer(t, ({method, params, id}, child) => {
      requests.push([method, params.threadId]);
      child.reply(id);
    }, () => initialize());
    const archive = id => client.archiveSession({ ...rows.find(row => row.sessionId === id) },
      { home, stillEligible: () => true });
    initialize = () => write(updated.id, Date.now());
    assert.equal(await archive(updated.id), false);
    initialize = () => fs.appendFileSync(changed.file, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    assert.equal(await archive(changed.id), false);
    initialize = () => write(updated.id, Date.now() + 1);
    assert.equal(await archive(stable.id), true);
    assert.deepEqual(requests, [['thread/archive', stable.id]]);
  });
}

test('auto archive protects open, pinned and uncertain sessions even in All sessions', async t => {
  let now = Date.now();
  const day = 86400000;
  const cutoff = now - 7 * day;
  t.mock.method(Date, 'now', () => now);
  const intervals = [];
  t.mock.method(global, 'setInterval', fn => { intervals.push(fn); return {}; });
  tabs([new Uri('/local/open')]);
  const state = memory();
  await new Store(state).togglePinned('pinned');
  const commands = new Map();
  vs.commands.registerCommand = (key, fn) => { commands.set(key, fn); return disposable(); };
  let days = 7;
  let home = '/one';
  vs.workspace.getConfiguration = () => ({get:(key,d) => key === 'autoArchiveDays' ? days : key === 'codexHome' ? home : d});
  vs.workspace.workspaceFolders = [{uri:{fsPath:'/demo',toString:()=> 'file:///demo'}}];
  vs.workspace.onDidChangeConfiguration = vs.workspace.onDidChangeWorkspaceFolders = disposable;
  vs.window.onDidChangeWindowState = vs.window.registerWebviewViewProvider = disposable;
  vs.window.tabGroups.onDidChangeTabs = vs.window.tabGroups.onDidChangeTabGroups = disposable;
  const rows = ['pin-during-init','old','open','pinned','waiting','running','unknown','error','outside','archived','exact','missing','restored','changed','other-home']
    .map(sessionId => ({
      sessionId, title:sessionId, workspacePaths:[sessionId === 'outside' ? '/other' : '/demo'],
      archived:['archived','restored'].includes(sessionId),
      updatedAt:sessionId === 'exact' ? cutoff : sessionId === 'missing' ? undefined : cutoff - 1,
      turnStatus:['waiting','running','unknown','error'].includes(sessionId) ? sessionId : 'ended'
    }));
  const archived = [];
  const scans = t.mock.method(Client.prototype, 'listSessions', async () => rows);
  t.mock.method(SessionReader.prototype, 'isUnchanged', async row => {
    if (row.sessionId === 'other-home') { home = '/two'; }
    return row.sessionId !== 'changed';
  });
  t.mock.method(Client.prototype, 'startRestoring', disposable);
  t.mock.method(Client.prototype, 'readUsage', async () => ({windows:[],fetchedAt:now}));
  t.mock.method(Client.prototype, 'restoreArchivedSession', async row => { row.archived = false; });
  fakeServer(t, ({method, params:{threadId}, id}, child) => {
    assert.equal(method, 'thread/archive');
    archived.push(threadId);
    rows.find(row => row.sessionId === threadId).archived = true;
    child.reply(id);
  }, async () => {
    const store = new Store(state);
    if (!store.isPinned('pin-during-init')) { await store.togglePinned('pin-during-init'); }
  });
  const ctx = {subscriptions:[],workspaceState:state};
  t.after(() => ctx.subscriptions.forEach(d=>d?.dispose?.()));
  activate(ctx);
  await commands.get('codexSessionManager.showAllSessions')();
  await commands.get('codexSessionManager.restoreArchivedSession')('restored');
  await commands.get('codexSessionManager.refreshSessions')();
  assert.deepEqual(archived, []);
  scans.mock.resetCalls();
  const refreshed = Promise.withResolvers();
  scans.mock.mockImplementation(async () => {
    if (archived.length) { refreshed.resolve(); }
    return rows;
  });
  for (const fn of intervals) { fn(); }
  await refreshed.promise;
  assert.deepEqual(archived, ['old', 'error']);
  assert.ok(scans.mock.callCount() <= 2);
  days = 0;
  now += 3600001;
  rows.push({...rows[0], sessionId:'disabled', archived:false});
  for (const fn of intervals) { fn(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(archived, ['old', 'error']);
});

test('manual reload verifies the writer again and waits for release', {skip: process.platform === 'win32'}, async t => {
  const {home} = fixture(t);
  const dir = join(home, 'thread-writer-locks');
  fs.mkdirSync(dir);
  const id = randomUUID(), other = randomUUID();
  const file = join(dir, id + '.lock');
  fs.writeFileSync(file, '');
  const uri = new Uri('/local/' + id);
  const {closed, opened} = tabs([uri]);
  const client = new Client(memory());
  client.getCodexHome = () => home;
  t.mock.method(vs.extensions, 'getExtension', () => ({extensionPath: home, activate: async () => {}}));
  let binary = '/Applications/ChatGPT.app/Contents/Resources/codex';
  let parent = 123456, changed = false, installed = true, exiting = false;
  const signals = [], errors = [];
  vs.window.showErrorMessage = message => errors.push(message);
  t.mock.method(process, 'kill', (pid, signal) => {
    signals.push([pid, signal]);
    if (exiting) { setTimeout(() => fs.unlinkSync(file), 300); } else { fs.unlinkSync(file); }
    return true;
  });
  const cp = require('node:child_process');
  const original = cp.execFile;
  t.after(() => { cp.execFile = original; });
  cp.execFile = Object.assign(() => assert.fail(), { [require('node:util').promisify.custom]: async (command, args) => {
    if (!installed) { throw Object.assign(new Error('missing'), {code: 'ENOENT'}); }
    if (command === 'ps') {
      if (exiting && signals.length) { throw Object.assign(new Error('exited'), {code: 1}); }
      return {stdout: parent + ' ' + process.getuid() + ' start ' + binary};
    }
    if (args.includes('txt')) { return {stdout: 'p234567\nftxt\nn' + binary + '\nftxt\nn/usr/lib/dyld'}; }
    const stdout = 'p234567\nR' + parent + '\nn' + file + '\nn' + join(dir, other + '.lock') +
      (changed ? '\nn' + join(dir, randomUUID() + '.lock') : '');
    throw Object.assign(new Error('partial match'), {code: 1, stderr: '', stdout});
  }});
  let choice;
  vs.window.showWarningMessage = async (message, options, action) => {
    if (action === 'Reload') { return action; }
    assert.match(message, /234567/);
    assert.ok([binary, id, other].every(value => options.detail.includes(value)));
    if (choice === 'change') { changed = true; }
    return choice ? action : undefined;
  };
  await client.reloadSessionTab(uri);
  assert.equal(errors.length, 0);
  choice = 'change';
  await client.reloadSessionTab(uri);
  assert.equal(errors.length, 1);
  changed = false;
  choice = 'accept';
  binary = '/Applications/ChatGPT.app/Contents/Resources/codex-code-mode-host';
  await client.reloadSessionTab(uri);
  assert.equal(errors.length, 2);
  assert.deepEqual(signals, []);
  assert.equal(closed.length, 0);
  // 终端进程的父进程可能已退出.
  binary = '/opt/homebrew/bin/codex-aarch64-apple-darwin';
  parent = 1;
  exiting = true;
  await client.reloadSessionTab(uri);
  assert.deepEqual(signals, [[234567, 'SIGTERM']]);
  assert.deepEqual(opened, [[uri.path, 2]]);
  fs.writeFileSync(file, '');
  parent = process.pid;
  await client.reloadSessionTab(uri);
  assert.equal(signals.length, 1);
  assert.equal(closed.length, 2);
  parent = 123456;
  installed = false;
  await client.reloadSessionTab(uri);
  assert.equal(signals.length, 1);
  assert.equal(closed.length, 3);
});
