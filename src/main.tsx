import "@logseq/libs";
import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { readPluginSettings, SETTINGS_SCHEMA, TOOLBAR_KEY } from "./helper/constants";
import { getSyncService } from "./helper/sync";
import { debounce } from "./helper/util";
import "./index.css";

const isDevelopment = import.meta.env.DEV;

function mountApp(previewMode: boolean) {
  const rootEl = document.getElementById("root");
  if (!rootEl) return;
  createRoot(rootEl).render(
    <React.StrictMode>
      <App previewMode={previewMode} />
    </React.StrictMode>
  );
}

if (isDevelopment) {
  mountApp(true);
} else {
  console.log("=== logseq-plugin-gdrive-sync loaded ===");

  let booted = false;

  logseq.ready(() => {
    if (booted) return;
    booted = true;
    const service = getSyncService(false);
    mountApp(false);

    logseq.setMainUIInlineStyle({
      position: "fixed",
      zIndex: 999,
      inset: "0",
    });

    logseq.useSettingsSchema(SETTINGS_SCHEMA);

    let autoChangeTimer: ReturnType<typeof setTimeout> | undefined;
    let periodicTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    const currentSettings = () =>
      readPluginSettings(logseq.settings as Record<string, unknown> | undefined);

    const runAutomaticSync = async (
      trigger: "startup" | "focus" | "graph-change" | "db-change" | "periodic" | "hidden"
    ) => {
      if (disposed) return;
      const snap = await service.getSnapshot();
      // Never fire automatic background syncs before initial setup & first-link confirmation
      if (
        !snap.localAuthorized ||
        !snap.oauth.connected ||
        !snap.folderLink ||
        !snap.syncState?.initialized
      ) {
        return;
      }
      await service.requestSync(trigger, {
        requireInitialLinkConfirmation: true,
        showNotifications: false,
      });
    };

    const debouncedFocusSync = debounce(() => {
      if (!currentSettings().autoSyncOnFocus) return;
      void runAutomaticSync("focus");
    }, 400);

    const scheduleAutoSyncAfterChange = () => {
      const settings = currentSettings();
      if (!settings.autoSyncOnChange) return;
      if (autoChangeTimer) clearTimeout(autoChangeTimer);
      autoChangeTimer = setTimeout(() => {
        autoChangeTimer = undefined;
        if (disposed || !currentSettings().autoSyncOnChange) return;
        void runAutomaticSync("db-change");
      }, settings.autoSyncDelaySeconds * 1000);
    };

    const schedulePeriodicSync = () => {
      if (disposed) return;
      if (periodicTimer) clearTimeout(periodicTimer);
      const intervalMs = currentSettings().periodicSyncIntervalSeconds * 1000;
      periodicTimer = setTimeout(async () => {
        periodicTimer = undefined;
        if (disposed) return;
        if (currentSettings().periodicSync) {
          await runAutomaticSync("periodic");
        }
        schedulePeriodicSync();
      }, intervalMs);
    };

    logseq.provideModel({
      openGDriveSyncPanel() {
        void service.refreshActiveGraph();
        logseq.toggleMainUI();
      },
    });

    logseq.App.registerUIItem("toolbar", {
      key: TOOLBAR_KEY,
      template: `<a data-on-click="openGDriveSyncPanel" class="button" title="Google Drive Sync"><svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" style="display:block;"><path d="M12 10l-6 10l-3 -5l6 -10z" /><path d="M9 15h12l-3 5h-12" /><path d="M15 15l-6 -10h6l6 10z" /></svg></a>`,
    });

    logseq.App.registerCommandPalette(
      {
        key: "open",
        label: "Google Drive Sync: Abrir panel",
      },
      () => {
        void service.refreshActiveGraph();
        logseq.showMainUI({ autoFocus: true });
      }
    );

    logseq.App.registerCommandPalette(
      {
        key: "sync-now",
        label: "Google Drive Sync: Sincronizar ahora",
        keybinding: {
          binding: "mod+s",
          mode: "global",
        },
      },
      () => {
        // Brief delay so Logseq flushes the currently edited block to disk before syncing
        setTimeout(() => {
          void service.requestSync("manual", { showNotifications: true });
        }, 350);
      }
    );

    logseq.App.registerCommandPalette(
      {
        key: "conflicts",
        label: "Google Drive Sync: Ver conflictos",
      },
      () => {
        void service.refreshActiveGraph();
        window.dispatchEvent(new Event("gdrive-sync:open-conflicts"));
        logseq.showMainUI({ autoFocus: true });
      }
    );

    logseq.App.registerCommandPalette(
      {
        key: "export-rclone-conf",
        label: "Google Drive Sync: Exportar rclone.conf para Android (Round Sync)",
      },
      async () => {
        try {
          const conf = await service.exportRcloneConfigForAndroid();
          const blob = new Blob([conf], { type: "text/plain;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = "rclone.conf";
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          logseq.UI.showMsg(
            "rclone.conf descargado. Impórtalo en Round Sync (Android) y borra el archivo temporal después.",
            "success",
            { timeout: 0 }
          );
        } catch (err) {
          logseq.UI.showMsg((err as Error).message, "error", { timeout: 0 });
        }
      }
    );

    // Initialize current graph state
    void service.refreshActiveGraph().then(() => {
      if (currentSettings().autoSyncOnStartup) {
        setTimeout(() => {
          void runAutomaticSync("startup");
        }, 1200);
      }
    });

    // DB change listener: ignores plugin's own local writes to avoid sync loops
    logseq.DB.onChanged(() => {
      const accepted = service.markLocalDbChanged();
      if (!accepted) return;
      if (currentSettings().autoSyncOnChange) {
        scheduleAutoSyncAfterChange();
      }
    });

    // Graph switch: cancel/drain previous graph session safely BEFORE activating the new graph
    logseq.App.onCurrentGraphChanged(async () => {
      if (autoChangeTimer) {
        clearTimeout(autoChangeTimer);
        autoChangeTimer = undefined;
      }
      await service.refreshActiveGraph();
      if (currentSettings().autoSyncOnGraphChange) {
        setTimeout(() => {
          void runAutomaticSync("graph-change");
        }, 600);
      }
    });

    // Focus & visibility triggers (window hide attempts a sync; abrupt close is not guaranteed)
    const handleWindowFocus = () => {
      debouncedFocusSync();
    };

    const handleVisibilityChange = () => {
      const visibilityState = top?.document?.visibilityState;
      if (visibilityState === "visible") {
        debouncedFocusSync();
      } else if (visibilityState === "hidden" && currentSettings().autoSyncOnHidden) {
        void runAutomaticSync("hidden");
      }
    };

    if (top) {
      top.addEventListener("focus", handleWindowFocus);
      top.document?.addEventListener("visibilitychange", handleVisibilityChange);
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        logseq.hideMainUI({ restoreEditingCursor: true });
      }
    };
    document.addEventListener("keydown", handleKeyDown);

    schedulePeriodicSync();

    logseq.beforeunload(async () => {
      disposed = true;
      if (autoChangeTimer) clearTimeout(autoChangeTimer);
      if (periodicTimer) clearTimeout(periodicTimer);
      document.removeEventListener("keydown", handleKeyDown);
      if (top) {
        top.removeEventListener("focus", handleWindowFocus);
        top.document?.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      await service.coordinator.dispose();
    });
  });
}
