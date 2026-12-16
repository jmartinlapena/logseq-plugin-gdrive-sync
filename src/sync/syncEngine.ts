import {
  computeRemoteRevision,
  DriveAdapter,
  RemoteVersionConflictError,
} from "../adapters/driveAdapter";
import { GraphAdapter, isPathExcluded, type ExclusionOptions } from "../adapters/graphAdapter";
import { bytesEqual, isValidSha256Hex, sha256Hex } from "../helper/crypto";
import type { SyncStateStore } from "./syncState";
import type {
  ConflictReason,
  ConflictRecord,
  GraphSyncState,
  LocalFileEntry,
  PlannedOperation,
  PluginSyncSettings,
  RemoteFileEntry,
  RemoteTree,
  SyncBaselineRecord,
  SyncPlan,
  SyncProgress,
  SyncRunResult,
} from "../types/sync";

export interface SyncEngineDependencies {
  graphAdapter: GraphAdapter;
  driveAdapter: DriveAdapter;
  stateStore: SyncStateStore;
  nowFn?: () => Date;
}

export interface SyncExecutionOptions {
  settings: PluginSyncSettings;
  accountId: string;
  folderId: string;
  folderName: string;
  /** If true (default), stops and returns `needs-confirmation` on first link so UI can show summary. */
  requireInitialLinkConfirmation?: boolean;
  /** Optional pre-computed plan (e.g. after user confirms first-link preview). */
  approvedPlan?: SyncPlan;
  onProgress?: (progress: SyncProgress) => void;
  onLocalMutation?: () => void;
  signal?: AbortSignal;
}

export function buildConflictCopyPath(originalPath: string, now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(
    now.getHours()
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

  const slash = originalPath.lastIndexOf("/");
  const dir = slash >= 0 ? originalPath.slice(0, slash + 1) : "";
  const fileName = originalPath.slice(slash + 1);
  const dot = fileName.lastIndexOf(".");
  const base = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : "";

  return `${dir}${base} (conflicto Drive ${stamp})${ext}`;
}

function createConflictId(path: string, reason: ConflictReason, now: Date): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${now.getTime()}-${reason}-${path}-${rand}`;
}

function summarizePlan(operations: PlannedOperation[]): SyncPlan["summary"] {
  const summary = {
    uploadNew: 0,
    uploadUpdate: 0,
    downloadNew: 0,
    downloadUpdate: 0,
    converged: 0,
    conflicts: 0,
    deleteLocal: 0,
    deleteRemote: 0,
    skipped: 0,
  };

  for (const op of operations) {
    switch (op.type) {
      case "upload-new":
        summary.uploadNew++;
        break;
      case "upload-update":
        summary.uploadUpdate++;
        break;
      case "download-new":
        summary.downloadNew++;
        break;
      case "download-update":
        summary.downloadUpdate++;
        break;
      case "converge-baseline":
        summary.converged++;
        break;
      case "conflict-preserve-both":
        summary.conflicts++;
        break;
      case "delete-local":
        summary.deleteLocal++;
        break;
      case "delete-remote":
        summary.deleteRemote++;
        break;
      case "skip-ambiguous":
      case "skip-delete-disabled":
        summary.skipped++;
        break;
    }
  }
  return summary;
}

export class SyncEngine {
  private readonly nowFn: () => Date;

  constructor(private readonly deps: SyncEngineDependencies) {
    this.nowFn = deps.nowFn ?? (() => new Date());
  }

  /**
   * Builds a full reconciliation plan by comparing local inventory, full paginated remote
   * inventory, and the persisted common baseline. Does NOT mutate local or remote files.
   */
  async buildPlan(options: SyncExecutionOptions): Promise<{
    plan: SyncPlan;
    state: GraphSyncState;
    localFiles: Map<string, LocalFileEntry>;
    remoteTree: RemoteTree;
  }> {
    const { graphAdapter, driveAdapter, stateStore } = this.deps;
    const { settings, accountId, folderId, folderName, onProgress, signal } = options;

    this.throwIfAborted(signal);

    const exclusionOptions: ExclusionOptions = {
      syncLogseqConfigFiles: settings.syncLogseqConfigFiles,
      excludePatterns: settings.excludePatterns,
    };

    const state = await stateStore.loadState(
      graphAdapter.graph.key,
      accountId,
      folderId,
      folderName
    );
    const isInitialLink = !state.initialized;

    onProgress?.({
      phase: "scanning-local",
      message: "Inventariando archivos locales del grafo…",
      completed: 0,
      total: 0,
    });
    const localFiles = await graphAdapter.listFiles(exclusionOptions);
    this.throwIfAborted(signal);

    onProgress?.({
      phase: "scanning-remote",
      message: "Listando carpeta vinculada en Google Drive…",
      completed: 0,
      total: 0,
    });
    const remoteTree = await driveAdapter.listTree(folderId, {
      shouldSkip: (relPath, isFolder) => isPathExcluded(relPath, isFolder, exclusionOptions),
      onProgress: (folders, items) => {
        onProgress?.({
          phase: "scanning-remote",
          message: `Explorando Drive (${folders} carpetas, ${items} elementos)…`,
          completed: items,
          total: items,
        });
      },
      signal,
    });

    if (!remoteTree.complete) {
      throw new Error(
        "El listado remoto de Google Drive fue incompleto. Se aborta para no interpretar archivos ausentes como borrados."
      );
    }
    this.throwIfAborted(signal);

    onProgress?.({
      phase: "planning",
      message: "Comparando inventario local y remoto con la base común…",
      completed: 0,
      total: 0,
    });

    const warnings: string[] = [...remoteTree.warnings];
    const operations: PlannedOperation[] = [];
    const maxBytes = settings.maxFileSizeMB > 0 ? settings.maxFileSizeMB * 1024 * 1024 : 0;

    // 1. Protect against duplicate remote names and remote case-only collisions
    const blockedLowerPaths = new Set<string>();
    const ambiguousPaths = new Map<string, { reason: ConflictReason; detail: string }>();

    for (const dup of remoteTree.duplicates) {
      blockedLowerPaths.add(dup.path.toLowerCase());
      ambiguousPaths.set(dup.path, {
        reason: "duplicate-remote-name",
        detail: `Existen ${dup.files.length} archivos en Drive con la misma ruta "${dup.path}". Renombra o elimina la copia extra en Drive.`,
      });
    }

    for (const collision of remoteTree.caseCollisions) {
      blockedLowerPaths.add(collision.lowerPath);
      for (const p of collision.paths) {
        ambiguousPaths.set(p, {
          reason: "case-collision-windows",
          detail: `Colisión de mayúsculas/minúsculas en Drive: ${collision.paths.join(
            " vs "
          )}. En Windows no se puede sobrescribir automáticamente.`,
        });
      }
    }

    // 2. Detect local vs remote case-only differences (Windows NTFS case-insensitive hazard)
    const localByLower = new Map<string, string>();
    for (const lp of localFiles.keys()) {
      localByLower.set(lp.toLowerCase(), lp);
    }
    for (const rp of remoteTree.files.keys()) {
      const lower = rp.toLowerCase();
      const matchingLocal = localByLower.get(lower);
      if (matchingLocal && matchingLocal !== rp) {
        blockedLowerPaths.add(lower);
        const detail = `Diferencia solo de mayúsculas/minúsculas entre Windows ("${matchingLocal}") y Drive ("${rp}"). Resuélvelo manualmente para evitar sobrescrituras en Windows.`;
        warnings.push(detail);
        ambiguousPaths.set(matchingLocal, { reason: "case-collision-windows", detail });
        ambiguousPaths.set(rp, { reason: "case-collision-windows", detail });
      }
    }

    for (const [path, info] of ambiguousPaths.entries()) {
      operations.push({
        path,
        type: "skip-ambiguous",
        reason: info.detail,
        conflictReason: info.reason,
        local: localFiles.get(path),
        remote: remoteTree.files.get(path),
        baseline: state.baselines[path],
      });
    }

    // 3. Plan reconciliation for all non-ambiguous paths
    const allPaths = Array.from(
      new Set([
        ...localFiles.keys(),
        ...remoteTree.files.keys(),
        ...Object.keys(state.baselines),
      ])
    ).sort();

    for (const path of allPaths) {
      this.throwIfAborted(signal);
      if (blockedLowerPaths.has(path.toLowerCase())) continue;
      if (isPathExcluded(path, false, exclusionOptions)) continue;

      const local = localFiles.get(path);
      const remote = remoteTree.files.get(path);
      const baseline = state.baselines[path];

      if (maxBytes > 0 && ((local && local.size > maxBytes) || (remote && remote.size > maxBytes))) {
        warnings.push(
          `Se omitió "${path}" porque supera el tamaño máximo configurado (${settings.maxFileSizeMB} MB).`
        );
        continue;
      }

      if (local && remote) {
        const op = await this.planBothPresent(path, local, remote, baseline, isInitialLink, signal);
        if (op) operations.push(op);
      } else if (local && !remote) {
        const op = await this.planLocalOnly(path, local, baseline, settings.propagateDeletes);
        if (op) operations.push(op);
      } else if (!local && remote) {
        const op = this.planRemoteOnly(path, remote, baseline, settings.propagateDeletes);
        if (op) operations.push(op);
      } else if (!local && !remote && baseline) {
        // Removed on both sides; baseline will be cleaned during apply
        operations.push({
          path,
          type: "converge-baseline",
          reason: "Eliminado en ambos lados; se limpia la entrada de base común.",
          baseline,
        });
      }
    }

    const plan: SyncPlan = {
      isInitialLink,
      createdAt: this.nowFn().toISOString(),
      operations,
      warnings,
      summary: summarizePlan(operations),
    };

    return { plan, state, localFiles, remoteTree };
  }

  private async planBothPresent(
    path: string,
    local: LocalFileEntry,
    remote: RemoteFileEntry,
    baseline: SyncBaselineRecord | undefined,
    isInitialLink: boolean,
    signal?: AbortSignal
  ): Promise<PlannedOperation | null> {
    if (!baseline) {
      const sameContent = await this.areLocalAndRemoteIdentical(path, local, remote, signal);
      if (sameContent) {
        return {
          path,
          type: "converge-baseline",
          reason: isInitialLink
            ? "Archivo idéntico en ambos lados durante la primera vinculación; se registra en la base común."
            : "Ambos lados tienen el mismo contenido; se registra convergencia.",
          local,
          remote,
        };
      }
      return {
        path,
        type: "conflict-preserve-both",
        reason: isInitialLink
          ? "Contenido distinto en la misma ruta durante la primera vinculación (no se decide por fecha)."
          : "Archivo presente en ambos lados sin base común y con contenido distinto.",
        conflictReason: isInitialLink ? "initial-content-mismatch" : "both-modified",
        local,
        remote,
      };
    }

    const localChanged = await this.hasLocalChanged(path, local, baseline);
    const remoteChanged = this.hasRemoteChanged(remote, baseline);

    if (!localChanged && !remoteChanged) {
      return null;
    }

    if (localChanged && !remoteChanged) {
      return {
        path,
        type: "upload-update",
        reason: "Modificado solo en Windows.",
        local,
        remote,
        baseline,
      };
    }

    if (!localChanged && remoteChanged) {
      return {
        path,
        type: "download-update",
        reason: "Modificado solo en Google Drive.",
        local,
        remote,
        baseline,
      };
    }

    // Both sides changed since last baseline: check whether they converged to identical bytes
    const converged = await this.areLocalAndRemoteIdentical(path, local, remote, signal);
    if (converged) {
      return {
        path,
        type: "converge-baseline",
        reason: "Ambos lados cambiaron al mismo contenido; se registra convergencia sin conflicto.",
        local,
        remote,
        baseline,
      };
    }

    return {
      path,
      type: "conflict-preserve-both",
      reason: "Editado en ambos lados con contenido distinto desde la última base común.",
      conflictReason: "both-modified",
      local,
      remote,
      baseline,
    };
  }

  private async planLocalOnly(
    path: string,
    local: LocalFileEntry,
    baseline: SyncBaselineRecord | undefined,
    propagateDeletes: boolean
  ): Promise<PlannedOperation> {
    if (!baseline) {
      return {
        path,
        type: "upload-new",
        reason: "Archivo nuevo en Windows.",
        local,
      };
    }

    const localChanged = await this.hasLocalChanged(path, local, baseline);
    if (!propagateDeletes) {
      if (localChanged) {
        return {
          path,
          type: "upload-new",
          reason:
            "Modificado en Windows mientras falta en Drive (borrados desactivados; se vuelve a subir).",
          local,
          baseline,
        };
      }
      return {
        path,
        type: "skip-delete-disabled",
        reason:
          "Falta en Google Drive pero la propagación de borrados está desactivada; se conserva en Windows.",
        local,
        baseline,
      };
    }

    if (localChanged) {
      return {
        path,
        type: "conflict-preserve-both",
        reason:
          "Borrado en Google Drive pero editado en Windows. Se conservará la versión local y se notificará el conflicto.",
        conflictReason: "delete-vs-modify",
        local,
        baseline,
      };
    }

    return {
      path,
      type: "delete-local",
      reason: "Borrado en Google Drive y sin cambios locales.",
      local,
      baseline,
    };
  }

  private planRemoteOnly(
    path: string,
    remote: RemoteFileEntry,
    baseline: SyncBaselineRecord | undefined,
    propagateDeletes: boolean
  ): PlannedOperation {
    if (!baseline) {
      return {
        path,
        type: "download-new",
        reason: "Archivo nuevo en Google Drive.",
        remote,
      };
    }

    const remoteChanged = this.hasRemoteChanged(remote, baseline);
    if (!propagateDeletes) {
      if (remoteChanged) {
        return {
          path,
          type: "download-new",
          reason:
            "Modificado en Drive mientras falta en Windows (borrados desactivados; se vuelve a descargar).",
          remote,
          baseline,
        };
      }
      return {
        path,
        type: "skip-delete-disabled",
        reason:
          "Falta en Windows pero la propagación de borrados está desactivada; se conserva en Drive.",
        remote,
        baseline,
      };
    }

    if (remoteChanged) {
      return {
        path,
        type: "conflict-preserve-both",
        reason:
          "Borrado en Windows pero editado en Google Drive. Se descargará la versión remota y se notificará el conflicto.",
        conflictReason: "delete-vs-modify",
        remote,
        baseline,
      };
    }

    return {
      path,
      type: "delete-remote",
      reason: "Borrado en Windows y sin cambios en Drive (se enviará a la papelera de Drive).",
      remote,
      baseline,
    };
  }

  private async hasLocalChanged(
    path: string,
    local: LocalFileEntry,
    baseline: SyncBaselineRecord
  ): Promise<boolean> {
    if (local.size === baseline.localSize && local.mtimeMs === baseline.localMtimeMs) {
      return false;
    }
    const currentHash = await this.deps.graphAdapter.hashFile(path);
    return currentHash !== baseline.localSha256;
  }

  private hasRemoteChanged(remote: RemoteFileEntry, baseline: SyncBaselineRecord): boolean {
    if (remote.id !== baseline.remoteId) return true;
    if (
      isValidSha256Hex(remote.sha256Checksum) &&
      remote.sha256Checksum.toLowerCase() === baseline.localSha256.toLowerCase()
    ) {
      return false;
    }
    return computeRemoteRevision(remote) !== baseline.remoteVersion;
  }

  private async areLocalAndRemoteIdentical(
    path: string,
    local: LocalFileEntry,
    remote: RemoteFileEntry,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (local.size !== remote.size) return false;

    const localHash = await this.deps.graphAdapter.hashFile(path);
    if (isValidSha256Hex(remote.sha256Checksum)) {
      return localHash.toLowerCase() === remote.sha256Checksum.toLowerCase();
    }

    const remoteBytes = await this.deps.driveAdapter.downloadFile(remote.id, signal);
    const remoteHash = await sha256Hex(remoteBytes);
    return localHash.toLowerCase() === remoteHash.toLowerCase();
  }

  /**
   * Executes a full sync cycle. On first link (`!state.initialized`), returns
   * `status: "needs-confirmation"` with the `SyncPlan` unless `approvedPlan` is supplied
   * or `requireInitialLinkConfirmation === false`.
   */
  async runSync(options: SyncExecutionOptions): Promise<SyncRunResult> {
    const startedAt = this.nowFn().toISOString();
    const { graphAdapter, driveAdapter, stateStore } = this.deps;

    const { plan, state, localFiles, remoteTree } = await this.buildPlan(options);

    const mustConfirm =
      plan.isInitialLink &&
      options.requireInitialLinkConfirmation !== false &&
      !options.approvedPlan;

    if (mustConfirm) {
      return {
        status: "needs-confirmation",
        isInitialLink: true,
        startedAt,
        finishedAt: this.nowFn().toISOString(),
        uploaded: 0,
        downloaded: 0,
        converged: 0,
        deletedLocal: 0,
        deletedRemote: 0,
        conflicts: [],
        warnings: plan.warnings,
        errors: [],
        plan,
      };
    }

    const result: SyncRunResult = {
      status: "success",
      isInitialLink: plan.isInitialLink,
      startedAt,
      finishedAt: startedAt,
      uploaded: 0,
      downloaded: 0,
      converged: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      conflicts: [],
      warnings: [...plan.warnings],
      errors: [],
      plan,
    };

    const totalOps = plan.operations.length;
    let completed = 0;
    let localMutated = false;

    state.lastSyncAt = startedAt;
    await stateStore.saveState(state);

    for (const op of plan.operations) {
      if (options.signal?.aborted) {
        result.status = "cancelled";
        result.finishedAt = this.nowFn().toISOString();
        await stateStore.saveState(state);
        return result;
      }

      options.onProgress?.({
        phase: "applying",
        message: `Procesando ${op.path} (${completed + 1}/${totalOps})…`,
        completed,
        total: totalOps,
      });

      try {
        switch (op.type) {
          case "converge-baseline": {
            if (op.local && op.remote) {
              const { snapshot } = await graphAdapter.readFileWithHash(op.path);
              await this.saveConfirmedBaseline(state, op.path, snapshot, op.remote);
              result.converged++;
            } else if (!op.local && !op.remote && op.baseline) {
              await stateStore.removeBaseline(state, op.path);
              result.converged++;
            }
            break;
          }

          case "upload-new": {
            const { bytes, snapshot } = await graphAdapter.readFileWithHash(op.path);
            const parentId = await driveAdapter.ensureRemoteFolderPath(
              op.path,
              remoteTree.folders,
              options.folderId,
              options.signal
            );
            const fileName = op.path.split("/").pop()!;
            const created = await driveAdapter.createFile(
              fileName,
              parentId,
              op.path,
              bytes,
              options.signal
            );
            remoteTree.files.set(op.path, created);
            await this.saveConfirmedBaseline(state, op.path, snapshot, created);
            result.uploaded++;
            break;
          }

          case "upload-update": {
            if (!op.remote) throw new Error(`Falta referencia remota para actualizar "${op.path}"`);
            const { bytes, snapshot } = await graphAdapter.readFileWithHash(op.path);
            try {
              const updated = await driveAdapter.updateFile(op.remote.id, op.path, bytes, {
                expectedRemote: op.remote,
                signal: options.signal,
              });
              remoteTree.files.set(op.path, updated);
              await this.saveConfirmedBaseline(state, op.path, snapshot, updated);
              result.uploaded++;
            } catch (err) {
              if (err instanceof RemoteVersionConflictError) {
                const latestRemote = await driveAdapter.getFile(
                  op.remote.id,
                  op.path,
                  options.signal
                );
                const conflict = await this.preserveBothVersions(
                  op.path,
                  latestRemote,
                  "remote-modified-during-sync",
                  err.message,
                  state,
                  localFiles,
                  remoteTree,
                  options
                );
                result.conflicts.push(conflict);
                localMutated = true;
              } else {
                throw err;
              }
            }
            break;
          }

          case "download-new":
          case "download-update": {
            if (!op.remote) throw new Error(`Falta archivo remoto para descargar "${op.path}"`);
            // Verify local did not change between scan and download overwrite
            if (op.local) {
              const currentStat = await graphAdapter.stat(op.path);
              if (
                currentStat &&
                (currentStat.mtimeMs !== op.local.mtimeMs || currentStat.size !== op.local.size)
              ) {
                const conflict = await this.preserveBothVersions(
                  op.path,
                  op.remote,
                  "local-modified-during-sync",
                  `El archivo local "${op.path}" cambió mientras se descargaba la versión de Drive.`,
                  state,
                  localFiles,
                  remoteTree,
                  options
                );
                result.conflicts.push(conflict);
                localMutated = true;
                break;
              }
            }

            const remoteBytes = await driveAdapter.downloadFile(op.remote.id, options.signal);
            const sha = await sha256Hex(remoteBytes);
            options.onLocalMutation?.();
            const written = await graphAdapter.writeFileAtomic(op.path, remoteBytes);
            localMutated = true;
            await this.saveConfirmedBaseline(
              state,
              op.path,
              { ...written, sha256: sha },
              op.remote
            );
            result.downloaded++;
            break;
          }

          case "conflict-preserve-both": {
            if (op.conflictReason === "delete-vs-modify") {
              if (op.local && !op.remote) {
                // Deleted remotely, edited locally -> preserve local edit by re-uploading and flagging conflict
                const { bytes, snapshot } = await graphAdapter.readFileWithHash(op.path);
                const parentId = await driveAdapter.ensureRemoteFolderPath(
                  op.path,
                  remoteTree.folders,
                  options.folderId,
                  options.signal
                );
                const fileName = op.path.split("/").pop()!;
                const recreated = await driveAdapter.createFile(
                  fileName,
                  parentId,
                  op.path,
                  bytes,
                  options.signal
                );
                remoteTree.files.set(op.path, recreated);
                await this.saveConfirmedBaseline(state, op.path, snapshot, recreated);
                const conflict: ConflictRecord = {
                  id: createConflictId(op.path, "delete-vs-modify", this.nowFn()),
                  path: op.path,
                  reason: "delete-vs-modify",
                  detectedAt: this.nowFn().toISOString(),
                  remoteFileId: recreated.id,
                  detail: op.reason,
                  resolved: false,
                };
                await stateStore.recordConflict(state, conflict);
                result.conflicts.push(conflict);
              } else if (!op.local && op.remote) {
                // Deleted locally, edited remotely -> restore remote edit and flag conflict
                const remoteBytes = await driveAdapter.downloadFile(op.remote.id, options.signal);
                const sha = await sha256Hex(remoteBytes);
                options.onLocalMutation?.();
                const written = await graphAdapter.writeFileAtomic(op.path, remoteBytes);
                localMutated = true;
                await this.saveConfirmedBaseline(
                  state,
                  op.path,
                  { ...written, sha256: sha },
                  op.remote
                );
                const conflict: ConflictRecord = {
                  id: createConflictId(op.path, "delete-vs-modify", this.nowFn()),
                  path: op.path,
                  reason: "delete-vs-modify",
                  detectedAt: this.nowFn().toISOString(),
                  remoteFileId: op.remote.id,
                  detail: op.reason,
                  resolved: false,
                };
                await stateStore.recordConflict(state, conflict);
                result.conflicts.push(conflict);
              }
            } else if (op.remote) {
              const conflict = await this.preserveBothVersions(
                op.path,
                op.remote,
                op.conflictReason ?? "both-modified",
                op.reason,
                state,
                localFiles,
                remoteTree,
                options
              );
              result.conflicts.push(conflict);
              localMutated = true;
            }
            break;
          }

          case "delete-local": {
            options.onLocalMutation?.();
            await graphAdapter.deleteFile(op.path);
            localMutated = true;
            await stateStore.removeBaseline(state, op.path);
            result.deletedLocal++;
            break;
          }

          case "delete-remote": {
            if (!op.remote) throw new Error(`Falta archivo remoto para enviar a papelera "${op.path}"`);
            await driveAdapter.trashFile(op.remote.id, options.signal);
            await stateStore.removeBaseline(state, op.path);
            result.deletedRemote++;
            break;
          }

          case "skip-ambiguous": {
            const conflict: ConflictRecord = {
              id: createConflictId(
                op.path,
                op.conflictReason ?? "duplicate-remote-name",
                this.nowFn()
              ),
              path: op.path,
              reason: op.conflictReason ?? "duplicate-remote-name",
              detectedAt: this.nowFn().toISOString(),
              remoteFileId: op.remote?.id,
              detail: op.reason,
              resolved: false,
            };
            await stateStore.recordConflict(state, conflict);
            result.conflicts.push(conflict);
            break;
          }

          case "skip-delete-disabled": {
            result.warnings.push(`${op.path}: ${op.reason}`);
            break;
          }
        }
      } catch (err) {
        result.errors.push(`${op.path}: ${(err as Error).message}`);
      }

      completed++;
    }

    if (localMutated) {
      options.onProgress?.({
        phase: "refreshing",
        message: "Actualizando índice de Logseq…",
        completed: totalOps,
        total: totalOps,
      });
      await graphAdapter.refreshLogseq();
    }

    const finishedAt = this.nowFn().toISOString();
    result.finishedAt = finishedAt;

    if (result.errors.length > 0) {
      result.status = "partial";
      state.lastError = result.errors[0];
    } else if (result.conflicts.length > 0) {
      result.status = "conflicts";
      state.initialized = true;
      state.lastSuccessAt = finishedAt;
      state.lastError = undefined;
    } else {
      result.status = "success";
      state.initialized = true;
      state.lastSuccessAt = finishedAt;
      state.lastError = undefined;
    }

    await stateStore.saveState(state);
    options.onProgress?.({
      phase: "idle",
      message: "Sincronización finalizada",
      completed: totalOps,
      total: totalOps,
    });

    return result;
  }

  /**
   * Preserves BOTH versions on divergence:
   * - Local stays at `path` and is uploaded to Drive as the latest version of `path`.
   * - Remote's differing bytes are saved beside it as `<name> (conflicto Drive ...)<ext>`,
   *   uploaded to Drive too, and recorded in `state.conflicts` so neither Windows nor Android loses data.
   */
  private async preserveBothVersions(
    path: string,
    remote: RemoteFileEntry,
    reason: ConflictReason,
    detail: string,
    state: GraphSyncState,
    localFiles: Map<string, LocalFileEntry>,
    remoteTree: RemoteTree,
    options: SyncExecutionOptions
  ): Promise<ConflictRecord> {
    const { graphAdapter, driveAdapter, stateStore } = this.deps;
    const { bytes: localBytes, snapshot: localSnap } = await graphAdapter.readFileWithHash(path);
    const remoteBytes = await driveAdapter.downloadFile(remote.id, options.signal);

    // Final safety check: if they turned out byte-identical, just converge without creating duplicate
    if (bytesEqual(localBytes, remoteBytes)) {
      await this.saveConfirmedBaseline(state, path, localSnap, remote);
      return {
        id: createConflictId(path, reason, this.nowFn()),
        path,
        reason,
        detectedAt: this.nowFn().toISOString(),
        remoteFileId: remote.id,
        detail: "El contenido coincidió exactamente al re-comprobar; se unificó la base común.",
        resolved: true,
      };
    }

    let copyPath = buildConflictCopyPath(path, this.nowFn());
    let attempt = 1;
    while (localFiles.has(copyPath) || remoteTree.files.has(copyPath)) {
      copyPath = buildConflictCopyPath(path, new Date(this.nowFn().getTime() + attempt * 1000));
      attempt++;
    }

    // 1. Write remote's version locally as conflict copy
    options.onLocalMutation?.();
    const copyWritten = await graphAdapter.writeFileAtomic(copyPath, remoteBytes);
    const copySha = await sha256Hex(remoteBytes);

    // 2. Upload conflict copy to Drive so Android also gets both versions
    const parentId = await driveAdapter.ensureRemoteFolderPath(
      copyPath,
      remoteTree.folders,
      options.folderId,
      options.signal
    );
    const copyFileName = copyPath.split("/").pop()!;
    const uploadedCopy = await driveAdapter.createFile(
      copyFileName,
      parentId,
      copyPath,
      remoteBytes,
      options.signal
    );
    remoteTree.files.set(copyPath, uploadedCopy);
    localFiles.set(copyPath, copyWritten);
    await this.saveConfirmedBaseline(
      state,
      copyPath,
      { ...copyWritten, sha256: copySha },
      uploadedCopy
    );

    // 3. Upload local's version to the original remote file ID so both sides stay aligned
    const updatedOriginal = await driveAdapter.updateFile(remote.id, path, localBytes, {
      signal: options.signal,
    });
    remoteTree.files.set(path, updatedOriginal);
    await this.saveConfirmedBaseline(state, path, localSnap, updatedOriginal);

    const conflict: ConflictRecord = {
      id: createConflictId(path, reason, this.nowFn()),
      path,
      reason,
      detectedAt: this.nowFn().toISOString(),
      conflictCopyPath: copyPath,
      remoteFileId: updatedOriginal.id,
      detail,
      resolved: false,
    };
    await stateStore.recordConflict(state, conflict);
    return conflict;
  }

  private async saveConfirmedBaseline(
    state: GraphSyncState,
    path: string,
    local: { sha256: string; size: number; mtimeMs: number },
    remote: RemoteFileEntry
  ): Promise<void> {
    const record: SyncBaselineRecord = {
      path,
      remoteId: remote.id,
      remoteVersion: computeRemoteRevision(remote),
      remoteMd5: remote.md5Checksum,
      remoteSha256: remote.sha256Checksum,
      remoteModifiedTime: remote.modifiedTime,
      localSha256: local.sha256,
      localSize: local.size,
      localMtimeMs: local.mtimeMs,
      syncedAt: this.nowFn().toISOString(),
    };
    await this.deps.stateStore.upsertBaseline(state, record);
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new Error("Sincronización cancelada");
    }
  }
}
