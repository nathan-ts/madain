import { describe, expect, it } from "vitest";
import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  verifyPKCE,
} from "../src/oauth";
import type { OAuthAuthCode } from "../src/types";

function code(challenge: string | null, method: string | null): OAuthAuthCode {
  return {
    code: "hash",
    client_id: "c",
    agent_id: "a",
    redirect_uri: "https://example.com/cb",
    scopes_json: '["memory:read"]',
    pkce_challenge: challenge,
    pkce_challenge_method: method,
    expires_at: "2999-01-01T00:00:00Z",
    consumed_at: null,
  };
}

describe("verifyPKCE", () => {
  it("rejects codes with no challenge or the plain method", async () => {
    expect(await verifyPKCE(code(null, null), "verifier")).toBe(false);
    expect(await verifyPKCE(code("verifier", "plain"), "verifier")).toBe(false);
    expect(await verifyPKCE(code("anything", "S256"), "")).toBe(false);
  });
  it("accepts a correct S256 verifier and rejects a wrong one", async () => {
    // RFC 7636 appendix B test vector
    const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(await verifyPKCE(code(challenge, "S256"), verifier)).toBe(true);
    expect(await verifyPKCE(code(challenge, "S256"), "wrong-verifier")).toBe(
      false,
    );
  });
});

describe("metadata", () => {
  it("does not advertise dynamic registration and is S256-only", () => {
    const meta = buildAuthorizationServerMetadata(
      "https://madain.example",
    ) as Record<string, unknown>;
    expect(meta.registration_endpoint).toBeUndefined();
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
  });
  it("publishes protected-resource metadata pointing at the authorization server", () => {
    const meta = buildProtectedResourceMetadata(
      "https://madain.example",
    ) as Record<string, unknown>;
    expect(meta.resource).toBe("https://madain.example/mcp");
    expect(meta.authorization_servers).toEqual(["https://madain.example"]);
  });
});
