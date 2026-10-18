import { jevAsk } from "../lp/dossier";
import { chartHealth, plan } from "./ichimoku";
import { FLOOR } from "./floor";
import { upside25P } from "./read";

/**
 * The quant thesis (Pedro, 17 Oct: "Dexter is a quant so the price action should be built on thesis: the meta is strong?
 * The tech works? Is there enough positive sentiment? What does the chart say? Does the market support a good chart
 * analysis (bitcoin up or stable)? Are there chart patterns recognized and with what probabilities? It's not a buy/not
 * buy decision, it's a quant analysis.")
 *
 * Five pillars, one Jev round each, every round seeing the rounds before it; then the thesis:
 *   1 market     does the tape support a chart read at all: BTC up or stable, majors, SOL, the sweep's breadth
 *   2 chart      Karma's chart read: the pattern in play and its odds, trend, the levels and their touch odds, the
 *                week's ±25% odds, How it aged (1h → 30d)
 *   3 holders    Karma's scan: who holds it and how they trade, phase, who controls supply, how real accumulation is
 *   4 narrative  meta, tech, sentiment: from Grok's X read (prompts/grok-*.md → grok-in). Without it: pending.
 *   5 thesis     bull / base / bear over the next 24h-7d as a probability split, P(+25% before -20% in 24h) for the
 *                ledger, how strong the thesis is, its weakest pillar and the data quality
 * Pass 1 runs in the sweep (pillar 4 pending); pass 2 reruns 4-5 once Grok's reply is in (`grok-in`).
 * Every probability is saved and graded later (outcomes.json touch grid).
 */
export const TARGET = { up: 0.25, down: 0.2, hours: 24 };
export const BREAK_EVEN = +(TARGET.down / (TARGET.up + TARGET.down)).toFixed(2); // 0.44
export const NEED = +(BREAK_EVEN + 0.04).toFixed(2); // 0.48 after a round trip's fees and slippage
/** The scenarios on a fixed band, so they grade: bull = +20% before -20% within 72h, bear = the reverse, base = neither.
 *  Prior measured 17 Oct on 133 $5M+ reads with 72h in: up only 17%, down only 37%, both 26%, neither 20% → split "both"
 *  evenly: bull ~30%, base ~20%, bear ~50%. Jev moves off it only for stated reasons. */
export const SCEN = { band: 0.2, hours: 72, prior: { bull: 0.3, base: 0.2, bear: 0.5 }, measured_on: "133 $5M+ reads, 17 Oct" };

/**
 * Each coin's own prior, from its volatility (17 Oct: TRUMP's chart physics gave 1% for a ±25% week while the pooled
 * prior gave it 58% bear on ±20% in 72h: a $500M coin is not a $10M one). Price as a driftless random walk on the coin's
 * daily log-volatility σ (Karma's chart read, week.sigma_daily): base = P(it never leaves ±b in T) =
 * (4/π) Σ_{k odd} (−1)^((k−1)/2)/k · exp(−k²π²σ²T / (8b²)); the rest splits as it did at $5M+ when coins left the band:
 * up 30 : down 50 → bull 37.5%, bear 62.5%. No σ → the pooled prior.
 * Check: σ 0.44/day (Normie) → base ~3%; σ 0.03/day (a large cap) → base ~99%; pooled $5M+ measured base 20%.
 */
export function priorFor(sigmaDaily: number | null | undefined) {
  if (!(typeof sigmaDaily === "number" && sigmaDaily > 0)) return { ...SCEN.prior, from: "pooled $5M+" };
  const b = Math.log(1 + SCEN.band) / 2 - Math.log(1 - SCEN.band) / 2; // ~0.203 in log space, the band's half-width
  const v = sigmaDaily ** 2 * (SCEN.hours / 24);
  let stay = 0;
  for (let k = 1; k < 200; k += 2) stay += ((k % 4 === 1 ? 1 : -1) / k) * Math.exp((-k * k * Math.PI ** 2 * v) / (8 * b * b));
  stay = Math.min(1, Math.max(0, (4 / Math.PI) * stay));
  const out = 1 - stay;
  return { bull: +(out * 0.375).toFixed(2), base: +stay.toFixed(2), bear: +(out * 0.625).toFixed(2), from: `own volatility σ ${sigmaDaily.toFixed(3)}/day` };
}

type H = Record<string, any>;
const ask = (title: string, state: H, q: H) => jevAsk(title, state, q).catch(() => null) as Promise<{ answers?: H; usage?: { cost?: number } } | null>;
const STRENGTH = ["None", "Weak", "Moderate", "Strong", "Very strong"];

/** Pedro, 17 Oct: "give me the mcap instead of the price". A price level as the market cap it means (price × supply,
 *  supply = market cap now / price now), and every bare price inside a label rewritten the same way. */
export function mcapOf(price: unknown, facts: H) {
  const pn = facts.price_now, p0 = Number(pn?.price_usd || facts.price_usd), m0 = Number(pn?.mcap_usd || facts.mcap_usd);
  return typeof price === "number" && p0 > 0 && m0 > 0 ? price * (m0 / p0) : null;
}
export const fmtMcap = (v: number | null | undefined) => (v == null || !isFinite(v) ? "?" : v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(v >= 1e8 ? 0 : 1)}M` : `$${Math.round(v / 1e3)}k`);
export const labelMcap = (label: string, facts: H) => label.replace(/\b\d*\.\d+(?:e-?\d+)?\b/g, (n) => { const m = mcapOf(Number(n), facts); return m ? fmtMcap(m) : n; });
/** The chart read with a market cap beside every level, so Jev and the card speak in market cap. */
export function chartInMcap(chart: H | null, facts: H) {
  if (!chart) return null;
  const lv = (L: H[] | undefined) => (L ?? []).map((l) => ({ ...l, mcap: Math.round(mcapOf(l.price, facts) ?? 0) || null }));
  return { ...chart, headline: chart.headline ? labelMcap(chart.headline, facts) : null, support: lv(chart.support), resistance: lv(chart.resistance), patterns: (chart.patterns ?? []).map((p: H) => ({ ...p, label: labelMcap(p.label ?? "", facts) })) };
}

export type Thesis = { rounds: H[]; pillars: H; plan?: H | null; scenarios: H | null; cost: number; pass: 1 | 2 };

export async function thesisLoop(facts: H, market: H, prior?: Thesis): Promise<Thesis> {
  // the measured upside model (read.ts upside25: z 6h change + z 6h volume - z age, AUC 0.72 out of sample, 18 Oct):
  // the anchor for the 24h +25% / -20% question, null when the model is not trusted or the inputs are missing
  const pc = facts.price_now?.change_pct ?? facts.price_change ?? {}, vol = facts.price_now?.volume ?? facts.volume_usd ?? {};
  const up25 = upside25P({ "screen.price_change.h6": Number(pc?.h6), "screen.volume_usd.h6": Number(vol?.h6), "screen.age_hours": Number(facts.age_hours) } as Record<string, number>, Number(facts.age_hours) || 0, 0);
  facts = { ...facts, upside25_model: Number.isFinite(up25 as number) ? up25 : null };
  facts = { ...facts, chart_health: chartHealth(facts.karma_chart?.candles1h_tail ?? null, Number(facts.price_now?.mcap_usd || facts.mcap_usd) || 0) };
  facts = { ...facts, karma_chart: chartInMcap(facts.karma_chart ?? null, facts) };
  const rounds: H[] = prior ? prior.rounds.filter((r) => r.round <= 3) : [];
  let cost = 0;
  const frame = `Dexter is a quant: build a thesis for ${facts.symbol} (${facts.chain && facts.chain !== "solana" ? `${facts.chain} chain, EVM` : "Solana"}, ~$${Math.round((facts.price_now?.mcap_usd || facts.mcap_usd || 0) / 1e6)}M) from evidence, pillar by pillar, with probabilities; not a buy or skip call. Anchor every probability on base_rates (what ${FLOOR}+ coins Dexter read actually did over the next 24h) and move off them only for reasons in the evidence. facts.price_now is the price now against the read.`;
  const run = async (n: number, name: string, question: string, q: H, extra: H = {}) => {
    const state = { question: `${frame}\n\nPillar ${n} of 5, ${name}. ${question}`, base_rates: market.base_rates, market: market.state, facts, earlier_pillars: rounds.map((r) => ({ round: r.round, name: r.name, answers: r.answers })), ...extra };
    // an empty answer is asked again (17 Oct: WIF's whole thesis came back empty): 5s, then 20s
    let j = await ask(`Dexter thesis r${n} ${name}`, state, q);
    for (const wait of [5_000, 20_000]) { if (j?.answers && Object.keys(j.answers).length) break; await new Promise((r) => setTimeout(r, wait)); j = await ask(`Dexter thesis r${n} ${name}`, state, q); }
    cost += j?.usage?.cost ?? 0;
    rounds.push({ round: n, name, answers: j?.answers ?? null });
    return (j?.answers ?? {}) as H;
  };

  if (!prior) {
    await run(1, "market", "Does the market support a chart read right now? Chart patterns on memecoins only play out when BTC is up or stable; a falling BTC breaks them. Use market.tide (BTC, SOL, ETH: trend, 24h, 7d, funding, open interest), SOL, and the sweep's breadth (share of coins up over 6h).", {
      btc: { type: "choice", instructions: "BTC over the next 24h.", criteria: { up: "trending up", stable: "flat within a few percent", down: "falling" } },
      supports_ta: { type: "choice", instructions: "Does this market support a chart-based thesis on memecoins?", criteria: { supports: "BTC up or stable, breadth healthy: patterns can play out", neutral: "mixed: patterns play out at reduced odds", against: "BTC falling or breadth collapsing: patterns break" } },
    });
    const pats: H[] = facts.karma_chart?.patterns ?? [];
    const crit: Record<string, string> = Object.fromEntries(pats.slice(0, 4).map((p, i) => [`p${i + 1}`, `${p.label} (${p.bias}${p.tf ? `, ${p.tf}` : ""}${p.weekly ? `, weekly ${p.weekly}` : ""}${p.confirmed ? ", confirmed" : ""})`]));
    crit.none = "no pattern is really in play: price is noise around the levels";
    await run(2, "chart", `What does the chart say? chart_levels is Karma's chart read: patterns (p_resolves is a random-walk upper bound: real patterns hit their target less often), support and resistance with their touch odds in 24h and 7d (each level also as the market cap it means: Pedro thinks in market cap), the week's ±25% odds; chart_levels.ichimoku is the crypto-tuned Ichimoku (Tenkan 20, Kijun 60, Senkou B 120, shift 30) on 4h (the thesis frame; 1h stands in when 4h history is short) and 1h (timing): price against the cloud, the tenkan/kijun cross and how fresh, chikou against price 30 bars ago, the cloud ahead (colour, thickness), a -5..+5 signal score; aged is the coin's life from 1h to 30d after launch (market cap, high, volume, holder book). Weigh the pattern odds by pillar 1.${facts.karma_chart ? "" : " chart_levels is MISSING (the chart read failed): judge trend only from facts.price_change and say so through low-confidence answers; do not invent levels or patterns."}`, {
      pattern: { type: "choice", instructions: "The pattern in play now.", criteria: crit },
      pattern_resolves: { type: "noul", instructions: "Will the pattern in play reach its target before its invalidation within 7 days (if none, will price leave its current range upward within 7 days)?" },
      trend: { type: "choice", instructions: "The trend on the coin's own chart.", criteria: { uptrend: "higher highs and higher lows", range: "between clear support and resistance", downtrend: "lower highs and lower lows" } },
      holds_support: { type: "noul", instructions: "If price reaches the nearest support below within 24h, does it hold (close back above it)?" },
      ichimoku: { type: "choice", instructions: "What does the 4h Ichimoku say (if facts.chart_health.manufactured, the trend is a staircase on thin volume: no trend signal counts), read with the 1h for timing?", criteria: { bullish: "above the cloud, tenkan over kijun, chikou free, cloud ahead green", turning_up: "testing or reclaiming the cloud / kijun from below with a fresh bull cross", mixed: "inside the cloud or signals split", turning_down: "losing the kijun or cloud from above with a fresh bear cross", bearish: "below the cloud, tenkan under kijun, chikou below, cloud ahead red" } },
    }, { chart_levels: facts.karma_chart ?? null, aged: facts.karma_aged ?? null });
    await run(3, "holders", "Who holds it and how do they trade? Karma's scan (verdict, readout, connected wallets, insiders, the top 20's trades over the last day, identical-amount buys, holders against Karma's wallet memory). Coordinated or danger means the supply is in few hands that can move the chart: weigh it hard.", {
      phase: { type: "choice", instructions: "The coin's phase now.", criteria: { accumulating: "holding a level while independent wallets build positions", distributing: "holders and insiders selling into bids", ranging: "chopping a range, no side winning", trending_up: "higher lows, buyers in control", exhausted_pump: "a fast run fading on falling volume", bleeding: "lower highs, sellers in control", dead_cat: "a bounce inside a larger fall" } },
      control: { type: "choice", instructions: "Who controls the supply.", criteria: { holders_adding: "top holders and new wallets net buying", mixed: "no clear side", insiders_exiting: "insiders, the dev, bundlers or a funded cluster selling", bot_churn: "volume is bots and bump trades" } },
      accumulation: { type: "score", instructions: "How real is the accumulation (independent wallets building vs a manufactured book or distribution)?", criteria: ["Fake", "Weak", "Mixed", "Real", "Strong"] },
    });
  }

  const g = facts.grok ? xRead(facts.grok) : null;
  if (g) await run(4, "narrative", "Meta, tech and sentiment, from grok (Grok's read of X over the last 24h: mention trend, who posts it and whether paid, bot share, the narrative and whether it is rotating in, catalysts, FUD, its sentiment score; when it carries an organic_score, that score is already net of farm and bot posts: read it with its meaning) and grok_mood (the market-wide rotation). Judge only from that evidence; bots and paid rounds are not sentiment, but organic authors and real conversation are.", {
    meta: { type: "score", instructions: "How strong is the coin's meta: is its narrative one the market is rotating into?", criteria: ["Dead", "Stale", "Neutral", "Live", "Hot"] },
    tech: { type: "score", instructions: "Does the tech or product behind it work (a live product with real use, vs claims or none)? A pure meme with no product is None, not a failure.", criteria: ["Broken", "None", "Claimed", "Working", "Proven"] },
    sentiment: { type: "score", instructions: "How much real, organic positive sentiment is there (not bots, not paid rounds)?", criteria: ["Hostile", "Negative", "Thin", "Positive", "Strong"] },
  }, { grok: g, grok_mood: facts.grok_mood ?? null });

  const sup = facts.karma_chart?.support?.[0]?.price, res = facts.karma_chart?.resistance?.[0]?.price;
  const supM = fmtMcap(mcapOf(sup, facts)), resM = fmtMcap(mcapOf(res, facts));
  const sp = priorFor(facts.karma_chart?.week?.sigma_daily);
  // the trade plan in levels (ichimoku.ts plan): entry, stop, two targets, from the 4h Ichimoku and Karma's levels
  const px = Number(facts.karma_chart?.price ?? facts.price_now?.price_usd ?? facts.price_usd) || 0;
  // the 4h frame when it has the history, else the 1h (a young coin or a short fetch), and the card says which
  const i4 = facts.karma_chart?.ichimoku?.h4?.usable ? facts.karma_chart.ichimoku.h4 : facts.karma_chart?.ichimoku?.h1?.usable ? facts.karma_chart.ichimoku.h1 : facts.karma_chart?.ichimoku?.h4;
  const health = facts.chart_health as ReturnType<typeof chartHealth>;
  const pl0 = i4 ? plan(px, i4, (facts.karma_chart?.support ?? []).map((l: H) => l.price), (facts.karma_chart?.resistance ?? []).map((l: H) => l.price)) : null;
  // a staircase chart gets no plan, whatever the trend signals say (ATFS, 18 Oct)
  const pl = health?.manufactured ? { stand_aside: `MANUFACTURED CHART: ${health.why}`, alt: null } as const : pl0;
  const legM = (l: H | null | undefined) => l ? { style: l.style, entry: fmtMcap(mcapOf(l.entry, facts)), stop: fmtMcap(mcapOf(l.sl, facts)), tp1: fmtMcap(mcapOf(l.tp1, facts)), tp2: fmtMcap(mcapOf(l.tp2, facts)), first_hurdle: l.hurdle ? fmtMcap(mcapOf(l.hurdle, facts)) : null, entry_vs_now_pct: l.entry_vs_now_pct, stop_pct: l.sl_pct, tp1_pct: l.tp1_pct, tp2_pct: l.tp2_pct, rr1: l.rr1, rr2: l.rr2 } : null;
  const plM = pl && !pl.stand_aside ? { ...legM(pl)!, alt: legM(pl.alt) } : pl?.stand_aside ? { stand_aside: pl.stand_aside } : null;
  const mc0 = Number(facts.price_now?.mcap_usd || facts.mcap_usd) || 0, up = fmtMcap(mc0 * (1 + SCEN.band)), dn = fmtMcap(mc0 * (1 - SCEN.band));
  const gaps = [!facts.karma_chart ? "the chart read is missing" : null, !facts.karma_scan ? "Karma's holder scan is missing" : null, !g ? "the narrative pillar is pending (no X read yet)" : null].filter(Boolean);
  const t = await run(5, "thesis", `The thesis, on all pillars. Scenarios over the next ${SCEN.hours}h on a fixed band: bull = reaches +${SCEN.band * 100}% (${up} market cap) before -${SCEN.band * 100}%; bear = falls to -${SCEN.band * 100}% (${dn}) first; base = stays inside the band. scenario_prior is this coin's own starting split (${sp.from}: a random walk at its measured volatility for how often it stays in the band, and how $5M+ coins Dexter read actually left it, ${SCEN.measured_on}): start there and move only as far as the pillars give reasons; a split far from the prior needs strong, agreeing evidence. Nearest support ${supM}, resistance ${resM}.${gaps.length ? ` Missing: ${gaps.join("; ")}: missing evidence pulls the split back toward the prior, it does not push it to an extreme.` : ""} Then the 24h bracket for the ledger.`, {
    // two noul questions, not one choice: Jev's choice answers put ~all the mass on the pick (bull 0% on every coin,
    // 17 Oct, against a 30% prior); its noul answers are the calibrated ones (drop AUC 0.93)
    p_bull: { type: "noul", instructions: `Within the next ${SCEN.hours}h, will the market cap reach +${SCEN.band * 100}% (${up}) before it ever falls ${SCEN.band * 100}% (${dn})? (prior ${sp.bull})` },
    p_bear: { type: "noul", instructions: `Within the next ${SCEN.hours}h, will the market cap fall to -${SCEN.band * 100}% (${dn}) before it ever reaches +${SCEN.band * 100}% (${up})? (prior ${sp.bear})` },
    up_first: { type: "noul", instructions: `From the price now: will it reach +${TARGET.up * 100}% before it falls ${TARGET.down * 100}%, within ${TARGET.hours} hours?${facts.upside25_model != null ? ` Anchor on facts.upside25_model (${facts.upside25_model}): a fitted model of exactly this question from 6h change, 6h volume and age (AUC 0.72 out of sample; its base rate ~22% at the floor and up); move off it only for reasons in the pillars.` : ""}` },
    ...(plM && "entry" in plM ? {
      fills: { type: "noul", instructions: `The plan's entry is ${plM.entry} market cap (${plM.style}: ${plM.entry_vs_now_pct}% from now). Will price reach the entry within 72h?` },
      tp1_first: { type: "noul", instructions: `Once in at ${plM.entry}: will it reach TP1 ${plM.tp1} (${plM.tp1_pct}%) before the stop ${plM.stop} (${plM.stop_pct}%), within 7 days?` },
    } : {}),
    strength: { type: "score", instructions: "How strong is the thesis overall: pillars agreeing and well evidenced vs contradicting or thin?", criteria: STRENGTH },
    weakest_pillar: { type: "choice", instructions: "The weakest pillar of this thesis.", criteria: { market: "the market does not support it", chart: "the chart", holders: "holders and flow", narrative: "meta, tech, sentiment", data: "the data itself is thin" } },
    data_quality: { type: "score", instructions: "How trustworthy and complete is the evidence behind this thesis?", criteria: ["Unusable", "Poor", "Adequate", "Good", "Excellent"] },
  }, { chart_levels: facts.karma_chart ?? null, scenario_prior: sp, trade_plan: plM });

  const by = (n: number) => rounds.find((r) => r.round === n)?.answers ?? {};
  const [m, c, h, nv] = [by(1), by(2), by(3), by(4)];
  const pillars = {
    market: { btc: m.btc?.choice ?? null, supports_ta: m.supports_ta?.choice ?? null, tide: market.state?.tide?.risk ?? null },
    chart: { pattern: c.pattern?.choice === "none" ? "none" : (facts.karma_chart?.patterns ?? [])[Number(String(c.pattern?.choice ?? "").slice(1)) - 1]?.label ?? null, pattern_resolves: c.pattern_resolves?.noul ?? null, trend: c.trend?.choice ?? null, from_chart: !!facts.karma_chart, health: health ? { manufactured: health.manufactured, flags: health.flags, move: health.move } : null, ichimoku: c.ichimoku?.choice ?? null, ichi4h: i4?.usable ? { tf: i4.tf, position: i4.position, score: i4.score, tk_cross: i4.tk_cross, chikou: i4.chikou, cloud_ahead: i4.cloud_ahead?.colour ?? null, kijun_mcap: mcapOf(i4.kijun, facts), cloud_top_mcap: mcapOf(i4.cloud_top, facts), cloud_bottom_mcap: mcapOf(i4.cloud_bottom, facts), note: i4.note } : i4 ? { unusable: i4.why } : null, holds_support: c.holds_support?.noul ?? null, support: sup ?? null, resistance: res ?? null, support_mcap: mcapOf(sup, facts), resistance_mcap: mcapOf(res, facts), week: facts.karma_chart?.week ? { up25: facts.karma_chart.week.up25, down25: facts.karma_chart.week.down25 } : null },
    holders: { karma: facts.karma_scan?.verdict ?? null, phase: h.phase?.choice ?? null, control: h.control?.choice ?? null, accumulation: h.accumulation?.score ?? null },
    narrative: g ? { meta: nv.meta?.score ?? null, tech: nv.tech?.score ?? null, sentiment: nv.sentiment?.score ?? null, grok_verdict: (typeof g.verdict === "object" ? g.verdict?.answer : g.verdict) ?? (g.paid_or_organic ? `${g.paid_or_organic}${g.still_bullish != null ? `, still bullish ${g.still_bullish}` : ""}` : null) } : "pending: Grok",
  };
  // bull and bear are exclusive: if Jev's two answers sum over 1, scale them down; base is what is left
  const pb = t.p_bull?.noul, pr = t.p_bear?.noul;
  const sum = (pb ?? 0) + (pr ?? 0), k = sum > 1 ? 1 / sum : 1;
  const scenarios = typeof pb === "number" && typeof pr === "number" ? (() => { const bull = +(pb * k).toFixed(2), bear = +(pr * k).toFixed(2), base = +Math.max(0, 1 - bull - bear).toFixed(2); return { bull, base, bear, prior: sp, call: bull >= bear && bull >= base ? "bull" : bear >= base ? "bear" : "base" }; })() : null;
  const inM = (l: H | null | undefined) => l ? { ...l, hurdle_mcap: mcapOf(l.hurdle, facts), entry_mcap: mcapOf(l.entry, facts), sl_mcap: mcapOf(l.sl, facts), tp1_mcap: mcapOf(l.tp1, facts), tp2_mcap: mcapOf(l.tp2, facts) } : null;
  const tradePlan = pl?.stand_aside ? { stand_aside: pl.stand_aside, tf: i4?.tf ?? null } : pl ? { ...inM(pl), alt: inM(pl.alt), tf: i4?.tf ?? null, p_fill: t.fills?.noul ?? null, p_tp1_first: t.tp1_first?.noul ?? null } : null;
  (pillars as H).upside25_model = facts.upside25_model ?? null;
  return { rounds, pillars, plan: tradePlan, scenarios: scenarios ? { ...scenarios, up_first: t.up_first?.noul ?? null, strength: t.strength?.score ?? null, weakest: t.weakest_pillar?.choice ?? null, data_quality: t.data_quality?.score ?? null } : null, cost, pass: g ? 2 : 1 };
}

/** A Grok X read, compact. The organic-sweep files (Pedro's Grok workspace, 17 Oct) carry an organic_score built after a
 *  farm blocklist; Jev gets the score with its formula and the fields under it, not 4k of raw post lists. */
function xRead(g: H) {
  if (g.organic_score == null) return g;
  const tr = typeof g.mention_trend === "object" ? g.mention_trend : { label: g.mention_trend };
  return {
    organic_score: g.organic_score, organic_score_meaning: "0-100 after dropping posts and accounts on a 209-account farm blocklist: 35 for organic authors (12+ = full), 20 conversation depth (40+), 15 community signals, 15 filtered trend (rising 15, flat 8, falling 3), 15 filtered mention volume. 70+ with a rising trend and a live narrative = the X read supports a move.",
    prev_organic_score: g.prev_organic_score ?? null, verdict: g.verdict, verdict_reason: g.verdict_reason, trend: tr?.label ?? null, filtered_mentions_24h_est: g.filtered_mentions_24h_est ?? null, raw_mentions_24h: g.raw_mentions_24h ?? null,
    organic_authors: g.organic_authors ?? null, conversation_depth: g.conversation_depth ?? null, farm_share: g.farm_share ?? null, narrative: g.narrative ?? null, narrative_status: g.narrative_status ?? null,
    community_signals: g.community_signals ?? null, fud: g.fud ?? null, sentiment_score: g.sentiment_score ?? null, confidence: g.confidence ?? null,
    // the Robinhood file (17 Oct) has no verdict; it says whether the buzz is paid and whether the top organic accounts still hold
    paid_or_organic: g.paid_or_organic ?? null, paid_or_organic_reason: g.paid_or_organic_reason ?? null, still_bullish: g.still_bullish ?? null, still_bullish_reason: g.still_bullish_reason ?? null,
  };
}

export const strengthLabel = (s: unknown) => (typeof s === "number" ? STRENGTH[Math.round(s)] : "?");
