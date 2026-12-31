import * as vscode from 'vscode';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { withCodexAppServer } from './codexAppServer';
import { randomUUID } from 'node:crypto';
import { CodexSession, CodexUsage, CodexUsageWindow } from './types';
import { releaseWriterLock } from './writerLock';
import { SessionReader } from './sessionReader';

interface ConversationTab {
  readonly tab: vscode.Tab;
  readonly uri: vscode.Uri;
  readonly index: number;
  readonly tabCount: number;
}

type TabOperationKind = 'reload' | 'focus' | 'background';

interface TabRestoration {
  readonly columns: Map<string, vscode.ViewColumn>;
  readonly corrected: Set<string>;
  timeout?: ReturnType<typeof setTimeout>;
  ready: boolean;
}

/**
 * Owns the integration with the official Codex extension and its local state.
 * This extension intentionally has no dependency on codex-companion.
 */
export class CodexSessionClient {
  private readonly reader = new SessionReader();
  private readonly tabOperations = new Map<string, {
    kind: TabOperationKind;
    done: Promise<void>;
  }>();
  private pendingOpen?: {
    source?: vscode.Tab;
    tab: vscode.Tab;
    prior?: vscode.Tab;
    uri: vscode.Uri;
    expires: number;
  };
  private tabs = new Map<string, ConversationTab>();
  private order: string[];
  private columns: Record<string, vscode.ViewColumn>;
  private restoration?: TabRestoration;
  private correcting?: string;

  public constructor(private readonly workspaceState: vscode.Memento) {
    this.order = workspaceState.get('sessionControls.openOrder', []);
    this.columns = workspaceState.get('sessionControls.columns', {});
  }

  public startRestoring(): vscode.Disposable {
    const dispose = () => {
      if (this.restoration) {
        clearTimeout(this.restoration.timeout);
        this.restoration = undefined;
      }
    };
    const finish = () => {
      dispose();
      this.syncConversationTabs();
      for (const group of vscode.window.tabGroups.all) {
        if (!isConversationGroup(group)) { continue; }
        // A URI shared with another group can target the wrong editor group.
        const uri = group.tabs.map(tab => getTabInputUri(tab.input)).find(resource =>
          resource && !vscode.window.tabGroups.all.some(other => other !== group &&
            other.tabs.some(tab => getTabInputUri(tab.input)?.toString() === resource.toString())));
        if (!uri) { continue; }
        void vscode.commands.executeCommand('workbench.action.lockEditorGroup', uri).then(undefined, error => {
          console.error('Codex Dock: Failed to lock the restored conversation group.', error);
        });
      }
    };
    if (!this.order.length && !vscode.window.tabGroups.all.some(group => group.tabs.some(tab => {
      const uri = getTabInputUri(tab.input);
      return uri && conversationKey(uri);
    }))) {
      return { dispose };
    }

    const restoration: TabRestoration = {
      columns: new Map(Object.entries(this.columns)), corrected: new Set(),
      ready: false
    };
    this.restoration = restoration;
    void this.activateOfficialCodex(3).then(() => {
      if (this.restoration !== restoration) { return; }
      // Let native editor restoration finish before reopening missing threads.
      restoration.timeout = setTimeout(() => {
        void this.reopenMissingTabs(restoration).catch(error => {
          console.error('Codex Dock: Failed to read saved sessions during restoration.', error);
        }).finally(() => {
          if (this.restoration === restoration) { finish(); }
        });
      }, 5_000);
      restoration.ready = true;
      this.syncConversationTabs();
    }, error => {
      if (this.restoration !== restoration) { return; }
      console.error('Codex Dock: Failed to activate Codex during tab restoration.', error);
      finish();
    });
    return { dispose };
  }

  private async reopenMissingTabs(restoration: TabRestoration): Promise<void> {
    this.syncConversationTabs();
    const missing = this.order.filter(key => /^\/local\/[^/]+$/.test(key) && !this.tabs.has(key));
    if (!missing.length) { return; }
    // The workspace index can lag behind the tab snapshot after a restart.
    const readIndex = async () => new Map((await this.listSessions(true))
      .map(session => [createConversationUri(session.sessionId).path, session]));
    let available = await readIndex();
    if (missing.some(key => !available.has(key))) {
      await delay(1500);
      if (this.restoration !== restoration) { return; }
      available = await readIndex();
    }
    for (const key of missing) {
      if (this.restoration !== restoration) { return; }
      this.syncConversationTabs();
      const session = available.get(key);
      if (!session || session.archived || !this.order.includes(key) || this.tabs.has(key) || this.tabOperations.has(key)) { continue; }
      const column = restoration.columns.get(key) ?? this.conversationColumn() ?? vscode.ViewColumn.One;
      try {
        await this.openConversationUri(createConversationUri(key.slice('/local/'.length)), column, true);
      } catch (error) {
        console.error('Codex Dock: Failed to reopen a saved conversation.', error);
      }
    }
  }

  public syncWindowTabs(opened: readonly vscode.Tab[] = []): void {
    const groups = vscode.window.tabGroups;
    const active = groups.activeTabGroup.activeTab;
    const previous = this.tabs;
    this.syncConversationTabs();
    const activeUri = getTabInputUri(active?.input);
    if (this.restoration || this.correcting) {
      this.pendingOpen = undefined;
      return;
    }

    // VS Code may report the new tab before activating its editor group.
    if (opened.length) {
      this.pendingOpen = undefined;
      const tab = opened[0];
      const uri = getTabInputUri(tab.input);
      const key = uri && conversationKey(uri);
      if (opened.length === 1 && uri && key
        && (!previous.has(key) || previous.get(key)?.tab === tab) && !this.tabOperations.has(key)
        && !uri.fragment.startsWith('codex-dock-draft-')) {
        this.pendingOpen = { source: active, tab, uri, prior: tab.group.activeTab, expires: Date.now() + 1000 };
      }
    }

    const pending = this.pendingOpen;
    if (!pending) { return; }
    const { source: origin, tab, uri, prior, expires } = pending;
    const expired = Date.now() >= expires;
    if (!expired && active !== tab && (active === origin || active === prior) && tab.group.tabs.includes(tab)) {
      return;
    }
    this.pendingOpen = undefined;
    const column = this.conversationColumn();
    if (expired || active !== tab || activeUri?.toString() !== uri.toString()
      || column == null || column === tab.group.viewColumn) {
      return;
    }
    void this.openConversationUri(uri, column).catch(error => {
      console.error('Codex Dock: Failed to route the new conversation tab.', error);
      void vscode.window.showErrorMessage(vscode.l10n.t('Codex Dock: {0}', String(error)));
    });
  }

  public syncConversationTabs(): void {
    const previous = this.tabs;
    const current = new Map<string, ConversationTab>();
    const groups = [...vscode.window.tabGroups.all].sort((left, right) => left.viewColumn - right.viewColumn);
    for (const group of groups) {
      const tabs = group.tabs;
      for (const [index, tab] of tabs.entries()) {
        const uri = getTabInputUri(tab.input);
        const key = uri && conversationKey(uri);
        if (!uri || !key) { continue; }
        if (!current.has(key) || (tab.isActive && group.isActive)) {
          current.set(key, { tab, uri, index, tabCount: tabs.length });
        }
      }
    }
    this.tabs = current;

    const restoration = this.restoration;
    const order = new Set<string>();
    for (const key of this.order) {
      const prior = previous.get(key);
      if (current.has(key) || this.tabOperations.get(key)?.kind === 'reload' || this.correcting === key || (restoration && !prior)) {
        order.add(key);
      } else if (prior?.uri.path === '/extension/panel/new') {
        // Editor position preserves opening order without assigning a thread ID to the draft.
        const replacement = [...current].find(([id, entry]) => !previous.has(id) && !this.order.includes(id)
          && isPersistentConversationUri(entry.uri) && (entry.tab === prior.tab || (
            entry.tab.group === prior.tab.group && entry.index === prior.index && entry.tabCount === prior.tabCount)));
        if (replacement) {
          const [id, entry] = replacement;
          order.add(id);
          const desiredColumn = restoration?.columns.get(key);
          if (desiredColumn != null) { restoration?.columns.set(id, desiredColumn); }
          if (restoration?.corrected.has(key)) { restoration.corrected.add(id); }
        }
      }
    }
    for (const key of current.keys()) { order.add(key); }
    const keys = [...order];
    if (keys.length !== this.order.length || keys.some((key, index) => key !== this.order[index])) {
      this.order = keys;
      this.saveTabState('sessionControls.openOrder', keys);
    }

    const entries: [string, vscode.ViewColumn][] = [];
    for (const key of order) {
      const observed = current.get(key)?.tab.group.viewColumn;
      if (restoration && observed != null && !restoration.columns.has(key)) {
        restoration.columns.set(key, observed);
      }
      const awaitingCorrection = restoration && (!restoration.corrected.has(key) || this.correcting === key);
      const column = (awaitingCorrection ? restoration.columns.get(key) : observed) ?? this.columns[key];
      if (column != null) { entries.push([key, column]); }
    }
    const columns = Object.fromEntries(entries);
    if (JSON.stringify(columns) !== JSON.stringify(this.columns)) {
      this.columns = columns;
      this.saveTabState('sessionControls.columns', columns);
    }
    if (restoration?.ready && !this.correcting) { this.restoreNextTab(restoration); }
  }

  private saveTabState(key: string, value: unknown): void {
    void this.workspaceState.update(key, value).then(undefined, error => {
      console.error('Codex Dock: Failed to save conversation tab state.', error);
    });
  }

  private restoreNextTab(restoration: TabRestoration): void {
    for (const key of this.order) {
      const entry = this.tabs.get(key);
      const column = restoration.columns.get(key);
      if (!entry || entry.tab.isDirty || column == null || entry.tab.group.viewColumn === column
        || this.tabOperations.has(key) || restoration.corrected.has(key) || !vscode.window.tabGroups.all.some(group => group.viewColumn === column)) {
        continue;
      }
      restoration.corrected.add(key);
      this.correcting = key;
      void this.openConversationUri(entry.uri, column, true, entry.tab.isPreview).catch(error => {
        console.error('Codex Dock: Failed to restore the conversation tab column.', error);
      }).finally(() => {
        this.correcting = undefined;
        this.syncConversationTabs();
      });
      return;
    }
  }

  private conversationColumn(): vscode.ViewColumn | undefined {
    for (const key of this.order) {
      const entry = this.tabs.get(key);
      if (entry) { return entry.tab.group.viewColumn; }
    }
    return undefined;
  }

  public listSessions(force = false): Promise<readonly CodexSession[]> {
    return this.reader.list(this.getCodexHome(), force);
  }

  public async openSession(session: CodexSession): Promise<void> {
    const uri = createConversationUri(session.sessionId);
    await this.runTabOperation(uri, 'focus', async () => {
      await this.activateOfficialCodex();
      await this.openInConversationGroup(uri);
    });
  }

  public isOpenOrOpening(sessionId: string): boolean {
    const key = createConversationUri(sessionId).path;
    return this.tabs.has(key) || this.tabOperations.has(key);
  }

  public openIds(): string[] {
    return [...this.tabs.values()].filter(entry => isPersistentConversationUri(entry.uri))
      .map(entry => entry.uri.path.slice('/local/'.length));
  }

  public get isRestoring(): boolean {
    return Boolean(this.restoration);
  }

  public activeId(): string | undefined {
    const uri = this.getActiveCodexConversationUri();
    return uri && isPersistentConversationUri(uri) ? uri.path.slice('/local/'.length) : undefined;
  }

  // A /new URI does not identify a thread. Neither creation order nor a
  // matching title proves which draft sent a message. Keep the draft intact.
  public async reloadSessionTab(resource?: unknown, automatic = false): Promise<void> {
    const source = resource === undefined ? this.getActiveCodexConversationUri() : reviveUri(resource);
    if (!source || source.scheme !== 'openai-codex') {
      throw new Error(vscode.l10n.t('Select an open Codex conversation tab to reload it.'));
    }
    const key = source.toString();
    await this.runTabOperation(source, 'reload', async () => {
      const matches = vscode.window.tabGroups.all.flatMap(group => group.tabs)
        .filter(tab => getTabInputUri(tab.input)?.toString() === key);
      const active = vscode.window.tabGroups.activeTabGroup.activeTab;
      const tab = matches.length === 1 ? matches[0] : matches.find(item => item === active);
      if (!tab) { throw new Error(vscode.l10n.t('Select an open Codex conversation tab to reload it.')); }
      const stillOpen = () => vscode.window.tabGroups.all.some(group => group.tabs.includes(tab))
        && getTabInputUri(tab.input)?.toString() === key;
      if (!isPersistentConversationUri(source)) {
        if (automatic) { return; }
        const rows = (await this.listSessions(true)).filter(s => !s.archived);
        const choice = await vscode.window.showQuickPick(rows.map(s => ({
          label: s.title, description: s.workspacePaths?.join(', '), detail: s.sessionId, id: s.sessionId
        })), { title: vscode.l10n.t('Choose a conversation to open. The draft will stay open.') });
        if (choice && stillOpen()) {
          await this.activateOfficialCodex();
          if (stillOpen()) { await this.openConversationUri(createConversationUri(choice.id), tab.group.viewColumn); }
        }
        return;
      }
      await this.activateOfficialCodex(3);
      if (!stillOpen() || (automatic && tab !== vscode.window.tabGroups.activeTabGroup.activeTab)) { return; }
      if (tab.isDirty) {
        if (!automatic) { void vscode.window.showWarningMessage(vscode.l10n.t('Save pending changes before reloading this tab.')); }
        return;
      }
      if (!automatic) {
        const reload = vscode.l10n.t('Reload');
        const answer = await vscode.window.showWarningMessage(
          vscode.l10n.t('Reload this Codex tab? Unsent prompts and attachments may be lost.'), { modal: true }, reload);
        if (answer !== reload || !stillOpen() || tab.isDirty) { return; }
        if (['darwin', 'linux'].includes(process.platform)) {
          try {
            const released = await releaseWriterLock(this.getCodexHome(), source.path.slice('/local/'.length),
              async ({ pid, ids, executable }) => {
                if (!stillOpen() || tab.isDirty) { return false; }
                const stop = vscode.l10n.t('Stop process and reload');
                const choice = await vscode.window.showWarningMessage(
                  vscode.l10n.t('This conversation is in use. Stop Codex process {0}?', String(pid)),
                  { modal: true, detail: vscode.l10n.t('This program may still be working. Stopping its process interrupts all listed conversations.') + '\n\n' + [executable, ...ids].join('\n') }, stop);
                return choice === stop && stillOpen() && !tab.isDirty;
              });
            if (!released || !stillOpen() || tab.isDirty) { return; }
          } catch (error) {
            console.warn('Codex Dock: Failed to release the conversation lock.', error instanceof Error ? error.name : 'Error');
            void vscode.window.showErrorMessage(vscode.l10n.t('Could not verify or release the conversation lock. Close the conversation in the other program, then retry.'));
            return;
          }
        }
      }
      const target = tab.group.viewColumn;
      const previous = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
      if (!await vscode.window.tabGroups.close(tab, true)) { return; }
      const replaced = () => vscode.window.tabGroups.all.some(group => group.tabs.some(other => {
        const uri = getTabInputUri(other.input);
        return !previous.has(other) && uri && conversationKey(uri) === source.path;
      }));
      if (replaced()) { return; }
      try {
        await this.showConversation(source, target);
      } catch (error) {
        console.warn('Codex Dock: Failed to reopen the tab, retrying.', error instanceof Error ? error.name : 'Error');
        await delay(750);
        if (!replaced()) { await this.showConversation(source, target); }
      }
    });
  }

  public async recoverConversationTabsAfterSleep(): Promise<void> {
    const mode = vscode.workspace.getConfiguration('codexSessionManager').get<string>('resumeRecovery', 'manual');
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const source = getTabInputUri(tab?.input);
    if (mode === 'off' || !tab || tab.isDirty || !source || !isPersistentConversationUri(source)) { return; }
    if (mode === 'auto') {
      await delay(1500);
    } else {
      const action = vscode.l10n.t('Reload');
      const result = await vscode.window.showInformationMessage(
        vscode.l10n.t('If this Codex tab failed after sleep, reload it? Unsent input may be lost.'), action);
      if (result !== action) { return; }
    }
    if (tab === vscode.window.tabGroups.activeTabGroup.activeTab && getTabInputUri(tab.input)?.toString() === source.toString()) {
      await this.reloadSessionTab(source, true);
    }
  }

  public async createSession(): Promise<vscode.Uri> {
    await this.activateOfficialCodex();
    // The official command always opens the same `/new` URI, so VS Code focuses
    // an existing draft instead of opening another one. The official Codex
    // route parser intentionally ignores URI fragments; use one only as a
    // per-draft identity. This keeps the official route untouched while letting
    // VS Code create an independent custom-editor tab for each new draft.
    const uri = vscode.Uri.from({
      scheme: 'openai-codex',
      authority: 'route',
      path: '/extension/panel/new',
      fragment: `codex-dock-draft-${randomUUID()}`
    });
    await this.runTabOperation(uri, 'focus', () => this.openInConversationGroup(uri));
    return uri;
  }

  private async openInConversationGroup(uri: vscode.Uri): Promise<void> {
    this.syncConversationTabs();
    const groups = vscode.window.tabGroups;
    const existing = this.tabs.get(uri.path);
    const column = existing?.tab.group.viewColumn ?? this.conversationColumn();
    if (column != null) {
      await this.showConversation(existing?.uri ?? uri, column, false, existing?.tab.isPreview);
    } else {
      const previous = new Set(vscode.window.tabGroups.all);
      await vscode.commands.executeCommand('workbench.action.newGroupRight');
      // The tab group event may arrive after the command resolves on a remote host.
      for (let attempt = 0; attempt < 20 && previous.has(vscode.window.tabGroups.activeTabGroup); attempt++) {
        await delay(50);
      }
      const target = vscode.window.tabGroups.activeTabGroup;
      if (previous.has(target)) {
        throw new Error(vscode.l10n.t('Could not activate the new editor group.'));
      }
      await vscode.commands.executeCommand('workbench.action.lockEditorGroup');
      await this.showConversation(existing?.uri ?? uri, target.viewColumn, false, existing?.tab.isPreview);
    }
  }

  /** Reads the account allowance exposed by the official Codex app-server. */
  public async readUsage(): Promise<CodexUsage> {
    const [limits, account] = await withCodexAppServer(this.getCodexHome(), request => Promise.all([
      request('account/rateLimits/read', {}),
      request('account/read', {})
    ]));
    return parseUsage(limits, account);
  }

  private openConversationUri(uri: vscode.Uri, column: vscode.ViewColumn, preserveFocus = false, preview = false): Promise<void> {
    return this.runTabOperation(uri, preserveFocus ? 'background' : 'focus',
      () => this.showConversation(uri, column, preserveFocus, preview));
  }

  private async runTabOperation(uri: vscode.Uri, kind: TabOperationKind, action: () => Promise<void>): Promise<void> {
    const key = conversationKey(uri) ?? uri.toString();
    const current = this.tabOperations.get(key);
    if (current) {
      await current.done;
      if (kind !== 'focus' || current.kind === 'focus') { return; }
      const active = this.getActiveCodexConversationUri();
      if (!this.tabs.has(key) || (active && conversationKey(active) === key)) { return; }
      // 后台恢复不会激活标签, 手动定位须使用恢复后的实际分栏.
      return this.runTabOperation(uri, 'focus', () => this.openInConversationGroup(uri));
    }

    // 编辑器命令可能同步触发标签事件, 操作须在命令执行前登记.
    let start!: () => void;
    const done = new Promise<void>((resolve, reject) => {
      start = () => {
        try { resolve(action()); } catch (error) { reject(error); }
      };
    }).finally(() => {
      this.tabOperations.delete(key);
      this.syncConversationTabs();
    });
    this.tabOperations.set(key, { kind, done });
    start();
    return done;
  }

  private async showConversation(uri: vscode.Uri, viewColumn: vscode.ViewColumn, preserveFocus = false, preview = false): Promise<void> {
    await vscode.commands.executeCommand('vscode.openWith', uri, 'chatgpt.conversationEditor', {
      viewColumn, preview, preserveFocus
    });
  }

  private getActiveCodexConversationUri(): vscode.Uri | undefined {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    return input ? getTabInputUri(input) : undefined;
  }

  private async activateOfficialCodex(retries = 1): Promise<void> {
    const extension = vscode.extensions.getExtension('openai.chatgpt');
    if (!extension) {
      throw new Error(vscode.l10n.t('OpenAI Codex (openai.chatgpt) is required.'));
    }
    let lastError: unknown;
    for (let attempt = 0; attempt < retries; attempt += 1) {
      try {
        await extension.activate();
        return;
      } catch (error) {
        lastError = error;
        if (attempt + 1 < retries) {
          await delay(750 * (attempt + 1));
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /*
   * Use the app-server bundled with OpenAI Codex for state-changing actions.
   * It keeps archive and rename operations consistent with Codex itself instead
   * of writing undocumented local database files directly.
   */
  public async renameSession(session: CodexSession): Promise<void> {
    const title = await vscode.window.showInputBox({
      title: vscode.l10n.t('Rename Codex session'),
      value: session.title,
      validateInput: (value) => value.trim() ? undefined : vscode.l10n.t('Enter a session name.')
    });
    if (title === undefined || title.trim() === session.title) {
      return;
    }
    await withCodexAppServer(this.getCodexHome(), (request) => request('thread/name/set', {
      threadId: session.sessionId,
      name: title.trim()
    }));
  }

  public async archiveSession(session: CodexSession, mode: 'manual' | { home: string; stillEligible: () => boolean }): Promise<boolean> {
    return withCodexAppServer(this.getCodexHome(), async request => {
      if (mode !== 'manual' && (!await this.reader.isUnchanged(session, mode.home) || !mode.stillEligible())) {
        return false;
      }
      await request('thread/archive', { threadId: session.sessionId });
      return true;
    });
  }

  /** Restores the exact archived row the user selected. */
  public async restoreArchivedSession(session: CodexSession): Promise<void> {
    await withCodexAppServer(this.getCodexHome(), (request) => request('thread/unarchive', { threadId: session.sessionId }));
  }

  public getCodexHome(): string {
    const configuredHome = vscode.workspace
      .getConfiguration('codexSessionManager')
      .get<string>('codexHome', '')
      .trim();
    return configuredHome || process.env.CODEX_HOME || join(homedir(), '.codex');
  }

}

function parseUsage(response: unknown, accountResponse: unknown): CodexUsage {
  const fetchedAt = Date.now();
  const account = isRecord(accountResponse) && isRecord(accountResponse.account) ? accountResponse.account : undefined;
  const accountEmail = account && typeof account.email === 'string' ? account.email : undefined;
  const planType = account && typeof account.planType === 'string' ? account.planType : undefined;
  if (!isRecord(response)) { return { windows: [], fetchedAt, usageBlocked: false, accountEmail, planType }; }
  const rateLimits = isRecord(response.rateLimits) ? response.rateLimits : undefined;
  const byId = isRecord(response.rateLimitsByLimitId) ? response.rateLimitsByLimitId : undefined;
  const buckets = byId
    ? Object.entries(byId).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
    : rateLimits ? [[typeof rateLimits.limitId === 'string' ? rateLimits.limitId : 'codex', rateLimits] as const] : [];
  const windows: CodexUsageWindow[] = [];
  for (const [limitId, bucket] of buckets) {
    const limitName = typeof bucket.limitName === 'string' && bucket.limitName.trim() ? bucket.limitName : limitId;
    for (const [kind, fallback] of [['primary', 'Primary'], ['secondary', 'Secondary']] as const) {
      const window = bucket[kind];
      if (!isRecord(window)) { continue; }
      const used = window.usedPercent;
      const remainingPercent = typeof used === 'number' && Number.isFinite(used) && used >= 0 && used <= 100
        ? Math.floor((100 - used) * 10) / 10 : undefined;
      const duration = typeof window.windowDurationMins === 'number' && window.windowDurationMins > 0
        ? formatDuration(window.windowDurationMins) : fallback;
      const resetsAt = typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) && window.resetsAt > 0
        ? window.resetsAt * 1000 : undefined;
      windows.push({ id: `${limitId}:${kind}`, label: `${limitName} · ${duration}`, remainingPercent, resetsAt });
    }
  }
  return { windows, fetchedAt, usageBlocked: response.ordinaryUsageAllowed === false, accountEmail, planType };
}

function formatDuration(minutes: number): string {
  if (minutes % 1440 === 0) { return `${minutes / 1440}d`; }
  if (minutes % 60 === 0) { return `${minutes / 60}h`; }
  return `${minutes}m`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Revive the plain URI object sent from a local UI to a Remote-SSH host. */
function reviveUri(value: unknown): vscode.Uri | undefined {
  if (value instanceof vscode.Uri) {
    return value;
  }
  if (!isRecord(value) || typeof value.scheme !== 'string' || typeof value.path !== 'string') {
    return undefined;
  }
  return vscode.Uri.from({
    scheme: value.scheme,
    authority: typeof value.authority === 'string' ? value.authority : '',
    path: value.path,
    query: typeof value.query === 'string' ? value.query : '',
    fragment: typeof value.fragment === 'string' ? value.fragment : ''
  });
}

function createConversationUri(sessionId: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: 'openai-codex',
    authority: 'route',
    path: `/local/${sessionId}`
  });
}

/** Only a real thread route is safe to recreate automatically after sleep. */
function isPersistentConversationUri(uri: vscode.Uri): boolean {
  return uri.scheme === 'openai-codex' && /^\/local\/[^/]+$/.test(uri.path);
}

function isConversationGroup(group: vscode.TabGroup): boolean {
  return vscode.window.tabGroups.all.length > 1 && group.tabs.length > 0 && group.tabs.every(tab => {
    const uri = getTabInputUri(tab.input);
    return uri && conversationKey(uri);
  });
}

function conversationKey(uri: vscode.Uri): string | undefined {
  if (isPersistentConversationUri(uri)) { return uri.path; }
  if (uri.scheme === 'openai-codex' && uri.path === '/extension/panel/new') { return uri.toString(); }
  return undefined;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function getTabInputUri(input: unknown): vscode.Uri | undefined {
  return isRecord(input) ? reviveUri(input.uri) : undefined;
}
