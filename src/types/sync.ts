export type OAuthScopeMode = "drive.file" | "drive";

export interface GraphInfo {
  /** Stable identifier for the graph (normalized url or path). */
  key: string;
  name: string;
  path: string;
  url: string;
}

export interface LocalFileEntry {
  /** Normalized POSIX relative path from graph root (e.g. "pages/Inbox.md"). */
  path: string;
  size: number;
  mtimeMs: number;
}

export interface LocalFileSnapshot extends LocalFileEntry {
  sha256: string;
}

export interface RemoteFileEntry {
  id: string;
  name: string;
  /** Normalized POSIX relative path from linked Drive root folder. */
  path: string;
  mimeType: string;
  size: number;
  modifiedTime: string;
  md5Checksum?: string;
  sha256Checksum?: string;
  version?: string;
  trashed?: boolean;
}

export interface DuplicateRemoteEntry {
  path: string;
  files: RemoteFileEntry[];
}

export interface CaseCollisionEntry {
  lowerPath: string;
  paths: string[];
  source: "remote" | "local-vs-remote";
}

export interface RemoteTree {
  rootFolderId: string;
  files: Map<string, RemoteFileEntry>;
  folders: Map<string, string>;
  duplicates: DuplicateRemoteEntry[];
  caseCollisions: CaseCollisionEntry[];
  warnings: string[];
  complete: boolean;
}

/** Last confirmed common baseline for a single relative path. */
export interface SyncBaselineRecord {
  path: string;
  remoteId: string;
  remoteVersion: string;
  remoteMd5?: string;
  remoteSha256?: string;
  remoteModifiedTime: string;
  localSha256: string;
  localSize: number;
  localMtimeMs: number;
  syncedAt: string;
}

export type ConflictReason =
  | "initial-content-mismatch"
  | "both-modified"
  | "duplicate-remote-name"
  | "case-collision-windows"
  | "remote-modified-during-sync"
  | "local-modified-during-sync"
  | "delete-vs-modify";

export interface ConflictRecord {
  id: string;
  path: string;
  reason: ConflictReason;
  detectedAt: string;
  conflictCopyPath?: string;
  remoteFileId?: string;
  detail: string;
  resolved: boolean;
}

export interface GraphSyncState {
  /** Scope key: `${graphKey}::${accountId}::${folderId}` */
  scopeKey: string;
  graphKey: string;
  accountId: string;
  folderId: string;
  folderName: string;
  initialized: boolean;
  lastSyncAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
  baselines: Record<string, SyncBaselineRecord>;
  conflicts: ConflictRecord[];
}

export type SyncOperationType =
  | "upload-new"
  | "upload-update"
  | "download-new"
  | "download-update"
  | "converge-baseline"
  | "conflict-preserve-both"
  | "delete-local"
  | "delete-remote"
  | "skip-ambiguous"
  | "skip-delete-disabled";

export interface PlannedOperation {
  path: string;
  type: SyncOperationType;
  reason: string;
  local?: LocalFileEntry;
  remote?: RemoteFileEntry;
  baseline?: SyncBaselineRecord;
  conflictReason?: ConflictReason;
}

export interface SyncPlan {
  isInitialLink: boolean;
  createdAt: string;
  operations: PlannedOperation[];
  warnings: string[];
  summary: {
    uploadNew: number;
    uploadUpdate: number;
    downloadNew: number;
    downloadUpdate: number;
    converged: number;
    conflicts: number;
    deleteLocal: number;
    deleteRemote: number;
    skipped: number;
  };
}

export interface SyncRunResult {
  status: "success" | "partial" | "conflicts" | "cancelled" | "needs-confirmation" | "error";
  isInitialLink: boolean;
  startedAt: string;
  finishedAt: string;
  uploaded: number;
  downloaded: number;
  converged: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: ConflictRecord[];
  warnings: string[];
  errors: string[];
  plan?: SyncPlan;
}

export interface SyncProgress {
  phase: "scanning-local" | "scanning-remote" | "planning" | "applying" | "refreshing" | "idle";
  message: string;
  completed: number;
  total: number;
}

export interface GoogleAccountInfo {
  accountId: string;
  email: string;
  displayName: string;
}

export interface DriveFolderLink {
  folderId: string;
  folderName: string;
  driveId?: string;
  canEdit: boolean;
  linkedAt: string;
}

export interface GraphProbeResult {
  ok: boolean;
  graphName: string;
  graphPath: string;
  backendName: string;
  markdownWriteReadOk: boolean;
  binaryWriteReadOk: boolean;
  logseqVisibleOk: boolean;
  cleanedUp: boolean;
  details: string[];
}

export interface AndroidVisibilityProbeResult {
  ok: boolean;
  scopeUsed: OAuthScopeMode;
  folderId: string;
  folderName: string;
  totalFilesVisible: number;
  sampleFiles: Array<{
    path: string;
    id: string;
    size: number;
    modifiedTime: string;
  }>;
  warnings: string[];
  recommendation: string;
}

export interface PluginSyncSettings {
  autoSyncOnStartup: boolean;
  autoSyncOnFocus: boolean;
  autoSyncOnGraphChange: boolean;
  autoSyncOnChange: boolean;
  autoSyncDelaySeconds: number;
  periodicSync: boolean;
  periodicSyncIntervalSeconds: number;
  autoSyncOnHidden: boolean;
  checkWhenDBChanged: boolean;
  propagateDeletes: boolean;
  syncLogseqConfigFiles: boolean;
  maxFileSizeMB: number;
  excludePatterns: string;
  oauthScopeMode: OAuthScopeMode;
  oauthRedirectUri: string;
}
