import type { Memento } from 'vscode';
import type { CodexSessionClient } from './codexCompanionClient';
import type { CodexSession } from './types';
import type { WorkspaceBindingStore } from './workspaceBindingStore';

export function createAutomaticArchive(
  sessions: CodexSessionClient,
  bindings: WorkspaceBindingStore,
  state: Memento,
  archiveDays: () => number,
  onChanged: () => Promise<void>,
  onError: (error: unknown) => void
) {
  const restoredAt = state.get<Record<string, number>>('sessionControls.restoredAt', {});
  let nextArchiveCheck = 0;
  let archiving = false;
  const check = async (): Promise<void> => {
    if (archiving || Date.now() < nextArchiveCheck) { return; }
    const days = archiveDays();
    const workspace = bindings.getCurrentWorkspaceHash();
    if (!workspace || sessions.isRestoring || !Number.isInteger(days) || days <= 0) { return; }
    const home = sessions.getCodexHome();
    archiving = true;
    nextArchiveCheck = Date.now() + 60 * 60 * 1000;
    const cutoff = Date.now() - days * 86400000;
    const due = (row: CodexSession) => !row.archived && (row.turnStatus === 'ended' || row.turnStatus === 'error')
      && (row.updatedAt ?? Infinity) < cutoff && (restoredAt[row.sessionId] ?? 0) < cutoff
      && !bindings.isPinned(row.sessionId) && !sessions.isOpenOrOpening(row.sessionId);
    const sameScope = () => !sessions.isRestoring && archiveDays() === days && sessions.getCodexHome() === home
      && bindings.getCurrentWorkspaceHash() === workspace;
    let changed = false;
    try {
      for (const row of bindings.filterWorkspace(await sessions.listSessions(true))) {
        if (!due(row)) { continue; }
        if (!sameScope()) { break; }
        try {
          if (await sessions.archiveSession(row, {
            home,
            stillEligible: () => sameScope() && due(row) && bindings.filterWorkspace([row]).length > 0
          })) { changed = true; }
        } catch (error) {
          console.error('Codex Dock: Automatic archive failed.');
          onError(error);
        }
      }
    } catch (error) {
      onError(error);
    } finally {
      archiving = false;
      if (changed) { await onChanged(); }
    }
  };

  return {
    check,
    resetSchedule() { nextArchiveCheck = 0; },
    async restore(session: CodexSession) {
      await sessions.restoreArchivedSession(session);
      restoredAt[session.sessionId] = Date.now();
      await state.update('sessionControls.restoredAt', restoredAt);
    }
  };
}
