import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Where a request's time goes: every outbound fetch inside `traced()` is timed by host and method (the JSON-RPC
 * method for RPC posts, the path for the rest). For the owner's diagnostics only (the coin API returns it to the
 * owner): on 23 Oct 2026 a local profile blamed the fact store while production was slow for other reasons.
 */

interface Call { k: string; t0: number; ms: number; ok: boolean }
const store = new AsyncLocalStorage<{ start: number; calls: Call[] }>();
let patched = false;

function patch() {
  if (patched) return;
  patched = true;
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const s = store.getStore();
    if (!s) return real(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let k = "?";
    try {
      const u = new URL(url);
      let m = u.pathname.split("/").filter(Boolean).slice(0, 3).map((p) => (p.length > 30 ? "…" : p)).join("/");
      if (typeof init?.body === "string" && init.body.startsWith("{")) m = (JSON.parse(init.body) as { method?: string }).method ?? m;
      k = `${u.host.replace(/^(api|www)\./, "").split(".").slice(-3).join(".")} ${m}`;
    } catch {}
    const t0 = Date.now();
    try {
      const r = await real(input, init);
      s.calls.push({ k, t0: t0 - s.start, ms: Date.now() - t0, ok: r.ok });
      return r;
    } catch (e) {
      s.calls.push({ k, t0: t0 - s.start, ms: Date.now() - t0, ok: false });
      throw e;
    }
  }) as typeof fetch;
}

export interface Trace {
  total_s: number;
  calls: number;
  /** Per host and method, by summed time: calls, seconds summed, failures, and when the last one ended (s). */
  top: Array<{ k: string; n: number; sum_s: number; fail: number; end_s: number }>;
  /** Calls in flight per 10 s, by host: where the wall-clock went. */
  timeline: string[];
}

export async function traced<T>(fn: () => Promise<T>): Promise<{ out: T; trace: Trace }> {
  patch();
  const s = { start: Date.now(), calls: [] as Call[] };
  const out = await store.run(s, fn);
  const total = Date.now() - s.start;
  const by = new Map<string, { n: number; ms: number; fail: number; end: number }>();
  for (const c of s.calls) {
    const b = by.get(c.k) ?? { n: 0, ms: 0, fail: 0, end: 0 };
    b.n++; b.ms += c.ms; if (!c.ok) b.fail++; b.end = Math.max(b.end, c.t0 + c.ms);
    by.set(c.k, b);
  }
  const timeline: string[] = [];
  for (let t = 0; t < total; t += 10_000) {
    const hosts = new Map<string, number>();
    for (const c of s.calls) if (c.t0 < t + 10_000 && c.t0 + c.ms > t) { const h = c.k.split(" ")[0]; hosts.set(h, (hosts.get(h) ?? 0) + 1); }
    timeline.push(`${t / 1000}s ${[...hosts].map(([h, n]) => `${h}:${n}`).join(" ")}`);
  }
  return {
    out,
    trace: {
      total_s: Math.round(total / 100) / 10,
      calls: s.calls.length,
      top: [...by].sort((a, b) => b[1].ms - a[1].ms).slice(0, 15).map(([k, b]) => ({ k, n: b.n, sum_s: Math.round(b.ms / 100) / 10, fail: b.fail, end_s: Math.round(b.end / 1000) })),
      timeline,
    },
  };
}
