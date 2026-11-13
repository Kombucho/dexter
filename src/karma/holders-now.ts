import { db } from "./db";
import { INFRA_OWNERS } from "./constants";
import type { SolanaRpc } from "./sources/solana";
import { sybilFor, tradesOnFomo } from "./data";
import type { CoinHolder } from "./engine/coin";
import { xFromBio } from "./sources/pump-profile";
import { getSightings, type Sighting } from "./wallet-memory";
import { dominantPlatform, platformLabel, type PlatformTally } from "./platform-memory";
import { nearestPerRung } from "./coin-ladder";
import { labelTags, labelsFor, type WalletLabels } from "./wallet-labels";

/**
 * Who holds it now, and what's their record. The launch lenses describe minute one; by day two the risk is the
 * wallets sitting on supply today. Every top holder is looked up against everything Karma remembers (caller
 * grade, dev grade, wallet memory, Sybil farms, Fomo) in one query, and the book is summed into a share of supply
 * held by wallets with a bad record, a clean one, or none.
 *
 * Snapshots: each fresh scan keeps the top holders under `snap:<mint>` (newest first, capped), so the next look
 * can say who arrived, who left, who's adding and who's selling.
 */

export type HolderVerdict = "bad" | "good" | "unknown";
export interface HolderRecord {
  wallet: string;
  pct: number;
  verdict: HolderVerdict;
  /** Short, worst first: "caller F", "dev D", "bundled 7 launches", "side wallet of 9z33…". */
  tags: string[];
  handle: string | null;
  /** Karma has never graded this wallet (no caller/trader report, no dev check): worth a look. */
  unchecked: boolean;
}
export interface HoldersNow {
  rows: HolderRecord[];
  bad_pct: number;
  good_pct: number;
  unknown_pct: number;
  /** Change since the previous snapshot, when there is one. */
  since: { at: number; entered: Array<{ wallet: string; pct: number }>; left: Array<{ wallet: string; was: number }>; up: Array<{ wallet: string; from: number; to: number }>; down: Array<{ wallet: string; from: number; to: number }> } | null;
}

const SKIP_KINDS = new Set(["lp_or_infra", "bonding_curve"]);
const short = (w: string) => `${w.slice(0, 4)}…${w.slice(-4)}`;
const BAD = new Set(["D", "F"]);
const GOOD = new Set(["S", "A", "B"]);

/** A wallet's trading style (engine/fingerprint.ts), kept under `style:<wallet>` for the holder panel. */
export interface StyleFact { klass: string; verdict: string; one_shot_share: number | null; checked_at: number }

export async function rememberStyle(read: { wallet: string; klass: string; verdict: string; one_shot_share: number | null; checked_at: number }): Promise<void> {
  const c = db();
  if (!c || read.klass === "no-data") return;
  const v: StyleFact = { klass: read.klass, verdict: read.verdict, one_shot_share: read.one_shot_share, checked_at: read.checked_at };
  await c.from("wallet_facts").upsert({ key: `style:${read.wallet}`, v, exp: null, updated_at: new Date().toISOString() }, { onConflict: "key" });
}

const STYLE_TAG: Record<string, { tag: string; bad: boolean }> = {
  dumper: { tag: "dumps whole bag at once", bad: true },
  sniper: { tag: "sniper", bad: true },
  "bot/scalper": { tag: "scalper", bad: false },
  "paper-hands": { tag: "paper hands", bad: false },
  "bag-whale": { tag: "diamond hands", bad: false },
  "patient-trader": { tag: "position trader", bad: false },
  mixed: { tag: "mixed trader", bad: false },
};

interface Facts {
  callrep?: { kind?: string; trust?: { grade?: string; karma?: number } | null; handle?: string | null; identity?: { x_username?: string | null; x_in_bio?: string | null; bio?: string | null; username?: string | null } | null };
  devrep?: { is_dev?: boolean | null; dumps?: number; launches?: number; trust?: { grade?: string } | null };
  seen?: { sightings?: Sighting[] };
  style?: StyleFact;
  plat?: PlatformTally;
  /** What coins' holder lists labelled the wallet (gtag:, wallet-labels.ts). */
  labels?: WalletLabels;
}

async function factsFor(wallets: string[]): Promise<Map<string, Facts>> {
  const out = new Map<string, Facts>();
  const c = db();
  if (!c || !wallets.length) return out;
  const keys = wallets.flatMap((w) => [`callrep:${w}`, `devrep:${w}`, `style:${w}`, `plat:${w}`]);
  const labels = labelsFor(wallets);
  try {
    for (let i = 0; i < keys.length; i += 150) {
      const { data } = await c.from("wallet_facts").select("key, v").in("key", keys.slice(i, i + 150));
      for (const r of data ?? []) {
        const [kind, wallet] = String(r.key).split(":");
        const f = out.get(wallet) ?? {};
        (f as Record<string, unknown>)[kind] = r.v;
        out.set(wallet, f);
      }
    }
  } catch {}
  for (const [wallet, sightings] of await getSightings(wallets)) out.set(wallet, { ...out.get(wallet), seen: { sightings } });
  for (const [wallet, l] of await labels) out.set(wallet, { ...out.get(wallet), labels: l });
  return out;
}

function judge(h: CoinHolder, f: Facts | undefined): HolderRecord {
  const bad: string[] = [];
  const good: string[] = [];
  const neutral: string[] = []; // a C: on record, neither cleared nor flagged
  const sort = (grade: string, tag: string) => (BAD.has(grade) ? bad : GOOD.has(grade) ? good : neutral).push(tag);
  const callerGrade = f?.callrep?.trust?.grade ?? h.grade ?? null;
  if (callerGrade) sort(callerGrade, `${f?.callrep?.kind === "apes" ? "trader" : "caller"} ${callerGrade}`);
  const devGrade = f?.devrep?.is_dev ? f.devrep.trust?.grade ?? null : null;
  if (devGrade) sort(devGrade, `dev ${devGrade}`);
  const s = f?.seen?.sightings ?? [];
  const launches = new Set(s.filter((x) => x.kind === "bundle" || x.kind === "fast_exit").map((x) => x.mint));
  const fast = s.filter((x) => x.kind === "fast_exit").length;
  if (launches.size >= 2 && fast) bad.push(`bundled ${launches.size} launches`);
  const fronts = s.filter((x) => x.kind === "front_run");
  if (fronts.length >= 3) bad.push(`front-ran ${fronts.length} calls`);
  const side = s.find((x) => x.kind === "side_wallet");
  if (side?.with) bad.push(`side wallet of ${short(side.with)}`);
  if (s.some((x) => x.kind === "seeded")) bad.push("funds bundle wallets");
  // Trading style: a dumper or a sniper is a bad record; the rest describe how they trade.
  const st = f?.style ? STYLE_TAG[f.style.klass] : undefined;
  if (st) (st.bad ? bad : neutral).push(st.tag);
  // Labels from coins' holder lists: a bundler or insider counts against the wallet, the rest describe it.
  const lt = labelTags(f?.labels);
  // "sniper on 2 coins" says nothing the trading style's "sniper" hasn't.
  const said = new Set([...bad, ...neutral]);
  const fresh = (t: string) => !said.has(t.split(" on ")[0]);
  bad.push(...lt.bad.filter(fresh));
  neutral.push(...lt.other.filter(fresh));
  const sybil = sybilFor(h.wallet);
  if (sybil) bad.push(`sybil ${sybil.role}`);
  const tags = [...bad, ...neutral, ...good];
  const plat = dominantPlatform(f?.plat);
  if (plat && plat.id !== "fomo") tags.push(`trades via ${platformLabel(plat.id, plat.name)}`);
  if (tradesOnFomo(h.wallet) || plat?.id === "fomo") tags.push("on Fomo");
  return {
    wallet: h.wallet,
    pct: h.pct_supply,
    verdict: bad.length ? "bad" : good.length ? "good" : "unknown",
    tags,
    handle: f?.callrep?.identity?.x_username ?? f?.callrep?.identity?.x_in_bio ?? xFromBio(f?.callrep?.identity?.bio) ?? f?.callrep?.handle ?? h.handle ?? f?.callrep?.identity?.username ?? null,
    unchecked: !f?.callrep || !f?.devrep || !f?.style,
  };
}

/** A dated top-holder book. `n`: the coin's whole holder count then, when a source gave it. */
export type Snap = { t: number; h: Array<[string, number]>; n?: number | null };
type SnapDoc = { mint: string; launch_t?: number | null; snaps: Snap[] };
const SNAP_KEY = (mint: string) => `snap:${mint}`;
const SNAP_EVERY_S = 3600;
const SNAP_KEEP = 48;
/** Past the last rung (30d) nothing is kept for the timeline. */
const SNAP_MAX_AGE_S = 35 * 86400;

async function snapDoc(mint: string): Promise<SnapDoc | null> {
  const c = db();
  if (!c) return null;
  const { data } = await c.from("wallet_facts").select("v").eq("key", SNAP_KEY(mint)).maybeSingle();
  const v = data?.v as SnapDoc | undefined;
  return v ? { ...v, snaps: [...(v.snaps ?? [])].sort((a, b) => b.t - a.t) } : null;
}

async function snapshots(mint: string): Promise<Snap[]> {
  return (await snapDoc(mint))?.snaps ?? [];
}

/** Every stored snapshot (newest first) and the launch time they were written against, for the timeline. */
export async function readSnapshots(mint: string): Promise<{ launch_t: number | null; snaps: Snap[] }> {
  const d = await snapDoc(mint).catch(() => null);
  return { launch_t: d?.launch_t ?? null, snaps: d?.snaps ?? [] };
}

/** The newest SNAP_KEEP (the "since last look" diff) plus the one nearest each timeline rung, under 35 days old. */
function keepSnaps(snaps: Snap[], launchT: number | null, now: number): Snap[] {
  const keep = new Set(snaps.slice(0, SNAP_KEEP));
  if (launchT) for (const s of nearestPerRung(snaps, launchT)) if (s) keep.add(s);
  return snaps.filter((s) => keep.has(s) && now - s.t <= SNAP_MAX_AGE_S);
}

/** The one write path for snapshots: hourly gate, newest first, rung-aware retention. "skipped" = a snapshot under an hour old exists. */
async function writeSnapshot(
  mint: string,
  h: Array<[string, number]>,
  at: number,
  extra: { n?: number | null; launch_t?: number | null } = {},
): Promise<"written" | "skipped" | "no_db"> {
  const c = db();
  if (!c) return "no_db";
  const doc = await snapDoc(mint).catch(() => null);
  const snaps = doc?.snaps ?? [];
  if (snaps[0] && at - snaps[0].t < SNAP_EVERY_S) return "skipped";
  const launch = extra.launch_t ?? doc?.launch_t ?? null;
  const v: SnapDoc = { mint, launch_t: launch, snaps: keepSnaps([{ t: at, h, n: extra.n ?? null }, ...snaps], launch, at) };
  const { error } = await c.from("wallet_facts").upsert({ key: SNAP_KEY(mint), v, exp: null, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw new Error(`snapshot write failed: ${error.message}`);
  return "written";
}

/** Write an already-computed book ([wallet, pct], infra dropped) as a snapshot: the EVM cron path. */
export async function recordBook(
  mint: string,
  pairs: Array<[string, number]>,
  at: number,
  extra: { n?: number | null; launch_t?: number | null } = {},
): Promise<"written" | "skipped" | "no_db" | "empty"> {
  if (!pairs.length) return "empty";
  return writeSnapshot(mint, pairs, at, extra);
}

/** Keep this scan's top holders as a dated snapshot (at most one an hour). */
export async function recordSnapshot(
  mint: string,
  holders: CoinHolder[],
  at: number,
  extra: { n?: number | null; launch_t?: number | null } = {},
): Promise<void> {
  const h = holders.filter((x) => !SKIP_KINDS.has(x.kind)).slice(0, 30).map((x) => [x.wallet, Math.round(x.pct_supply * 100) / 100] as [string, number]);
  await writeSnapshot(mint, h, at, extra).catch(() => {});
}

/**
 * Karma of past holder books: each book's top 20 judged with everything Karma knows today (one facts query for
 * all of them), summed to shares of supply held by bad-record, clean and unknown wallets, plus the top-10 share.
 */
export async function booksKarma(books: Array<Array<[string, number]>>): Promise<Array<{ top10: number; bad: number; good: number; unknown: number }>> {
  const tops = books.map((b) => [...b].sort((x, y) => y[1] - x[1]).slice(0, 20));
  const facts = await factsFor([...new Set(tops.flat().map(([w]) => w))]);
  return tops.map((top) => {
    const out = { top10: 0, bad: 0, good: 0, unknown: 0 };
    top.forEach(([wallet, pct], i) => {
      if (i < 10) out.top10 += pct;
      const holder = { wallet, pct_supply: pct, kind: "wallet", handle: null, grade: null } as unknown as CoinHolder;
      out[judge(holder, facts.get(wallet)).verdict] += pct;
    });
    return out;
  });
}

const SYSTEM_PROGRAM = "11111111111111111111111111111111";

/**
 * Light snapshot for the scheduled snapshotter: no full scan, four RPC calls. Top 20 token accounts and the
 * supply, then each account's owner, then each owner's program. Infra is dropped the way the full scan drops it
 * (INFRA_OWNERS, any owner that isn't a plain System-Program wallet) plus any single owner on half the supply
 * (a curve or vault). Writes through the same storage as recordSnapshot; the computed pairs come back either way.
 */
export async function snapshotTopHolders(
  rpc: SolanaRpc,
  mint: string,
  at: number,
  extra: { n?: number | null; launch_t?: number | null } = {},
): Promise<{ status: "written" | "skipped" | "no_db" | "empty"; pairs: Array<[string, number]>; rpc_calls: number }> {
  type Largest = { value: Array<{ address: string; amount: string }> };
  type Supply = { value: { amount: string } };
  type Parsed = { value: Array<{ data?: { parsed?: { info?: { owner?: string } } } } | null> };
  type Owners = { value: Array<{ owner: string } | null> };
  const [largest, supply] = await Promise.all([
    rpc.call<Largest>("getTokenLargestAccounts", [mint, { commitment: "confirmed" }]),
    rpc.call<Supply>("getTokenSupply", [mint, { commitment: "confirmed" }]),
  ]);
  let rpcCalls = 2;
  const supplyRaw = BigInt(supply.value.amount || "0");
  const accounts = largest.value.filter((a) => BigInt(a.amount || "0") > 0n);
  if (!accounts.length || supplyRaw <= 0n) return { status: "empty", pairs: [], rpc_calls: rpcCalls };

  const parsed = await rpc.call<Parsed>("getMultipleAccounts", [accounts.map((a) => a.address), { encoding: "jsonParsed" }]);
  rpcCalls++;
  const byOwner = new Map<string, bigint>();
  accounts.forEach((a, i) => {
    const owner = parsed.value[i]?.data?.parsed?.info?.owner;
    if (owner) byOwner.set(owner, (byOwner.get(owner) ?? 0n) + BigInt(a.amount));
  });

  const owners = [...byOwner.keys()];
  const programs = new Map<string, string>();
  if (owners.length) {
    const infos = await rpc.call<Owners>("getMultipleAccounts", [owners, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
    rpcCalls++;
    infos.value.forEach((info, j) => programs.set(owners[j], info?.owner ?? SYSTEM_PROGRAM));
  }

  const pct = (amt: bigint) => Number((amt * 1_000_000n) / supplyRaw) / 10_000;
  const pairs = owners
    .filter((o) => !INFRA_OWNERS.has(o) && programs.get(o) === SYSTEM_PROGRAM && byOwner.get(o)! * 2n < supplyRaw)
    .map((o) => [o, Math.round(pct(byOwner.get(o)!) * 100) / 100] as [string, number])
    .sort((a, b) => b[1] - a[1]);
  // Nothing but infra (or an unreadable book): an empty snapshot would read as "everyone left", so don't write one.
  if (!pairs.length) return { status: "empty", pairs, rpc_calls: rpcCalls };
  const status = await writeSnapshot(mint, pairs, at, extra);
  return { status, pairs, rpc_calls: rpcCalls };
}

function diff(prev: Snap, now: Array<[string, number]>): NonNullable<HoldersNow["since"]> {
  const before = new Map(prev.h);
  const after = new Map(now);
  const MOVE = 0.5; // percentage points of supply
  return {
    at: prev.t,
    entered: now.filter(([w, p]) => !before.has(w) && p >= 1).map(([wallet, pct]) => ({ wallet, pct })),
    left: prev.h.filter(([w, p]) => !after.has(w) && p >= 1).map(([wallet, was]) => ({ wallet, was })),
    up: now.filter(([w, p]) => before.has(w) && p - before.get(w)! >= MOVE).map(([wallet, to]) => ({ wallet, from: before.get(wallet)!, to })),
    down: now.filter(([w, p]) => before.has(w) && before.get(w)! - p >= MOVE).map(([wallet, to]) => ({ wallet, from: before.get(wallet)!, to })),
  };
}

export async function holdersNow(mint: string, holders: CoinHolder[], scannedAt: number): Promise<HoldersNow> {
  const top = holders.filter((h) => !SKIP_KINDS.has(h.kind)).slice(0, 20);
  const facts = await factsFor(top.map((h) => h.wallet));
  const rows = top.map((h) => judge(h, facts.get(h.wallet)));
  const sum = (v: HolderVerdict) => rows.filter((r) => r.verdict === v).reduce((a, r) => a + r.pct, 0);
  // The previous snapshot older than this scan (the one this scan wrote, if any, is skipped).
  const prev = (await snapshots(mint).catch(() => [])).find((s) => s.t < scannedAt - 60);
  const now = top.map((h) => [h.wallet, Math.round(h.pct_supply * 100) / 100] as [string, number]);
  return { rows, bad_pct: sum("bad"), good_pct: sum("good"), unknown_pct: sum("unknown"), since: prev ? diff(prev, now) : null };
}

/**
 * Karma's record on any wallets, judged like the top holders (grades, wallet memory, trading style, platform), for
 * lists that aren't the holder book: the coin page's latest buyers. One batched read of stored facts, no RPC.
 */
export async function recordsFor(wallets: string[]): Promise<Map<string, HolderRecord & { grade: string | null; karma: number | null; kind: string | null }>> {
  const facts = await factsFor(wallets);
  const out = new Map<string, HolderRecord & { grade: string | null; karma: number | null; kind: string | null }>();
  for (const w of wallets) {
    const f = facts.get(w);
    const shell = { wallet: w, pct_supply: 0, kind: "wallet", handle: null, grade: null } as unknown as CoinHolder;
    out.set(w, { ...judge(shell, f), grade: f?.callrep?.trust?.grade ?? null, karma: f?.callrep?.trust?.karma ?? null, kind: f?.callrep?.kind ?? null });
  }
  return out;
}
