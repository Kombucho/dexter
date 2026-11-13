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

/**
 * pump.fun's Developer API (key since 30 Oct 2026, docs.pump.fun): the social routes (callouts, positions, trades,
 * users, follows, leaderboards) answer at api.pump.fun/v1 with the same paths and shapes as frontend-api-v3, so a
 * frontend URL for one of them is rewritten there. Its terms bind what Karma does with the data: it serves a person's
 * request (never a bulk crawl, so only the deployed app holds the key: scripts and GitHub jobs don't), and it is kept
 * at most 24 hours (caller-store.ts, coin-callers.ts). Coin records, candles and holder counts aren't in the API and
 * stay on their chain/GMGN fallbacks. user-trades stays off the API: wallet trades come from the chain, and the
 * side-wallet hunt (linking wallets, which terms 8.3c rule out for API data) must never run on it.
 */
const API = "https://api.pump.fun/v1";
const API_ROUTE = /^https:\/\/frontend-api-v3\.pump\.fun\/((?:callout|user-positions|users|following|pnl-leaderboard)(?:[/?].*)?)$/;
const apiKey = () => (process.env.VERCEL === "1" || process.env.KARMA_PUMP_API === "1" ? process.env.PUMPFUN_API_KEY : undefined) || null;
/** Whether a pump.fun social read goes through the Developer API in this process. */
export const pumpApiOn = () => !!apiKey();
let apiPausedUntil = 0;

async function apiFetch(path: string, key: string, timeoutMs: number): Promise<Response | null> {
  const wait = apiPausedUntil - Date.now();
  if (wait > 0) {
    if (wait > timeoutMs) return new Response("pump.fun API limit (paused)", { status: 429 });
    await new Promise((r) => setTimeout(r, wait));
  }
  const res = await fetch(`${API}/${path}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
  // The terms ask that Retry-After is honoured: every call in this process waits it out.
  if (res?.status === 429 || res?.status === 503) apiPausedUntil = Date.now() + 1000 * Math.min(120, Number(res.headers.get("retry-after")) || 5);
  return res;
}

export async function pumpFrontFetch(url: string, timeoutMs = 8000): Promise<Response | null> {
  const key = apiKey();
  const route = key ? url.match(API_ROUTE) : null;
  if (key && route) return apiFetch(route[1], key, timeoutMs);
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
