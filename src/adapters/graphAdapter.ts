import { ALLOWED_LOGSEQ_CONFIG_FILES } from "../helper/constants";
import { bytesEqual, sha256Hex } from "../helper/crypto";
import type { IKeyValueStore } from "../storage/kvStore";
import type { GraphInfo, GraphProbeResult, LocalFileEntry, LocalFileSnapshot } from "../types/sync";

const HANDLE_KEY_PREFIX = "graphHandle:";

const ALWAYS_EXCLUDED_SEGMENTS = new Set([
  ".git",
  ".logseq",
  ".trash",
  ".recycle",
  ".obsidian",
  ".vscode",
  "node_modules",
]);

const CREDENTIAL_PATTERNS = [
  /\.pem$/i,
  /\.key$/i,
  /\.crswap$/i,
  /^credentials.*\.json$/i,
  /^client_secret.*\.json$/i,
  /oauth.*token.*\.json$/i,
];

export interface ExclusionOptions {
  syncLogseqConfigFiles: boolean;
  excludePatterns: string;
}

export function normalizeRelativePath(raw: string): string {
  const normalized = raw
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\/{2,}/g, "/");

  if (!normalized) return "";
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new Error(`Ruta relativa insegura rechazada: "${raw}"`);
    }
  }
  return normalized;
}

export function parseExcludeRules(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

/**
 * Determines whether a graph-relative path must be excluded from sync.
 * Always protects `.git`, caches, backups, hidden directories, temp files, and credentials.
 */
export function isPathExcluded(
  relativePath: string,
  isFolder: boolean,
  options: ExclusionOptions
): boolean {
  const path = normalizeRelativePath(relativePath);
  if (!path) return false;

  const segments = path.split("/");
  const fileName = segments[segments.length - 1];

  // Never sync hidden files/dirs or known non-note directories
  for (const seg of segments) {
    if (seg.startsWith(".") || ALWAYS_EXCLUDED_SEGMENTS.has(seg.toLowerCase())) {
      return true;
    }
  }

  // Never sync credential or atomic-swap temporary files
  if (!isFolder && CREDENTIAL_PATTERNS.some((re) => re.test(fileName))) {
    return true;
  }

  // Handle Logseq's internal `logseq/` directory carefully:
  // Only explicit user config files may sync when enabled; bak/, caches, and txid never sync.
  if (segments[0].toLowerCase() === "logseq") {
    if (!options.syncLogseqConfigFiles) return true;
    if (isFolder) {
      // Allow walking only the top-level `logseq` folder itself, never `logseq/bak`, etc.
      return segments.length > 1;
    }
    return !ALLOWED_LOGSEQ_CONFIG_FILES.has(path.toLowerCase());
  }

  const rules = parseExcludeRules(options.excludePatterns);
  return rules.some((rule) => {
    if (rule.startsWith("*.")) {
      return path.toLowerCase().endsWith(rule.slice(1).toLowerCase());
    }
    const anchored = rule.replace(/^\/+|\/+$/g, "");
    if (!anchored) return false;
    if (rule.startsWith("/") || anchored.includes("/")) {
      return (
        path.toLowerCase() === anchored.toLowerCase() ||
        path.toLowerCase().startsWith(`${anchored.toLowerCase()}/`)
      );
    }
    return segments.some((seg) => seg.toLowerCase() === anchored.toLowerCase());
  });
}

/**
 * Low-level filesystem backend scoped strictly to a single Logseq graph root.
 */
export interface IGraphFileBackend {
  readonly name: string;
  isAuthorized(): Promise<boolean>;
  authorize(graph: GraphInfo): Promise<{ directoryName: string; nameMatchesGraph: boolean }>;
  revokeAuthorization(): Promise<void>;
  listFiles(options: ExclusionOptions): Promise<Map<string, LocalFileEntry>>;
  stat(relativePath: string): Promise<LocalFileEntry | null>;
  readFile(relativePath: string): Promise<Uint8Array>;
  writeFileAtomic(relativePath: string, content: Uint8Array): Promise<LocalFileEntry>;
  deleteFile(relativePath: string): Promise<void>;
}

/**
 * File System Access API backend for Logseq Desktop (Chromium/Electron).
 *
 * Uses `showDirectoryPicker({ mode: "readwrite" })` and persists the handle in IndexedDB
 * (outside the graph). Writes use `createWritable()` which writes to a temp swap file and
 * atomically replaces the target on `.close()`.
 */
export class FileSystemAccessBackend implements IGraphFileBackend {
  readonly name = "File System Access API (Chromium/Electron)";
  private handle: FileSystemDirectoryHandle | null = null;

  constructor(
    private readonly graphKey: string,
    private readonly store: IKeyValueStore
  ) {}

  private storageKey(): string {
    return `${HANDLE_KEY_PREFIX}${this.graphKey}`;
  }

  private getPicker(): Window["showDirectoryPicker"] | undefined {
    if (typeof window !== "undefined" && typeof window.showDirectoryPicker === "function") {
      return window.showDirectoryPicker.bind(window);
    }
    try {
      if (typeof top !== "undefined" && top && typeof top.showDirectoryPicker === "function") {
        return top.showDirectoryPicker.bind(top);
      }
    } catch {
      // cross-origin top fallback
    }
    return undefined;
  }

  private async ensureHandle(requestIfNeeded = false): Promise<FileSystemDirectoryHandle> {
    if (!this.handle) {
      const saved = await this.store.get<FileSystemDirectoryHandle>(this.storageKey());
      if (saved) this.handle = saved;
    }
    if (!this.handle) {
      throw new Error(
        "La carpeta local del grafo aún no está autorizada. Pulsa 'Autorizar carpeta del grafo'."
      );
    }

    if (typeof this.handle.queryPermission === "function") {
      const state = await this.handle.queryPermission({ mode: "readwrite" });
      if (state === "granted") return this.handle;
      if (requestIfNeeded && typeof this.handle.requestPermission === "function") {
        const next = await this.handle.requestPermission({ mode: "readwrite" });
        if (next === "granted") return this.handle;
      }
      throw new Error(
        "Permiso de lectura/escritura sobre la carpeta del grafo pendiente. Vuelve a pulsar 'Autorizar carpeta del grafo'."
      );
    }

    return this.handle;
  }

  async isAuthorized(): Promise<boolean> {
    try {
      await this.ensureHandle(false);
      return true;
    } catch {
      return false;
    }
  }

  async authorize(graph: GraphInfo): Promise<{ directoryName: string; nameMatchesGraph: boolean }> {
    const picker = this.getPicker();
    if (!picker) {
      throw new Error(
        "Esta versión de Logseq/Electron no expone showDirectoryPicker(). Comprueba la versión de escritorio o revisa el diagnóstico de acceso al grafo."
      );
    }

    const dirHandle = await picker({
      id: "logseq-gdrive-graph-root",
      mode: "readwrite",
    });

    if (typeof dirHandle.requestPermission === "function") {
      const state = await dirHandle.requestPermission({ mode: "readwrite" });
      if (state !== "granted") {
        throw new Error("No se concedió permiso de lectura/escritura en la carpeta seleccionada.");
      }
    }

    this.handle = dirHandle;
    await this.store.set(this.storageKey(), dirHandle);

    const expectedLeaf = graph.path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? graph.name;
    const nameMatchesGraph =
      dirHandle.name.toLowerCase() === expectedLeaf.toLowerCase() ||
      dirHandle.name.toLowerCase() === graph.name.toLowerCase();

    return {
      directoryName: dirHandle.name,
      nameMatchesGraph,
    };
  }

  async revokeAuthorization(): Promise<void> {
    this.handle = null;
    await this.store.delete(this.storageKey());
  }

  async listFiles(options: ExclusionOptions): Promise<Map<string, LocalFileEntry>> {
    const root = await this.ensureHandle(false);
    const results = new Map<string, LocalFileEntry>();

    const walk = async (dir: FileSystemDirectoryHandle, prefix: string) => {
      for await (const [name, entry] of dir.entries()) {
        const relPath = prefix ? `${prefix}/${name}` : name;
        const isDir = entry.kind === "directory";
        if (isPathExcluded(relPath, isDir, options)) continue;

        if (isDir) {
          await walk(entry as FileSystemDirectoryHandle, relPath);
        } else {
          const file = await (entry as FileSystemFileHandle).getFile();
          results.set(relPath, {
            path: relPath,
            size: file.size,
            mtimeMs: file.lastModified,
          });
        }
      }
    };

    await walk(root, "");
    return results;
  }

  async stat(relativePath: string): Promise<LocalFileEntry | null> {
    const path = normalizeRelativePath(relativePath);
    const root = await this.ensureHandle(false);
    const handle = await this.getFileHandle(root, path, false);
    if (!handle) return null;
    const file = await handle.getFile();
    return {
      path,
      size: file.size,
      mtimeMs: file.lastModified,
    };
  }

  async readFile(relativePath: string): Promise<Uint8Array> {
    const path = normalizeRelativePath(relativePath);
    const root = await this.ensureHandle(false);
    const handle = await this.getFileHandle(root, path, false);
    if (!handle) {
      throw new Error(`Archivo local no encontrado: "${path}"`);
    }
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  }

  async writeFileAtomic(relativePath: string, content: Uint8Array): Promise<LocalFileEntry> {
    const path = normalizeRelativePath(relativePath);
    const root = await this.ensureHandle(false);
    const handle = await this.getFileHandle(root, path, true);
    if (!handle) {
      throw new Error(`No se pudo crear el archivo local: "${path}"`);
    }

    const writable = await handle.createWritable();
    try {
      const payload = new Uint8Array(content.byteLength);
      payload.set(content);
      await writable.write(payload);
      await writable.close();
    } catch (err) {
      await writable.abort().catch(() => {});
      throw err;
    }

    const updated = await handle.getFile();
    return {
      path,
      size: updated.size,
      mtimeMs: updated.lastModified,
    };
  }

  async deleteFile(relativePath: string): Promise<void> {
    const path = normalizeRelativePath(relativePath);
    const root = await this.ensureHandle(false);
    const segments = path.split("/");
    const fileName = segments.pop();
    if (!fileName) return;

    let current = root;
    for (const seg of segments) {
      try {
        current = await current.getDirectoryHandle(seg, { create: false });
      } catch {
        return; // Parent already gone
      }
    }

    try {
      await current.removeEntry(fileName);
    } catch {
      // Already deleted
    }
  }

  private async getFileHandle(
    root: FileSystemDirectoryHandle,
    relativePath: string,
    create: boolean
  ): Promise<FileSystemFileHandle | null> {
    const segments = relativePath.split("/");
    const fileName = segments.pop();
    if (!fileName) return null;

    let current = root;
    for (const seg of segments) {
      try {
        current = await current.getDirectoryHandle(seg, { create });
      } catch {
        return null;
      }
    }

    try {
      return await current.getFileHandle(fileName, { create });
    } catch {
      return null;
    }
  }
}

/**
 * In-memory graph backend used for deterministic Vitest tests and browser-preview mode.
 */
export class MemoryGraphBackend implements IGraphFileBackend {
  readonly name = "Memory Graph Backend";
  private files = new Map<string, { content: Uint8Array; mtimeMs: number }>();
  private authorized = true;

  constructor(
    initialFiles: Record<string, string | Uint8Array> = {},
    private readonly nowFn: () => number = () => Date.now()
  ) {
    for (const [rawPath, value] of Object.entries(initialFiles)) {
      const path = normalizeRelativePath(rawPath);
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
      this.files.set(path, { content: bytes, mtimeMs: this.nowFn() });
    }
  }

  setAuthorized(authorized: boolean): void {
    this.authorized = authorized;
  }

  async isAuthorized(): Promise<boolean> {
    return this.authorized;
  }

  async authorize(graph: GraphInfo): Promise<{ directoryName: string; nameMatchesGraph: boolean }> {
    this.authorized = true;
    return { directoryName: graph.name, nameMatchesGraph: true };
  }

  async revokeAuthorization(): Promise<void> {
    this.authorized = false;
  }

  async listFiles(options: ExclusionOptions): Promise<Map<string, LocalFileEntry>> {
    if (!this.authorized) {
      throw new Error("Carpeta local no autorizada.");
    }
    const out = new Map<string, LocalFileEntry>();
    for (const [path, record] of this.files.entries()) {
      if (isPathExcluded(path, false, options)) continue;
      out.set(path, {
        path,
        size: record.content.byteLength,
        mtimeMs: record.mtimeMs,
      });
    }
    return out;
  }

  async stat(relativePath: string): Promise<LocalFileEntry | null> {
    const path = normalizeRelativePath(relativePath);
    const found = this.files.get(path);
    if (!found) return null;
    return { path, size: found.content.byteLength, mtimeMs: found.mtimeMs };
  }

  async readFile(relativePath: string): Promise<Uint8Array> {
    const path = normalizeRelativePath(relativePath);
    const found = this.files.get(path);
    if (!found) throw new Error(`Archivo local no encontrado: "${path}"`);
    return new Uint8Array(found.content);
  }

  async writeFileAtomic(relativePath: string, content: Uint8Array): Promise<LocalFileEntry> {
    const path = normalizeRelativePath(relativePath);
    const copy = new Uint8Array(content);
    const mtimeMs = this.nowFn();
    this.files.set(path, { content: copy, mtimeMs });
    return { path, size: copy.byteLength, mtimeMs };
  }

  async deleteFile(relativePath: string): Promise<void> {
    const path = normalizeRelativePath(relativePath);
    this.files.delete(path);
  }

  getText(relativePath: string): string | undefined {
    const found = this.files.get(normalizeRelativePath(relativePath));
    return found ? new TextDecoder().decode(found.content) : undefined;
  }

  has(relativePath: string): boolean {
    return this.files.has(normalizeRelativePath(relativePath));
  }
}

export interface LogseqHostBridge {
  getCurrentGraph(): Promise<GraphInfo | null>;
  refreshGraph(): Promise<boolean>;
  getPageByName(name: string): Promise<boolean>;
}

export function createLogseqHostBridge(): LogseqHostBridge {
  return {
    async getCurrentGraph(): Promise<GraphInfo | null> {
      if (typeof logseq === "undefined" || !logseq?.App?.getCurrentGraph) {
        return null;
      }
      const g = await logseq.App.getCurrentGraph();
      if (!g) return null;
      const key = (g.url || g.path || g.name).toLowerCase();
      return {
        key,
        name: g.name,
        path: g.path,
        url: g.url,
      };
    },
    async refreshGraph(): Promise<boolean> {
      if (typeof logseq === "undefined" || !logseq?.App?.invokeExternalCommand) {
        return false;
      }
      try {
        await logseq.App.invokeExternalCommand("logseq.search/re-index");
        return true;
      } catch {
        return false;
      }
    },
    async getPageByName(name: string): Promise<boolean> {
      if (typeof logseq === "undefined" || !logseq?.Editor?.getPage) {
        return false;
      }
      try {
        const page = await logseq.Editor.getPage(name);
        return Boolean(page);
      } catch {
        return false;
      }
    },
  };
}

/** Valid 1x1 transparent PNG used for Stage 1 binary attachment verification. */
const PROBE_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

/**
 * GraphAdapter:
 * Scopes all local file I/O to the active Logseq graph root, provides SHA-256 hashing,
 * atomic writes, Logseq refresh hooks, and the Stage 1 graph-access probe.
 */
export class GraphAdapter {
  constructor(
    public readonly graph: GraphInfo,
    private readonly backend: IGraphFileBackend,
    private readonly host: LogseqHostBridge
  ) {}

  get backendName(): string {
    return this.backend.name;
  }

  isAuthorized(): Promise<boolean> {
    return this.backend.isAuthorized();
  }

  authorize(): Promise<{ directoryName: string; nameMatchesGraph: boolean }> {
    return this.backend.authorize(this.graph);
  }

  revokeAuthorization(): Promise<void> {
    return this.backend.revokeAuthorization();
  }

  listFiles(options: ExclusionOptions): Promise<Map<string, LocalFileEntry>> {
    return this.backend.listFiles(options);
  }

  stat(relativePath: string): Promise<LocalFileEntry | null> {
    return this.backend.stat(relativePath);
  }

  readFile(relativePath: string): Promise<Uint8Array> {
    return this.backend.readFile(relativePath);
  }

  async readFileWithHash(
    relativePath: string
  ): Promise<{ bytes: Uint8Array; snapshot: LocalFileSnapshot }> {
    const stat = await this.backend.stat(relativePath);
    if (!stat) {
      throw new Error(`Archivo local no encontrado: "${relativePath}"`);
    }
    const bytes = await this.backend.readFile(relativePath);
    const sha256 = await sha256Hex(bytes);
    return {
      bytes,
      snapshot: { ...stat, sha256 },
    };
  }

  async hashFile(relativePath: string): Promise<string> {
    const bytes = await this.backend.readFile(relativePath);
    return sha256Hex(bytes);
  }

  writeFileAtomic(relativePath: string, content: Uint8Array): Promise<LocalFileEntry> {
    return this.backend.writeFileAtomic(relativePath, content);
  }

  deleteFile(relativePath: string): Promise<void> {
    return this.backend.deleteFile(relativePath);
  }

  refreshLogseq(): Promise<boolean> {
    return this.host.refreshGraph();
  }

  /**
   * Stage 1 diagnostic from the architecture plan:
   * Verifies real graph folder Markdown + binary attachment write/read and Logseq visibility.
   */
  async runAccessProbe(options: { keepProbeFiles?: boolean } = {}): Promise<GraphProbeResult> {
    const details: string[] = [];
    const probePageName = "gdrive-sync-probe";
    const mdPath = `pages/${probePageName}.md`;
    const assetPath = "assets/gdrive-sync-probe.png";

    let markdownWriteReadOk = false;
    let binaryWriteReadOk = false;
    let logseqVisibleOk = false;
    let cleanedUp = false;

    const authorized = await this.isAuthorized();
    if (!authorized) {
      return {
        ok: false,
        graphName: this.graph.name,
        graphPath: this.graph.path,
        backendName: this.backendName,
        markdownWriteReadOk,
        binaryWriteReadOk,
        logseqVisibleOk,
        cleanedUp,
        details: [
          "La carpeta del grafo no está autorizada todavía. Pulsa primero 'Autorizar carpeta del grafo'.",
        ],
      };
    }

    const mdContent = new TextEncoder().encode(
      `title:: ${probePageName}\n\n- Prueba automática de acceso al grafo (${new Date().toISOString()})\n- Adjunto: ![probe](../assets/gdrive-sync-probe.png)\n`
    );

    try {
      await this.writeFileAtomic(mdPath, mdContent);
      const readMd = await this.readFile(mdPath);
      markdownWriteReadOk = bytesEqual(mdContent, readMd);
      details.push(
        markdownWriteReadOk
          ? `Escritura y lectura Markdown verificada en ${mdPath}.`
          : `Fallo al verificar contenido leído en ${mdPath}.`
      );

      await this.writeFileAtomic(assetPath, PROBE_PNG_BYTES);
      const readBin = await this.readFile(assetPath);
      binaryWriteReadOk = bytesEqual(PROBE_PNG_BYTES, readBin);
      details.push(
        binaryWriteReadOk
          ? `Escritura y lectura de adjunto binario verificada en ${assetPath}.`
          : `Fallo al verificar adjunto binario en ${assetPath}.`
      );

      // Give Logseq's native watcher a moment, then check visibility (and trigger re-index if needed)
      logseqVisibleOk = await this.host.getPageByName(probePageName);
      if (!logseqVisibleOk) {
        const refreshed = await this.host.refreshGraph();
        if (refreshed) {
          details.push("Se solicitó re-indexado de Logseq para reflejar la página de prueba.");
        }
        await new Promise((r) => setTimeout(r, 800));
        logseqVisibleOk = await this.host.getPageByName(probePageName);
      }

      details.push(
        logseqVisibleOk
          ? `Logseq detectó la página "${probePageName}" correctamente.`
          : `Logseq aún no mostró "${probePageName}" en el índice durante la prueba rápida. Verifica manualmente o re-indexa el grafo.`
      );
    } catch (err) {
      details.push(`Error en prueba de acceso: ${(err as Error).message}`);
    } finally {
      if (!options.keepProbeFiles) {
        try {
          await this.deleteFile(mdPath);
          await this.deleteFile(assetPath);
          cleanedUp = true;
          details.push("Archivos temporales de prueba eliminados.");
        } catch (cleanupErr) {
          details.push(`No se pudieron limpiar los archivos de prueba: ${(cleanupErr as Error).message}`);
        }
      }
    }

    return {
      ok: markdownWriteReadOk && binaryWriteReadOk,
      graphName: this.graph.name,
      graphPath: this.graph.path,
      backendName: this.backendName,
      markdownWriteReadOk,
      binaryWriteReadOk,
      logseqVisibleOk,
      cleanedUp,
      details,
    };
  }
}
