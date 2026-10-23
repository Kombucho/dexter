import { graduatedPhrase, launchPattern } from "./rules";
import { entryCohort } from "../sources/holder-entry";
import { SCORING } from "../scoring.config";
import { projectBagText, teamBag as teamBagOf } from "../sources/project-wallets";
import { sameDevBag, siblingCabal } from "../sources/sibling-overlap";
import { isFarmFanout, type CoinHolder, type CoinScan, type EvmMarket } from "./coin";

/**
 * The coin page's one-glance verdict, as a pure function of the scan. The page renders it and the
 * quant features record it, so both must read the same word from the same scan: keep every threshold
 * here, never re-derive it at a call site.
 */
export type Verdict = "danger" | "coordinated" | "caution" | "clean";

type Summary = NonNullable<CoinScan["summary"]>;

/** The Solana verdict plus every intermediate flag the page builds its chips from. */
export function solanaVerdict(scan: CoinScan, s: Summary) {
  const kols = scan.holders.filter((h) => h.kind === "kol");
  const badKols = kols.filter((h) => (h.grade === "D" || h.grade === "F") && h.pct_supply >= 0.05);
  const bundles = new Map<number, CoinHolder[]>();
  for (const h of scan.holders) {
    if (h.bundle_id !== null) bundles.set(h.bundle_id, [...(bundles.get(h.bundle_id) ?? []), h]);
  }
  // A deployer farm hides in the long tail (pct_bundled stays 0), so it must drive the alarm on its own.
  const farm = isFarmFanout(scan.creator_fanout);
  const dev = scan.dev;
  const pattern = launchPattern(dev);
  const serialLauncher = pattern !== null;
  const devBag = !!dev && dev.holds_pct >= 5;
  const clusters = scan.holder_clusters ?? [];
  const ts = scan.token_safety;
  const hs = scan.holder_sample;
  const clusterPct = clusters.reduce((x, c) => x + c.pct_total, 0);
  const connectedPct = clusterPct + s.pct_bundled;
  const crowdFake = !!hs && hs.sampled > 0 && hs.manufactured_pct >= 0.55;
  // The entry lens: snipers still holding, wallets born to buy, bags routed in. Same thresholds as the engine.
  const en = scan.holder_entry ?? null;
  const snipersHold = !!en && en.sniper_pct >= SCORING.coin.entrySniperHoldPct;
  // The cohort is recomputed from the entries (stored scans too): fresh wallets count as launch insiders only in
  // the coin's first day; after it they're a fresh-wallet wave, a caution of its own.
  const cohort = en ? entryCohort(en, SCORING.coin) : null;
  const insiders = !!cohort && (cohort.cohort_pct >= SCORING.coin.entryCohortPct || snipersHold);
  const freshWave = !!cohort && cohort.wave_pct >= SCORING.coin.entryFreshWavePct;
  // The four behaviour/market lenses, same red lines as the engine readout.
  const hb = scan.holder_behavior ?? null;
  const ecoRed = !!hb && hb.ecosystem_only.length >= 4 && hb.ecosystem_only_pct >= 10;
  const rewardRed = !!hb && hb.reward_only.length >= 2 && hb.reward_only_pct >= 5;
  const ecoAmber = !!hb && (hb.ecosystem_only.length >= 3 || hb.ecosystem_only_pct >= 3 || hb.reward_only.length > 0);
  const ms = scan.market_structure ?? null;
  const lpPull = !!ms?.lp && ms.lp.pullable_share !== null && ms.lp.pullable_share >= 0.5;
  const ff = scan.fresh_flow ?? null;
  const sib = scan.sibling_overlap ?? null;
  const sibRed = siblingCabal(sib);
  const lensRed = ecoRed || rewardRed || ms?.severity === "danger" || ff?.severity === "alert" || sibRed;
  // The project's own bag (documented treasury/team/vesting, or a Safe multisig): an overhang the team can sell, a
  // caution of its own, never a cabal.
  const projectBag = teamBagOf(scan.project_wallets ?? []).reduce((a, p) => a + p.pct_supply, 0);
  const teamBag = projectBag >= 5;
  // One wallet on most of the supply. The dev's own bag has its line (devBag), a documented project wallet the team-bag one.
  const project = new Set((scan.project_wallets ?? []).map((p) => p.wallet));
  const whale =
    scan.holders
      .filter((h) => h.kind !== "lp_or_infra" && h.kind !== "bonding_curve" && h.wallet !== scan.creator && !project.has(h.wallet))
      .sort((a, b) => b.pct_supply - a.pct_supply)
      .find((h) => h.pct_supply >= SCORING.coin.whalePct) ?? null;
  const lensAmber = ecoAmber || ms?.severity === "caution" || ff?.severity === "warn" || sib?.verdict === "linked";

  // Proportional: linked wallets make a coin COORDINATED only when they hold a material share of it. A small linked
  // pair (2 wallets on 1.2%) is real but minor: a caution flag, not the coin's verdict. Past its first day, a coin's
  // launch history (a serial-launcher dev) stops deciding the verdict on its own.
  const old = (scan.age_seconds ?? 0) > 86400;
  const linked = clusters.length > 0 || bundles.size > 0;
  const material = connectedPct >= SCORING.coin.coordinatedMinPct;
  const verdict: Verdict =
    ts?.severity === "danger" || lpPull
      ? "danger"
      : (linked && material) || farm || (serialLauncher && !old) || insiders || lensRed || whale
        ? "coordinated"
        : linked || (serialLauncher && old) || lensAmber || teamBag || freshWave || ts?.severity === "caution" || badKols.length || devBag || crowdFake || s.top10_pct > 60 || s.pct_fresh > 10
          ? "caution"
          : "clean";

  return {
    verdict, kols, badKols, bundles, farm, dev, pattern, serialLauncher, devBag, clusters, ts, hs, clusterPct, connectedPct,
    crowdFake, en, cohort, snipersHold, insiders, freshWave, hb, ecoRed, rewardRed, ecoAmber, ms, lpPull, ff, sib, lensRed, lensAmber,
    projectBag, teamBag, sibRed, whale,
  };
}

export type GlanceChip = { text: string; bad: boolean };

/**
 * The same flag lines the coin page stamps under the verdict. One list, so the on-page card, the
 * share image and the strip cannot invent a second "signals" score.
 */
export function solanaChips(scan: CoinScan, s: Summary, v: ReturnType<typeof solanaVerdict>): GlanceChip[] {
  const {
    ts, clusters, clusterPct, lpPull, ms, ff, ecoRed, ecoAmber, hb, sib, insiders, snipersHold, en, cohort, freshWave,
    bundles, farm, serialLauncher, dev, devBag, badKols, crowdFake, hs,
  } = v;
  const chips: GlanceChip[] = [];
  if (ts && ts.severity !== "clean" && ts.risks[0]) chips.push({ text: ts.risks[0], bad: ts.severity === "danger" });
  if (clusters.length) chips.push({ text: `${clusters.reduce((x, c) => x + c.member_count, 0)} wallets, one actor · ${clusterPct.toFixed(1)}%`, bad: true });
  if (lpPull) chips.push({ text: `liquidity pullable · ${Math.round(ms!.lp!.pullable_share! * 100)}%`, bad: true });
  if (ff && ff.severity !== "none") chips.push({ text: `last hour: ${ff.fresh_count} fresh wallets buying`, bad: ff.severity === "alert" });
  if (ecoRed || ecoAmber)
    chips.push({ text: `${hb!.ecosystem_only.length} top holders are launchpad insiders · ${hb!.ecosystem_only_pct.toFixed(1)}%`, bad: ecoRed });
  const devSib = sib?.siblings.filter(sameDevBag).sort((a, b) => b.core_pct_here - a.core_pct_here)[0];
  const devTag = devSib ? (devSib.symbol ? `$${devSib.symbol}` : "other coin") : "";
  // One line when the whale is the same-dev wallet (Kimchi): two would read as two findings.
  const whaleIsDevSib = !!v.whale && !!devSib && devSib.wallets.some((w) => w.wallet === v.whale!.wallet);
  if (v.whale)
    chips.push({ text: `one wallet holds ${v.whale.pct_supply.toFixed(1)}% of supply${whaleIsDevSib ? `, and the same dev's ${devTag} too` : ""}`, bad: true });
  if (devSib && !(whaleIsDevSib && devSib.core === 1))
    chips.push({
      text: `${devSib.core === 1 ? "1 wallet" : `${devSib.core} wallets`} on ${devSib.core_pct_here.toFixed(1)}% here also hold${devSib.core === 1 ? "s" : ""} the same dev's ${devTag}`,
      bad: true,
    });
  else if (!devSib && sib && sib.verdict !== "none")
    chips.push({ text: `${sib.core_wallets} wallets shared with other coins · ${(sib.core_pct_here ?? 0).toFixed(1)}%`, bad: v.sibRed });
  if (ms?.severity === "danger" && !lpPull) chips.push({ text: ms.signals.find((x) => x.severity === "danger")?.text ?? "market structure", bad: true });
  if (insiders)
    chips.push({
      text: snipersHold ? `snipers still hold ${en!.sniper_pct.toFixed(1)}%` : `insider-shaped supply · ${cohort!.cohort_pct.toFixed(1)}%`,
      bad: true,
    });
  if (freshWave) chips.push({ text: `fresh-wallet wave · ${cohort!.wave_count} wallets born to buy hold ${cohort!.wave_pct.toFixed(1)}%`, bad: true });
  if (bundles.size) chips.push({ text: `${bundles.size} sybil bundle${bundles.size > 1 ? "s" : ""} · ${s.pct_bundled.toFixed(1)}%`, bad: true });
  if (farm) chips.push({ text: "deployer farms its own holders", bad: true });
  if (serialLauncher)
    chips.push({
      text: v.pattern === "factory"
        ? `launch-factory dev: ${dev!.launches} coins launched, ${graduatedPhrase({ ...dev!, launches: dev!.launches! })}`
        : `dev: ${dev!.launches} launched, ${graduatedPhrase({ ...dev!, launches: dev!.launches! })}`,
      bad: true,
    });
  if (devBag) chips.push({ text: `dev holds ${dev!.holds_pct.toFixed(1)}%`, bad: true });
  if (badKols.length) chips.push({ text: `${badKols.length} graded larper${badKols.length > 1 ? "s" : ""} · ${s.pct_bad_kol.toFixed(1)}%`, bad: true });
  if (crowdFake) chips.push({ text: `crowd ~${Math.round(hs!.manufactured_pct * 100)}% manufactured`, bad: true });
  // Every caution the verdict reads gets a line: these two used to set it silently (PRIORS, AI on Robinhood).
  if (v.teamBag) chips.push({ text: projectBagText(scan.project_wallets ?? [])!, bad: false });
  if (ms?.severity === "caution") chips.push({ text: ms.signals.find((x) => x.severity === "caution")?.text ?? "market structure", bad: false });
  if (s.pct_fresh > 10) chips.push({ text: `fresh wallets (<7d old) hold ${s.pct_fresh.toFixed(1)}%`, bad: false });
  if (s.top10_pct > 60) chips.push({ text: `top 10 hold ${s.top10_pct.toFixed(0)}%`, bad: false });
  if (!chips.length) {
    if (s.pct_kol > 0) chips.push({ text: `known callers hold ${s.pct_kol.toFixed(1)}%`, bad: false });
    chips.push({ text: `${s.holder_count.toLocaleString()} holders · top 10 hold ${s.top10_pct.toFixed(0)}%`, bad: false });
  }
  // The flags that set the verdict lead: the card's lead sentence is the first line, and a minor caution listed first
  // read as the reason (Kimchi, 21 Oct: "2 wallets shared with other coins" on 0.5% led a verdict set by snipers on 76.5%).
  return [...chips.filter((c) => c.bad), ...chips.filter((c) => !c.bad)];
}

/**
 * The EVM verdict: the full Solana read over the same fields (clusters, bundles, entries, identical bags, dev bag),
 * then the market flags only EVM carries. "clean" also needs the entries actually read: the top-20 sweep used to
 * find 1-3 of 20 on Robinhood (WALLET, PORKU) and the card still said clean.
 */
export function evmVerdict(scan: CoinScan, s: Summary, market: EvmMarket) {
  const sol = solanaVerdict(scan, s);
  const flagged = !!market.security_verdict && market.security_verdict !== "allow";
  const dd = market.drawdown_from_ath;
  const thin = market.liquidity_usd != null && market.liquidity_usd < 5000;
  const roundTrip = dd != null && dd >= 0.85;
  const en = scan.holder_entry ?? null;
  const read = en?.entries.length ?? 0;
  const found = en ? en.entries.filter((e) => e.via !== "unknown").length : 0;
  const unread = !en || found * 2 < read;
  const verdict: Verdict =
    flagged || sol.verdict === "danger"
      ? "danger"
      : sol.verdict === "coordinated"
        ? "coordinated"
        : sol.verdict === "caution" || roundTrip || thin || unread
          ? "caution"
          : "clean";
  return { ...sol, verdict, bag: sol.devBag, flagged, dd, thin, roundTrip, unread, read, found };
}

/** The EVM flag lines: pump's own flag, the Solana lenses' chips, then the market and coverage flags. */
export function evmChips(scan: CoinScan, s: Summary, market: EvmMarket, v: ReturnType<typeof evmVerdict>): GlanceChip[] {
  const lead: GlanceChip[] = v.flagged ? [{ text: `pump security: ${market.security_verdict}`, bad: true }] : [];
  const sol = solanaChips(scan, s, v);
  const extra: GlanceChip[] = [];
  if (v.roundTrip) extra.push({ text: `down ${Math.round(v.dd! * 100)}% from ATH`, bad: true });
  if (v.thin) extra.push({ text: `thin liquidity`, bad: true });
  if (v.unread) extra.push({ text: v.en ? `entries found for ${v.found} of ${v.read} top wallets` : "holder entries not read", bad: false });
  const bad = sol.filter((c) => c.bad);
  return [...lead, ...bad, ...extra, ...sol.filter((c) => !c.bad), { text: `${market.chain_label} · ${(market.protocol ?? "AMM").replace(/_/g, " ")}`, bad: false }];
}

/** The verdict the page shows for this scan, or null when the page shows none (ineligible / no summary). */
export function coinVerdict(scan: CoinScan): Verdict | null {
  if (!scan.eligible || !scan.summary) return null;
  if (scan.chain === "evm" && scan.market) return evmVerdict(scan, scan.summary, scan.market).verdict;
  return solanaVerdict(scan, scan.summary).verdict;
}
