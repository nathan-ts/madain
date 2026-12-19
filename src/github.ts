import type { Env } from "./types";

const API = "https://api.github.com";

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function derLength(length: number): Uint8Array<ArrayBuffer> {
  if (length < 128) return new Uint8Array([length]);
  const bytes: number[] = [];
  for (let n = length; n > 0; n = Math.floor(n / 256)) bytes.unshift(n & 255);
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function pkcs1ToPkcs8(
  pkcs1: Uint8Array<ArrayBufferLike>,
): Uint8Array<ArrayBuffer> {
  const algorithm = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01,
    0x01, 0x05, 0x00,
  ]);
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const octet = new Uint8Array([0x04, ...derLength(pkcs1.length), ...pkcs1]);
  const body = new Uint8Array([...version, ...algorithm, ...octet]);
  return new Uint8Array([0x30, ...derLength(body.length), ...body]);
}

async function appJwt(env: Env): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(
    new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT" })),
  );
  const payload = base64url(
    new TextEncoder().encode(
      JSON.stringify({
        iat: now - 30,
        exp: now + 8 * 60,
        iss: env.GITHUB_APP_ID,
      }),
    ),
  );
  const unsigned = header + "." + payload;
  const pem = env.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n");
  const isPkcs1 = pem.includes("BEGIN RSA PRIVATE KEY");
  const body = pem.replace(
    /-----BEGIN (?:RSA )?PRIVATE KEY-----|-----END (?:RSA )?PRIVATE KEY-----|\s/g,
    "",
  );
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  const keyBytes = isPkcs1 ? pkcs1ToPkcs8(der) : der;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    keyBytes,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned),
  );
  return unsigned + "." + base64url(new Uint8Array(signature));
}

export async function githubRequest(
  env: Env,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const repo = env.GITHUB_REPOSITORY;
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
    !path.startsWith("/repos/" + repo + "/")
  ) {
    throw new Error("GITHUB_PATH_NOT_ALLOWED");
  }
  const jwt = await appJwt(env);
  const tokenResponse = await fetch(
    API +
      "/app/installations/" +
      encodeURIComponent(env.GITHUB_APP_INSTALLATION_ID) +
      "/access_tokens",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + jwt,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "madain-worker",
      },
    },
  );
  if (!tokenResponse.ok) {
    const errorText = await tokenResponse.text();
    throw new Error(
      "GITHUB_INSTALLATION_TOKEN_FAILED: " +
        tokenResponse.status +
        " " +
        errorText,
    );
  }
  const tokenData = (await tokenResponse.json()) as { token: string };
  return fetch(API + path, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + tokenData.token,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "madain-worker",
      ...(init.headers ?? {}),
    },
  });
}

export async function getContents(env: Env, path: string): Promise<unknown> {
  const repo = env.GITHUB_REPOSITORY;
  const response = await githubRequest(
    env,
    "/repos/" +
      repo +
      "/contents/" +
      path.split("/").map(encodeURIComponent).join("/"),
  );
  if (!response.ok)
    throw new Error(
      response.status === 404 ? "NOT_FOUND" : "GITHUB_READ_FAILED",
    );
  return response.json();
}

export async function getFileSha(
  env: Env,
  path: string,
): Promise<string | null> {
  const repo = env.GITHUB_REPOSITORY;
  const response = await githubRequest(
    env,
    "/repos/" +
      repo +
      "/contents/" +
      path.split("/").map(encodeURIComponent).join("/"),
  );
  if (!response.ok) {
    if (response.status === 404) return null;
    throw new Error("GITHUB_READ_FAILED");
  }
  const data = (await response.json()) as { sha?: string };
  return data.sha ?? null;
}

export async function dispatchWorkflow(
  env: Env,
  workflowId: string,
  inputs: Record<string, string | number | boolean>,
): Promise<{ runId: number; runUrl: string }> {
  const repo = env.GITHUB_REPOSITORY;
  const response = await githubRequest(
    env,
    "/repos/" +
      repo +
      "/actions/workflows/" +
      encodeURIComponent(workflowId) +
      "/dispatches",
    {
      method: "POST",
      body: JSON.stringify({
        ref: "main",
        inputs,
      }),
    },
  );
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      "GITHUB_DISPATCH_FAILED: " + response.status + " " + errorText,
    );
  }
  // 204 No Content on success; the run location is in the Location header.
  const location = response.headers.get("Location") ?? "";
  const runIdMatch = location.match(/run_id=(\d+)/);
  const runId = runIdMatch ? parseInt(runIdMatch[1], 10) : 0;
  const runUrl = "https://github.com/" + repo + "/actions/runs/" + runId;
  return { runId, runUrl };
}
