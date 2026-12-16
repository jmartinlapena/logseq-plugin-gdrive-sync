import {
  DriveAdapter,
  type DriveFolderItem,
} from "../adapters/driveAdapter";
import {
  createLogseqHostBridge,
  FileSystemAccessBackend,
  GraphAdapter,
  isPathExcluded,
  MemoryGraphBackend,
  type IGraphFileBackend,
} from "../adapters/graphAdapter";
import {
  OAuthManager,
  type OAuthStatus,
  type PreparedAuthorization,
} from "../auth/oauthManager";
import { createDefaultKeyValueStore, type IKeyValueStore } from "../storage/kvStore";
import { SyncCoordinator, type CoordinatorRequest } from "../sync/syncCoordinator";
import { SyncEngine } from "../sync/syncEngine";
import { SyncStateStore } from "../sync/syncState";
import type {
  AndroidVisibilityProbeResult,
  DriveFolderLink,
  GraphInfo,
  GraphProbeResult,
  GraphSyncState,
  OAuthScopeMode,
  PluginSyncSettings,
  SyncPlan,
  SyncProgress,
  SyncRunResult,
} from "../types/sync";
import { readPluginSettings, type ToolbarBadgeState } from "./constants";
import { notifyLogseq, setToolbarBadge } from "./util";

export interface SyncControllerSnapshot {
  graph: GraphInfo | null;
  localAuthorized: boolean;
  localBackendName: string;
  oauth: OAuthStatus;
  folderLink: DriveFolderLink | null;
  syncState: GraphSyncState | null;
  pendingLocalChanges: boolean;
  syncing: boolean;
  progress: SyncProgress;
  pendingInitialPlan: SyncPlan | null;
  lastResult: SyncRunResult | null;
  lastError: string | null;
  settings: PluginSyncSettings;
}

type Listener = (snapshot: SyncControllerSnapshot) => void;

/**
 * Central application service bridging Logseq lifecycle events, UI actions,
 * OAuthManager, DriveAdapter, GraphAdapter, SyncEngine, and SyncCoordinator.
 */
export class GDriveSyncService {
  readonly store: IKeyValueStore;
  readonly oauth: OAuthManager;
  readonly drive: DriveAdapter;
  readonly stateStore: SyncStateStore;
  readonly coordinator: SyncCoordinator;

  private readonly host = createLogseqHostBridge();
  private readonly backendFactory: (graphKey: string) => IGraphFileBackend;
  private graphAdapters = new Map<string, GraphAdapter>();
  private listeners = new Set<Listener>();

  private currentGraph: GraphInfo | null = null;
  private pendingLocalChanges = false;
  private progress: SyncProgress = {
    phase: "idle",
    message: "Listo",
    completed: 0,
    total: 0,
  };
  private pendingInitialPlan: SyncPlan | null = null;
  private lastResult: SyncRunResult | null = null;
  private lastError: string | null = null;

  constructor(options: { store?: IKeyValueStore; previewMode?: boolean } = {}) {
    this.store = options.store ?? createDefaultKeyValueStore();
    this.oauth = new OAuthManager(this.store);
    this.drive = new DriveAdapter(() => this.oauth.getValidAccessToken());
    this.stateStore = new SyncStateStore(this.store);

    this.backendFactory = options.previewMode
      ? () =>
          new MemoryGraphBackend({
            "pages/Bienvenida.md": "- Grafo de demostración (modo navegador)\n",
            "journals/2026_12_16.md": "- Nota de ejemplo\n",
          })
      : (graphKey) => new FileSystemAccessBackend(graphKey, this.store);

    this.coordinator = new SyncCoordinator((req, signal, notifyLocalMutation) =>
      this.executeCoordinatedSync(req, signal, notifyLocalMutation)
    );
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    void this.emitSnapshot();
    return () => {
      this.listeners.delete(listener);
    };
  }

  private getSettings(): PluginSyncSettings {
    const raw =
      typeof logseq !== "undefined" && logseq?.settings
        ? (logseq.settings as Record<string, unknown>)
        : undefined;
    return readPluginSettings(raw);
  }

  async refreshActiveGraph(): Promise<GraphInfo | null> {
    const detected = await this.host.getCurrentGraph();
    const graph: GraphInfo =
      detected ?? {
        key: "preview://demo-graph",
        name: "Grafo de vista previa",
        path: "C:\\Demo\\logseq-graph",
        url: "preview://demo-graph",
      };

    const changed = this.currentGraph?.key !== graph.key;
    this.currentGraph = graph;
    if (changed) {
      this.pendingInitialPlan = null;
      this.pendingLocalChanges = false;
      this.lastError = null;
      await this.coordinator.activateGraph(graph.key);
    }

    await this.emitSnapshot();
    return this.currentGraph;
  }

  private getGraphAdapter(graph: GraphInfo): GraphAdapter {
    let adapter = this.graphAdapters.get(graph.key);
    if (!adapter) {
      adapter = new GraphAdapter(graph, this.backendFactory(graph.key), this.host);
      this.graphAdapters.set(graph.key, adapter);
    }
    return adapter;
  }

  async getSnapshot(): Promise<SyncControllerSnapshot> {
    if (!this.currentGraph) {
      await this.refreshActiveGraph();
    }
    const graph = this.currentGraph;
    const oauth = await this.oauth.getStatus();
    const settings = this.getSettings();

    let localAuthorized = false;
    let localBackendName = "Sin inicializar";
    let folderLink: DriveFolderLink | null = null;
    let syncState: GraphSyncState | null = null;

    if (graph) {
      const adapter = this.getGraphAdapter(graph);
      localAuthorized = await adapter.isAuthorized();
      localBackendName = adapter.backendName;
      folderLink = (await this.stateStore.getFolderLink(graph.key)) ?? null;
      if (folderLink && oauth.account) {
        syncState = await this.stateStore.loadState(
          graph.key,
          oauth.account.accountId,
          folderLink.folderId,
          folderLink.folderName
        );
      }
    }

    const syncing = graph ? this.coordinator.isRunning(graph.key) : false;

    return {
      graph,
      localAuthorized,
      localBackendName,
      oauth,
      folderLink,
      syncState,
      pendingLocalChanges: this.pendingLocalChanges,
      syncing,
      progress: this.progress,
      pendingInitialPlan: this.pendingInitialPlan,
      lastResult: this.lastResult,
      lastError: this.lastError,
      settings,
    };
  }

  async emitSnapshot(): Promise<void> {
    const snap = await this.getSnapshot();
    this.updateToolbarFromSnapshot(snap);
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private updateToolbarFromSnapshot(snap: SyncControllerSnapshot): void {
    const unresolvedConflicts =
      snap.syncState?.conflicts.filter((c) => !c.resolved).length ?? 0;
    const needsAttention =
      !snap.localAuthorized ||
      !snap.oauth.connected ||
      !snap.folderLink ||
      !snap.syncState?.initialized ||
      Boolean(snap.pendingInitialPlan);

    let badge: ToolbarBadgeState = "idle";
    if (snap.syncing) badge = "syncing";
    else if (snap.lastError) badge = "error";
    else if (unresolvedConflicts > 0) badge = "conflict";
    else if (snap.pendingLocalChanges || needsAttention) badge = "pending";

    setToolbarBadge(badge);
  }

  // ---- OAuth actions ------------------------------------------------------

  async saveOAuthClient(input: {
    clientId: string;
    clientSecret?: string;
    redirectUri?: string;
    scopeMode?: OAuthScopeMode;
  }): Promise<void> {
    await this.oauth.saveClientConfig(input);
    this.lastError = null;
    await this.emitSnapshot();
  }

  async startGoogleLogin(scopeMode?: OAuthScopeMode): Promise<PreparedAuthorization> {
    const prepared = await this.oauth.beginAuthorization(scopeMode);
    if (typeof logseq !== "undefined" && logseq?.App?.openExternalLink) {
      await logseq.App.openExternalLink(prepared.authUrl);
    } else if (typeof window !== "undefined") {
      window.open(prepared.authUrl, "_blank", "noopener,noreferrer");
    }
    await this.emitSnapshot();
    return prepared;
  }

  async finishGoogleLogin(callbackUrl: string): Promise<void> {
    await this.oauth.completeAuthorizationFromUrl(callbackUrl);
    const account = await this.drive.getAccountInfo();
    await this.oauth.saveAccountInfo(account);
    this.lastError = null;
    notifyLogseq(`Conectado a Google Drive como ${account.email}`, "success");
    await this.emitSnapshot();
  }

  async disconnectGoogle(clearClientConfig = false): Promise<void> {
    await this.oauth.disconnect(clearClientConfig);
    this.pendingInitialPlan = null;
    this.lastError = null;
    notifyLogseq("Cuenta de Google desconectada y credenciales locales borradas.", "info");
    await this.emitSnapshot();
  }

  async exportRcloneConfigForAndroid(): Promise<string> {
    const snap = await this.getSnapshot();
    const conf = await this.oauth.buildRcloneConfig({
      remoteName: "gdrive-logseq",
      rootFolderId: snap.folderLink?.folderId,
    });
    return conf;
  }

  // ---- Local Graph authorization & Folder linking -------------------------

  async authorizeLocalGraph(): Promise<{ directoryName: string; nameMatchesGraph: boolean }> {
    const graph = await this.refreshActiveGraph();
    if (!graph) throw new Error("No hay ningún grafo activo en Logseq.");
    const adapter = this.getGraphAdapter(graph);
    const res = await adapter.authorize();
    this.lastError = null;
    if (!res.nameMatchesGraph) {
      notifyLogseq(
        `Carpeta "${res.directoryName}" autorizada, pero su nombre no coincide exactamente con "${graph.name}". Verifica que sea la raíz correcta del grafo.`,
        "warning",
        true
      );
    } else {
      notifyLogseq(`Carpeta local del grafo "${res.directoryName}" autorizada.`, "success");
    }
    await this.emitSnapshot();
    return res;
  }

  async revokeLocalGraph(): Promise<void> {
    const graph = await this.refreshActiveGraph();
    if (!graph) return;
    await this.getGraphAdapter(graph).revokeAuthorization();
    await this.emitSnapshot();
  }

  async listRemoteFolders(parentId = "root"): Promise<DriveFolderItem[]> {
    return this.drive.listFolders(parentId);
  }

  async createAndLinkRemoteFolder(name: string, parentId = "root"): Promise<DriveFolderLink> {
    const created = await this.drive.createFolder(name.trim(), parentId);
    return this.linkRemoteFolderById(created.id);
  }

  async linkRemoteFolderById(folderIdOrUrl: string): Promise<DriveFolderLink> {
    const graph = await this.refreshActiveGraph();
    if (!graph) throw new Error("No hay ningún grafo activo en Logseq.");
    const link = await this.drive.resolveFolderById(folderIdOrUrl);
    if (!link.canEdit) {
      throw new Error(
        `No tienes permisos de escritura en la carpeta "${link.folderName}".`
      );
    }
    await this.stateStore.setFolderLink(graph.key, link);
    this.pendingInitialPlan = null;
    this.lastError = null;
    notifyLogseq(`Carpeta de Drive vinculada: ${link.folderName} (ID: ${link.folderId})`, "success");
    await this.emitSnapshot();
    return link;
  }

  async unlinkRemoteFolder(): Promise<void> {
    const graph = await this.refreshActiveGraph();
    if (!graph) return;
    await this.stateStore.clearFolderLink(graph.key);
    this.pendingInitialPlan = null;
    await this.emitSnapshot();
  }

  // ---- Diagnostics (Orden de trabajo #1 y #2) -----------------------------

  async runGraphAccessProbe(keepProbeFiles = false): Promise<GraphProbeResult> {
    const graph = await this.refreshActiveGraph();
    if (!graph) throw new Error("No hay ningún grafo activo en Logseq.");
    const adapter = this.getGraphAdapter(graph);
    const result = await adapter.runAccessProbe({ keepProbeFiles });
    await this.emitSnapshot();
    return result;
  }

  async runAndroidVisibilityProbe(): Promise<AndroidVisibilityProbeResult> {
    const snap = await this.getSnapshot();
    if (!snap.oauth.connected) {
      throw new Error("Conecta primero tu cuenta de Google.");
    }
    if (!snap.folderLink) {
      throw new Error("Vincula primero una carpeta de prueba en Google Drive.");
    }

    const tree = await this.drive.listTree(snap.folderLink.folderId, {
      shouldSkip: (relPath, isFolder) =>
        isPathExcluded(relPath, isFolder, {
          syncLogseqConfigFiles: snap.settings.syncLogseqConfigFiles,
          excludePatterns: snap.settings.excludePatterns,
        }),
    });

    const sampleFiles = Array.from(tree.files.values())
      .sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime))
      .slice(0, 15)
      .map((f) => ({
        path: f.path,
        id: f.id,
        size: f.size,
        modifiedTime: f.modifiedTime,
      }));

    const scopeUsed = snap.oauth.scopeMode;
    const recommendation =
      scopeUsed === "drive.file"
        ? tree.files.size > 0
          ? "Comprueba en la lista si aparecen la nota y el adjunto creados desde cero en Android. Si NO aparecen, Google Drive restringe drive.file a archivos creados por este plugin y deberás evaluar cambiar el permiso a 'drive' y reconectar."
          : "No se ve ningún archivo con el permiso limitado 'drive.file'. Si ya subiste una nota y un adjunto desde Android a esta carpeta, confirma que drive.file no los expone y evalúa cambiar a 'drive' antes de continuar."
        : "Permiso amplio 'drive' activo. Verifica que tanto la nota como el adjunto creados desde Android aparezcan en el listado.";

    return {
      ok: tree.complete,
      scopeUsed,
      folderId: snap.folderLink.folderId,
      folderName: snap.folderLink.folderName,
      totalFilesVisible: tree.files.size,
      sampleFiles,
      warnings: tree.warnings,
      recommendation,
    };
  }

  // ---- Sync triggers & execution ------------------------------------------

  markLocalDbChanged(): boolean {
    if (!this.currentGraph) return false;
    if (this.coordinator.shouldIgnoreLocalChangeEvent(this.currentGraph.key)) {
      return false;
    }
    this.pendingLocalChanges = true;
    void this.emitSnapshot();
    return true;
  }

  async requestSync(
    trigger: CoordinatorRequest["trigger"],
    options: {
      requireInitialLinkConfirmation?: boolean;
      approvedPlan?: SyncPlan;
      showNotifications?: boolean;
    } = {}
  ): Promise<SyncRunResult> {
    const graph = await this.refreshActiveGraph();
    if (!graph) {
      throw new Error("No hay ningún grafo activo en Logseq.");
    }

    const result = await this.coordinator.requestSync({
      graphKey: graph.key,
      trigger,
      requireInitialLinkConfirmation: options.requireInitialLinkConfirmation ?? true,
      approvedPlan: options.approvedPlan,
      onProgress: (progress) => {
        this.progress = progress;
        void this.emitSnapshot();
      },
    });

    this.lastResult = result;
    if (result.status === "needs-confirmation" && result.plan) {
      this.pendingInitialPlan = result.plan;
      if (options.showNotifications) {
        notifyLogseq(
          "Primera vinculación detectada: revisa el resumen en el panel de Google Drive Sync antes de aplicar cambios.",
          "warning",
          true
        );
      }
      if (typeof logseq !== "undefined" && logseq?.showMainUI) {
        logseq.showMainUI({ autoFocus: true });
      }
    } else {
      this.pendingInitialPlan = null;
      if (result.status === "success") {
        this.pendingLocalChanges = false;
        this.lastError = null;
        if (options.showNotifications) {
          notifyLogseq(
            `Google Drive sincronizado: ↑${result.uploaded} ↓${result.downloaded} =${result.converged}`,
            "success"
          );
        }
      } else if (result.status === "conflicts") {
        this.pendingLocalChanges = false;
        this.lastError = null;
        notifyLogseq(
          `Sincronización completada con ${result.conflicts.length} conflicto(s) conservando ambas versiones. Revisa 'Ver conflictos'.`,
          "warning",
          true
        );
      } else if (result.status === "partial" || result.status === "error") {
        this.lastError = result.errors[0] ?? "Error durante la sincronización";
        notifyLogseq(`Google Drive Sync: ${this.lastError}`, "error", true);
      }
    }

    await this.emitSnapshot();
    return result;
  }

  async confirmInitialLinkAndSync(): Promise<SyncRunResult> {
    const plan = this.pendingInitialPlan;
    if (!plan) {
      return this.requestSync("manual", { showNotifications: true });
    }
    return this.requestSync("confirm-initial", {
      requireInitialLinkConfirmation: false,
      approvedPlan: plan,
      showNotifications: true,
    });
  }

  cancelPendingInitialPlan(): void {
    this.pendingInitialPlan = null;
    void this.emitSnapshot();
  }

  async resolveConflict(conflictId: string): Promise<void> {
    const snap = await this.getSnapshot();
    if (!snap.graph || !snap.folderLink || !snap.oauth.account) return;
    await this.stateStore.markConflictResolved(
      snap.graph.key,
      snap.oauth.account.accountId,
      snap.folderLink.folderId,
      conflictId
    );
    await this.emitSnapshot();
  }

  async clearResolvedConflicts(): Promise<void> {
    const snap = await this.getSnapshot();
    if (!snap.graph || !snap.folderLink || !snap.oauth.account) return;
    await this.stateStore.clearResolvedConflicts(
      snap.graph.key,
      snap.oauth.account.accountId,
      snap.folderLink.folderId
    );
    await this.emitSnapshot();
  }

  private async executeCoordinatedSync(
    request: CoordinatorRequest,
    signal: AbortSignal,
    notifyLocalMutation: () => void
  ): Promise<SyncRunResult> {
    const startedAt = new Date().toISOString();
    try {
      const graph = this.currentGraph;
      if (!graph || graph.key !== request.graphKey) {
        return {
          status: "cancelled",
          isInitialLink: false,
          startedAt,
          finishedAt: new Date().toISOString(),
          uploaded: 0,
          downloaded: 0,
          converged: 0,
          deletedLocal: 0,
          deletedRemote: 0,
          conflicts: [],
          warnings: [],
          errors: [],
        };
      }

      const oauthStatus = await this.oauth.getStatus();
      if (!oauthStatus.connected) {
        throw new Error("Conecta primero tu cuenta de Google antes de sincronizar.");
      }

      let account = oauthStatus.account;
      if (!account) {
        account = await this.drive.getAccountInfo(signal);
        await this.oauth.saveAccountInfo(account);
      }

      const folderLink = await this.stateStore.getFolderLink(graph.key);
      if (!folderLink) {
        throw new Error("Vincula primero una carpeta de Google Drive para este grafo.");
      }

      const adapter = this.getGraphAdapter(graph);
      const authorized = await adapter.isAuthorized();
      if (!authorized) {
        throw new Error(
          "Autoriza primero la carpeta local del grafo para que el plugin pueda leer y escribir archivos."
        );
      }

      const engine = new SyncEngine({
        graphAdapter: adapter,
        driveAdapter: this.drive,
        stateStore: this.stateStore,
      });

      return await engine.runSync({
        settings: this.getSettings(),
        accountId: account.accountId,
        folderId: folderLink.folderId,
        folderName: folderLink.folderName,
        requireInitialLinkConfirmation: request.requireInitialLinkConfirmation,
        approvedPlan: request.approvedPlan,
        onProgress: request.onProgress,
        onLocalMutation: notifyLocalMutation,
        signal,
      });
    } catch (err) {
      const message = (err as Error).message || "Error desconocido al sincronizar";
      const aborted = signal.aborted || message.includes("cancelada");
      return {
        status: aborted ? "cancelled" : "error",
        isInitialLink: false,
        startedAt,
        finishedAt: new Date().toISOString(),
        uploaded: 0,
        downloaded: 0,
        converged: 0,
        deletedLocal: 0,
        deletedRemote: 0,
        conflicts: [],
        warnings: [],
        errors: aborted ? [] : [message],
      };
    } finally {
      this.progress = {
        phase: "idle",
        message: "Listo",
        completed: 0,
        total: 0,
      };
    }
  }
}

let singletonService: GDriveSyncService | null = null;

export function getSyncService(previewMode = false): GDriveSyncService {
  if (!singletonService) {
    singletonService = new GDriveSyncService({ previewMode });
  }
  return singletonService;
}
