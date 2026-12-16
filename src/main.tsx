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

  logseq.ready(() => {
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
      template: `<a data-on-click="openGDriveSyncPanel" class="button" title="Google Drive Sync" style="display:inline-flex;align-items:center;justify-content:center;"><svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 100 100" fill="none"><g transform="translate(6.35, 11)"><path d="M6.6 66.85l3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8H0c0 1.55.4 3.1 1.2 4.5z" fill="#0066DA"/><path d="M43.65 25L29.9 1.2c-1.35.8-2.5 1.9-3.3 3.3L1.2 48.5A9.06 9.06 0 0 0 0 53h27.5z" fill="#00AC47"/><path d="M73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5H59.8l5.85 11.5z" fill="#EA4335"/><path d="M43.65 25L57.4 1.2C56.05.4 54.5 0 52.9 0H34.4c-1.6 0-3.15.45-4.5 1.2z" fill="#00832D"/><path d="M59.8 53H27.5L13.75 76.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z" fill="#2684FC"/><path d="M73.4 26.5l-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3L43.65 25 59.8 53h27.45c0-1.55-.4-3.1-1.2-4.5z" fill="#FFBA00"/></g></svg></a>`,
    });

    logseq.App.registerCommandPalette(
      {
        key: "logseq-plugin-gdrive-sync:open",
        label: "Google Drive Sync: Abrir panel",
      },
      () => {
        void service.refreshActiveGraph();
        logseq.showMainUI({ autoFocus: true });
      }
    );

    logseq.App.registerCommandPalette(
      {
        key: "logseq-plugin-gdrive-sync:sync-now",
        label: "Google Drive Sync: Sincronizar ahora",
        keybinding: {
          binding: "mod+alt+g",
          mode: "global",
        },
      },
      () => {
        void service.requestSync("manual", { showNotifications: true });
      }
    );

    logseq.App.registerCommandPalette(
      {
        key: "logseq-plugin-gdrive-sync:conflicts",
        label: "Google Drive Sync: Ver conflictos",
      },
      () => {
        void service.refreshActiveGraph();
        window.dispatchEvent(new Event("gdrive-sync:open-conflicts"));
        logseq.showMainUI({ autoFocus: true });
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
