import { describe, expect, it } from "vitest";
import { DriveAdapter, RemoteVersionConflictError } from "../src/adapters/driveAdapter";
import {
  GraphAdapter,
  isPathExcluded,
  MemoryGraphBackend,
  type LogseqHostBridge,
} from "../src/adapters/graphAdapter";
import { DEFAULT_SETTINGS } from "../src/helper/constants";
import { sha256Hex } from "../src/helper/crypto";
import { MemoryKeyValueStore } from "../src/storage/kvStore";
import { SyncEngine } from "../src/sync/syncEngine";
import { SyncStateStore } from "../src/sync/syncState";
import type {
  CaseCollisionEntry,
  DuplicateRemoteEntry,
  GraphInfo,
  PluginSyncSettings,
  RemoteFileEntry,
  RemoteTree,
} from "../src/types/sync";

const TEST_GRAPH: GraphInfo = {
  key: "graph://test",
  name: "TestGraph",
  path: "C:\\TestGraph",
  url: "graph://test",
};

interface FakeRemoteItem {
  id: string;
  path: string;
  bytes: Uint8Array;
  version: number;
  modifiedTime: string;
  trashed?: boolean;
}

/**
 * In-memory fake DriveAdapter implementing the exact contract used by SyncEngine.
 */
class FakeDriveAdapter extends DriveAdapter {
  private itemsById = new Map<string, FakeRemoteItem>();
  private nextId = 1;
  failUploadForPaths = new Set<string>();
  extraDuplicates: DuplicateRemoteEntry[] = [];
  extraCaseCollisions: CaseCollisionEntry[] = [];

  constructor() {
    super(async () => "fake-token");
  }

  async seedFile(path: string, content: string | Uint8Array): Promise<RemoteFileEntry> {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    const id = `remote-${this.nextId++}`;
    const item: FakeRemoteItem = {
      id,
      path,
      bytes: new Uint8Array(bytes),
      version: 1,
      modifiedTime: "2026-12-16T10:00:00.000Z",
    };
    this.itemsById.set(id, item);
    return this.toEntry(item);
  }

  async modifyRemote(path: string, content: string): Promise<RemoteFileEntry> {
    const found = Array.from(this.itemsById.values()).find((i) => !i.trashed && i.path === path);
    if (!found) throw new Error(`Remote file not found: ${path}`);
    found.bytes = new TextEncoder().encode(content);
    found.version += 1;
    found.modifiedTime = new Date(Date.parse(found.modifiedTime) + 60_000).toISOString();
    return this.toEntry(found);
  }

  removeRemote(path: string): void {
    const found = Array.from(this.itemsById.values()).find((i) => !i.trashed && i.path === path);
    if (found) found.trashed = true;
  }

  getText(path: string): string | undefined {
    const found = Array.from(this.itemsById.values()).find((i) => !i.trashed && i.path === path);
    return found ? new TextDecoder().decode(found.bytes) : undefined;
  }

  activePaths(): string[] {
    return Array.from(this.itemsById.values())
      .filter((i) => !i.trashed)
      .map((i) => i.path)
      .sort();
  }

  private async toEntry(item: FakeRemoteItem): Promise<RemoteFileEntry> {
    const sha256Checksum = await sha256Hex(item.bytes);
    return {
      id: item.id,
      name: item.path.split("/").pop()!,
      path: item.path,
      mimeType: "application/octet-stream",
      size: item.bytes.byteLength,
      modifiedTime: item.modifiedTime,
      sha256Checksum,
      version: String(item.version),
      trashed: item.trashed,
    };
  }

  override async listTree(rootFolderId: string): Promise<RemoteTree> {
    const files = new Map<string, RemoteFileEntry>();
    for (const item of this.itemsById.values()) {
      if (item.trashed) continue;
      files.set(item.path, await this.toEntry(item));
    }
    return {
      rootFolderId,
      files,
      folders: new Map([["", rootFolderId]]),
      duplicates: [...this.extraDuplicates],
      caseCollisions: [...this.extraCaseCollisions],
      warnings: [],
      complete: true,
    };
  }

  override async ensureRemoteFolderPath(
    _relativeFilePath: string,
    _folderCache: Map<string, string>,
    rootFolderId: string
  ): Promise<string> {
    return rootFolderId;
  }

  override async getFile(fileId: string): Promise<RemoteFileEntry> {
    const item = this.itemsById.get(fileId);
    if (!item) throw new Error(`Remote file missing: ${fileId}`);
    return this.toEntry(item);
  }

  override async downloadFile(fileId: string): Promise<Uint8Array> {
    const item = this.itemsById.get(fileId);
    if (!item) throw new Error(`Remote file missing: ${fileId}`);
    return new Uint8Array(item.bytes);
  }

  override async createFile(
    _name: string,
    _parentId: string,
    relativePath: string,
    content: Uint8Array
  ): Promise<RemoteFileEntry> {
    if (this.failUploadForPaths.has(relativePath)) {
      throw new Error("Simulated network cut during upload");
    }
    return this.seedFile(relativePath, content);
  }

  override async updateFile(
    fileId: string,
    relativePath: string,
    content: Uint8Array,
    options: { expectedRemote?: RemoteFileEntry } = {}
  ): Promise<RemoteFileEntry> {
    if (this.failUploadForPaths.has(relativePath)) {
      throw new Error("Simulated network cut during update");
    }
    const item = this.itemsById.get(fileId);
    if (!item) throw new Error(`Remote file missing: ${fileId}`);
    if (options.expectedRemote && String(item.version) !== options.expectedRemote.version) {
      throw new RemoteVersionConflictError(fileId, relativePath);
    }
    item.bytes = new Uint8Array(content);
    item.version += 1;
    item.modifiedTime = new Date(Date.parse(item.modifiedTime) + 60_000).toISOString();
    return this.toEntry(item);
  }

  override async trashFile(fileId: string): Promise<void> {
    const item = this.itemsById.get(fileId);
    if (item) item.trashed = true;
  }
}

function createHarness(
  initialLocal: Record<string, string | Uint8Array>,
  settingsOverrides: Partial<PluginSyncSettings> = {}
) {
  let clock = 1_700_000_000_000;
  const backend = new MemoryGraphBackend(initialLocal, () => {
    clock += 1000;
    return clock;
  });
  let refreshedCount = 0;
  const host: LogseqHostBridge = {
    getCurrentGraph: async () => TEST_GRAPH,
    refreshGraph: async () => {
      refreshedCount++;
      return true;
    },
    getPageByName: async (name) => backend.has(`pages/${name}.md`),
  };

  const graphAdapter = new GraphAdapter(TEST_GRAPH, backend, host);
  const driveAdapter = new FakeDriveAdapter();
  const stateStore = new SyncStateStore(new MemoryKeyValueStore());
  const engine = new SyncEngine({
    graphAdapter,
    driveAdapter,
    stateStore,
    nowFn: () => new Date(clock),
  });

  const settings: PluginSyncSettings = {
    ...DEFAULT_SETTINGS,
    ...settingsOverrides,
  };

  return {
    backend,
    graphAdapter,
    driveAdapter,
    stateStore,
    engine,
    settings,
    getRefreshedCount: () => refreshedCount,
    advanceClock: (ms = 5000) => {
      clock += ms;
    },
  };
}

describe("Path exclusions", () => {
  it("excludes .git, caches, bak, credentials while allowing safe logseq config files when enabled", () => {
    const opts = { syncLogseqConfigFiles: true, excludePatterns: "*.tmp\nprivate/" };

    expect(isPathExcluded(".git/config", false, opts)).toBe(true);
    expect(isPathExcluded(".logseq/storages/x", false, opts)).toBe(true);
    expect(isPathExcluded("logseq/bak/pages/a.md", false, opts)).toBe(true);
    expect(isPathExcluded("logseq/graphs-txid.edn", false, opts)).toBe(true);
    expect(isPathExcluded("credentials.json", false, opts)).toBe(true);
    expect(isPathExcluded("pages/draft.tmp", false, opts)).toBe(true);
    expect(isPathExcluded("private/secret.md", false, opts)).toBe(true);

    expect(isPathExcluded("logseq/config.edn", false, opts)).toBe(false);
    expect(isPathExcluded("logseq/custom.css", false, opts)).toBe(false);
    expect(isPathExcluded("pages/Inbox.md", false, opts)).toBe(false);
    expect(isPathExcluded("assets/diagram.png", false, opts)).toBe(false);

    expect(
      isPathExcluded("logseq/config.edn", false, {
        syncLogseqConfigFiles: false,
        excludePatterns: "",
      })
    ).toBe(true);
  });
});

describe("SyncEngine", () => {
  it("requires confirmation on first link, converges identical files, and flags initial mismatches as conflicts", async () => {
    const h = createHarness({
      "pages/same.md": "- identical note\n",
      "pages/mismatch.md": "- local version\n",
      "pages/local-only.md": "- created on windows\n",
    });

    await h.driveAdapter.seedFile("pages/same.md", "- identical note\n");
    await h.driveAdapter.seedFile("pages/mismatch.md", "- android version\n");
    await h.driveAdapter.seedFile("pages/android-only.md", "- created on android\n");

    const preview = await h.engine.runSync({
      settings: h.settings,
      accountId: "acc-1",
      folderId: "folder-1",
      folderName: "Logseq",
      requireInitialLinkConfirmation: true,
    });

    expect(preview.status).toBe("needs-confirmation");
    expect(preview.plan?.summary).toEqual({
      uploadNew: 1,
      uploadUpdate: 0,
      downloadNew: 1,
      downloadUpdate: 0,
      converged: 1,
      conflicts: 1,
      deleteLocal: 0,
      deleteRemote: 0,
      skipped: 0,
    });

    // Nothing mutated yet
    expect(h.backend.has("pages/android-only.md")).toBe(false);

    // Apply confirmed plan
    const applied = await h.engine.runSync({
      settings: h.settings,
      accountId: "acc-1",
      folderId: "folder-1",
      folderName: "Logseq",
      approvedPlan: preview.plan,
    });

    expect(applied.status).toBe("conflicts");
    expect(applied.uploaded).toBe(1);
    expect(applied.downloaded).toBe(1);
    expect(applied.converged).toBe(1);
    expect(applied.conflicts).toHaveLength(1);
    expect(applied.conflicts[0].reason).toBe("initial-content-mismatch");
    expect(applied.conflicts[0].conflictCopyPath).toContain("(conflicto Drive ");

    // Both versions preserved on Windows AND Drive
    expect(h.backend.getText("pages/mismatch.md")).toBe("- local version\n");
    expect(h.backend.getText(applied.conflicts[0].conflictCopyPath!)).toBe("- android version\n");
    expect(h.driveAdapter.getText(applied.conflicts[0].conflictCopyPath!)).toBe(
      "- android version\n"
    );
    expect(h.backend.getText("pages/android-only.md")).toBe("- created on android\n");
    expect(h.driveAdapter.getText("pages/local-only.md")).toBe("- created on windows\n");
    expect(h.getRefreshedCount()).toBe(1);
  });

  it("handles 3-way reconciliation: single-side edits, identical convergence, and dual-edit conflicts", async () => {
    const h = createHarness({
      "pages/a.md": "- v1\n",
      "pages/b.md": "- v1\n",
      "pages/c.md": "- v1\n",
      "pages/d.md": "- v1\n",
    });

    // Initial sync
    const init = await h.engine.runSync({
      settings: h.settings,
      accountId: "acc-1",
      folderId: "folder-1",
      folderName: "Logseq",
      requireInitialLinkConfirmation: false,
    });
    expect(init.status).toBe("success");
    expect(init.uploaded).toBe(4);

    // Now simulate edits:
    // a.md -> edited only on Windows
    await h.backend.writeFileAtomic("pages/a.md", new TextEncoder().encode("- v2 windows\n"));
    // b.md -> edited only on Android/Drive
    await h.driveAdapter.modifyRemote("pages/b.md", "- v2 android\n");
    // c.md -> edited on BOTH sides to the EXACT SAME content -> converge without conflict
    await h.backend.writeFileAtomic("pages/c.md", new TextEncoder().encode("- converged text\n"));
    await h.driveAdapter.modifyRemote("pages/c.md", "- converged text\n");
    // d.md -> edited on BOTH sides to DIFFERENT content -> preserve both + conflict
    await h.backend.writeFileAtomic("pages/d.md", new TextEncoder().encode("- windows branch\n"));
    await h.driveAdapter.modifyRemote("pages/d.md", "- android branch\n");

    const run2 = await h.engine.runSync({
      settings: h.settings,
      accountId: "acc-1",
      folderId: "folder-1",
      folderName: "Logseq",
    });

    expect(run2.status).toBe("conflicts");
    expect(run2.uploaded).toBe(1);
    expect(run2.downloaded).toBe(1);
    expect(run2.converged).toBe(1);
    expect(run2.conflicts).toHaveLength(1);
    expect(run2.conflicts[0].path).toBe("pages/d.md");
    expect(run2.conflicts[0].reason).toBe("both-modified");

    expect(h.driveAdapter.getText("pages/a.md")).toBe("- v2 windows\n");
    expect(h.backend.getText("pages/b.md")).toBe("- v2 android\n");
    expect(h.backend.getText("pages/c.md")).toBe("- converged text\n");
    expect(h.backend.getText("pages/d.md")).toBe("- windows branch\n");
    expect(h.backend.getText(run2.conflicts[0].conflictCopyPath!)).toBe("- android branch\n");
  });

  it("protects Windows against case-only collisions between local and remote paths", async () => {
    const h = createHarness({
      "pages/Project.md": "- local casing\n",
    });
    await h.driveAdapter.seedFile("pages/project.md", "- remote casing\n");

    const res = await h.engine.runSync({
      settings: h.settings,
      accountId: "acc-1",
      folderId: "folder-1",
      folderName: "Logseq",
      requireInitialLinkConfirmation: false,
    });

    expect(res.status).toBe("conflicts");
    expect(res.uploaded).toBe(0);
    expect(res.downloaded).toBe(0);
    expect(res.conflicts.some((c) => c.reason === "case-collision-windows")).toBe(true);
    expect(h.backend.getText("pages/Project.md")).toBe("- local casing\n");
  });

  it("checkpoints confirmed uploads on partial failure and resumes without duplicating uploads", async () => {
    const h = createHarness({
      "pages/1-ok.md": "- first\n",
      "pages/2-flaky.md": "- second\n",
    });

    h.driveAdapter.failUploadForPaths.add("pages/2-flaky.md");

    const partial = await h.engine.runSync({
      settings: h.settings,
      accountId: "acc-1",
      folderId: "folder-1",
      folderName: "Logseq",
      requireInitialLinkConfirmation: false,
    });

    expect(partial.status).toBe("partial");
    expect(partial.uploaded).toBe(1);
    expect(partial.errors).toHaveLength(1);

    // Recover network and run again: only 2-flaky.md should upload!
    h.driveAdapter.failUploadForPaths.clear();
    const resumed = await h.engine.runSync({
      settings: h.settings,
      accountId: "acc-1",
      folderId: "folder-1",
      folderName: "Logseq",
      requireInitialLinkConfirmation: false,
    });

    expect(resumed.status).toBe("success");
    expect(resumed.uploaded).toBe(1);
    expect(h.driveAdapter.activePaths()).toEqual(["pages/1-ok.md", "pages/2-flaky.md"]);
  });

  it("respects propagateDeletes=false and handles delete-vs-modify safely when enabled", async () => {
    const h = createHarness(
      {
        "pages/keep.md": "- original\n",
        "pages/edited.md": "- original\n",
      },
      { propagateDeletes: false }
    );

    await h.engine.runSync({
      settings: h.settings,
      accountId: "acc-1",
      folderId: "folder-1",
      folderName: "Logseq",
      requireInitialLinkConfirmation: false,
    });

    // Delete keep.md on Drive while propagateDeletes is false -> should NOT delete locally
    h.driveAdapter.removeRemote("pages/keep.md");
    const runDisabled = await h.engine.runSync({
      settings: h.settings,
      accountId: "acc-1",
      folderId: "folder-1",
      folderName: "Logseq",
    });
    expect(runDisabled.deletedLocal).toBe(0);
    expect(h.backend.has("pages/keep.md")).toBe(true);

    // Now enable propagateDeletes and edit edited.md locally while removing both on Drive
    await h.backend.writeFileAtomic("pages/edited.md", new TextEncoder().encode("- local save\n"));
    h.driveAdapter.removeRemote("pages/edited.md");

    const runEnabled = await h.engine.runSync({
      settings: { ...h.settings, propagateDeletes: true },
      accountId: "acc-1",
      folderId: "folder-1",
      folderName: "Logseq",
    });

    expect(runEnabled.deletedLocal).toBe(1); // keep.md deleted locally
    expect(h.backend.has("pages/keep.md")).toBe(false);
    expect(h.backend.getText("pages/edited.md")).toBe("- local save\n"); // local edit preserved!
    expect(h.driveAdapter.getText("pages/edited.md")).toBe("- local save\n");
    expect(runEnabled.conflicts.some((c) => c.reason === "delete-vs-modify")).toBe(true);
  });

  it("verifies Stage 1 graph access probe (Markdown + PNG attachment + cleanup)", async () => {
    const h = createHarness({});
    const probe = await h.graphAdapter.runAccessProbe();
    expect(probe.ok).toBe(true);
    expect(probe.markdownWriteReadOk).toBe(true);
    expect(probe.binaryWriteReadOk).toBe(true);
    expect(probe.logseqVisibleOk).toBe(true);
    expect(probe.cleanedUp).toBe(true);
    expect(h.backend.has("pages/gdrive-sync-probe.md")).toBe(false);
    expect(h.backend.has("assets/gdrive-sync-probe.png")).toBe(false);
  });
});
