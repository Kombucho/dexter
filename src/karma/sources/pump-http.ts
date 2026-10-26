import https from "node:https";

/**
 * GET a pump.fun frontend URL.
 *
 * `fetch` (undici) is sometimes refused by pump.fun's edge with 403 `access_denied` while
 * `node:https` for the same URL is accepted. When that happens, retry once over node:https
 * and hand back a normal Response. A 429 or 5xx from fetch is returned as-is so the caller's
 * own backoff still runs.
 */
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
  Origin: "https://pump.fun",
  Referer: "https://pump.fun/",
};

/**
 * Since 22 Oct 2026 every pump.fun host answers a Cloudflare challenge (403 cf-mitigated: challenge). Once one comes
 * back, pump.fun is skipped for BLOCK_MS: the caller gets the 403 at once and goes to its chain or GMGN read, instead
 * of paying two round trips (fetch, then node:https) on every call of a scan. The first call after the pause tries again.
 */
const BLOCK_MS = 10 * 60_000;
let blockedUntil = 0;
const challenged = () => new Response("pump.fun challenge (skipped)", { status: 403, headers: { "cf-mitigated": "challenge" } });
export const pumpBlocked = () => Date.now() < blockedUntil;

export async function pumpFrontFetch(url: string, timeoutMs = 8000): Promise<Response | null> {
  if (pumpBlocked()) return challenged();
  const viaFetch = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
  if (viaFetch?.ok) return viaFetch;
  if (viaFetch && viaFetch.status !== 403) return viaFetch;
  if (viaFetch?.headers.get("cf-mitigated") === "challenge") {
    blockedUntil = Date.now() + BLOCK_MS;
    return viaFetch;
  }
  const viaNode = await nodeHttps(url, timeoutMs).catch(() => null);
  if (viaNode?.status === 403 && viaNode.headers.get("cf-mitigated") === "challenge") blockedUntil = Date.now() + BLOCK_MS;
  return viaNode ?? viaFetch;
}

function nodeHttps(url: string, timeoutMs: number): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: HEADERS, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        const headers = new Headers();
        const type = res.headers["content-type"];
        if (typeof type === "string") headers.set("content-type", type);
        const cf = res.headers["cf-mitigated"];
        if (typeof cf === "string") headers.set("cf-mitigated", cf);
        resolve(new Response(buf, { status: res.statusCode ?? 0, headers }));
      });
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("pump.fun timeout"));
    });
  });
}
