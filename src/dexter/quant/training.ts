import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { kline, type Candle } from "../feeds/gmgn";
import { get as gecko } from "../feeds/gecko";

/**
 * TRAINING DATA: 1-minute price history for every coin Dexter ever read (Pedro, 11 Oct: "pull 1-minute GMGN candles for
 * every mint in the snapshot, from its first read through to now; phantom spikes dropped by checking them against Gecko
 * or pump.fun"). One file per mint in data/training/candles-1m/<mint>.json.gz, a manifest beside it.
 *
 * Sources per mint (11 Oct, first run: GMGN 1m at 100 candles a call drew IP bans back to back, ~10 min a coin, ~48h
 * for 350 coins, so the roles were swapped):
 *   Gecko 1m         the series, 1000 candles a call, pinned to the coin (&token=): an independent indexer, ground truth.
 *   pump.fun 1m      the latest ~1000 traded minutes (pump.fun mints only): checked against Gecko on the overlap.
 *   GMGN 1m          only for coins Gecko has no pool for; those minutes go through the phantom checks below
 *                    against Gecko 1h (one call) and pump.fun.
 *
 * Phantom checks (27 Sep 2026: half of GMGN's ">=3x in 6h" pumps were not on Gecko or on-chain):
 *   feed     median GMGN close / Gecko close over the hours both have; off by more than FEED_TOL, GMGN is the wrong token
 *            or a phantom feed and its minutes are not kept (the Gecko hours still are).
 *   envelope a GMGN minute whose close sits outside its Gecko hour's [low x (1 - ENV_TOL), high x (1 + ENV_TOL)] is dropped.
 *   spike    a minute far (SPIKE) from both neighbours while the neighbours agree (10%) is dropped: the one-bar phantom.
 *   Minutes in hours Gecko has no candle for are kept but counted as unverified.
 *
 * Resumable: a mint with a file is skipped. Run order: most-read coins first, so a stopped run keeps the useful part.
 */
const LOOKBACK_H = 6;
const FEED_TOL = 0.25, ENV_TOL = 0.1, SPIKE = 0.4;
const OUT = () => path.join(process.cwd(), "data", "training");
type H = Record<string, any>;
type Bar = [number, number, number, number, number, number]; // t (open, unix s), o, h, l, c, v

/** Every mint in data/quant with its first read time, the pool it was read on, its symbol, and how often it was read. */
export function trainingMints() {
  const dir = path.join(process.cwd(), "data", "quant");
  const m = new Map<string, { mint: string; symbol: string; first: number; pair: string | null; meteora: string | null; reads: number }>();
  const add = (mint: string, t: number, symbol: string, pair: string | null, meteora: string | null = null) => {
    if (!mint) return;
    const x = m.get(mint) ?? { mint, symbol, first: t, pair: null, meteora: null, reads: 0 };
    x.first = Math.min(x.first, t); x.reads++; x.pair ??= pair; x.meteora ??= meteora; if (x.symbol === "?") x.symbol = symbol;
    m.set(mint, x);
  };
  for (const f of readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\dT\d{4}\.json$/.test(f))) {
    const t = Date.parse(`${f.slice(0, 13)}:${f.slice(13, 15)}:00Z`) / 1000;
    for (const r of JSON.parse(readFileSync(path.join(dir, f), "utf8")) as H[]) {
      if (r?.kind === "spot") add(r.dossier.mint, r.dossier.read_at ?? t, r.dossier.symbol ?? "?", r.dossier.pair ?? null);
      else if (r?.kind === "screen") add(r.mint, r.read_at ?? t, r.symbol ?? "?", r.pair ?? null);
      else if (r?.kind === "lp") add(r.dossier.mint, r.dossier.read_at ?? t, r.dossier.token ?? "?", null, r.dossier.address);
    }
  }
  for (const f of readdirSync(dir).filter((f) => /^(held|base)-\d/.test(f)))
    for (const r of JSON.parse(readFileSync(path.join(dir, f), "utf8")) as H[]) add(r.mint, r.read_at, r.symbol ?? "?", r.pair ?? null);
  return [...m.values()].sort((a, b) => b.reads - a.reads);
}

async function gmgn1m(mint: string, from: number, to: number) {
  const windows: [number, number][] = [];
  for (let end = to; end > from; end -= 100 * 60) windows.push([Math.max(from, end - 100 * 60), end]);
  const out = new Map<number, Bar>();
  let calls = 0, emptyRun = 0;
  // newest first, 4 windows at a time (the GMGN client paces and serialises them); 3 empty windows in a row = before launch
  for (let i = 0; i < windows.length && emptyRun < 3; i += 4) {
    const got = await Promise.all(windows.slice(i, i + 4).map(([a, b]) => kline(mint, "1m", a, b).catch(() => null)));
    calls += got.length;
    for (const list of got) {
      const bars = (list ?? []) as Candle[];
      emptyRun = bars.length ? 0 : emptyRun + 1;
      for (const c of bars) { const t = Math.round(Number(c.time) / 1000); if (+c.close > 0) out.set(t, [t, +c.open, +c.high, +c.low, +c.close, +c.volume]); }
    }
  }
  return { bars: [...out.values()].sort((a, b) => a[0] - b[0]), calls };
}

async function gecko1m(pair: string, mint: string, from: number, to: number) {
  const out = new Map<number, Bar>();
  let before = to, calls = 0;
  while (before > from && calls < 40) {
    const j = await gecko<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(`/pools/${pair}/ohlcv/minute?aggregate=1&limit=1000&before_timestamp=${before}&token=${mint}`);
    calls++;
    const got = (j?.data?.attributes?.ohlcv_list ?? []).map(([t, o, h, l, c, v]) => [t, o, h, l, c, v] as Bar).filter((b) => b[4] > 0);
    if (!got.length) break;
    for (const b of got) if (b[0] >= from) out.set(b[0], b);
    const oldest = Math.min(...got.map((b) => b[0]));
    if (oldest >= before) break;
    before = oldest;
  }
  return { bars: [...out.values()].sort((a, b) => a[0] - b[0]), calls };
}

async function gecko1h(pair: string, mint: string) {
  const j = await gecko<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(`/pools/${pair}/ohlcv/hour?aggregate=1&limit=1000&token=${mint}`);
  return (j?.data?.attributes?.ohlcv_list ?? []).map(([t, o, h, l, c, v]) => [t, o, h, l, c, v] as Bar).sort((a, b) => a[0] - b[0]);
}

async function pump1m(mint: string): Promise<Bar[]> {
  if (!mint.endsWith("pump")) return [];
  const r = await fetch(`https://swap-api.pump.fun/v1/coins/${mint}/candles?interval=1m&limit=1000&currency=USD`, { headers: { accept: "application/json", "user-agent": "dexter" }, signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!r?.ok) return [];
  const body = (await r.json().catch(() => null)) as H[] | null;
  return Array.isArray(body) ? body.map((o) => { const ts = Number(o.timestamp); return [Math.floor(ts / (ts > 1e12 ? 1000 : 1)), +o.open, +o.high, +o.low, +o.close, +o.volume] as Bar; }).filter((b) => b[4] > 0) : [];
}

const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };

/** The checks, pure: what is kept, what is dropped and why. */
export function validate(g: Bar[], hours: Bar[], pump: Bar[]) {
  const H = new Map(hours.map((b) => [b[0], b]));
  const pairs = g.map((b) => { const h = H.get(Math.floor(b[0] / 3600) * 3600); return h ? b[4] / h[4] : null; }).filter((x): x is number => x !== null);
  const feedRatio = median(pairs);
  const P = new Map(pump.map((b) => [b[0], b]));
  const pumpRatio = median(g.filter((b) => P.has(b[0])).map((b) => b[4] / P.get(b[0])![4]));
  if (feedRatio !== null && Math.abs(feedRatio - 1) > FEED_TOL) return { kept: [] as Bar[], feed: "rejected", feedRatio, pumpRatio, droppedEnvelope: 0, droppedSpike: 0, unverified: 0 };
  let droppedEnvelope = 0, unverified = 0;
  const inEnv = g.filter((b) => {
    const h = H.get(Math.floor(b[0] / 3600) * 3600);
    if (!h) { unverified++; return true; }
    const ok = b[4] >= h[3] * (1 - ENV_TOL) && b[4] <= h[2] * (1 + ENV_TOL);
    if (!ok) droppedEnvelope++;
    return ok;
  });
  const kept: Bar[] = [];
  let droppedSpike = 0;
  for (let i = 0; i < inEnv.length; i++) {
    const a = inEnv[i - 1], b = inEnv[i + 1], c = inEnv[i][4];
    if (a && b && Math.abs(a[4] / b[4] - 1) <= 0.1 && Math.abs(c / a[4] - 1) > SPIKE && Math.abs(c / b[4] - 1) > SPIKE) { droppedSpike++; continue; }
    kept.push(inEnv[i]);
  }
  return { kept, feed: feedRatio === null ? "unchecked (no Gecko hours)" : "ok", feedRatio, pumpRatio, droppedEnvelope, droppedSpike, unverified };
}

export async function buildTraining(log = console.log) {
  const dir = path.join(OUT(), "candles"), manifestFile = path.join(OUT(), "manifest.json");
  mkdirSync(dir, { recursive: true });
  const manifest: Record<string, H> = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, "utf8")) : {};
  const mints = trainingMints(), now = Math.floor(Date.now() / 1000);
  const todo = mints.filter((x) => !existsSync(path.join(dir, `${x.mint}.json`)));
  log(`training: ${mints.length} mints, ${todo.length} to fetch (most-read first)`);
  let n = 0;
  const t0 = Date.now();
  for (const x of todo) {
    const from = x.first - LOOKBACK_H * 3600;
    const pool = x.pair ?? x.meteora;
    const [gk, pump] = await Promise.all([pool ? gecko1m(pool, x.mint, from, now) : Promise.resolve({ bars: [] as Bar[], calls: 0 }), pump1m(x.mint)]);
    let source = "gecko", g = { bars: [] as Bar[], calls: 0 }, hours: Bar[] = [];
    let v: ReturnType<typeof validate>;
    if (gk.bars.length) {
      // Gecko is the series; pump.fun only checked against it on the overlap
      const P = new Map(pump.map((b) => [b[0], b]));
      const pr = median(gk.bars.filter((b) => P.has(b[0])).map((b) => b[4] / P.get(b[0])![4]));
      v = { kept: gk.bars, feed: "gecko (ground truth)", feedRatio: null, pumpRatio: pr, droppedEnvelope: 0, droppedSpike: 0, unverified: 0 };
    } else {
      source = "gmgn";
      g = await gmgn1m(x.mint, from, now);
      hours = pool ? await gecko1h(pool, x.mint) : [];
      v = validate(g.bars, hours, pump);
    }
    // the requested shape (PR #3): data/training/candles/<mint>.json = [{t, o, h, l, c, v}], t = minute open (unix s), v = USD
    writeFileSync(path.join(dir, `${x.mint}.json`), JSON.stringify(v.kept.map(([t, o, h, l, c, vol]) => ({ t, o, h, l, c, v: +vol.toFixed(2) }))));
    manifest[x.mint] = { symbol: x.symbol, pool, source, first_read: new Date(x.first * 1000).toISOString(), reads: x.reads, from, to: now, minutes: v.kept.length,
      checks: { feed: v.feed, vs_gecko_1h_ratio: v.feedRatio, vs_pump_1m_ratio: v.pumpRatio, dropped_outside_gecko_hour: v.droppedEnvelope, dropped_spike: v.droppedSpike, unverified_minutes: v.unverified },
      calls: { gecko_1m: gk.calls, gmgn_1m: g.calls, gecko_1h: hours.length ? 1 : 0 }, pump_minutes: pump.length };
    writeFileSync(manifestFile, JSON.stringify(manifest, null, 1));
    n++;
    const per = (Date.now() - t0) / n / 1000;
    log(`${n}/${todo.length} ${x.symbol.padEnd(12)} ${source} ${v.kept.length} min${source === "gmgn" ? ` of ${g.bars.length} (dropped ${v.droppedEnvelope} outside Gecko, ${v.droppedSpike} spikes, feed ${v.feed})` : ` (${gk.calls} calls)`}${v.pumpRatio ? ` · pump.fun overlap x${v.pumpRatio.toFixed(2)}` : ""} · ~${Math.round(((todo.length - n) * per) / 60)} min left`);
  }
  log(`training: done, ${Object.keys(manifest).length} mints in ${manifestFile}`);
}
