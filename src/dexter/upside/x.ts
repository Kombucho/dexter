/**
 * X (Twitter) API v2 search for posts that mention a mint.
 * Recent search is the default. Full-archive search is attempted when the
 * window is older than the recent index; a token that is not allowed to call
 * it is recorded and skipped. No bearer token is a no-op, not an error.
 * DEXTER_X_POSTS_JSONL stays the fallback and, when set, receives posts this
 * collector actually fetched.
 */

import { appendFileSync, readFileSync } from "node:fs";
import type { SocialPost } from "./ca";

const RECENT_URL = "https://api.twitter.com/2/tweets/search/recent";
const ARCHIVE_URL = "https://api.twitter.com/2/tweets/search/all";
const RECENT_MAX_AGE_S = 7 * 24 * 3600;
const CACHE_TTL_MS = 10 * 60 * 1000;

export interface XResult {
  posts: SocialPost[];
  source: "recent" | "archive" | "none";
  /** Why the API was not used, or why archive was skipped. Null on a normal answer. */
  reason: string | null;
  archive: "not_requested" | "ok" | "not_permitted" | "failed";
}

export interface XOpts {
  token?: string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  cache?: Map<string, { at: number; posts: SocialPost[] }>;
  /** Cap a single 429 wait so a test or a tight loop cannot stall. */
  maxSleepMs?: number;
  windowS?: number;
  maxPages?: number;
  limit?: Limit;
}

interface Limit {
  remaining: number | null;
  resetMs: number;
  nextAt: number;
}

const memoryCache = new Map<string, { at: number; posts: SocialPost[] }>();
const sharedLimit: Limit = { remaining: null, resetMs: 0, nextAt: 0 };

const sleepDefault = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function iso(s: number): string {
  return new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function readLimit(res: Response, nowMs: number, state: Limit) {
  const remaining = Number(res.headers.get("x-rate-limit-remaining"));
  const reset = Number(res.headers.get("x-rate-limit-reset"));
  if (Number.isFinite(remaining)) state.remaining = remaining;
  if (Number.isFinite(reset)) state.resetMs = reset * 1000;
  if (state.remaining === 0 && state.resetMs > nowMs) state.nextAt = Math.max(state.nextAt, state.resetMs);
}

async function pace(state: Limit, now: () => number, sleep: (ms: number) => Promise<void>, maxSleepMs: number): Promise<string | null> {
  const wait = state.nextAt - now();
  if (wait > maxSleepMs) return "rate_limited";
  if (wait > 0) await sleep(wait);
  state.nextAt = Math.max(state.nextAt, now()) + 250;
  return null;
}

interface TweetRow {
  id?: string;
  text?: string;
  created_at?: string;
  author_id?: string;
}

function mapTweets(body: unknown, mint: string, t0: number, authors: Map<string, string>): SocialPost[] {
  const data = body && typeof body === "object" ? (body as { data?: unknown }).data : null;
  if (!Array.isArray(data)) return [];
  const out: SocialPost[] = [];
  for (const row of data as TweetRow[]) {
    if (!row || typeof row.text !== "string" || !row.text.includes(mint)) continue;
    const t = row.created_at ? Math.floor(Date.parse(row.created_at) / 1000) : NaN;
    if (!Number.isFinite(t) || t > t0) continue;
    out.push({
      id: String(row.id ?? `${t}`),
      t,
      text: row.text,
      author: row.author_id ? authors.get(row.author_id) ?? null : null,
      mint,
    });
  }
  return out;
}

function authorsOf(body: unknown): Map<string, string> {
  const users = body && typeof body === "object" ? (body as { includes?: { users?: { id?: string; username?: string }[] } }).includes?.users : null;
  const m = new Map<string, string>();
  for (const u of users ?? []) if (u?.id && u.username) m.set(u.id, u.username);
  return m;
}

async function search(
  url: string,
  mint: string,
  start: number,
  end: number,
  t0: number,
  opts: Required<Pick<XOpts, "fetchImpl" | "now" | "sleep" | "maxSleepMs" | "maxPages">> & { token: string; limit: Limit },
): Promise<{ posts: SocialPost[]; status: number; reason: string | null }> {
  const posts: SocialPost[] = [];
  let next: string | null = null;
  let status = 0;
  let retries = 0;
  for (let page = 0; page < opts.maxPages; page++) {
    const blocked = await pace(opts.limit, opts.now, opts.sleep, opts.maxSleepMs);
    if (blocked && page > 0) return { posts, status, reason: blocked };
    const q = new URLSearchParams({
      query: `"${mint}" -is:retweet`,
      max_results: "10",
      start_time: iso(start),
      end_time: iso(end),
      "tweet.fields": "created_at,author_id,text",
      expansions: "author_id",
      "user.fields": "username",
    });
    if (next) q.set("next_token", next);
    let res: Response | null = null;
    try {
      res = await opts.fetchImpl(url + "?" + q.toString(), {
        headers: { authorization: `Bearer ${opts.token}`, accept: "application/json" },
        signal: AbortSignal.timeout(12_000),
      });
    } catch (e) {
      return { posts, status: 0, reason: e instanceof Error ? e.message : "unreachable" };
    }
    status = res.status;
    readLimit(res, opts.now(), opts.limit);
    if (res.status === 429) {
      const retry = Number(res.headers.get("retry-after"));
      const wait = Number.isFinite(retry) ? retry * 1000 : 5_000;
      if (wait > opts.maxSleepMs || retries >= 1) return { posts, status, reason: "rate_limited" };
      retries++;
      await opts.sleep(wait);
      page--;
      continue;
    }
    if (!res.ok) {
      const reason = res.status === 401 ? "unauthorized" : res.status === 403 || res.status === 402 ? "not_permitted" : `http ${res.status}`;
      return { posts, status, reason };
    }
    const body = await res.json().catch(() => null);
    posts.push(...mapTweets(body, mint, t0, authorsOf(body)));
    const token = body && typeof body === "object" ? (body as { meta?: { next_token?: string } }).meta?.next_token : null;
    if (!token) break;
    next = token;
  }
  return { posts, status, reason: null };
}

/** Append API posts to the JSONL file. Existing ids are left as they are. */
export function appendPostsJsonl(file: string, posts: SocialPost[]): number {
  let have = new Set<string>();
  try {
    have = new Set(
      readFileSync(file, "utf8")
        .split("\n")
        .map((line) => {
          try {
            return String(JSON.parse(line).id ?? "");
          } catch {
            return "";
          }
        })
        .filter(Boolean),
    );
  } catch {
    /* a missing file is created on the first append */
  }
  const fresh = posts.filter((p) => p.id && !have.has(p.id));
  if (!fresh.length) return 0;
  appendFileSync(file, fresh.map((p) => JSON.stringify({ mint: p.mint, id: p.id, t: p.t, text: p.text, author: p.author ?? null })).join("\n") + "\n");
  return fresh.length;
}

/**
 * Posts at or before t0 that mention the mint. Without X_BEARER_TOKEN this
 * returns an empty list and reason "no_token" and does not call the network.
 */
export async function collectCaPosts(mint: string, t0: number, opts: XOpts = {}): Promise<XResult> {
  const token = opts.token === undefined ? process.env.X_BEARER_TOKEN || null : opts.token;
  if (!token) return { posts: [], source: "none", reason: "no_token", archive: "not_requested" };
  const now = opts.now ?? Date.now;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? sleepDefault;
  const maxSleepMs = opts.maxSleepMs ?? 15_000;
  const windowS = opts.windowS ?? 3600;
  const maxPages = opts.maxPages ?? 2;
  const cache = opts.cache ?? memoryCache;
  const nowS = Math.floor(now() / 1000);
  const end = Math.min(t0, nowS - 15);
  const start = end - windowS;
  if (!(end > start)) return { posts: [], source: "none", reason: "window_closed", archive: "not_requested" };

  const olderThanRecent = end < nowS - RECENT_MAX_AGE_S;
  const endpoint = olderThanRecent ? "archive" : "recent";
  const cacheKey = `${endpoint}:${mint}:${Math.floor(end / 300)}`;
  const hit = cache.get(cacheKey);
  if (hit && now() - hit.at < CACHE_TTL_MS) return { posts: hit.posts.filter((p) => p.t <= t0), source: endpoint, reason: null, archive: endpoint === "archive" ? "ok" : "not_requested" };

  const call = { fetchImpl, now, sleep, maxSleepMs, maxPages, token, limit: opts.limit ?? sharedLimit };
  let archive: XResult["archive"] = "not_requested";
  if (olderThanRecent) {
    const archived = await search(ARCHIVE_URL, mint, start, end, t0, call);
    if (archived.reason === "not_permitted") {
      archive = "not_permitted";
    } else if (archived.reason && !archived.posts.length) {
      return { posts: [], source: "archive", reason: archived.reason, archive: "failed" };
    } else {
      cache.set(cacheKey, { at: now(), posts: archived.posts });
      const file = process.env.DEXTER_X_POSTS_JSONL;
      if (file && archived.posts.length) appendPostsJsonl(file, archived.posts);
      return { posts: archived.posts, source: "archive", reason: archived.reason, archive: "ok" };
    }
  }

  const recentStart = Math.max(start, nowS - RECENT_MAX_AGE_S + 60);
  if (!(end > recentStart)) return { posts: [], source: "none", reason: archive === "not_permitted" ? "archive_not_permitted" : "outside_recent_window", archive };
  const recent = await search(RECENT_URL, mint, recentStart, end, t0, call);
  if (recent.reason === "not_permitted") return { posts: [], source: "recent", reason: "not_permitted", archive };
  if (recent.reason === "unauthorized") return { posts: [], source: "recent", reason: "unauthorized", archive };
  if (recent.reason && !recent.posts.length && recent.status !== 200) return { posts: [], source: "recent", reason: recent.reason, archive };
  cache.set(cacheKey, { at: now(), posts: recent.posts });
  const file = process.env.DEXTER_X_POSTS_JSONL;
  if (file && recent.posts.length) appendPostsJsonl(file, recent.posts);
  return { posts: recent.posts, source: "recent", reason: recent.reason, archive };
}
