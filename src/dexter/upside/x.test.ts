import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { appendPostsJsonl, collectCaPosts } from "./x";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

test("no bearer token does not call the network", async () => {
  let called = 0;
  const fetchImpl: typeof fetch = async () => {
    called++;
    return jsonResponse({});
  };
  const got = await collectCaPosts("Mint", 1_700_000_000, { token: null, fetchImpl, now: () => 1_700_000_100_000 });
  assert.equal(called, 0);
  assert.equal(got.reason, "no_token");
  assert.equal(got.posts.length, 0);
  assert.equal(got.archive, "not_requested");
});

test("recent search maps tweets at or before t0 and caches the second call", async () => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    calls.push(String(input));
    return jsonResponse({
      data: [
        { id: "a", text: "look at Mint", created_at: "2026-10-10T12:00:00Z", author_id: "u1" },
        { id: "b", text: "Mint later", created_at: "2026-10-10T13:30:00Z", author_id: "u1" },
        { id: "c", text: "no address here", created_at: "2026-10-10T12:05:00Z", author_id: "u1" },
      ],
      includes: { users: [{ id: "u1", username: "ada" }] },
      meta: {},
    });
  };
  const t0 = Math.floor(Date.parse("2026-10-10T13:00:00Z") / 1000);
  const now = Date.parse("2026-10-10T13:00:30Z");
  const cache = new Map();
  const opts = { token: "tok", fetchImpl, now: () => now, cache, sleep: async () => {}, maxSleepMs: 0 };
  const first = await collectCaPosts("Mint", t0, opts);
  assert.equal(first.source, "recent");
  assert.equal(first.posts.length, 1);
  assert.equal(first.posts[0].id, "a");
  assert.equal(first.posts[0].author, "ada");
  assert.ok(calls[0].includes("search/recent"));
  assert.ok(calls[0].includes("Mint"));
  const second = await collectCaPosts("Mint", t0, opts);
  assert.equal(second.posts.length, 1);
  assert.equal(calls.length, 1);
});

test("a full-archive 403 is recorded and recent search is not pretended", async () => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    calls.push(String(input));
    return jsonResponse({ title: "Forbidden" }, 403);
  };
  const t0 = Math.floor(Date.parse("2026-01-01T00:00:00Z") / 1000);
  const now = Date.parse("2026-10-10T00:00:00Z");
  const got = await collectCaPosts("Mint", t0, { token: "tok", fetchImpl, now: () => now, cache: new Map(), sleep: async () => {}, maxSleepMs: 0 });
  assert.equal(got.archive, "not_permitted");
  assert.equal(got.posts.length, 0);
  assert.ok(calls.every((u) => u.includes("search/all")));
  assert.equal(got.reason, "archive_not_permitted");
});

test("429 within the sleep cap is retried once", async () => {
  let n = 0;
  const fetchImpl: typeof fetch = async () => {
    n++;
    if (n === 1) return jsonResponse({ title: "Too Many Requests" }, 429, { "retry-after": "1" });
    return jsonResponse({ data: [{ id: "a", text: "Mint", created_at: "2026-10-10T12:00:00Z" }], meta: {} });
  };
  let slept = 0;
  const t0 = Math.floor(Date.parse("2026-10-10T13:00:00Z") / 1000);
  const got = await collectCaPosts("Mint", t0, {
    token: "tok",
    fetchImpl,
    now: () => Date.parse("2026-10-10T13:00:30Z"),
    cache: new Map(),
    sleep: async (ms) => {
      slept += ms;
    },
    maxSleepMs: 5_000,
    limit: { remaining: null, resetMs: 0, nextAt: 0 },
  });
  assert.equal(got.posts.length, 1);
  // 1000ms Retry-After, plus the 250ms gap before the retry. The clock in this test does not move.
  assert.equal(slept, 1250);
  assert.ok(n >= 2);
});

test("fetched posts can be appended to the JSONL fallback", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "x-"));
  const file = path.join(dir, "posts.jsonl");
  const n = appendPostsJsonl(file, [{ id: "a", t: 1, text: "Mint", mint: "Mint", author: "ada" }]);
  const again = appendPostsJsonl(file, [{ id: "a", t: 1, text: "Mint", mint: "Mint" }]);
  assert.equal(n, 1);
  assert.equal(again, 0);
});
