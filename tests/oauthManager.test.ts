import { describe, expect, it, vi } from "vitest";
import { OAUTH_SCOPES, OAuthManager } from "../src/auth/oauthManager";
import { MemoryKeyValueStore } from "../src/storage/kvStore";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("OAuthManager", () => {
  it("defaults to least-privilege drive.file scope and uses PKCE S256", async () => {
    const store = new MemoryKeyValueStore();
    const fetchMock = vi.fn<typeof fetch>();
    const oauth = new OAuthManager(store, fetchMock);

    await oauth.saveClientConfig({ clientId: "test-client-id.apps.googleusercontent.com" });
    const prepared = await oauth.beginAuthorization();

    const url = new URL(prepared.authUrl);
    expect(url.searchParams.get("scope")).toBe(OAUTH_SCOPES["drive.file"]);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBeTruthy();
    expect(url.searchParams.get("state")).toBe(prepared.state);
    expect(url.searchParams.get("access_type")).toBe("offline");
  });

  it("rejects callback URL when state does not match", async () => {
    const store = new MemoryKeyValueStore();
    const fetchMock = vi.fn<typeof fetch>();
    const oauth = new OAuthManager(store, fetchMock);

    await oauth.saveClientConfig({ clientId: "client-1" });
    await oauth.beginAuthorization();

    await expect(
      oauth.completeAuthorizationFromUrl(
        "http://127.0.0.1:53682/callback?code=abc123&state=tampered-state"
      )
    ).rejects.toThrow(/state/i);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("validates state, exchanges code with PKCE verifier, refreshes when expired, and revokes on disconnect", async () => {
    let now = 1_700_000_000_000;
    const store = new MemoryKeyValueStore();
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes("/token")) {
        const body = String(init?.body ?? "");
        if (body.includes("grant_type=authorization_code")) {
          expect(body).toContain("code_verifier=");
          expect(body).toContain("code=auth-code-1");
          return jsonResponse({
            access_token: "access-1",
            refresh_token: "refresh-1",
            expires_in: 3600,
            scope: OAUTH_SCOPES["drive.file"],
          });
        }
        if (body.includes("grant_type=refresh_token")) {
          return jsonResponse({
            access_token: "access-2",
            expires_in: 3600,
          });
        }
      }
      if (url.includes("/revoke")) {
        return new Response("", { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const oauth = new OAuthManager(store, fetchMock, () => now);
    await oauth.saveClientConfig({ clientId: "client-1", clientSecret: "secret-1" });
    const prepared = await oauth.beginAuthorization();

    const callbackUrl = `${prepared.redirectUri}?code=auth-code-1&state=${encodeURIComponent(
      prepared.state
    )}`;
    const tokens = await oauth.completeAuthorizationFromUrl(callbackUrl);
    expect(tokens.accessToken).toBe("access-1");
    expect(tokens.refreshToken).toBe("refresh-1");

    // Still valid -> no refresh
    expect(await oauth.getValidAccessToken()).toBe("access-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance time past expiry -> concurrent calls trigger only ONE refresh
    now += 3600 * 1000;
    const [t1, t2] = await Promise.all([
      oauth.getValidAccessToken(),
      oauth.getValidAccessToken(),
    ]);
    expect(t1).toBe("access-2");
    expect(t2).toBe("access-2");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Disconnect revokes and clears state
    const disconnectResult = await oauth.disconnect();
    expect(disconnectResult.revokedRemotely).toBe(true);
    expect((await oauth.getStatus()).connected).toBe(false);
  });

  it("exports a valid rclone.conf for Round Sync on Android", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryKeyValueStore();
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        access_token: "ya29.test-access",
        refresh_token: "1//test-refresh",
        expires_in: 3600,
        scope: OAUTH_SCOPES.drive,
      })
    );

    const oauth = new OAuthManager(store, fetchMock, () => now);
    await oauth.saveClientConfig({
      clientId: "my-client.apps.googleusercontent.com",
      clientSecret: "GOCSPX-my-secret",
      scopeMode: "drive",
    });
    const prepared = await oauth.beginAuthorization("drive");
    await oauth.completeAuthorizationFromUrl(
      `${prepared.redirectUri}?code=code-ok&state=${encodeURIComponent(prepared.state)}`
    );

    const conf = await oauth.buildRcloneConfig({
      remoteName: "gdrive-logseq",
      rootFolderId: "folder-abc123",
    });

    expect(conf).toContain("[gdrive-logseq]");
    expect(conf).toContain("type = drive");
    expect(conf).toContain("client_id = my-client.apps.googleusercontent.com");
    expect(conf).toContain("client_secret = GOCSPX-my-secret");
    expect(conf).toContain("scope = drive");
    expect(conf).toContain("root_folder_id = folder-abc123");
    expect(conf).toContain('"access_token":"ya29.test-access"');
    expect(conf).toContain('"refresh_token":"1//test-refresh"');
    expect(conf).toContain('"token_type":"Bearer"');
  });
});
