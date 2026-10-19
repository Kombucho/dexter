/**
 * Are the cards' probabilities honest? (Pedro, 19 Oct, after Cloudflare's Clairic post: every answer there carries an
 * interval and its coverage is MEASURED, "17 of 21 inside the 80% interval". Step one here: score the single numbers
 * the thesis cards already print, before turning them into intervals.)
 *
 * Every thesis card (rank-* / rank-more-*) whose horizon has passed, graded on GeckoTerminal 1h candles (ground truth;
 * GMGN candles carry phantom pumps) from the card's price:
 *   up_first        Jev's P(+25% before -20% in 24h)
 *   upside25_model  the fitted model's P of the same event
 *   holds_support   P(support holds), read over 24h (the card names no horizon): broken = an hourly close 5%+ under it
 * Per forecast: reliability bins (said vs happened), Brier score against the base rate, AUC (does it rank at all).
 * Coin-weighted: a coin carded in two sweeps counts once.
 *
 *   npm run quant -- calib     → data/quant/calib.json (settled grades kept; reruns only fetch the new ones)
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { get as gecko } from "../feeds/gecko";
import { dexPair } from "./read";

type H = Record<string, any>;
const DIR = () => path.join(process.cwd(), "data", "quant");
const FILE = () => path.join(DIR(), "calib.json");
const HORIZON_H = 24, UP = 0.25, DOWN = 0.2;

async function candles(mint: string, from: number, to: number) {
  const pair = await dexPair(mint).catch(() => null);
  const pool = (pair as H | null)?.pairAddress;
  if (!pool) return null;
  const j = await gecko<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(`/pools/${pool}/ohlcv/hour?aggregate=1&limit=${HORIZON_H + 3}&before_timestamp=${Math.floor(to + 3600)}&token=${mint}`);
  return (j?.data?.attributes?.ohlcv_list ?? []).map(([t, , h, l, c]) => ({ t, h, l, c })).filter((c) => c.t >= from && c.t <= to) // only hours that start after the card: the card's own hour holds minutes from before it.sort((a, b) => a.t - b.t);
}

const auc = (pos: number[], neg: number[]) => { let s = 0, n = 0; for (const x of pos) for (const y of neg) { s += x > y ? 1 : x === y ? 0.5 : 0; n++; } return n ? +(s / n).toFixed(2) : null; };

function report(G: H[], key: string, outcome: string, label: string) {
  const L = G.filter((g) => g[key] != null && g[outcome] != null);
  if (!L.length) return console.log(`\n${label}: nothing settled yet`);
  const per = new Map<string, number>(); for (const g of L) per.set(g.mint, (per.get(g.mint) ?? 0) + 1);
  const w = (g: H) => 1 / per.get(g.mint)!, W = L.reduce((a, g) => a + w(g), 0);
  const rate = L.reduce((a, g) => a + w(g) * Number(g[outcome]), 0) / W;
  const said = L.reduce((a, g) => a + w(g) * g[key], 0) / W;
  const brier = L.reduce((a, g) => a + w(g) * (g[key] - Number(g[outcome])) ** 2, 0) / W;
  const brierBase = L.reduce((a, g) => a + w(g) * (rate - Number(g[outcome])) ** 2, 0) / W;
  console.log(`\n${label}: ${L.length} cards, ${per.size} coins · said ${Math.round(said * 100)}% on average, happened ${Math.round(rate * 100)}% · Brier ${brier.toFixed(3)} vs ${brierBase.toFixed(3)} for always saying the base rate (lower is better) · AUC ${auc(L.filter((g) => g[outcome]).map((g) => g[key]), L.filter((g) => !g[outcome]).map((g) => g[key]))}`);
  const cuts = key === "holds_support" ? [0, 0.4, 0.5, 0.6, 1.01] : [0, 0.2, 0.3, 0.4, 1.01];
  for (let i = 0; i < cuts.length - 1; i++) {
    const B = L.filter((g) => g[key] >= cuts[i] && g[key] < cuts[i + 1]);
    if (!B.length) continue;
    const bw = B.reduce((a, g) => a + w(g), 0);
    console.log(`  said ${Math.round(cuts[i] * 100)}-${Math.min(100, Math.round(cuts[i + 1] * 100))}%: ${String(B.length).padStart(3)} cards · said ${Math.round((B.reduce((a, g) => a + w(g) * g[key], 0) / bw) * 100)}% · happened ${Math.round((B.reduce((a, g) => a + w(g) * Number(g[outcome]), 0) / bw) * 100)}%`);
  }
}

export async function calib() {
  const done: Record<string, H> = (() => { try { return JSON.parse(readFileSync(FILE(), "utf8")); } catch { return {}; } })();
  const now = Date.now() / 1000;
  let fetched = 0, waiting = 0;
  for (const f of readdirSync(DIR()).filter((x) => /^rank-(more-)?\d{4}-\d\d-\d\dT\d{4}\.json$/.test(x)).sort()) {
    const R = JSON.parse(readFileSync(path.join(DIR(), f), "utf8")) as H;
    for (const r of R.rows ?? []) {
      const T = r.thesis, F = r.facts ?? {};
      if (!T?.scenarios || !F.mint) continue;
      const t0 = Number(R.at), key = `${f}:${F.mint}`;
      if (done[key]?.status === "ok" || Number(done[key]?.tries ?? 0) >= 3) continue;
      if (now < t0 + HORIZON_H * 3600 + 600) { waiting++; continue; }
      const p0 = Number(F.price_now?.price_usd) || null;
      const cs = p0 ? await candles(F.mint, t0, t0 + HORIZON_H * 3600) : null;
      fetched++;
      if (!p0 || !cs?.length) { done[key] = { status: "no_data", tries: Number(done[key]?.tries ?? 0) + 1 }; continue; }
      if (cs[0].c / p0 > 3 || cs[0].c / p0 < 1 / 3) { done[key] = { status: "price_mismatch", tries: Number(done[key]?.tries ?? 0) + 1 }; continue; }
      const up = cs.findIndex((c) => c.h >= (1 + UP) * p0), dn = cs.findIndex((c) => c.l <= (1 - DOWN) * p0);
      const support = Number(T.pillars?.chart?.support) || null;
      done[key] = {
        status: "ok", file: f, at: t0, mint: F.mint, symbol: F.symbol, mcap: F.price_now?.mcap_usd ?? F.mcap_usd,
        up_first: T.scenarios.up_first ?? null, upside25_model: T.pillars?.upside25_model ?? null, holds_support: support ? T.pillars?.chart?.holds_support ?? null : null,
        // same candle for both: the hour's order is unknown, so count it as down first (the cautious read)
        hit_up_first: up >= 0 && (dn < 0 || up < dn),
        // a wick through support isn't a break: broken = an hourly CLOSE more than 5% under it
        held_support: support ? Math.min(...cs.map((c) => c.c)) >= support * 0.95 : null,
        max_ret: +(Math.max(...cs.map((c) => c.h)) / p0 - 1).toFixed(3), min_ret: +(Math.min(...cs.map((c) => c.l)) / p0 - 1).toFixed(3), ret_24h: +(cs[cs.length - 1].c / p0 - 1).toFixed(3),
      };
    }
  }
  writeFileSync(FILE(), JSON.stringify(done, null, 1));
  const G = Object.values(done).filter((g) => g.status === "ok");
  const bad = Object.values(done).filter((g) => g.status !== "ok").length;
  console.log(`calib: ${G.length} cards graded (${fetched} fetched now, ${bad} without usable candles, ${waiting} not ${HORIZON_H}h old yet) · GeckoTerminal 1h candles from the card's price`);
  report(G, "up_first", "hit_up_first", `Jev P(+${UP * 100}% before -${DOWN * 100}% in ${HORIZON_H}h)`);
  report(G, "upside25_model", "hit_up_first", `model P(+${UP * 100}% before -${DOWN * 100}% in ${HORIZON_H}h)`);
  report(G, "holds_support", "held_support", `P(support holds), over ${HORIZON_H}h`);
  if (G.length) {
    const q = (k: string, p: number) => { const s = G.map((g) => g[k]).sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
    console.log(`\n24h moves of every graded card (what an 80% interval would have to cover): return p10 ${Math.round(q("ret_24h", 0.1) * 100)}% · median ${Math.round(q("ret_24h", 0.5) * 100)}% · p90 ${Math.round(q("ret_24h", 0.9) * 100)}% · worst low p10 ${Math.round(q("min_ret", 0.1) * 100)}% · best high p90 ${Math.round(q("max_ret", 0.9) * 100)}%`);
  }
}
