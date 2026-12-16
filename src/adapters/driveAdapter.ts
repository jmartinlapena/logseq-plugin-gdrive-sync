import type { FetchLike } from "../auth/oauthManager";
import type {
  CaseCollisionEntry,
  DriveFolderLink,
  DuplicateRemoteEntry,
  GoogleAccountInfo,
  RemoteFileEntry,
  RemoteTree,
} from "../types/sync";

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";

export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";

const DRIVE_FILE_FIELDS =
  "id,name,mimeType,md5Checksum,sha256Checksum,modifiedTime,size,version,trashed,parents";

const LIST_CONCURRENCY = 4;
const MULTIPART_THRESHOLD_BYTES = 4 * 1024 * 1024;
const RESUMABLE_CHUNK_BYTES = 4 * 1024 * 1024; // Must be a multiple of 256 KiB

interface DriveRawFile {
  id: string;
  name: string;
  mimeType: string;
  md5Checksum?: string;
  sha256Checksum?: string;
  modifiedTime?: string;
  size?: string;
  version?: string;
  trashed?: boolean;
  driveId?: string;
  parents?: string[];
  shortcutDetails?: {
    targetId?: string;
    targetMimeType?: string;
  };
  capabilities?: {
    canAddChildren?: boolean;
    canEdit?: boolean;
  };
}

interface DriveFileListResponse {
  files?: DriveRawFile[];
  nextPageToken?: string;
}

export interface DriveFolderItem {
  id: string;
  name: string;
  modifiedTime?: string;
}

export class RemoteVersionConflictError extends Error {
  constructor(
    public readonly fileId: string,
    public readonly path: string,
    message = "El archivo remoto cambió antes de sobrescribirlo"
  ) {
    super(message);
    this.name = "RemoteVersionConflictError";
  }
}

export class DriveApiError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "DriveApiError";
  }
}

export function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/**
 * Extracts a Google Drive folder ID from:
 * - Raw ID (e.g. "1AbCdEfGhIjKlMnOpQrStUvWxYz")
 * - "id:<folderId>"
 * - Google Drive URLs (folders/<id> or open?id=<id>)
 */
export function parseDriveFolderId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const prefixMatch = /^id:\s*([a-zA-Z0-9_-]{10,})$/i.exec(trimmed);
  if (prefixMatch) return prefixMatch[1];

  const urlMatch =
    /drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?folders\/|open\?id=)([a-zA-Z0-9_-]{10,})/i.exec(
      trimmed
    );
  if (urlMatch) return urlMatch[1];

  if (/^[a-zA-Z0-9_-]{10,}$/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

export function computeRemoteRevision(file: Pick<RemoteFileEntry, "version" | "sha256Checksum" | "md5Checksum" | "modifiedTime" | "size">): string {
  if (file.version) return `v:${file.version}`;
  if (file.sha256Checksum) return `sha256:${file.sha256Checksum.toLowerCase()}`;
  if (file.md5Checksum) return `md5:${file.md5Checksum.toLowerCase()}`;
  return `meta:${file.modifiedTime}:${file.size}`;
}

export function isSameRemoteVersion(a: RemoteFileEntry, b: RemoteFileEntry): boolean {
  return (
    a.id === b.id &&
    a.size === b.size &&
    a.modifiedTime === b.modifiedTime &&
    a.md5Checksum === b.md5Checksum &&
    a.sha256Checksum === b.sha256Checksum &&
    a.version === b.version &&
    Boolean(a.trashed) === Boolean(b.trashed)
  );
}

export function withSupportsAllDrives(url: string): string {
  if (
    !/googleapis\.com\/(upload\/)?drive\/v3\/files/.test(url) ||
    url.includes("upload_id=") ||
    url.includes("supportsAllDrives=")
  ) {
    return url;
  }
  return `${url}${url.includes("?") ? "&" : "?"}supportsAllDrives=true`;
}

function toRemoteFileEntry(raw: DriveRawFile, path: string): RemoteFileEntry {
  return {
    id: raw.id,
    name: raw.name,
    path,
    mimeType: raw.mimeType,
    size: Number(raw.size ?? 0),
    modifiedTime: raw.modifiedTime ?? new Date(0).toISOString(),
    md5Checksum: raw.md5Checksum,
    sha256Checksum: raw.sha256Checksum,
    version: raw.version,
    trashed: raw.trashed,
  };
}

export class DriveAdapter {
  private driveOfFolder = new Map<string, string>();

  constructor(
    private readonly getAccessToken: () => Promise<string>,
    private readonly fetchFn: FetchLike = globalThis.fetch.bind(globalThis),
    private readonly sleepFn: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms))
  ) {}

  private async request(
    url: string,
    options: {
      method?: string;
      headers?: Record<string, string>;
      body?: BodyInit | null;
      retry?: boolean;
      signal?: AbortSignal;
      acceptStatuses?: number[];
    } = {}
  ): Promise<Response> {
    const finalUrl = withSupportsAllDrives(url);
    const maxAttempts = options.retry === false ? 1 : 5;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (options.signal?.aborted) {
        throw new Error("Operación cancelada");
      }

      const token = await this.getAccessToken();
      let response: Response;
      try {
        response = await this.fetchFn(finalUrl, {
          method: options.method ?? "GET",
          headers: {
            ...options.headers,
            Authorization: `Bearer ${token}`,
          },
          body: options.body ?? undefined,
          signal: options.signal,
        });
      } catch (err) {
        if (options.signal?.aborted) throw err;
        if (attempt + 1 < maxAttempts) {
          await this.sleepFn(500 * 2 ** attempt);
          continue;
        }
        throw err;
      }

      if (options.acceptStatuses?.includes(response.status)) {
        return response;
      }

      if ((response.status === 429 || response.status >= 500) && attempt + 1 < maxAttempts) {
        const retryAfter = Number(response.headers.get("Retry-After"));
        const delayMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : 600 * 2 ** attempt;
        await this.sleepFn(delayMs);
        continue;
      }

      if (!response.ok) {
        let detail = response.statusText || "Error de Google Drive API";
        try {
          const text = await response.text();
          detail = text.slice(0, 300);
        } catch {
          // ignore binary error bodies
        }
        throw new DriveApiError(response.status, `Drive API ${response.status}: ${detail}`);
      }

      return response;
    }

    throw new DriveApiError(500, "Drive API: se agotaron los reintentos");
  }

  async getAccountInfo(signal?: AbortSignal): Promise<GoogleAccountInfo> {
    const res = await this.request(
      `${DRIVE_API_BASE}/about?fields=user(displayName,emailAddress,permissionId)`,
      { signal }
    );
    const data = (await res.json()) as {
      user?: { displayName?: string; emailAddress?: string; permissionId?: string };
    };
    const email = data.user?.emailAddress ?? "cuenta-desconocida";
    return {
      accountId: data.user?.permissionId || email,
      email,
      displayName: data.user?.displayName || email,
    };
  }

  /**
   * Resolves a folder strictly by ID (following shortcuts if applicable) and validates access.
   */
  async resolveFolderById(folderIdOrUrl: string, signal?: AbortSignal): Promise<DriveFolderLink> {
    const id = parseDriveFolderId(folderIdOrUrl);
    if (!id) {
      throw new Error(
        "ID o URL de carpeta de Google Drive no válido. Pega el ID de carpeta o su enlace de drive.google.com."
      );
    }

    const fields =
      "id,name,mimeType,trashed,driveId,shortcutDetails(targetId,targetMimeType),capabilities(canAddChildren,canEdit)";
    let item = (await (
      await this.request(`${DRIVE_API_BASE}/files/${encodeURIComponent(id)}?fields=${fields}`, {
        signal,
      })
    ).json()) as DriveRawFile;

    if (item.mimeType === SHORTCUT_MIME && item.shortcutDetails?.targetId) {
      item = (await (
        await this.request(
          `${DRIVE_API_BASE}/files/${encodeURIComponent(item.shortcutDetails.targetId)}?fields=${fields}`,
          { signal }
        )
      ).json()) as DriveRawFile;
    }

    if (item.mimeType !== FOLDER_MIME) {
      throw new Error(`El elemento ${id} no es una carpeta de Google Drive.`);
    }
    if (item.trashed) {
      throw new Error(`La carpeta "${item.name}" está en la papelera de Google Drive.`);
    }
    if (item.driveId) {
      this.driveOfFolder.set(item.id, item.driveId);
    }

    const canEdit =
      item.capabilities?.canEdit !== false && item.capabilities?.canAddChildren !== false;

    return {
      folderId: item.id,
      folderName: item.name,
      driveId: item.driveId,
      canEdit,
      linkedAt: new Date().toISOString(),
    };
  }

  /**
   * Lists subfolders accessible to the current OAuth token (useful when linking a folder).
   */
  async listFolders(parentId = "root", signal?: AbortSignal): Promise<DriveFolderItem[]> {
    const query = `'${escapeDriveQueryValue(parentId)}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`;
    const items: DriveFolderItem[] = [];
    let pageToken = "";

    do {
      const params = this.buildListParams(
        query,
        "nextPageToken,files(id,name,modifiedTime)",
        parentId
      );
      if (pageToken) params.set("pageToken", pageToken);
      const res = await this.request(`${DRIVE_API_BASE}/files?${params.toString()}`, { signal });
      const body = (await res.json()) as DriveFileListResponse;
      for (const f of body.files ?? []) {
        items.push({ id: f.id, name: f.name, modifiedTime: f.modifiedTime });
      }
      pageToken = body.nextPageToken ?? "";
    } while (pageToken);

    return items.sort((a, b) => a.name.localeCompare(b.name));
  }

  async createFolder(
    name: string,
    parentId = "root",
    signal?: AbortSignal
  ): Promise<DriveFolderItem> {
    const res = await this.request(`${DRIVE_API_BASE}/files?fields=id,name,modifiedTime,driveId`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        mimeType: FOLDER_MIME,
        parents: [parentId],
      }),
      signal,
    });
    const created = (await res.json()) as DriveRawFile;
    const parentDriveId = created.driveId ?? this.driveOfFolder.get(parentId);
    if (parentDriveId) {
      this.driveOfFolder.set(created.id, parentDriveId);
    }
    return {
      id: created.id,
      name: created.name,
      modifiedTime: created.modifiedTime,
    };
  }

  async listChildren(folderId: string, signal?: AbortSignal): Promise<DriveRawFile[]> {
    const out: DriveRawFile[] = [];
    let pageToken = "";

    do {
      const query = `'${escapeDriveQueryValue(folderId)}' in parents and trashed = false`;
      const params = this.buildListParams(
        query,
        `nextPageToken,files(${DRIVE_FILE_FIELDS},driveId)`,
        folderId
      );
      if (pageToken) params.set("pageToken", pageToken);

      const res = await this.request(`${DRIVE_API_BASE}/files?${params.toString()}`, { signal });
      const body = (await res.json()) as DriveFileListResponse;
      out.push(...(body.files ?? []));
      pageToken = body.nextPageToken ?? "";
    } while (pageToken);

    return out;
  }

  /**
   * Full paginated recursive traversal of the linked Drive folder.
   *
   * Safety guarantees:
   * - Any listing error aborts the traversal so incomplete listings are NEVER treated as deletes.
   * - Duplicate remote names in the same folder are flagged in `duplicates` and NOT silently overwritten.
   * - Case-only collisions (e.g. `pages/Note.md` vs `pages/note.md`) are flagged in `caseCollisions`
   *   so Windows case-insensitive NTFS never silently clobbers files.
   */
  async listTree(
    rootFolderId: string,
    options: {
      shouldSkip?: (relativePath: string, isFolder: boolean) => boolean;
      onProgress?: (foldersListed: number, itemsSeen: number) => void;
      signal?: AbortSignal;
    } = {}
  ): Promise<RemoteTree> {
    const files = new Map<string, RemoteFileEntry>();
    const folders = new Map<string, string>([["", rootFolderId]]);
    const duplicateGroups = new Map<string, RemoteFileEntry[]>();
    const warnings: string[] = [];

    const queue: Array<[string, string]> = [["", rootFolderId]];
    let foldersListed = 0;
    let itemsSeen = 0;

    const visit = async (prefix: string, folderId: string) => {
      const children = await this.listChildren(folderId, options.signal);
      foldersListed++;
      itemsSeen += children.length;
      options.onProgress?.(foldersListed, itemsSeen);

      for (const child of children) {
        const relativePath = prefix ? `${prefix}/${child.name}` : child.name;
        const isFolder = child.mimeType === FOLDER_MIME;

        if (options.shouldSkip?.(relativePath, isFolder)) {
          continue;
        }

        if (isFolder) {
          const driveId = child.driveId ?? this.driveOfFolder.get(folderId);
          if (driveId) this.driveOfFolder.set(child.id, driveId);

          if (folders.has(relativePath)) {
            warnings.push(
              `Carpeta remota duplicada con el mismo nombre: "${relativePath}". Se omite la copia extra para evitar sobrescrituras.`
            );
            continue;
          }
          folders.set(relativePath, child.id);
          queue.push([relativePath, child.id]);
          continue;
        }

        if (child.mimeType.startsWith("application/vnd.google-apps.")) {
          warnings.push(
            `Se omitió el documento nativo de Google Workspace "${relativePath}" (${child.mimeType}).`
          );
          continue;
        }

        const entry = toRemoteFileEntry(child, relativePath);
        const existingGroup = duplicateGroups.get(relativePath);
        if (existingGroup) {
          existingGroup.push(entry);
          files.delete(relativePath);
          continue;
        }

        const existingSingle = files.get(relativePath);
        if (existingSingle) {
          duplicateGroups.set(relativePath, [existingSingle, entry]);
          files.delete(relativePath);
          warnings.push(
            `Nombre remoto duplicado detectado en Drive: "${relativePath}". No se sobrescribirá automáticamente.`
          );
          continue;
        }

        files.set(relativePath, entry);
      }
    };

    const running = new Set<Promise<void>>();
    while (queue.length > 0 || running.size > 0) {
      while (queue.length > 0 && running.size < LIST_CONCURRENCY) {
        const [prefix, id] = queue.shift()!;
        const task = visit(prefix, id).finally(() => running.delete(task));
        running.add(task);
      }
      if (running.size === 0) continue;
      try {
        await Promise.race(running);
      } catch (err) {
        await Promise.allSettled(running);
        throw err;
      }
    }

    const duplicates: DuplicateRemoteEntry[] = Array.from(duplicateGroups.entries()).map(
      ([path, group]) => ({ path, files: group })
    );

    const caseGroups = new Map<string, string[]>();
    for (const path of files.keys()) {
      const lower = path.toLowerCase();
      const arr = caseGroups.get(lower) ?? [];
      arr.push(path);
      caseGroups.set(lower, arr);
    }

    const caseCollisions: CaseCollisionEntry[] = [];
    for (const [lowerPath, paths] of caseGroups.entries()) {
      if (paths.length > 1) {
        caseCollisions.push({
          lowerPath,
          paths: paths.sort(),
          source: "remote",
        });
        for (const p of paths) {
          files.delete(p);
        }
        warnings.push(
          `Colisión de mayúsculas/minúsculas en Drive (${paths.join(" vs ")}). En Windows esto sobrescribiría archivos; se marcó como conflicto.`
        );
      }
    }

    return {
      rootFolderId,
      files,
      folders,
      duplicates,
      caseCollisions,
      warnings,
      complete: true,
    };
  }

  async getFile(fileId: string, relativePath = "", signal?: AbortSignal): Promise<RemoteFileEntry> {
    const res = await this.request(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=${DRIVE_FILE_FIELDS}`,
      { signal }
    );
    const raw = (await res.json()) as DriveRawFile;
    return toRemoteFileEntry(raw, relativePath || raw.name);
  }

  async downloadFile(fileId: string, signal?: AbortSignal): Promise<Uint8Array> {
    const res = await this.request(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`,
      { signal }
    );
    const buffer = await res.arrayBuffer();
    return new Uint8Array(buffer);
  }

  async ensureRemoteFolderPath(
    relativeFilePath: string,
    folderCache: Map<string, string>,
    rootFolderId: string,
    signal?: AbortSignal
  ): Promise<string> {
    const segments = relativeFilePath.split("/").slice(0, -1);
    let currentPath = "";
    let parentId = folderCache.get("") ?? rootFolderId;

    for (const seg of segments) {
      currentPath = currentPath ? `${currentPath}/${seg}` : seg;
      const cached = folderCache.get(currentPath);
      if (cached) {
        parentId = cached;
        continue;
      }

      const existing = await this.findChildFolder(parentId, seg, signal);
      if (existing) {
        folderCache.set(currentPath, existing);
        parentId = existing;
      } else {
        const created = await this.createFolder(seg, parentId, signal);
        folderCache.set(currentPath, created.id);
        parentId = created.id;
      }
    }

    return parentId;
  }

  private async findChildFolder(
    parentId: string,
    name: string,
    signal?: AbortSignal
  ): Promise<string | null> {
    const query = `'${escapeDriveQueryValue(parentId)}' in parents and name = '${escapeDriveQueryValue(name)}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
    const params = this.buildListParams(query, "files(id,driveId)", parentId);
    const res = await this.request(`${DRIVE_API_BASE}/files?${params.toString()}`, { signal });
    const body = (await res.json()) as DriveFileListResponse;
    const found = body.files?.[0];
    if (!found) return null;
    const driveId = found.driveId ?? this.driveOfFolder.get(parentId);
    if (driveId) this.driveOfFolder.set(found.id, driveId);
    return found.id;
  }

  async createFile(
    name: string,
    parentId: string,
    relativePath: string,
    content: Uint8Array,
    signal?: AbortSignal
  ): Promise<RemoteFileEntry> {
    if (content.byteLength > MULTIPART_THRESHOLD_BYTES) {
      return this.resumableUpload(
        { mode: "create", name, parentId },
        relativePath,
        content,
        signal
      );
    }

    const boundary = `logseq-gdrive-${Math.random().toString(36).slice(2)}`;
    const encoder = new TextEncoder();
    const head = encoder.encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
        JSON.stringify({ name, parents: [parentId] }) +
        `\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`
    );
    const tail = encoder.encode(`\r\n--${boundary}--`);

    const body = new Uint8Array(head.byteLength + content.byteLength + tail.byteLength);
    body.set(head, 0);
    body.set(content, head.byteLength);
    body.set(tail, head.byteLength + content.byteLength);

    const res = await this.request(
      `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=${DRIVE_FILE_FIELDS}`,
      {
        method: "POST",
        headers: {
          "Content-Type": `multipart/related; boundary=${boundary}`,
        },
        body,
        signal,
      }
    );
    const raw = (await res.json()) as DriveRawFile;
    return toRemoteFileEntry(raw, relativePath);
  }

  /**
   * Updates an existing remote file. When `expectedVersion` is provided, re-fetches metadata
   * right before writing so concurrent Android/remote edits are never silently overwritten.
   */
  async updateFile(
    fileId: string,
    relativePath: string,
    content: Uint8Array,
    options: { expectedRemote?: RemoteFileEntry; signal?: AbortSignal } = {}
  ): Promise<RemoteFileEntry> {
    if (options.expectedRemote) {
      const latest = await this.getFile(fileId, relativePath, options.signal);
      if (!isSameRemoteVersion(options.expectedRemote, latest)) {
        throw new RemoteVersionConflictError(
          fileId,
          relativePath,
          `El archivo remoto "${relativePath}" cambió antes de subir la versión local.`
        );
      }
    }

    if (content.byteLength > MULTIPART_THRESHOLD_BYTES) {
      return this.resumableUpload(
        { mode: "update", fileId },
        relativePath,
        content,
        options.signal
      );
    }

    const body = new Uint8Array(content.byteLength);
    body.set(content);
    const res = await this.request(
      `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=${DRIVE_FILE_FIELDS}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/octet-stream" },
        body,
        signal: options.signal,
      }
    );
    const raw = (await res.json()) as DriveRawFile;
    return toRemoteFileEntry(raw, relativePath);
  }

  private async resumableUpload(
    target: { mode: "create"; name: string; parentId: string } | { mode: "update"; fileId: string },
    relativePath: string,
    content: Uint8Array,
    signal?: AbortSignal
  ): Promise<RemoteFileEntry> {
    const total = content.byteLength;
    const isUpdate = target.mode === "update";
    const initUrl = `${DRIVE_UPLOAD_BASE}/files${
      isUpdate ? `/${encodeURIComponent(target.fileId)}` : ""
    }?uploadType=resumable&fields=${DRIVE_FILE_FIELDS}`;

    const initRes = await this.request(initUrl, {
      method: isUpdate ? "PATCH" : "POST",
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "application/octet-stream",
        "X-Upload-Content-Length": String(total),
      },
      body: JSON.stringify(
        isUpdate ? {} : { name: target.name, parents: [target.parentId] }
      ),
      retry: false,
      signal,
    });

    const sessionUrl = initRes.headers.get("Location");
    if (!sessionUrl) {
      throw new Error("Google Drive no devolvió la URL de sesión resumable.");
    }
    const parsedSession = new URL(sessionUrl);
    if (
      parsedSession.protocol !== "https:" ||
      !parsedSession.hostname.endsWith(".googleapis.com")
    ) {
      throw new Error("URL de sesión resumable inválida.");
    }

    let offset = 0;
    let consecutiveFailures = 0;

    while (offset < total || total === 0) {
      const end = total === 0 ? 0 : Math.min(total, offset + RESUMABLE_CHUNK_BYTES);
      const chunk = content.slice(offset, end);
      const contentRange =
        total === 0 ? "bytes */0" : `bytes ${offset}-${end - 1}/${total}`;

      let res: Response;
      try {
        res = await this.request(sessionUrl, {
          method: "PUT",
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Range": contentRange,
          },
          body: chunk,
          retry: false,
          signal,
          acceptStatuses: [200, 201, 308],
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        if (++consecutiveFailures > 4) {
          throw new Error(`Subida interrumpida para "${relativePath}". Reintenta sincronizar.`);
        }
        res = await this.request(sessionUrl, {
          method: "PUT",
          headers: { "Content-Range": `bytes */${total}` },
          body: new Uint8Array(0),
          retry: false,
          signal,
          acceptStatuses: [200, 201, 308],
        });
      }

      if (res.status === 200 || res.status === 201) {
        const raw = (await res.json()) as DriveRawFile;
        return toRemoteFileEntry(raw, relativePath);
      }

      if (res.status === 308) {
        const rangeHeader = res.headers.get("Range");
        const match = rangeHeader?.match(/^bytes=0-(\d+)$/);
        const acknowledged = rangeHeader === null ? 0 : match ? Number(match[1]) + 1 : NaN;
        if (!Number.isSafeInteger(acknowledged) || acknowledged < offset || acknowledged > total) {
          throw new Error(`Respuesta Range inválida en subida resumable de "${relativePath}".`);
        }
        if (acknowledged === offset) {
          if (++consecutiveFailures > 4) {
            throw new Error(`La subida resumable de "${relativePath}" no avanzó.`);
          }
        } else {
          consecutiveFailures = 0;
        }
        offset = acknowledged;
        continue;
      }

      throw new Error(`Estado inesperado ${res.status} en subida resumable de "${relativePath}".`);
    }

    throw new Error(`La subida resumable de "${relativePath}" terminó sin confirmación.`);
  }

  /** Moves a remote file to Google Drive trash (recoverable, never hard-deletes). */
  async trashFile(fileId: string, signal?: AbortSignal): Promise<void> {
    await this.request(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trashed: true }),
      signal,
    });
  }

  private buildListParams(query: string, fields: string, parentId: string): URLSearchParams {
    const params = new URLSearchParams({
      q: query,
      fields,
      pageSize: "1000",
      includeItemsFromAllDrives: "true",
    });
    const driveId = this.driveOfFolder.get(parentId);
    if (driveId) {
      params.set("corpora", "drive");
      params.set("driveId", driveId);
    } else {
      params.set("spaces", "drive");
    }
    return params;
  }
}
