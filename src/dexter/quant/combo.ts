import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chartHealth, ichimoku, plan, type Bar } from "./ichimoku";
import { MIN_TRADE_MCAP } from "./floor";
import { dexPair, STAIRCASE_FAMILY } from "./read";
import { get as gecko } from "../feeds/gecko";
import { karmaEnv } from "../feeds/karmaNow";

/**
 * The combined backtest (Pedro, 18 Oct: "we are viewing stuff separately. Why can't you use the Ichimoku with the Karma
 * data and do a whole backtest on the whole Karma database? ... some particular situations happening with some Ichimoku
 * setups as well as other Jev and Karma rates that beat the blind").
 *
 * One row per (coin, day) from every source that saw the coin at a moment t:
 *   Dexter sweep files   spot reads (Karma verdict, top-20 flow, Jev drop odds) and screens (market fields)
 *   Karma scan_runs      the verdict at t, insider-shaped and sniper share
 *   Karma quant_snapshots  liquidity, holders, Jev's chart answers at t
 * Rebuilt from the coin's own candles up to t only: 4h and 1h Ichimoku, the staircase check, the upside25 inputs
 * (6h change, 6h volume, age), the 4h plan. Outcomes from the candles after t:
 *   blind   enter at t on the bracket +25% / -20% within 24h (same 1h bar = the stop), else marked at 24h; 2% costs
 *   plan    the 4h Ichimoku plan as in ichi-backtest (72h to fill, 7d to resolve)
 * Then every combination of 1-3 conditions is scored on the EARLIER 60% of time and checked on the LATER 40%: it
 * survives only with 25+ trades and 10+ coins in each half, beating the all-moments average by 0.15R+ in both halves,
 * and positive after costs in the later half. Many combinations are tried, so survivors are hypotheses for the live
 * ledger, not laws.
 *   npm run quant -- combo [minMcap=2000000]
 */
type H = Record<string, any>;
const DIR = () => path.join(process.cwd(), "data", "quant");
const COST = 0.02;
const r2 = (x: number) => Math.round(x * 100) / 100;

async function supa(table: string, select: string) {
  karmaEnv();
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) return [] as H[];
  const out: H[] = [];
  for (let o = 0; ; o += 1000) {
    const r = await fetch(`${url}/rest/v1/${table}?select=${select}&offset=${o}&limit=1000`, { headers: { apikey: key, authorization: `Bearer ${key}` } }).catch(() => null);
    const j = r?.ok ? ((await r.json()) as H[]) : [];
    out.push(...j);
    if (j.length < 1000) break;
  }
  return out;
}

/** Every moment a source saw a coin, merged to one row per coin per UTC day (the richest fields win). */
async function moments() {
  const rows = new Map<string, H>();
  const add = (mint: string, t: number, src: string, fields: H) => {
    if (!mint || !(t > 0)) return;
    const k = `${mint}:${Math.floor(t / 86400)}`;
    const cur = rows.get(k) ?? { mint, t, sources: [] as string[] };
    cur.sources.push(src);
    for (const [f, v] of Object.entries(fields)) if (v !== undefined && v !== null && cur[f] == null) cur[f] = v;
    cur.t = Math.min(cur.t, t);
    rows.set(k, cur);
  };
  // Dexter sweeps
  for (const f of readdirSync(DIR()).filter((x) => /^(more-)?\d{4}-\d\d-\d\dT\d{4}\.json$/.test(x))) {
    const fileT = Date.parse(`${f.replace(/^more-/, "").slice(0, 13)}:${f.replace(/^more-/, "").slice(13, 15)}:00Z`) / 1000;
    let J: H[] = [];
    try { J = JSON.parse(readFileSync(path.join(DIR(), f), "utf8")); } catch { continue; }
    for (const r of J) {
      if (r?.kind === "spot") {
        const d = r.dossier ?? {}, k = d.karma_now ?? {};
        const top20 = (k.day?.top20_trades ?? []) as H[];
        add(d.mint, Number(d.read_at) || fileT, "dexter-read", {
          symbol: d.symbol, pair: d.pair, mcap: d.mcap_usd, verdict: k.scan?.verdict, pct_fresh: k.scan?.pct_fresh, pct_bundled: k.scan?.pct_bundled,
          top20_net_sol: top20.length ? top20.reduce((a, x) => a + (x.buy_sol ?? 0) - (x.sell_sol ?? 0), 0) : undefined,
          jev_drop: r.jev?.drop_1h?.noul, life: k.life?.stage,
        });
      } else if (r?.kind === "screen") add(r.mint, Number(r.read_at) || fileT, "dexter-screen", { symbol: r.symbol, pair: r.pair, mcap: r.mcap_usd });
    }
  }
  // Karma scan_runs (Solana)
  for (const s of await supa("scan_runs", "mint,t,verdict,chain,symbol,summary")) {
    if (s.chain !== "solana") continue;
    add(s.mint, Date.parse(s.t) / 1000, "karma-scan", { symbol: s.symbol, verdict: s.verdict, mcap: s.summary?.mcap_usd, insider_pct: s.summary?.insider_shaped_pct, sniper_pct: s.summary?.sniper_pct });
  }
  // Karma quant snapshots (not the replays)
  for (const q of await supa("quant_snapshots", "mint,t,source,features,answers")) {
    if (q.source === "replay" || String(q.mint).startsWith("lab:")) continue;
    const fz = q.features ?? {}, an = q.answers ?? {};
    add(q.mint, Date.parse(q.t) / 1000, "karma-snapshot", { symbol: fz.symbol, mcap: fz.mcap_usd, liquidity: fz.liquidity_usd, jev_week_up25: typeof an.week_up25 === "number" ? an.week_up25 : an.week_up25?.p, jev_crowd: an.crowd?.choice ?? an.crowd });
  }
  return [...rows.values()];
}

/** 1h and 4h candles for a mint, cached; the pool from the moment's pair, else DexScreener's busiest. */
async function candles(mint: string, pair: string | null, tf: "1h" | "4h") {
  const dir = path.join(DIR(), tf === "1h" ? "candles1h" : "candles4h");
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${mint}.json`);
  if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8")) as Bar[];
  const pool = pair ?? ((await dexPair(mint).catch(() => null)) as H | null)?.pairAddress ?? null;
  if (!pool) return [];
  const j = await gecko<H>(`/pools/${pool}/ohlcv/hour?aggregate=${tf === "1h" ? 1 : 4}&limit=1000&token=${mint}`);
  const bars = ((j?.data?.attributes?.ohlcv_list ?? []) as number[][]).map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }) as Bar).sort((a, b) => a.t - b.t);
  if (bars.length) writeFileSync(f, JSON.stringify(bars));
  return bars;
}

/** Enter at bar i's close on a bracket; first touch on later bars (same bar = the stop), else marked at the window end. */
function bracket(b: Bar[], i: number, up: number, down: number, bars: number) {
  const p0 = b[i].c, tp = p0 * (1 + up), sl = p0 * (1 - down), risk = down, cost = COST / risk;
  const end = Math.min(b.length - 1, i + bars);
  if (end - i < bars / 2) return null;
  for (let k = i + 1; k <= end; k++) { if (b[k].l <= sl) return -1 - cost; if (b[k].h >= tp) return up / risk - cost; }
  return (b[end].c / p0 - 1) / risk - cost;
}
function planTrade(b: Bar[], t: number, p: H) {
  const px = b[t].c, FILL = 18, HOLD = 42;
  const kind = p.entry >= px ? (/pullback|floor/.test(p.style) ? "now" : "stop") : "limit";
  let j = kind === "now" ? t : -1;
  if (j < 0) for (let k = t + 1; k <= Math.min(b.length - 1, t + FILL); k++) if (kind === "limit" ? b[k].l <= p.entry : b[k].h >= p.entry) { j = k; break; }
  if (j < 0) return { filled: false, r: null as number | null };
  const risk = p.entry - p.sl, cost = (COST * p.entry) / risk, end = Math.min(b.length - 1, j + HOLD);
  if (end - j < HOLD / 2 || !(risk > 0)) return { filled: true, r: null };
  for (let k = kind === "now" ? j + 1 : j; k <= end; k++) { if (b[k].l <= p.sl) return { filled: true, r: -1 - cost }; if (b[k].h >= p.tp1) return { filled: true, r: (p.tp1 - p.entry) / risk - cost }; }
  return { filled: true, r: (b[end].c - p.entry) / risk - cost };
}

export async function combo(minMcap = MIN_TRADE_MCAP) {
  const M = await moments();
  console.log(`combo: ${M.length} coin-days from ${new Set(M.map((m) => m.mint)).size} coins (sources: ${[...new Set(M.flatMap((m) => m.sources))].join(", ")})`);
  const u25 = (() => { try { return JSON.parse(readFileSync(path.join(DIR(), "upside25-model.json"), "utf8")); } catch { return null; } })();
  const mints = [...new Set(M.map((m) => m.mint))];
  const C1 = new Map<string, Bar[]>(), C4 = new Map<string, Bar[]>(), supply = new Map<string, number>();
  let n = 0;
  for (const mint of mints) {
    const pair = M.find((m) => m.mint === mint && m.pair)?.pair ?? null;
    C1.set(mint, await candles(mint, pair, "1h"));
    C4.set(mint, await candles(mint, pair, "4h"));
    if (++n % 50 === 0) console.log(`  candles ${n}/${mints.length}`);
  }
  // supply for coins whose moment carries no mcap: today's mcap / today's price (pump coins keep a fixed supply)
  for (const mint of mints) if (!M.some((m) => m.mint === mint && m.mcap > 0)) { const p = (await dexPair(mint).catch(() => null)) as H | null; if (p?.marketCap && p.priceUsd) supply.set(mint, Number(p.marketCap) / Number(p.priceUsd)); }

  const rows: H[] = [];
  for (const m of M) {
    const b1 = C1.get(m.mint) ?? [], b4 = C4.get(m.mint) ?? [];
    const lastAt = (b: Bar[]) => { let i = -1; for (let k = 0; k < b.length && b[k].t <= m.t; k++) i = k; return i; };
    const i1 = lastAt(b1), i4 = lastAt(b4);
    if (i1 < 24) continue;
    const px = b1[i1].c;
    const mcap = m.mcap > 0 ? Number(m.mcap) : supply.has(m.mint) ? supply.get(m.mint)! * px : 0;
    if (!(mcap >= minMcap)) continue;
    const blind = bracket(b1, i1, 0.25, 0.2, 24);
    if (blind == null) continue;
    const ich4 = i4 >= 60 ? ichimoku(b4.slice(0, i4 + 1), "4h") : null, ich1 = ichimoku(b1.slice(0, i1 + 1), "1h");
    const health = chartHealth(b1.slice(0, i1 + 1), mcap);
    const h6 = b1[i1].c / b1[Math.max(0, i1 - 6)].c - 1, v6 = b1.slice(i1 - 5, i1 + 1).reduce((a, x) => a + (Number(x.v) || 0), 0), age = (m.t - b1[0].t) / 3600;
    const X = [Math.max(-1, Math.min(5, h6)), Math.log1p(Math.max(0, v6)), Math.log1p(Math.max(0, age))];
    const u25score = u25 ? [1, 1, -1].reduce((a, g, j) => a + (g * (X[j] - u25.score_mu[j])) / u25.score_sd[j], 0) : null;
    let pl: H | null = null, plr: H | null = null;
    if (ich4?.usable && i4 < b4.length - 21) {
      const lo: number[] = [], hi: number[] = [];
      for (let k = Math.max(2, i4 - 60); k <= i4 - 2; k++) { if (b4[k].l <= Math.min(b4[k - 1].l, b4[k - 2].l, b4[k + 1].l, b4[k + 2].l)) lo.push(b4[k].l); if (b4[k].h >= Math.max(b4[k - 1].h, b4[k - 2].h, b4[k + 1].h, b4[k + 2].h)) hi.push(b4[k].h); }
      pl = plan(b4[i4].c, ich4, lo.filter((x) => x < b4[i4].c), hi.filter((x) => x > b4[i4].c)) as H | null;
      if (pl && !pl.stand_aside) plr = planTrade(b4, i4, pl);
    }
    rows.push({
      mint: m.mint, symbol: m.symbol, t: m.t, mcap: Math.round(mcap), sources: m.sources, blind: r2(blind), plan_style: pl?.stand_aside ? "stand aside" : pl?.style ?? "no 4h", plan_r: plr?.r ?? null, plan_filled: plr?.filled ?? null,
      // conditions
      c: {
        "karma": m.verdict ?? "unscanned",
        "staircase": health?.manufactured || STAIRCASE_FAMILY.has(String(m.symbol ?? "").toUpperCase()) ? "yes" : "no",
        "ichi4h": !ich4?.usable ? "n/a" : ich4.score >= 3 ? "bullish" : ich4.score <= -3 ? "bearish" : "mixed",
        "cloud4h": !ich4?.usable ? "n/a" : ich4.position,
        "ichi1h": !ich1.usable ? "n/a" : ich1.score >= 3 ? "bullish" : ich1.score <= -3 ? "bearish" : "mixed",
        "tk4h": !ich4?.usable || !ich4.tk_cross ? "none" : ich4.tk_cross.bars_ago <= 6 ? `fresh ${ich4.tk_cross.dir}` : `old ${ich4.tk_cross.dir}`,
        "upside25": u25score == null ? "n/a" : u25score > 0.8 ? "high" : u25score > -0.3 ? "mid" : "low",
        "h6": h6 > 0.1 ? "up >10%" : h6 < -0.1 ? "down >10%" : "flat",
        "mcap": mcap >= 50e6 ? "50M+" : mcap >= 10e6 ? "10-50M" : "2-10M",
        "top20": m.top20_net_sol == null ? "n/a" : m.top20_net_sol > 5 ? "buying" : m.top20_net_sol < -5 ? "selling" : "flat",
        "insiders": m.insider_pct == null ? "n/a" : m.insider_pct >= 10 ? "10%+" : "<10%",
        "jev_week": m.jev_week_up25 == null ? "n/a" : m.jev_week_up25 >= 0.5 ? "up25 >=50%" : "up25 <50%",
      },
    });
  }
  rows.sort((a, b) => a.t - b.t);
  const cut = rows[Math.floor(rows.length * 0.6)]?.t ?? 0;
  const early = rows.filter((r) => r.t < cut), late = rows.filter((r) => r.t >= cut);
  const mean = (L: H[], k = "blind") => { const v = L.map((r) => r[k]).filter((x) => typeof x === "number"); return v.length ? v.reduce((a: number, x: number) => a + x, 0) / v.length : NaN; };
  const baseE = mean(early), baseL = mean(late);
  console.log(`\n${rows.length} coin-days at $${minMcap / 1e6}M+ with candles and a 24h outcome (${new Set(rows.map((r) => r.mint)).size} coins) · earlier ${early.length} / later ${late.length} (split ${new Date(cut * 1000).toISOString().slice(0, 10)})`);
  console.log(`baseline, enter on +25% / -20% 24h at every moment: earlier ${r2(baseE)}R · later ${r2(baseL)}R · hit +25% first ${Math.round((rows.filter((r) => r.blind > 0.5).length / rows.length) * 100)}%`);
  // single conditions
  const keys = Object.keys(rows[0]?.c ?? {});
  console.log("\none condition at a time (mean R per trade, earlier | later, n):");
  for (const k of keys) {
    const vals = [...new Set(rows.map((r) => r.c[k]))].filter((v) => v !== "n/a");
    const parts = vals.map((v) => { const e = early.filter((r) => r.c[k] === v), l = late.filter((r) => r.c[k] === v); return `${v} ${r2(mean(e))}|${r2(mean(l))} (${e.length}/${l.length})`; });
    console.log(`  ${k.padEnd(10)} ${parts.join(" · ")}`);
  }
  // combinations of 1-3 conditions
  const conds = keys.flatMap((k) => [...new Set(rows.map((r) => r.c[k]))].filter((v) => v !== "n/a").map((v) => ({ k, v })));
  const combos: { k: string; v: string }[][] = [];
  for (let a = 0; a < conds.length; a++) {
    combos.push([conds[a]]);
    for (let b = a + 1; b < conds.length; b++) {
      if (conds[b].k === conds[a].k) continue;
      combos.push([conds[a], conds[b]]);
      for (let c = b + 1; c < conds.length; c++) if (conds[c].k !== conds[a].k && conds[c].k !== conds[b].k) combos.push([conds[a], conds[b], conds[c]]);
    }
  }
  const hit = (r: H, cb: { k: string; v: string }[]) => cb.every(({ k, v }) => r.c[k] === v);
  const out: H[] = [];
  for (const cb of combos) {
    const e = early.filter((r) => hit(r, cb)), l = late.filter((r) => hit(r, cb));
    if (e.length < 25 || l.length < 25) continue;
    if (new Set(e.map((r) => r.mint)).size < 10 || new Set(l.map((r) => r.mint)).size < 10) continue;
    const me = mean(e), ml = mean(l);
    out.push({ when: cb.map(({ k, v }) => `${k}=${v}`).join(" & "), n_e: e.length, n_l: l.length, coins: new Set([...e, ...l].map((r) => r.mint)).size, r_e: r2(me), r_l: r2(ml), lift_e: r2(me - baseE), lift_l: r2(ml - baseL), hit_l: Math.round((l.filter((r) => r.blind > 0.5).length / l.length) * 100), plan_l: r2(mean(l, "plan_r")), survives: me - baseE >= 0.15 && ml - baseL >= 0.15 && ml > 0 });
  }
  out.sort((a, b) => Number(b.survives) - Number(a.survives) || b.r_l - a.r_l);
  const tried = out.length;
  console.log(`\n${combos.length} combinations of 1-3 conditions, ${tried} with 25+ trades and 10+ coins in both halves; SURVIVORS (beat the average by 0.15R+ in both halves AND positive later):`);
  const sv = out.filter((o) => o.survives);
  if (!sv.length) console.log("  none");
  for (const o of sv.slice(0, 25)) console.log(`  ${o.when}\n      earlier ${o.r_e}R (${o.n_e}) · later ${o.r_l}R (${o.n_l}), +25% first ${o.hit_l}% · ${o.coins} coins · 4h plan later ${Number.isNaN(o.plan_l) ? "-" : o.plan_l + "R"}`);
  console.log("\nbest of the rest by the later half (not survivors):");
  for (const o of out.filter((o) => !o.survives).slice(0, 10)) console.log(`  ${o.when} · earlier ${o.r_e}R (${o.n_e}) · later ${o.r_l}R (${o.n_l}) · ${o.coins} coins`);
  writeFileSync(path.join(DIR(), "combo-backtest.json"), JSON.stringify({ at: new Date().toISOString(), min_mcap: minMcap, split: cut, base: { early: baseE, late: baseL }, rows, combos: out }, null, 1));
  console.log(`\nsaved data/quant/combo-backtest.json · ${tried} combinations scored: expect ~${Math.round(tried * 0.05)} to look good by chance at a loose bar, so survivors are hypotheses for the live ledger`);
}
