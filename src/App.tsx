import React, { useEffect, useMemo, useState } from "react";
import type { DriveFolderItem } from "./adapters/driveAdapter";
import { getSyncService, type SyncControllerSnapshot } from "./helper/sync";
import { formatBytes, formatRelativeDate } from "./helper/util";
import type {
  AndroidVisibilityProbeResult,
  ConflictReason,
  GraphProbeResult,
  OAuthScopeMode,
} from "./types/sync";

type TabId = "sync" | "conflicts" | "diagnostics";

const CONFLICT_LABELS: Record<ConflictReason, string> = {
  "initial-content-mismatch": "Contenido distinto (primera vinculación)",
  "both-modified": "Editado en Windows y Drive",
  "duplicate-remote-name": "Nombre duplicado en Drive",
  "case-collision-windows": "Colisión de mayúsculas (Windows)",
  "remote-modified-during-sync": "Drive cambió durante la subida",
  "local-modified-during-sync": "Local cambió durante la descarga",
  "delete-vs-modify": "Borrado vs modificación",
};

interface AppProps {
  previewMode?: boolean;
  initialTab?: TabId;
}

export const App: React.FC<AppProps> = ({ previewMode = false, initialTab = "sync" }) => {
  const service = useMemo(() => getSyncService(previewMode), [previewMode]);
  const [snap, setSnap] = useState<SyncControllerSnapshot | null>(null);
  const [tab, setTab] = useState<TabId>(initialTab);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "warn" | "danger"; text: string } | null>(
    null
  );

  // OAuth form states
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [redirectUri, setRedirectUri] = useState("");
  const [scopeMode, setScopeMode] = useState<OAuthScopeMode>("drive.file");
  const [callbackUrl, setCallbackUrl] = useState("");
  const [authBusy, setAuthBusy] = useState(false);

  // Folder linking states
  const [folderInput, setFolderInput] = useState("");
  const [newFolderName, setNewFolderName] = useState("");
  const [remoteFolders, setRemoteFolders] = useState<DriveFolderItem[]>([]);
  const [folderBusy, setFolderBusy] = useState(false);

  // Diagnostics states
  const [graphProbe, setGraphProbe] = useState<GraphProbeResult | null>(null);
  const [androidProbe, setAndroidProbe] = useState<AndroidVisibilityProbeResult | null>(null);
  const [keepProbeFiles, setKeepProbeFiles] = useState(false);
  const [diagBusy, setDiagBusy] = useState(false);

  useEffect(() => {
    const unsub = service.subscribe((next) => {
      setSnap(next);
      setClientId((prev) => prev || next.oauth.clientId || "");
      setRedirectUri((prev) => prev || next.oauth.redirectUri || next.settings.oauthRedirectUri);
      setScopeMode(next.oauth.scopeMode);
    });

    const onOpenConflicts = () => setTab("conflicts");
    window.addEventListener("gdrive-sync:open-conflicts", onOpenConflicts);
    return () => {
      unsub();
      window.removeEventListener("gdrive-sync:open-conflicts", onOpenConflicts);
    };
  }, [service]);

  const unresolvedConflicts = useMemo(
    () => (snap?.syncState?.conflicts ?? []).filter((c) => !c.resolved),
    [snap]
  );

  const canSync = Boolean(
    snap &&
      snap.graph &&
      snap.localAuthorized &&
      snap.oauth.connected &&
      snap.folderLink &&
      !snap.syncing
  );

  const closeUI = () => {
    if (typeof logseq !== "undefined" && logseq?.hideMainUI) {
      logseq.hideMainUI({ restoreEditingCursor: true });
    }
  };

  const handleSaveOAuthAndConnect = async () => {
    setAuthBusy(true);
    setFeedback(null);
    try {
      await service.saveOAuthClient({
        clientId,
        clientSecret: clientSecret || undefined,
        redirectUri: redirectUri || undefined,
        scopeMode,
      });
      await service.startGoogleLogin(scopeMode);
      setFeedback({
        kind: "ok",
        text: "Navegador abierto para consentimiento de Google. Tras aceptar, copia la URL completa de redirección y pégala abajo para validar 'state' y completar la conexión.",
      });
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    } finally {
      setAuthBusy(false);
    }
  };

  const handleFinishOAuth = async () => {
    setAuthBusy(true);
    setFeedback(null);
    try {
      await service.finishGoogleLogin(callbackUrl);
      setCallbackUrl("");
      setFeedback({ kind: "ok", text: "Cuenta de Google conectada correctamente." });
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    } finally {
      setAuthBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setAuthBusy(true);
    setFeedback(null);
    try {
      await service.disconnectGoogle(false);
      setRemoteFolders([]);
      setFeedback({ kind: "warn", text: "Sesión de Google desconectada y revocada localmente." });
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    } finally {
      setAuthBusy(false);
    }
  };

  const handleAuthorizeLocal = async () => {
    setFeedback(null);
    try {
      const res = await service.authorizeLocalGraph();
      setFeedback({
        kind: res.nameMatchesGraph ? "ok" : "warn",
        text: res.nameMatchesGraph
          ? `Carpeta local "${res.directoryName}" autorizada.`
          : `Carpeta "${res.directoryName}" autorizada, pero difiere del nombre del grafo activo. Confirma que sea la raíz correcta.`,
      });
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    }
  };

  const handleLinkFolder = async (idOrUrl: string) => {
    setFolderBusy(true);
    setFeedback(null);
    try {
      const link = await service.linkRemoteFolderById(idOrUrl);
      setFolderInput("");
      setFeedback({
        kind: "ok",
        text: `Carpeta vinculada por ID: ${link.folderName} (${link.folderId}).`,
      });
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    } finally {
      setFolderBusy(false);
    }
  };

  const handleLoadRemoteFolders = async () => {
    setFolderBusy(true);
    setFeedback(null);
    try {
      const folders = await service.listRemoteFolders("root");
      setRemoteFolders(folders);
      if (folders.length === 0) {
        setFeedback({
          kind: "warn",
          text: "No se listaron carpetas en la raíz (con drive.file solo aparecen las creadas por el plugin). Puedes crear una nueva o pegar el ID de una carpeta existente.",
        });
      }
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    } finally {
      setFolderBusy(false);
    }
  };

  const handleCreateFolder = async () => {
    if (!newFolderName.trim()) return;
    setFolderBusy(true);
    setFeedback(null);
    try {
      const link = await service.createAndLinkRemoteFolder(newFolderName.trim());
      setNewFolderName("");
      setFeedback({
        kind: "ok",
        text: `Carpeta "${link.folderName}" creada y vinculada por ID (${link.folderId}).`,
      });
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    } finally {
      setFolderBusy(false);
    }
  };

  const handleManualSync = async () => {
    setFeedback(null);
    try {
      const res = await service.requestSync("manual", { showNotifications: true });
      if (res.status === "needs-confirmation") {
        setFeedback({
          kind: "warn",
          text: "Revisa el resumen de primera vinculación antes de aplicar cambios.",
        });
      } else if (res.status === "success") {
        setFeedback({
          kind: "ok",
          text: `Sincronización completada: ↑${res.uploaded} subidos, ↓${res.downloaded} descargados, =${res.converged} convergidos.`,
        });
      } else if (res.status === "conflicts") {
        setFeedback({
          kind: "warn",
          text: `Sincronizado con ${res.conflicts.length} conflicto(s) conservando ambas versiones.`,
        });
        setTab("conflicts");
      } else if (res.errors.length > 0) {
        setFeedback({ kind: "danger", text: res.errors.join(" | ") });
      }
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    }
  };

  const handleRunGraphProbe = async () => {
    setDiagBusy(true);
    setFeedback(null);
    try {
      const res = await service.runGraphAccessProbe(keepProbeFiles);
      setGraphProbe(res);
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    } finally {
      setDiagBusy(false);
    }
  };

  const handleRunAndroidProbe = async () => {
    setDiagBusy(true);
    setFeedback(null);
    try {
      const res = await service.runAndroidVisibilityProbe();
      setAndroidProbe(res);
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    } finally {
      setDiagBusy(false);
    }
  };

  if (!snap) {
    return (
      <div className="gd-backdrop">
        <div className="gd-modal">
          <div className="gd-body">Cargando Google Drive Sync…</div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="gd-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !previewMode) closeUI();
      }}
    >
      <div className="gd-modal" role="dialog" aria-label="Logseq Google Drive Sync">
        <header className="gd-header">
          <div className="gd-title-block">
            <h1>Logseq ↔ Google Drive Sync</h1>
            <div className="gd-subtitle">
              Grafo activo: <strong>{snap.graph?.name ?? "Ninguno"}</strong>
              {snap.graph?.path ? ` · ${snap.graph.path}` : ""}
            </div>
          </div>
          <div className="gd-header-actions">
            <button
              className="gd-btn primary"
              disabled={!canSync}
              onClick={handleManualSync}
            >
              {snap.syncing ? "Sincronizando…" : "Sincronizar ahora"}
            </button>
            {!previewMode && (
              <button className="gd-btn" onClick={closeUI}>
                Cerrar
              </button>
            )}
          </div>
        </header>

        <nav className="gd-tabs">
          <button
            className={`gd-tab ${tab === "sync" ? "active" : ""}`}
            onClick={() => setTab("sync")}
          >
            Sincronización
          </button>
          <button
            className={`gd-tab ${tab === "conflicts" ? "active" : ""}`}
            onClick={() => setTab("conflicts")}
          >
            Ver conflictos
            {unresolvedConflicts.length > 0 && (
              <span className="gd-badge warn">{unresolvedConflicts.length}</span>
            )}
          </button>
          <button
            className={`gd-tab ${tab === "diagnostics" ? "active" : ""}`}
            onClick={() => setTab("diagnostics")}
          >
            Diagnóstico (Fases 1 y 2)
          </button>
        </nav>

        <main className="gd-body">
          {feedback && <div className={`gd-alert ${feedback.kind}`}>{feedback.text}</div>}

          {snap.syncing && (
            <div className="gd-alert ok">
              <strong>{snap.progress.message}</strong>
              {snap.progress.total > 0 && (
                <span>
                  {" "}
                  ({snap.progress.completed}/{snap.progress.total})
                </span>
              )}
            </div>
          )}

          {snap.pendingInitialPlan && (
            <section className="gd-card">
              <div className="gd-card-header">
                <h2>Resumen de primera vinculación (confirmación requerida)</h2>
                <span className="gd-badge warn">Sin aplicar todavía</span>
              </div>
              <p className="gd-muted">
                Los archivos idénticos formarán la base común sin volver a transferirse. Si hay
                contenido distinto en la misma ruta, se conservarán ambas versiones (nunca se elige
                por fecha).
              </p>
              <div className="gd-grid" style={{ marginBottom: 12 }}>
                <div className="gd-stat">
                  <div className="gd-stat-label">Subir nuevos</div>
                  <div className="gd-stat-value">{snap.pendingInitialPlan.summary.uploadNew}</div>
                </div>
                <div className="gd-stat">
                  <div className="gd-stat-label">Descargar nuevos</div>
                  <div className="gd-stat-value">{snap.pendingInitialPlan.summary.downloadNew}</div>
                </div>
                <div className="gd-stat">
                  <div className="gd-stat-label">Idénticos (base común)</div>
                  <div className="gd-stat-value">{snap.pendingInitialPlan.summary.converged}</div>
                </div>
                <div className="gd-stat">
                  <div className="gd-stat-label">Conflictos</div>
                  <div className="gd-stat-value">{snap.pendingInitialPlan.summary.conflicts}</div>
                </div>
              </div>
              <div className="gd-list" style={{ marginBottom: 12 }}>
                {snap.pendingInitialPlan.operations.slice(0, 30).map((op) => (
                  <div className="gd-list-item" key={`${op.type}-${op.path}`}>
                    <div>
                      <div className="gd-mono">{op.path}</div>
                      <div className="gd-muted">{op.reason}</div>
                    </div>
                    <span
                      className={`gd-badge ${
                        op.type === "conflict-preserve-both" || op.type === "skip-ambiguous"
                          ? "warn"
                          : "info"
                      }`}
                    >
                      {op.type}
                    </span>
                  </div>
                ))}
                {snap.pendingInitialPlan.operations.length > 30 && (
                  <div className="gd-muted">
                    … y {snap.pendingInitialPlan.operations.length - 30} elementos más.
                  </div>
                )}
              </div>
              <div className="gd-row">
                <button
                  className="gd-btn primary"
                  onClick={() => void service.confirmInitialLinkAndSync()}
                >
                  Confirmar y aplicar primera sincronización
                </button>
                <button className="gd-btn" onClick={() => service.cancelPendingInitialPlan()}>
                  Cancelar
                </button>
              </div>
            </section>
          )}

          {tab === "sync" && (
            <>
              <section className="gd-grid">
                <div className="gd-stat">
                  <div className="gd-stat-label">Última sincronización correcta</div>
                  <div className="gd-stat-value" style={{ fontSize: 13 }}>
                    {formatRelativeDate(snap.syncState?.lastSuccessAt)}
                  </div>
                </div>
                <div className="gd-stat">
                  <div className="gd-stat-label">Cambios locales pendientes</div>
                  <div className="gd-stat-value">
                    {snap.pendingLocalChanges ? "Pendiente" : "Al día"}
                  </div>
                </div>
                <div className="gd-stat">
                  <div className="gd-stat-label">Conflictos abiertos</div>
                  <div className="gd-stat-value">{unresolvedConflicts.length}</div>
                </div>
                <div className="gd-stat">
                  <div className="gd-stat-label">Archivos en base común</div>
                  <div className="gd-stat-value">
                    {Object.keys(snap.syncState?.baselines ?? {}).length}
                  </div>
                </div>
              </section>

              {/* Step 1: Local Graph Authorization */}
              <section className="gd-card">
                <div className="gd-card-header">
                  <h2>1. Acceso a la carpeta real del grafo (Windows)</h2>
                  <span className={`gd-badge ${snap.localAuthorized ? "ok" : "warn"}`}>
                    {snap.localAuthorized ? "Autorizada" : "Pendiente"}
                  </span>
                </div>
                <p className="gd-muted" style={{ marginTop: 0 }}>
                  Motor: {snap.localBackendName}. El plugin accede directamente a{" "}
                  <span className="gd-mono">pages/</span>,{" "}
                  <span className="gd-mono">journals/</span> y{" "}
                  <span className="gd-mono">assets/</span> (sin usar FileStorage privado).
                </p>
                <div className="gd-row">
                  <button className="gd-btn primary" onClick={handleAuthorizeLocal}>
                    {snap.localAuthorized
                      ? "Reautorizar carpeta del grafo"
                      : "Autorizar carpeta del grafo"}
                  </button>
                  {snap.localAuthorized && (
                    <button
                      className="gd-btn danger"
                      onClick={() => void service.revokeLocalGraph()}
                    >
                      Revocar acceso local
                    </button>
                  )}
                </div>
              </section>

              {/* Step 2: Google OAuth */}
              <section className="gd-card">
                <div className="gd-card-header">
                  <h2>2. Cuenta de Google (OAuth 2.0 + PKCE)</h2>
                  <span className={`gd-badge ${snap.oauth.connected ? "ok" : "warn"}`}>
                    {snap.oauth.connected
                      ? `${snap.oauth.account?.email ?? "Conectado"} (${snap.oauth.scopeMode})`
                      : "Desconectado"}
                  </span>
                </div>

                {!snap.oauth.connected ? (
                  <>
                    <p className="gd-muted" style={{ marginTop: 0 }}>
                      Usa tu propio cliente OAuth de Google Cloud (tipo Desktop). Los tokens se
                      guardan en IndexedDB fuera del grafo y nunca en tus notas.
                    </p>
                    <div className="gd-field">
                      <label>Google OAuth Client ID</label>
                      <input
                        className="gd-input"
                        value={clientId}
                        onChange={(e) => setClientId(e.target.value)}
                        placeholder="xxxx.apps.googleusercontent.com"
                      />
                    </div>
                    <div className="gd-field">
                      <label>
                        Client Secret (opcional en clientes PKCE puros; requerido por clientes
                        Desktop de Google)
                      </label>
                      <input
                        className="gd-input"
                        type="password"
                        value={clientSecret}
                        onChange={(e) => setClientSecret(e.target.value)}
                        placeholder={
                          snap.oauth.hasClientSecret
                            ? "•••••••• (guardado fuera del grafo)"
                            : "GOCSPX-..."
                        }
                      />
                    </div>
                    <div className="gd-grid">
                      <div className="gd-field">
                        <label>Permiso inicial (Scope)</label>
                        <select
                          className="gd-select"
                          value={scopeMode}
                          onChange={(e) => setScopeMode(e.target.value as OAuthScopeMode)}
                        >
                          <option value="drive.file">
                            drive.file (Recomendado para prueba inicial)
                          </option>
                          <option value="drive">
                            drive (Solo si drive.file no ve archivos de Android)
                          </option>
                        </select>
                      </div>
                      <div className="gd-field">
                        <label>Redirect URI (loopback)</label>
                        <input
                          className="gd-input"
                          value={redirectUri}
                          onChange={(e) => setRedirectUri(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="gd-row" style={{ marginBottom: 12 }}>
                      <button
                        className="gd-btn primary"
                        disabled={authBusy || !clientId.trim()}
                        onClick={handleSaveOAuthAndConnect}
                      >
                        Conectar Google
                      </button>
                    </div>

                    {snap.oauth.hasPendingAuthorization && (
                      <div className="gd-alert ok">
                        <div className="gd-field" style={{ marginBottom: 8 }}>
                          <label>
                            Pega aquí la URL completa de redirección del navegador (incluyendo{" "}
                            <span className="gd-mono">?code=...&amp;state=...</span>)
                          </label>
                          <input
                            className="gd-input"
                            value={callbackUrl}
                            onChange={(e) => setCallbackUrl(e.target.value)}
                            placeholder="http://127.0.0.1:53682/callback?state=...&code=..."
                          />
                        </div>
                        <button
                          className="gd-btn primary"
                          disabled={authBusy || !callbackUrl.trim()}
                          onClick={handleFinishOAuth}
                        >
                          Validar state y completar conexión
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="gd-row">
                    <span className="gd-muted">
                      Cuenta: <strong>{snap.oauth.account?.email}</strong> · Permiso:{" "}
                      <span className="gd-mono">{snap.oauth.scopeMode}</span>
                    </span>
                    <button
                      className="gd-btn danger"
                      disabled={authBusy}
                      onClick={handleDisconnect}
                    >
                      Desconectar Google
                    </button>
                  </div>
                )}
              </section>

              {/* Step 3: Link Drive Folder by ID */}
              <section className="gd-card">
                <div className="gd-card-header">
                  <h2>3. Carpeta vinculada en Google Drive (por ID)</h2>
                  <span className={`gd-badge ${snap.folderLink ? "ok" : "warn"}`}>
                    {snap.folderLink ? snap.folderLink.folderName : "Sin vincular"}
                  </span>
                </div>

                {snap.folderLink ? (
                  <div className="gd-row" style={{ justifyContent: "space-between" }}>
                    <div>
                      <div>
                        <strong>{snap.folderLink.folderName}</strong>
                      </div>
                      <div className="gd-muted gd-mono">ID: {snap.folderLink.folderId}</div>
                    </div>
                    <button
                      className="gd-btn danger"
                      onClick={() => void service.unlinkRemoteFolder()}
                    >
                      Desvincular carpeta
                    </button>
                  </div>
                ) : (
                  <>
                    <p className="gd-muted" style={{ marginTop: 0 }}>
                      Vincula la misma carpeta de Drive que usa tu app de sincronización en Android.
                      El vínculo siempre se guarda por ID de carpeta, nunca por nombre.
                    </p>
                    <div className="gd-row" style={{ marginBottom: 10 }}>
                      <input
                        className="gd-input"
                        style={{ flex: 1 }}
                        value={folderInput}
                        onChange={(e) => setFolderInput(e.target.value)}
                        placeholder="Pega el ID o la URL de carpeta de Google Drive"
                        disabled={!snap.oauth.connected || folderBusy}
                      />
                      <button
                        className="gd-btn primary"
                        disabled={!snap.oauth.connected || folderBusy || !folderInput.trim()}
                        onClick={() => void handleLinkFolder(folderInput)}
                      >
                        Vincular carpeta
                      </button>
                    </div>
                    <div className="gd-row" style={{ marginBottom: 10 }}>
                      <input
                        className="gd-input"
                        style={{ flex: 1 }}
                        value={newFolderName}
                        onChange={(e) => setNewFolderName(e.target.value)}
                        placeholder="O crea una carpeta nueva en Mi unidad (p. ej. Logseq-Sync)"
                        disabled={!snap.oauth.connected || folderBusy}
                      />
                      <button
                        className="gd-btn"
                        disabled={!snap.oauth.connected || folderBusy || !newFolderName.trim()}
                        onClick={() => void handleCreateFolder()}
                      >
                        Crear y vincular
                      </button>
                      <button
                        className="gd-btn"
                        disabled={!snap.oauth.connected || folderBusy}
                        onClick={() => void handleLoadRemoteFolders()}
                      >
                        Listar carpetas
                      </button>
                    </div>
                    {remoteFolders.length > 0 && (
                      <div className="gd-list">
                        {remoteFolders.map((f) => (
                          <div className="gd-list-item" key={f.id}>
                            <div>
                              <div>{f.name}</div>
                              <div className="gd-muted gd-mono">{f.id}</div>
                            </div>
                            <button
                              className="gd-btn"
                              onClick={() => void handleLinkFolder(f.id)}
                            >
                              Elegir
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </section>

              {snap.lastResult && snap.lastResult.warnings.length > 0 && (
                <section className="gd-card">
                  <h2>Avisos de la última sincronización</h2>
                  <div className="gd-list">
                    {snap.lastResult.warnings.map((w, i) => (
                      <div className="gd-alert warn" key={i}>
                        {w}
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}

          {tab === "conflicts" && (
            <section className="gd-card">
              <div className="gd-card-header">
                <h2>Conflictos detectados ({unresolvedConflicts.length} pendientes)</h2>
                {(snap.syncState?.conflicts.some((c) => c.resolved) ?? false) && (
                  <button
                    className="gd-btn"
                    onClick={() => void service.clearResolvedConflicts()}
                  >
                    Limpiar resueltos
                  </button>
                )}
              </div>
              <p className="gd-muted" style={{ marginTop: 0 }}>
                El motor nunca resuelve divergencias sobrescribiendo en silencio. Cuando ambos
                equipos editan el mismo archivo, se guarda una copia de conflicto junto al archivo
                original para revisión manual.
              </p>

              {(snap.syncState?.conflicts.length ?? 0) === 0 ? (
                <div className="gd-alert ok">No hay conflictos registrados para este grafo.</div>
              ) : (
                <div className="gd-list" style={{ maxHeight: 420 }}>
                  {snap.syncState!.conflicts.map((conflict) => (
                    <div className="gd-list-item" key={conflict.id}>
                      <div>
                        <div className="gd-row" style={{ marginBottom: 4 }}>
                          <span className="gd-mono">
                            <strong>{conflict.path}</strong>
                          </span>
                          <span className={`gd-badge ${conflict.resolved ? "ok" : "warn"}`}>
                            {CONFLICT_LABELS[conflict.reason]}
                          </span>
                        </div>
                        <div className="gd-muted">{conflict.detail}</div>
                        {conflict.conflictCopyPath && (
                          <div className="gd-muted gd-mono" style={{ marginTop: 4 }}>
                            Copia conservada: {conflict.conflictCopyPath}
                          </div>
                        )}
                        <div className="gd-muted" style={{ marginTop: 2 }}>
                          Detectado: {formatRelativeDate(conflict.detectedAt)}
                        </div>
                      </div>
                      {!conflict.resolved && (
                        <button
                          className="gd-btn"
                          onClick={() => void service.resolveConflict(conflict.id)}
                        >
                          Marcar resuelto
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {tab === "diagnostics" && (
            <>
              <section className="gd-card">
                <div className="gd-card-header">
                  <h2>Fase 1 — Probar acceso al grafo en Windows</h2>
                  {graphProbe && (
                    <span
                      className={`gd-badge ${
                        graphProbe.ok && graphProbe.logseqVisibleOk ? "ok" : "warn"
                      }`}
                    >
                      {graphProbe.ok ? "Escritura/Lectura OK" : "Fallido"}
                    </span>
                  )}
                </div>
                <p className="gd-muted" style={{ marginTop: 0 }}>
                  Escribe y lee una nota Markdown (<span className="gd-mono">pages/gdrive-sync-probe.md</span>) y
                  un adjunto binario (<span className="gd-mono">assets/gdrive-sync-probe.png</span>)
                  directamente en la carpeta real del grafo y comprueba si Logseq los refleja.
                </p>
                <div className="gd-row" style={{ marginBottom: 10 }}>
                  <button
                    className="gd-btn primary"
                    disabled={diagBusy || !snap.localAuthorized}
                    onClick={handleRunGraphProbe}
                  >
                    Probar acceso al grafo
                  </button>
                  <label className="gd-muted" style={{ display: "inline-flex", gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={keepProbeFiles}
                      onChange={(e) => setKeepProbeFiles(e.target.checked)}
                    />
                    Conservar archivos de prueba para inspección manual
                  </label>
                </div>
                {graphProbe && (
                  <div className="gd-alert ok">
                    <div>
                      Markdown: {graphProbe.markdownWriteReadOk ? "OK" : "Error"} · Adjunto PNG:{" "}
                      {graphProbe.binaryWriteReadOk ? "OK" : "Error"} · Visible en Logseq:{" "}
                      {graphProbe.logseqVisibleOk ? "Sí" : "Pendiente de re-index"}
                    </div>
                    <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                      {graphProbe.details.map((d, i) => (
                        <li key={i}>{d}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>

              <section className="gd-card">
                <div className="gd-card-header">
                  <h2>Fase 2 — Validar permiso drive.file y visibilidad desde Android</h2>
                  {androidProbe && (
                    <span className="gd-badge info">
                      {androidProbe.totalFilesVisible} archivo(s) visibles ({androidProbe.scopeUsed})
                    </span>
                  )}
                </div>
                <p className="gd-muted" style={{ marginTop: 0 }}>
                  Crea una nota y un adjunto desde cero en Android, sincroniza con tu app móvil a
                  esta misma carpeta de Drive y pulsa abajo para comprobar si Windows los ve con el
                  permiso actual.
                </p>
                <div className="gd-row" style={{ marginBottom: 10 }}>
                  <button
                    className="gd-btn primary"
                    disabled={diagBusy || !snap.oauth.connected || !snap.folderLink}
                    onClick={handleRunAndroidProbe}
                  >
                    Comprobar archivos visibles en Drive
                  </button>
                </div>
                {androidProbe && (
                  <>
                    <div className="gd-alert warn" style={{ marginBottom: 10 }}>
                      {androidProbe.recommendation}
                    </div>
                    {androidProbe.sampleFiles.length > 0 && (
                      <div className="gd-list">
                        {androidProbe.sampleFiles.map((f) => (
                          <div className="gd-list-item" key={f.id}>
                            <div className="gd-mono">{f.path}</div>
                            <div className="gd-muted">
                              {formatBytes(f.size)} · {formatRelativeDate(f.modifiedTime)}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </section>
            </>
          )}
        </main>
      </div>
    </div>
  );
};

export default App;
