import type { SettingSchemaDesc } from "@logseq/libs/dist/LSPlugin.user";
import { DEFAULT_REDIRECT_URI } from "../auth/oauthManager";
import type { PluginSyncSettings } from "../types/sync";

export const PLUGIN_ID = "logseq-plugin-gdrive-sync";
export const TOOLBAR_KEY = "gdrive-sync";

export const ALLOWED_LOGSEQ_CONFIG_FILES = new Set([
  "logseq/config.edn",
  "logseq/custom.css",
  "logseq/custom.js",
  "logseq/metadata.edn",
]);

export const DEFAULT_SETTINGS: PluginSyncSettings = {
  // Per architecture plan: keep auto-triggers OFF until manual sync + Android round-trip are validated.
  autoSyncOnStartup: false,
  autoSyncOnFocus: false,
  autoSyncOnGraphChange: false,
  autoSyncOnChange: false,
  autoSyncDelaySeconds: 15,
  periodicSync: false,
  periodicSyncIntervalSeconds: 120,
  autoSyncOnHidden: false,
  checkWhenDBChanged: true,
  propagateDeletes: false,
  syncLogseqConfigFiles: true,
  maxFileSizeMB: 50,
  excludePatterns: "# Una regla por línea\n*.tmp\n*.bak\n",
  oauthScopeMode: "drive.file",
  oauthRedirectUri: DEFAULT_REDIRECT_URI,
};

export const SETTINGS_SCHEMA: SettingSchemaDesc[] = [
  {
    key: "headingTriggers",
    type: "heading",
    title: "Disparadores automáticos (activar tras validar sincronización manual)",
    description:
      "Conserva los disparadores útiles de Git Sync. Se recomienda probar primero la sincronización manual y la compatibilidad con Android.",
    default: null,
  },
  {
    key: "autoSyncOnStartup",
    title: "Sincronizar al iniciar Logseq",
    type: "boolean",
    default: DEFAULT_SETTINGS.autoSyncOnStartup,
    description: "Inicia una sincronización automática al abrir Logseq.",
  },
  {
    key: "autoSyncOnFocus",
    title: "Sincronizar al volver a Logseq",
    type: "boolean",
    default: DEFAULT_SETTINGS.autoSyncOnFocus,
    description: "Sincroniza al recuperar el foco de la ventana en Windows.",
  },
  {
    key: "autoSyncOnGraphChange",
    title: "Sincronizar al cambiar de grafo",
    type: "boolean",
    default: DEFAULT_SETTINGS.autoSyncOnGraphChange,
    description: "Sincroniza automáticamente al cambiar a otro grafo vinculado.",
  },
  {
    key: "autoSyncOnChange",
    title: "Sincronizar tras cambios en el grafo",
    type: "boolean",
    default: DEFAULT_SETTINGS.autoSyncOnChange,
    description:
      "Agrupa ediciones consecutivas y sincroniza tras unos segundos de inactividad.",
  },
  {
    key: "autoSyncDelaySeconds",
    title: "Retraso tras cambios (segundos)",
    type: "number",
    default: DEFAULT_SETTINGS.autoSyncDelaySeconds,
    description: "Segundos de espera sin nuevos cambios antes de sincronizar (5 a 3600).",
  },
  {
    key: "periodicSync",
    title: "Sincronización periódica",
    type: "boolean",
    default: DEFAULT_SETTINGS.periodicSync,
    description: "Ejecuta una sincronización de seguridad a intervalos regulares.",
  },
  {
    key: "periodicSyncIntervalSeconds",
    title: "Intervalo periódico (segundos)",
    type: "number",
    default: DEFAULT_SETTINGS.periodicSyncIntervalSeconds,
    description: "Intervalo en segundos entre comprobaciones periódicas (30 a 86400).",
  },
  {
    key: "autoSyncOnHidden",
    title: "Intentar sincronizar al ocultar/minimizar ventana",
    type: "boolean",
    default: DEFAULT_SETTINGS.autoSyncOnHidden,
    description:
      "Lanza un intento de sincronización al ocultar Logseq. El cierre abrupto de la app no garantiza que finalice.",
  },
  {
    key: "checkWhenDBChanged",
    title: "Marcar cambios pendientes en la barra",
    type: "boolean",
    default: DEFAULT_SETTINGS.checkWhenDBChanged,
    description: "Muestra indicador en el icono cuando hay ediciones locales pendientes.",
  },
  {
    key: "headingRules",
    type: "heading",
    title: "Reglas de sincronización",
    description:
      "Controla borrados, archivos de configuración de Logseq y exclusiones.",
    default: null,
  },
  {
    key: "propagateDeletes",
    title: "Propagar borrados entre Windows y Drive",
    type: "boolean",
    default: DEFAULT_SETTINGS.propagateDeletes,
    description:
      "Desactivado por seguridad hasta validar borrados/renombrados con la app Android. Si está activo, los archivos remotos se envían a la papelera de Drive.",
  },
  {
    key: "syncLogseqConfigFiles",
    title: "Sincronizar configuración segura de Logseq (config.edn, custom.css)",
    type: "boolean",
    default: DEFAULT_SETTINGS.syncLogseqConfigFiles,
    description:
      "Sincroniza solo config.edn, custom.css, custom.js y metadata.edn dentro de logseq/. Nunca sincroniza bak/, .git ni cachés.",
  },
  {
    key: "maxFileSizeMB",
    title: "Tamaño máximo de archivo (MB)",
    type: "number",
    default: DEFAULT_SETTINGS.maxFileSizeMB,
    description: "Omitir archivos mayores a este tamaño en MB (0 = sin límite).",
  },
  {
    key: "excludePatterns",
    title: "Patrones excluidos",
    type: "string",
    inputAs: "textarea",
    default: DEFAULT_SETTINGS.excludePatterns,
    description:
      "Rutas o extensiones adicionales a excluir (una por línea, p. ej. *.tmp o carpeta/).",
  },
  {
    key: "headingOAuth",
    type: "heading",
    title: "OAuth de Google (sin secretos incrustados)",
    description:
      "Los tokens y credenciales se guardan fuera del grafo. Usa primero drive.file para validar visibilidad con Android.",
    default: null,
  },
  {
    key: "oauthScopeMode",
    title: "Permiso de Google Drive",
    type: "enum",
    enumPicker: "select",
    enumChoices: ["drive.file", "drive"],
    default: DEFAULT_SETTINGS.oauthScopeMode,
    description:
      "Empieza con drive.file (mínimo privilegio). Cambia a drive solo si la prueba con archivos creados en Android confirma que drive.file no los ve.",
  },
  {
    key: "oauthRedirectUri",
    title: "URI de redirección OAuth",
    type: "string",
    default: DEFAULT_SETTINGS.oauthRedirectUri,
    description:
      "Por defecto usa loopback local (http://127.0.0.1:53682/callback) compatible con clientes OAuth de tipo Desktop.",
  },
];

export function readPluginSettings(raw?: Record<string, unknown>): PluginSyncSettings {
  const clamp = (val: unknown, fallback: number, min: number, max: number) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };

  return {
    autoSyncOnStartup: Boolean(raw?.autoSyncOnStartup ?? DEFAULT_SETTINGS.autoSyncOnStartup),
    autoSyncOnFocus: Boolean(raw?.autoSyncOnFocus ?? DEFAULT_SETTINGS.autoSyncOnFocus),
    autoSyncOnGraphChange: Boolean(
      raw?.autoSyncOnGraphChange ?? DEFAULT_SETTINGS.autoSyncOnGraphChange
    ),
    autoSyncOnChange: Boolean(raw?.autoSyncOnChange ?? DEFAULT_SETTINGS.autoSyncOnChange),
    autoSyncDelaySeconds: clamp(
      raw?.autoSyncDelaySeconds,
      DEFAULT_SETTINGS.autoSyncDelaySeconds,
      5,
      3600
    ),
    periodicSync: Boolean(raw?.periodicSync ?? DEFAULT_SETTINGS.periodicSync),
    periodicSyncIntervalSeconds: clamp(
      raw?.periodicSyncIntervalSeconds,
      DEFAULT_SETTINGS.periodicSyncIntervalSeconds,
      30,
      86400
    ),
    autoSyncOnHidden: Boolean(raw?.autoSyncOnHidden ?? DEFAULT_SETTINGS.autoSyncOnHidden),
    checkWhenDBChanged: Boolean(raw?.checkWhenDBChanged ?? DEFAULT_SETTINGS.checkWhenDBChanged),
    propagateDeletes: Boolean(raw?.propagateDeletes ?? DEFAULT_SETTINGS.propagateDeletes),
    syncLogseqConfigFiles: Boolean(
      raw?.syncLogseqConfigFiles ?? DEFAULT_SETTINGS.syncLogseqConfigFiles
    ),
    maxFileSizeMB: clamp(raw?.maxFileSizeMB, DEFAULT_SETTINGS.maxFileSizeMB, 0, 2048),
    excludePatterns:
      typeof raw?.excludePatterns === "string"
        ? raw.excludePatterns
        : DEFAULT_SETTINGS.excludePatterns,
    oauthScopeMode: raw?.oauthScopeMode === "drive" ? "drive" : "drive.file",
    oauthRedirectUri:
      typeof raw?.oauthRedirectUri === "string" && raw.oauthRedirectUri.trim()
        ? raw.oauthRedirectUri.trim()
        : DEFAULT_SETTINGS.oauthRedirectUri,
  };
}

export type ToolbarBadgeState = "idle" | "pending" | "syncing" | "conflict" | "error";

export function buildToolbarStyle(state: ToolbarBadgeState): string {
  const selector = `#injected-ui-item-${TOOLBAR_KEY}-${PLUGIN_ID}`;
  // Match logseq-plugin-git-sync: red dot when working (blinking) or needing attention (solid)
  const showDot = state !== "idle";
  const dotColor = showDot ? "rgb(237, 66, 69)" : "transparent";
  const anim = state === "syncing" ? "animation: gdrive-blink 1s linear infinite;" : "";

  return `
${selector} {
  position: relative;
  display: inline-flex;
  align-items: center;
}
${selector} > a.button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--ls-icon-color, var(--ls-secondary-text-color));
  opacity: 0.72;
}
${selector} > a.button:hover {
  opacity: 1;
}
${selector}::after {
  display: ${showDot ? "block" : "none"};
  content: '';
  position: absolute;
  width: 8px;
  height: 8px;
  border-radius: 100%;
  background-color: ${dotColor};
  right: 4px;
  top: 4px;
  pointer-events: none;
  ${anim}
}
@keyframes gdrive-blink {
  0% { opacity: 0; }
  50% { opacity: 1; }
  100% { opacity: 0; }
}
`;
}
