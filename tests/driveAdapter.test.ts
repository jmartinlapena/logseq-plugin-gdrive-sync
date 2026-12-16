import { describe, expect, it, vi } from "vitest";
import {
  DriveAdapter,
  FOLDER_MIME,
  parseDriveFolderId,
  RemoteVersionConflictError,
} from "../src/adapters/driveAdapter";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("DriveAdapter", () => {
  it("parses Drive folder IDs from raw IDs, id: prefixes, and URLs", () => {
    expect(parseDriveFolderId("1AbCdEfGhIjKlMnOp")).toBe("1AbCdEfGhIjKlMnOp");
    expect(parseDriveFolderId("id:1AbCdEfGhIjKlMnOp")).toBe("1AbCdEfGhIjKlMnOp");
    expect(
      parseDriveFolderId("https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp?usp=sharing")
    ).toBe("1AbCdEfGhIjKlMnOp");
    expect(
      parseDriveFolderId("https://drive.google.com/drive/u/1/folders/1AbCdEfGhIjKlMnOp")
    ).toBe("1AbCdEfGhIjKlMnOp");
    expect(parseDriveFolderId("https://drive.google.com/open?id=1AbCdEfGhIjKlMnOp")).toBe(
      "1AbCdEfGhIjKlMnOp"
    );
    expect(parseDriveFolderId("not a folder")).toBeNull();
  });

  it("paginates nested folders and flags duplicate names and Windows case collisions", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const q = url.searchParams.get("q") ?? "";
      const pageToken = url.searchParams.get("pageToken");

      if (q.includes("'root-id' in parents") && !pageToken) {
        return jsonResponse({
          nextPageToken: "page-2",
          files: [
            { id: "pages-dir", name: "pages", mimeType: FOLDER_MIME },
            {
              id: "dup-1",
              name: "dup.md",
              mimeType: "text/markdown",
              size: "10",
              modifiedTime: "2026-12-16T10:00:00Z",
              version: "1",
            },
          ],
        });
      }

      if (q.includes("'root-id' in parents") && pageToken === "page-2") {
        return jsonResponse({
          files: [
            {
              id: "dup-2",
              name: "dup.md",
              mimeType: "text/markdown",
              size: "12",
              modifiedTime: "2026-12-16T11:00:00Z",
              version: "2",
            },
          ],
        });
      }

      if (q.includes("'pages-dir' in parents")) {
        return jsonResponse({
          files: [
            {
              id: "ok-1",
              name: "Inbox.md",
              mimeType: "text/markdown",
              size: "25",
              modifiedTime: "2026-12-16T10:00:00Z",
              version: "3",
            },
            {
              id: "case-1",
              name: "Note.md",
              mimeType: "text/markdown",
              size: "10",
              modifiedTime: "2026-12-16T10:00:00Z",
              version: "1",
            },
            {
              id: "case-2",
              name: "note.md",
              mimeType: "text/markdown",
              size: "14",
              modifiedTime: "2026-12-16T10:05:00Z",
              version: "2",
            },
          ],
        });
      }

      throw new Error(`Unexpected Drive query: ${url.toString()}`);
    });

    const drive = new DriveAdapter(async () => "tok", fetchMock, async () => {});
    const tree = await drive.listTree("root-id");

    expect(tree.complete).toBe(true);
    expect(Array.from(tree.files.keys())).toEqual(["pages/Inbox.md"]);
    expect(tree.duplicates).toHaveLength(1);
    expect(tree.duplicates[0].path).toBe("dup.md");
    expect(tree.duplicates[0].files).toHaveLength(2);
    expect(tree.caseCollisions).toHaveLength(1);
    expect(tree.caseCollisions[0].paths).toEqual(["pages/Note.md", "pages/note.md"]);
  });

  it("re-checks remote version before overwriting and throws RemoteVersionConflictError on drift", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "GET" && url.includes("/files/f-1")) {
        return jsonResponse({
          id: "f-1",
          name: "Inbox.md",
          mimeType: "text/markdown",
          size: "99",
          modifiedTime: "2026-12-16T12:00:00Z",
          version: "8",
        });
      }
      throw new Error("Should not issue PATCH when remote version changed");
    });

    const drive = new DriveAdapter(async () => "tok", fetchMock, async () => {});

    await expect(
      drive.updateFile("f-1", "pages/Inbox.md", new TextEncoder().encode("local"), {
        expectedRemote: {
          id: "f-1",
          name: "Inbox.md",
          path: "pages/Inbox.md",
          mimeType: "text/markdown",
          size: "50" as unknown as number,
          modifiedTime: "2026-12-16T10:00:00Z",
          version: "7",
        },
      })
    ).rejects.toBeInstanceOf(RemoteVersionConflictError);
  });
});
