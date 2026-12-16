import type { IKeyValueStore } from "../storage/kvStore";
import type {
  ConflictRecord,
  DriveFolderLink,
  GraphSyncState,
  SyncBaselineRecord,
} from "../types/sync";

const LINK_PREFIX = "folderLink:";
const STATE_PREFIX = "syncState:";

export function buildSyncScopeKey(
  graphKey: string,
  accountId: string,
  folderId: string
): string {
  return `${graphKey}::${accountId}::${folderId}`;
}

/**
 * Manages persisted folder links and per-(graph, account, folder) sync state
 * strictly outside the graph directory.
 */
export class SyncStateStore {
  constructor(private readonly store: IKeyValueStore) {}

  async getFolderLink(graphKey: string): Promise<DriveFolderLink | undefined> {
    return this.store.get<DriveFolderLink>(`${LINK_PREFIX}${graphKey}`);
  }

  async setFolderLink(graphKey: string, link: DriveFolderLink): Promise<void> {
    await this.store.set(`${LINK_PREFIX}${graphKey}`, link);
  }

  async clearFolderLink(graphKey: string): Promise<void> {
    await this.store.delete(`${LINK_PREFIX}${graphKey}`);
  }

  async loadState(
    graphKey: string,
    accountId: string,
    folderId: string,
    folderName: string
  ): Promise<GraphSyncState> {
    const scopeKey = buildSyncScopeKey(graphKey, accountId, folderId);
    const existing = await this.store.get<GraphSyncState>(`${STATE_PREFIX}${scopeKey}`);
    if (existing) {
      return {
        ...existing,
        folderName: folderName || existing.folderName,
        baselines: { ...existing.baselines },
        conflicts: [...existing.conflicts],
      };
    }

    return {
      scopeKey,
      graphKey,
      accountId,
      folderId,
      folderName,
      initialized: false,
      baselines: {},
      conflicts: [],
    };
  }

  async saveState(state: GraphSyncState): Promise<void> {
    await this.store.set(`${STATE_PREFIX}${state.scopeKey}`, state);
  }

  async upsertBaseline(
    state: GraphSyncState,
    record: SyncBaselineRecord
  ): Promise<void> {
    state.baselines[record.path] = record;
    await this.saveState(state);
  }

  async removeBaseline(state: GraphSyncState, path: string): Promise<void> {
    delete state.baselines[path];
    await this.saveState(state);
  }

  async recordConflict(state: GraphSyncState, conflict: ConflictRecord): Promise<void> {
    const idx = state.conflicts.findIndex(
      (c) => !c.resolved && c.path === conflict.path && c.reason === conflict.reason
    );
    if (idx >= 0) {
      state.conflicts[idx] = conflict;
    } else {
      state.conflicts.unshift(conflict);
    }
    await this.saveState(state);
  }

  async markConflictResolved(
    graphKey: string,
    accountId: string,
    folderId: string,
    conflictId: string
  ): Promise<GraphSyncState> {
    const state = await this.loadState(graphKey, accountId, folderId, "");
    state.conflicts = state.conflicts.map((c) =>
      c.id === conflictId ? { ...c, resolved: true } : c
    );
    await this.saveState(state);
    return state;
  }

  async clearResolvedConflicts(
    graphKey: string,
    accountId: string,
    folderId: string
  ): Promise<GraphSyncState> {
    const state = await this.loadState(graphKey, accountId, folderId, "");
    state.conflicts = state.conflicts.filter((c) => !c.resolved);
    await this.saveState(state);
    return state;
  }
}
