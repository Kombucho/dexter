import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { cache } from "../rpc";
import { loadDataset, type Row } from "./dataset";
import { execFile } from "node:child_process";

/**
 * The wallet layer: WHO bought before $10k. The coin study waits for launches to mature; a wallet's record
 * already exists. For each coin's first EARLY_N buyers (from our own tape, so the list is fixed at the
 * cutoff), GMGN's 30-day wallet stats give win rate, realised profit, >5x trades, holding time, tags and the
 * wallet's funding source + time.
 *
 * The leak, and the correction: a wallet's stats TODAY include its trade in this very coin, so a winner's
 * early buyers look profitable partly because of the winner. GMGN's `token traders` returns each wallet's
 * profit on one coin; we subtract it (leave-one-out) from realised profit and from the win count. Wallets
 * outside that coin's top-100 traders keep their stats unadjusted (their P&L on it was small).
 *
 * Output: data/lab/wallets.jsonl, one row per coin; dataset.ts merges it into features as w_*.
 * Budget: GMGN free plan ~4 weight/s. `portfolio stats` weighs 3 and its batch mode returns only the first
 * wallet (verified 27 Sep 2026), so one call per wallet (~1.3/s); `token traders` weighs 5, one per coin.
 */
const EARLY_N = 10;
const OUT = path.join(process.cwd(), "data", "lab", "wallets.jsonl");
const KARMA_DIR = process.env.KARMA_DIR ?? path.join(process.env.HOME ?? "", "Desktop", "03_Code", "Karma");

/**
 * Karma's calibrated caller grades (validation/*.json, ~733 wallets): karma 0-100, grade, and dump rate as a
 * multiple of the market. Karma's finding is that integrity persists (dumping into the crash) while picking
 * doesn't, so a Karma-graded early buyer carries a real prior. Coverage is expected to be thin: Karma's own
 * sourcing work found holder→caller overlap ~0.04%.
 */
interface KarmaGrade { karma: number; grade: string; dump_vs_market: number | null; rug_vs_market: number | null }
let _karma: Map<string, KarmaGrade> | null = null;
function karmaIndex(): Map<string, KarmaGrade> {
  if (_karma) return _karma;
  _karma = new Map();
  try {
    const dir = path.join(KARMA_DIR, "validation");
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const j = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
        if (j.wallet && j.trust?.grade) _karma.set(j.wallet, { karma: j.trust.karma, grade: j.trust.grade, dump_vs_market: j.trust.dump_vs_market ?? null, rug_vs_market: j.trust.rug_vs_market ?? null });
      } catch {}
    }
  } catch {}
  return _karma;
}

const CEX = /binance|bybit|okx|coinbase|kraken|bitget|kucoin|mexc|gate|htx|huobi|crypto\.com|bitfinex|upbit|robinhood/i;

let nextFree = 0;
let bannedUntil = 0;
function gmgn(args: string[], weight: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const go = () => {
      nextFree = Date.now() + (weight / 4) * 1000;
      execFile("gmgn-cli", [...args, "--raw"], { timeout: 25_000, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
        const text = `${stdout}\n${stderr}`;
        const ban = text.match(/"reset_at"\s*:\s*(\d{10})/);
        if (ban || /RATE_LIMIT_(BANNED|EXCEEDED)/.test(text)) {
          bannedUntil = ban ? Number(ban[1]) * 1000 + 2000 : Date.now() + 60_000;
          return setTimeout(go, bannedUntil - Date.now());
        }
        if (err) return reject(new Error(text.trim().slice(0, 160)));
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error("unparseable"));
        }
      });
    };
    setTimeout(go, Math.max(0, Math.max(nextFree, bannedUntil) - Date.now()));
  });
}

interface WalletStats {
  realized_profit?: string;
  buy?: number;
  pnl_stat?: { token_num?: number; winrate?: number; pnl_gt_5x_num?: number; pnl_2x_5x_num?: number; avg_holding_period?: number };
  common?: { tags?: string[]; fund_from?: string; fund_from_ts?: number; created_token_count?: number; twitter_username?: string };
}

async function stats(wallet: string): Promise<WalletStats | null> {
  const key = `gmgn:stats30d:${wallet}`;
  const hit = await cache.get<WalletStats | null>(key);
  if (hit !== undefined) return hit;
  const s = (await gmgn(["portfolio", "stats", "--chain", "sol", "--wallet", wallet, "--period", "30d"], 3).catch(() => null)) as WalletStats | null;
  await cache.set(key, s, 7 * 86400);
  return s;
}

async function coinProfits(mint: string): Promise<Map<string, number>> {
  const key = `gmgn:traders:${mint}`;
  let list = await cache.get<{ address: string; profit: number }[]>(key);
  if (list === undefined) {
    const j = (await gmgn(["token", "traders", "--chain", "sol", "--address", mint, "--limit", "100", "--order-by", "profit"], 5).catch(() => null)) as
      | { list?: { address: string; profit?: string | number; realized_profit?: string | number }[] }
      | { address: string; profit?: string | number }[]
      | null;
    const arr = Array.isArray(j) ? j : j?.list ?? [];
    list = arr.map((t) => ({ address: t.address, profit: Number((t as { profit?: unknown }).profit ?? (t as { realized_profit?: unknown }).realized_profit ?? 0) }));
    await cache.set(key, list, 7 * 86400);
  }
  return new Map(list.map((t) => [t.address, t.profit]));
}

const median = (a: number[]) => {
  const s = a.filter(Number.isFinite).sort((x, y) => x - y);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null;
};

async function walletFeatures(r: Row): Promise<Record<string, number | null>> {
  const early = r.early_buyers.filter((w) => w !== r.creator).slice(0, EARLY_N);
  if (!early.length) return { w_early_n: 0 };
  const [coinPnl, all] = await Promise.all([coinProfits(r.mint), Promise.all(early.map(async (w) => ({ w, s: await stats(w) })))]);
  const got = all.filter((x): x is { w: string; s: WalletStats } => !!x.s);
  const loo = got.map(({ w, s }) => {
    const here = coinPnl.get(w) ?? 0;
    const n = s.pnl_stat?.token_num ?? 0;
    const wins = Math.round((s.pnl_stat?.winrate ?? 0) * n);
    const nEx = Math.max(0, n - (coinPnl.has(w) ? 1 : 0));
    const winsEx = Math.max(0, wins - (here > 0 ? 1 : 0));
    const tags = (s.common?.tags ?? []).map((t) => t.toLowerCase());
    const fundT = s.common?.fund_from_ts ?? null;
    return {
      realizedEx: Number(s.realized_profit ?? 0) - here,
      winrateEx: nEx > 0 ? winsEx / nEx : null,
      tokens: nEx,
      big: (s.pnl_stat?.pnl_gt_5x_num ?? 0) - (here > 0 && coinPnl.has(w) ? 0 : 0),
      hold: s.pnl_stat?.avg_holding_period ?? null,
      smart: tags.some((t) => /smart|kol|renowned/.test(t)),
      terminal: tags.some((t) => /axiom|photon|bullx|trojan|gmgn|padre|maestro|banana/.test(t)),
      cex: CEX.test(s.common?.fund_from ?? ""),
      bornToBuy: fundT !== null && r.created_t - fundT >= 0 && r.created_t - fundT <= 2 * 86400,
      dev: (s.common?.created_token_count ?? 0) > 0,
      // "Gives followers a 2x chance before dumping": share of its trades that reached ≥2x, and how long it holds.
      rate2x: n > 0 ? ((s.pnl_stat?.pnl_2x_5x_num ?? 0) + (s.pnl_stat?.pnl_gt_5x_num ?? 0)) / n : null,
      karma: karmaIndex().get(w) ?? null,
    };
  });
  const cnt = (f: (x: (typeof loo)[number]) => boolean) => loo.filter(f).length;
  return {
    w_early_n: early.length,
    w_known_n: loo.length,
    w_median_winrate_ex: median(loo.map((x) => x.winrateEx ?? NaN)),
    w_median_realized_ex: median(loo.map((x) => x.realizedEx)),
    w_proven_n: cnt((x) => x.realizedEx > 5_000 && (x.winrateEx ?? 0) >= 0.5),
    w_losing_n: cnt((x) => x.realizedEx < -1_000),
    w_big_hitter_n: cnt((x) => x.big > 0),
    w_smart_tag_n: cnt((x) => x.smart),
    w_terminal_n: cnt((x) => x.terminal),
    w_cex_funded_n: cnt((x) => x.cex),
    w_born_to_buy_n: cnt((x) => x.bornToBuy),
    w_devs_n: cnt((x) => x.dev),
    w_median_hold_s: median(loo.map((x) => x.hold ?? NaN)),
    w_median_tokens_traded: median(loo.map((x) => x.tokens)),
    // Chance-givers: ≥15% of trades reached 2x AND it holds ≥30 min on average (not a flipper).
    w_median_2x_rate: median(loo.map((x) => x.rate2x ?? NaN)),
    w_chance_giver_n: cnt((x) => (x.rate2x ?? 0) >= 0.15 && (x.hold ?? 0) >= 1800),
    w_flipper_n: cnt((x) => x.hold !== null && x.hold < 300),
    // Karma priors (thin coverage expected).
    w_karma_graded_n: cnt((x) => x.karma !== null),
    w_karma_max: loo.some((x) => x.karma) ? Math.max(...loo.filter((x) => x.karma).map((x) => x.karma!.karma)) : null,
    w_karma_dumpers_n: cnt((x) => !!x.karma && (x.karma.dump_vs_market ?? 0) >= 1.2),
    w_karma_clean_n: cnt((x) => !!x.karma && ["S", "A", "B"].includes(x.karma.grade)),
  };
}

async function main() {
  const refresh = process.argv.includes("--refresh");
  const done = new Set(!refresh && existsSync(OUT) ? readFileSync(OUT, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).mint) : []);
  const rows = loadDataset().filter((r) => (r.chain ?? "solana") === "solana" && !done.has(r.mint));
  console.log(`wallet layer: ${rows.length} coins to enrich (${done.size} done)`);
  let i = 0;
  for (const r of rows) {
    const t0 = Date.now();
    const f = await walletFeatures(r).catch((e) => ({ error: String(e).slice(0, 80) }));
    appendFileSync(OUT, JSON.stringify({ mint: r.mint, t: Math.floor(Date.now() / 1000), features: f }) + "\n");
    console.log(`[${++i}/${rows.length}] ${r.mint} ${JSON.stringify(f).slice(0, 140)} ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  }
}

if (process.argv[1]?.endsWith("wallets.ts")) main();
