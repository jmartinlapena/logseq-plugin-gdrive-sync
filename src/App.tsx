import React, { useEffect, useMemo, useState } from "react";
import { getSyncService, type SyncControllerSnapshot } from "./helper/sync";
import { formatRelativeDate } from "./helper/util";
import type { OAuthScopeMode } from "./types/sync";

interface AppProps {
  previewMode?: boolean;
}

function applyLogseqTheme(mode: "light" | "dark") {
  const root = document.documentElement;
  root.setAttribute("data-theme", mode);

  // Pull real Logseq theme variables from host document when available
  try {
    const hostWin = top;
    const hostRoot = hostWin?.document?.documentElement;
    if (!hostWin || !hostRoot) return;
    const cs = hostWin.getComputedStyle(hostRoot);
    const map: Array<[string, string]> = [
      ["--ls-primary-background-color", "--gd-bg"],
      ["--ls-secondary-background-color", "--gd-surface"],
      ["--ls-border-color", "--gd-border"],
      ["--ls-primary-text-color", "--gd-text"],
      ["--ls-secondary-text-color", "--gd-muted"],
      ["--ls-link-text-color", "--gd-accent"],
      ["--ls-tertiary-background-color", "--gd-hover"],
    ];
    for (const [src, dst] of map) {
      const val = cs.getPropertyValue(src).trim();
      if (val) root.style.setProperty(dst, val);
    }
  } catch {
    // Fallback to light/dark CSS tokens in index.css
  }
}

export const App: React.FC<AppProps> = ({ previewMode = false }) => {
  const service = useMemo(() => getSyncService(previewMode), [previewMode]);
  const [snap, setSnap] = useState<SyncControllerSnapshot | null>(null);
  const [showConflicts, setShowConflicts] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "warn" | "danger"; text: string } | null>(
    null
  );

  // OAuth form
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [scopeMode, setScopeMode] = useState<OAuthScopeMode>("drive.file");
  const [callbackUrl, setCallbackUrl] = useState("");
  const [authBusy, setAuthBusy] = useState(false);

  // Drive folder form
  const [folderInput, setFolderInput] = useState("");
  const [folderBusy, setFolderBusy] = useState(false);

  useEffect(() => {
    // Sync theme with Logseq (initial + live changes)
    const initTheme = async () => {
      try {
        if (typeof logseq !== "undefined" && logseq?.App?.getUserConfigs) {
          const cfg = await logseq.App.getUserConfigs();
          applyLogseqTheme(cfg?.preferredThemeMode === "dark" ? "dark" : "light");
          return;
        }
      } catch {
        // ignore
      }
      const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
      applyLogseqTheme(prefersDark ? "dark" : "light");
    };

    void initTheme();

    let offTheme: (() => void) | undefined;
    if (typeof logseq !== "undefined" && logseq?.App?.onThemeModeChanged) {
      offTheme = logseq.App.onThemeModeChanged(({ mode }) => {
        applyLogseqTheme(mode === "dark" ? "dark" : "light");
      });
    }

    const unsub = service.subscribe((next) => {
      setSnap(next);
      setClientId((prev) => prev || next.oauth.clientId || "");
      setScopeMode(next.oauth.scopeMode);
    });

    const onOpenConflicts = () => setShowConflicts(true);
    window.addEventListener("gdrive-sync:open-conflicts", onOpenConflicts);

    return () => {
      unsub();
      offTheme?.();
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

  const handleAuthorizeLocal = async () => {
    setFeedback(null);
    try {
      const res = await service.authorizeLocalGraph();
      setFeedback({
        kind: res.nameMatchesGraph ? "ok" : "warn",
        text: res.nameMatchesGraph
          ? `Carpeta "${res.directoryName}" autorizada.`
          : `Carpeta "${res.directoryName}" autorizada (verifica que sea la raíz del grafo).`,
      });
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    }
  };

  const handleConnectGoogle = async () => {
    setAuthBusy(true);
    setFeedback(null);
    try {
      await service.saveOAuthClient({
        clientId,
        clientSecret: clientSecret || undefined,
        scopeMode,
      });
      await service.startGoogleLogin(scopeMode);
      setFeedback({
        kind: "ok",
        text: "Acepta en el navegador y pega abajo la URL completa de redirección.",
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
      setFeedback({ kind: "ok", text: "Sesión de Google iniciada." });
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
      setFeedback({ kind: "warn", text: "Cuenta de Google desconectada." });
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLinkFolder = async () => {
    if (!folderInput.trim()) return;
    setFolderBusy(true);
    setFeedback(null);
    try {
      const link = await service.linkRemoteFolderById(folderInput);
      setFolderInput("");
      setFeedback({ kind: "ok", text: `Carpeta vinculada: ${link.folderName}` });
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    } finally {
      setFolderBusy(false);
    }
  };

  const handleCreateFolder = async () => {
    if (!folderInput.trim()) return;
    setFolderBusy(true);
    setFeedback(null);
    try {
      const link = await service.createAndLinkRemoteFolder(folderInput.trim());
      setFolderInput("");
      setFeedback({ kind: "ok", text: `Carpeta creada y vinculada: ${link.folderName}` });
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    } finally {
      setFolderBusy(false);
    }
  };

  const handleSyncNow = async () => {
    setFeedback(null);
    try {
      const res = await service.requestSync("manual", { showNotifications: true });
      if (res.status === "success") {
        setFeedback({
          kind: "ok",
          text: `Sincronizado (↑${res.uploaded} ↓${res.downloaded} =${res.converged})`,
        });
      } else if (res.status === "conflicts") {
        setShowConflicts(true);
        setFeedback({
          kind: "warn",
          text: `${res.conflicts.length} conflicto(s): se conservaron ambas versiones.`,
        });
      } else if (res.errors.length > 0) {
        setFeedback({ kind: "danger", text: res.errors[0] });
      }
    } catch (err) {
      setFeedback({ kind: "danger", text: (err as Error).message });
    }
  };

  if (!snap) return null;

  return (
    <div
      className="gd-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !previewMode) closeUI();
      }}
    >
      <div className="gd-panel" role="dialog" aria-label="Google Drive Sync">
        <header className="gd-header">
          <div>
            <h1 className="gd-title">Google Drive Sync</h1>
            <div className="gd-graph">{snap.graph?.name ?? "Sin grafo activo"}</div>
          </div>
          {!previewMode && (
            <button className="gd-icon-btn" onClick={closeUI} title="Cerrar">
              ×
            </button>
          )}
        </header>

        <div className="gd-body">
          {/* Primary actions */}
          <div className="gd-actions">
            <button className="gd-btn primary" disabled={!canSync} onClick={handleSyncNow}>
              {snap.syncing ? snap.progress.message || "Sincronizando…" : "Sincronizar ahora"}
            </button>
            <button
              className="gd-btn"
              onClick={() => setShowConflicts((v) => !v)}
              title="Ver conflictos"
            >
              Conflictos ({unresolvedConflicts.length})
            </button>
          </div>

          {feedback && <div className={`gd-alert ${feedback.kind}`}>{feedback.text}</div>}
          {!feedback && snap.lastError && (
            <div className="gd-alert danger">{snap.lastError}</div>
          )}

          {/* First-link confirmation summary */}
          {snap.pendingInitialPlan && (
            <div className="gd-section">
              <div className="gd-label">Confirmar primera vinculación</div>
              <div className="gd-muted">
                Subir: <strong>{snap.pendingInitialPlan.summary.uploadNew}</strong> · Descargar:{" "}
                <strong>{snap.pendingInitialPlan.summary.downloadNew}</strong> · Idénticos:{" "}
                <strong>{snap.pendingInitialPlan.summary.converged}</strong> · Conflictos:{" "}
                <strong>{snap.pendingInitialPlan.summary.conflicts}</strong>
              </div>
              <div className="gd-row-wrap">
                <button
                  className="gd-btn primary sm"
                  onClick={() => void service.confirmInitialLinkAndSync()}
                >
                  Confirmar y sincronizar
                </button>
                <button className="gd-btn sm" onClick={() => service.cancelPendingInitialPlan()}>
                  Cancelar
                </button>
              </div>
            </div>
          )}

          {/* Conflicts collapsible list */}
          {showConflicts && (
            <div className="gd-section">
              <div className="gd-row">
                <span className="gd-label">Conflictos ({unresolvedConflicts.length})</span>
                {(snap.syncState?.conflicts.some((c) => c.resolved) ?? false) && (
                  <button
                    className="gd-btn sm"
                    onClick={() => void service.clearResolvedConflicts()}
                  >
                    Limpiar
                  </button>
                )}
              </div>
              {(snap.syncState?.conflicts.length ?? 0) === 0 ? (
                <div className="gd-muted">No hay conflictos pendientes.</div>
              ) : (
                <div className="gd-list">
                  {snap.syncState!.conflicts.map((c) => (
                    <div className="gd-list-item" key={c.id}>
                      <div>
                        <div className="gd-mono">{c.path}</div>
                        <div className="gd-muted">{c.detail}</div>
                        {c.conflictCopyPath && (
                          <div className="gd-muted gd-mono">Copia: {c.conflictCopyPath}</div>
                        )}
                      </div>
                      {!c.resolved && (
                        <button
                          className="gd-btn sm"
                          onClick={() => void service.resolveConflict(c.id)}
                        >
                          Resuelto
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 1. Local graph folder */}
          <div className="gd-section">
            <div className="gd-row">
              <div>
                <span className={`gd-dot ${snap.localAuthorized ? "ok" : "warn"}`} />
                <span className="gd-label">Carpeta del grafo</span>
              </div>
              <button className="gd-btn sm" onClick={handleAuthorizeLocal}>
                {snap.localAuthorized ? "Cambiar" : "Autorizar"}
              </button>
            </div>
          </div>

          {/* 2. Google OAuth */}
          <div className="gd-section">
            <div className="gd-row">
              <div>
                <span className={`gd-dot ${snap.oauth.connected ? "ok" : "warn"}`} />
                <span className="gd-label">Google</span>
                {snap.oauth.connected && (
                  <span className="gd-muted">
                    {" "}
                    · {snap.oauth.account?.email ?? "Conectado"} ({snap.oauth.scopeMode})
                  </span>
                )}
              </div>
              {snap.oauth.connected && (
                <button
                  className="gd-btn sm danger"
                  disabled={authBusy}
                  onClick={handleDisconnect}
                >
                  Desconectar
                </button>
              )}
            </div>

            {!snap.oauth.connected && (
              <>
                <input
                  className="gd-input"
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  placeholder="OAuth Client ID (....apps.googleusercontent.com)"
                />
                <input
                  className="gd-input"
                  type="password"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                  placeholder={
                    snap.oauth.hasClientSecret
                      ? "Client Secret guardado"
                      : "OAuth Client Secret (Desktop app)"
                  }
                />
                <div className="gd-row">
                  <select
                    className="gd-select"
                    value={scopeMode}
                    onChange={(e) => setScopeMode(e.target.value as OAuthScopeMode)}
                  >
                    <option value="drive.file">Permiso: drive.file (mínimo)</option>
                    <option value="drive">Permiso: drive (completo)</option>
                  </select>
                  <button
                    className="gd-btn primary sm"
                    disabled={authBusy || !clientId.trim()}
                    onClick={handleConnectGoogle}
                  >
                    Conectar Google
                  </button>
                </div>

                {snap.oauth.hasPendingAuthorization && (
                  <div className="gd-row">
                    <input
                      className="gd-input"
                      value={callbackUrl}
                      onChange={(e) => setCallbackUrl(e.target.value)}
                      placeholder="Pega la URL completa (?state=...&code=...)"
                    />
                    <button
                      className="gd-btn primary sm"
                      disabled={authBusy || !callbackUrl.trim()}
                      onClick={handleFinishOAuth}
                    >
                      Completar
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          {/* 3. Linked Drive folder */}
          <div className="gd-section">
            <div className="gd-row">
              <div>
                <span className={`gd-dot ${snap.folderLink ? "ok" : "warn"}`} />
                <span className="gd-label">Carpeta Drive</span>
                {snap.folderLink && (
                  <span className="gd-muted"> · {snap.folderLink.folderName}</span>
                )}
              </div>
              {snap.folderLink && (
                <button
                  className="gd-btn sm"
                  onClick={() => void service.unlinkRemoteFolder()}
                >
                  Cambiar
                </button>
              )}
            </div>

            {!snap.folderLink && (
              <div className="gd-row-wrap">
                <input
                  className="gd-input"
                  value={folderInput}
                  onChange={(e) => setFolderInput(e.target.value)}
                  placeholder="ID/URL de carpeta existente o nombre para crearla"
                  disabled={!snap.oauth.connected || folderBusy}
                />
                <button
                  className="gd-btn primary sm"
                  disabled={!snap.oauth.connected || folderBusy || !folderInput.trim()}
                  onClick={handleLinkFolder}
                >
                  Vincular por ID
                </button>
                <button
                  className="gd-btn sm"
                  disabled={!snap.oauth.connected || folderBusy || !folderInput.trim()}
                  onClick={handleCreateFolder}
                >
                  Crear carpeta
                </button>
              </div>
            )}
          </div>
        </div>

        <footer className="gd-footer">
          <span>Última sync: {formatRelativeDate(snap.syncState?.lastSuccessAt)}</span>
          <span>
            {snap.syncing
              ? "Sincronizando…"
              : snap.lastError
              ? "Error"
              : unresolvedConflicts.length > 0
              ? `${unresolvedConflicts.length} conflicto(s)`
              : snap.pendingInitialPlan
              ? "Confirmar 1ª sync"
              : !snap.localAuthorized || !snap.oauth.connected || !snap.folderLink
              ? "Configuración pendiente"
              : snap.pendingLocalChanges
              ? "Cambios pendientes"
              : snap.syncState?.initialized
              ? `Al día (${Object.keys(snap.syncState.baselines).length} archivos)`
              : "Listo para 1ª sync"}
          </span>
        </footer>
      </div>
    </div>
  );
};

export default App;
