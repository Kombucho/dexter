import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { kline } from "../feeds/gmgn";
import { noEdge, planExits, simulate, type Candle } from "../exits";
import type { Zone } from "./zones";

/**
 * Exits on real paths. For every zone, enter at the zone's last close (the moment Dexter could act), place
 * the planned bracket, and walk the next HORIZON_H of 15m candles.
 *
 *   pre-pump zones  → P&L when Dexter is RIGHT (the zone really was accumulation)
 *   control zones   → P&L when Dexter is WRONG (a quiet stretch that went nowhere)
 *
 * Those two numbers give the break-even precision the zone model must reach:
 *   EV = prec × PnL_right + (1 − prec) × PnL_wrong − cost   →   prec* = (cost − PnL_wrong) / (PnL_right − PnL_wrong)
 * Classifying the zone uses hindsight here BY DESIGN: this measures P&L conditional on the label.
 */
const HORIZON_H = 72;
const COST = 0.03;
const LAB = path.join(process.cwd(), "data", "lab");

async function after(mint: string, from: number): Promise<Candle[]> {
  const out: Candle[] = [];
  for (let a = from; a < from + HORIZON_H * 3600; a += 96 * 900) {
    const page = await kline(mint, "15m", a, Math.min(from + HORIZON_H * 3600, a + 96 * 900)).catch(() => []);
    for (const c of page) out.push({ t: c.time > 1e12 ? Math.floor(c.time / 1000) : c.time, h: Number(c.high), l: Number(c.low), c: Number(c.close) });
  }
  const seen = new Set<number>();
  return out.filter((c) => c.c > 0 && !seen.has(c.t) && (seen.add(c.t), true)).sort((a, b) => a.t - b.t);
}

async function zoneBox(z: Zone) {
  const cs = await kline(z.mint, "15m", z.zone_from, z.zone_to);
  const hs = cs.map((c) => Number(c.high)).filter((x) => x > 0);
  const ls = cs.map((c) => Number(c.low)).filter((x) => x > 0);
  const last = Number(cs.at(-1)?.close ?? 0);
  return { high: Math.max(...hs), low: Math.min(...ls), close: last };
}

async function main() {
  const zones = readFileSync(path.join(LAB, "zone_features.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Zone & { key: string });
  const rows: { kind: string; pnl: number; outcome: string; why: string; b: number; pTp1: number }[] = [];
  for (const z of zones) {
    const box = await zoneBox(z).catch(() => null);
    if (!box || !(box.close > 0)) continue;
    const plan = planExits({ entry: box.close, zoneHigh: box.high, zoneLow: box.low, zoneClose: box.close });
    const path_ = await after(z.mint, z.zone_to);
    if (path_.length < 8) continue;
    const r = simulate(plan, path_);
    const ne = noEdge(plan, COST);
    rows.push({ kind: z.kind, pnl: r.pnl, outcome: r.outcome, why: plan.why.sl, b: ne.b, pTp1: ne.pTp1 });
  }
  const out: string[] = [];
  const say = (s = "") => (out.push(s), console.log(s));
  say(`# Exits on real paths (${HORIZON_H}h after each zone, 15m candles, cost ${COST * 100}% round trip)`);
  say(`plan: TP1 ≥ +25% (half), TP2 ≥ +55% (rest, stop → entry after TP1), SL under channel floor or −35%`);
  const stat = (kind: string) => {
    const g = rows.filter((r) => r.kind === kind);
    if (!g.length) return null;
    const mean = g.reduce((s, r) => s + r.pnl, 0) / g.length;
    const cnt = (o: string) => g.filter((r) => r.outcome === o).length;
    say(`\n${kind}: n=${g.length} · mean P&L ${(mean * 100).toFixed(1)}% before costs`);
    say(`  outcomes: tp2 ${cnt("tp2")} · tp1→stop@entry ${cnt("tp1_then_stop")} · tp1 still open ${cnt("tp1_open")} · stop ${cnt("stop")} · open ${cnt("open")}`);
    say(`  reached TP1 before stop: ${(((cnt("tp2") + cnt("tp1_then_stop") + cnt("tp1_open")) / g.length) * 100).toFixed(0)}% (no-edge expectation ${((g.reduce((s, r) => s + r.pTp1, 0) / g.length) * 100).toFixed(0)}%)`);
    say(`  median stop depth ${(g.map((r) => r.b).sort((a, b) => a - b)[Math.floor(g.length / 2)] * 100).toFixed(0)}% · stops under the channel floor ${g.filter((r) => r.why.startsWith("under")).length}/${g.length}`);
    return mean;
  };
  const right = stat("pre_pump");
  const wrong = stat("control");
  if (right !== null && wrong !== null && right > wrong) {
    const prec = (COST - wrong) / (right - wrong);
    say(`\nbreak-even precision: ${(Math.max(0, prec) * 100).toFixed(0)}% of flagged zones must be real pre-pump zones for this bracket to make money after costs.`);
  }
  writeFileSync(path.join(LAB, "exits_report.md"), out.join("\n") + "\n");
}

if (process.argv[1]?.endsWith("exits.ts")) main();
