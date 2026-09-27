import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { rpc } from "../rpc";
import { isServiceLabel, solscanLabel, closeSolscan } from "../feeds/solscan";

/**
 * The funding graph behind confirmed pumps: who sent SOL to the wallets that absorbed supply in each pre-pump
 * zone, in the days BEFORE the zone. Funders that recur across pumps and aren't services are "pump purses".
 * Watching purses for new outgoing funding is an earlier signal than the zone itself (KNOTS: dev funded
 * 98 min before launch; $CHUMP / pre-aged wallets: re-funded from common sources hours-weeks ahead).
 *
 *   buyers    each confirmed zone's top net buyers (lab/blind2_features.jsonl, top_net_buyers)
 *   edges     SOL transfers INTO a buyer in [zone_from − LOOKBACK_D days, zone_to): funder → buyer, amount, time
 *             (Helius getTransactionsForAddress on the buyer with a blockTime filter; native SOL balance deltas)
 *   hop 2     the same for each unlabeled funder, one level further back
 *   labels    Solscan public names for funders shared by ≥2 buyers or ≥2 pumps; services end the trail
 * Output: data/lab/fundgraph.jsonl (edges) and data/lab/purses.json (ranked purses with the pumps they preceded).
 * Time order is kept on every edge, so the purse test can learn only from pumps before a cutoff.
 */
const LAB = path.join(process.cwd(), "data", "lab");
const EDGES = path.join(LAB, "fundgraph.jsonl");
const LOOKBACK_D = 7;
const TOP_BUYERS = 6;
const MIN_SOL = 0.05;
const SYSTEM = "11111111111111111111111111111111";

interface RawTx {
  blockTime: number | null;
  meta: {
    err: unknown;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: { owner?: string; uiTokenAmount: { amount: string } }[];
    postTokenBalances?: { owner?: string; uiTokenAmount: { amount: string } }[];
    loadedAddresses?: { writable: string[]; readonly: string[] };
  } | null;
  transaction: { signatures: string[]; message: { accountKeys: (string | { pubkey: string })[] } };
}
export interface Edge {
  from: string;
  to: string;
  sol: number;
  t: number;
  sig: string;
  hop: 1 | 2;
  pump: string; // zone key the edge leads to
}

/** SOL that arrived in `wallet` during [from, to): the biggest SOL loser in each tx that credited it is the funder. */
async function inboundOnce(wallet: string, from: number, to: number): Promise<{ from: string; sol: number; t: number; sig: string }[]> {
  const out: { from: string; sol: number; t: number; sig: string }[] = [];
  let token: string | undefined;
  for (let page = 0; page < 3; page++) {
    const r = await rpc.call<{ data: RawTx[]; paginationToken?: string | null }>("getTransactionsForAddress", [
      wallet,
      { transactionDetails: "full", sortOrder: "desc", limit: 100, encoding: "json", maxSupportedTransactionVersion: 1, filters: { blockTime: { gte: from, lt: to } }, ...(token ? { paginationToken: token } : {}) },
    ]);
    for (const tx of r.data) {
      if (!tx.meta || tx.meta.err) continue;
      const keys = [
        ...tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey)),
        ...(tx.meta.loadedAddresses?.writable ?? []),
        ...(tx.meta.loadedAddresses?.readonly ?? []),
      ];
      const wi = keys.indexOf(wallet);
      if (wi < 0) continue;
      const gained = (tx.meta.postBalances[wi] - tx.meta.preBalances[wi]) / 1e9;
      if (gained < MIN_SOL) continue;
      // PURE SOL transfers only: if any token balance of the wallet moved, it's a swap (a USDC→SOL swap pays
      // SOL out of a pool vault, which the first pass mistook for funding: every top "funder" was a pool).
      const tok = (arr: { owner?: string; uiTokenAmount: { amount: string } }[] | undefined) =>
        (arr ?? []).filter((b) => b.owner === wallet).map((b) => b.uiTokenAmount.amount).join(",");
      if (tok(tx.meta.preTokenBalances) !== tok(tx.meta.postTokenBalances)) continue;
      if ((tx.meta.preTokenBalances?.length ?? 0) + (tx.meta.postTokenBalances?.length ?? 0) > 0 && tx.meta.preTokenBalances?.some((b) => b.owner !== wallet)) continue;
      // The sender: the account (not the wallet, not the system program) that lost the most SOL in this tx.
      let best = -1;
      let lost = 0;
      keys.forEach((k, i) => {
        if (i === wi || k === SYSTEM || i >= tx.meta!.preBalances.length) return;
        const d = (tx.meta!.preBalances[i] - tx.meta!.postBalances[i]) / 1e9;
        if (d > lost) {
          lost = d;
          best = i;
        }
      });
      // A plain transfer: the sender lost about what the wallet gained (a swap would pay the wallet out of a pool,
      // which shows as a token move, not a SOL drop of the same size from one account).
      if (best >= 0 && lost >= gained * 0.95 && lost <= gained * 1.05 + 0.01) out.push({ from: keys[best], sol: +gained.toFixed(4), t: tx.blockTime ?? 0, sig: tx.transaction.signatures[0] });
    }
    if (!r.paginationToken || !r.data.length) break;
    token = r.paginationToken;
  }
  return out;
}

/** Rate limits (the live hunt shares the Helius key) back off and retry; a wallet that still fails is skipped,
 *  never allowed to crash the whole graph. */
async function inbound(wallet: string, from: number, to: number) {
  for (let a = 0; a < 4; a++) {
    try {
      return await inboundOnce(wallet, from, to);
    } catch (e) {
      if (!/429|Too Many/i.test(String(e))) return [];
      await new Promise((r) => setTimeout(r, 5_000 * (a + 1)));
    }
  }
  return [];
}

async function main() {
  const rows = readFileSync(path.join(LAB, "blind2_features.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const zones = new Map<string, { key: string; mint: string; buyers: string[] }>();
  for (const r of rows) if (r.source === "verified_pump") zones.set(r.key, { key: r.key, mint: r.mint, buyers: (r.features.top_net_buyers ?? []).slice(0, TOP_BUYERS).map((b: [string, number]) => b[0]) });
  // zone_from / zone_to are encoded in the key "P:<mint>:<zone_from>"; zones are 6h.
  const done = new Set(existsSync(EDGES) ? readFileSync(EDGES, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).pump) : []);
  console.log(`funding graph: ${zones.size} confirmed pumps × top ${TOP_BUYERS} net buyers, ${LOOKBACK_D}-day lookback, 2 hops`);
  const edges: Edge[] = [];
  let z = 0;
  for (const zone of zones.values()) {
    z++;
    if (done.has(zone.key)) continue;
    const zoneFrom = Number(zone.key.split(":")[2]);
    const zoneTo = zoneFrom + 6 * 3600;
    const hop1 = (await Promise.all(zone.buyers.map((b) => inbound(b, zoneFrom - LOOKBACK_D * 86400, zoneTo).then((xs) => xs.map((x) => ({ ...x, to: b })))))).flat();
    const funders = [...new Set(hop1.map((e) => e.from))];
    const hop2 = (await Promise.all(funders.slice(0, 12).map((f) => inbound(f, zoneFrom - LOOKBACK_D * 86400, zoneTo).then((xs) => xs.map((x) => ({ ...x, to: f })))))).flat();
    const zoneEdges: Edge[] = [
      ...hop1.map((e) => ({ ...e, hop: 1 as const, pump: zone.key })),
      ...hop2.map((e) => ({ ...e, hop: 2 as const, pump: zone.key })),
    ];
    for (const e of zoneEdges) appendFileSync(EDGES, JSON.stringify(e) + "\n");
    edges.push(...zoneEdges);
    console.log(`[${z}/${zones.size}] ${zone.mint.slice(0, 8)} buyers ${zone.buyers.length} · hop1 ${hop1.length} edges from ${funders.length} funders · hop2 ${hop2.length}`);
  }

  // Funders must be ordinary wallets: drop program-owned accounts (pool vaults, PDAs) in one pass.
  const allRaw: Edge[] = readFileSync(EDGES, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const fund = [...new Set(allRaw.map((e) => e.from))];
  const isWallet = new Map<string, boolean>();
  for (let i = 0; i < fund.length; i += 100) {
    const keys = fund.slice(i, i + 100);
    const info = await rpc.call<{ value: ({ owner: string } | null)[] }>("getMultipleAccounts", [keys, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]).catch(() => null);
    keys.forEach((k, j) => isWallet.set(k, (info?.value[j]?.owner ?? SYSTEM) === SYSTEM));
  }
  writeFileSync(EDGES, allRaw.filter((e) => isWallet.get(e.from)).map((e) => JSON.stringify(e)).join("\n") + "\n");
  console.log(`funders: ${fund.length}, of which program-owned (pools/vaults) dropped: ${fund.filter((f) => !isWallet.get(f)).length}`);

  // Purses: funders across all edges, how many distinct pumps they preceded, SOL sent, first/last time.
  const all: Edge[] = readFileSync(EDGES, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const agg = new Map<string, { pumps: Set<string>; sol: number; recipients: Set<string>; first: number; last: number }>();
  for (const e of all) {
    const a = agg.get(e.from) ?? { pumps: new Set(), sol: 0, recipients: new Set(), first: Infinity, last: 0 };
    a.pumps.add(e.pump);
    a.sol += e.sol;
    a.recipients.add(e.to);
    a.first = Math.min(a.first, e.t);
    a.last = Math.max(a.last, e.t);
    agg.set(e.from, a);
  }
  // Label every funder that touches ≥2 pumps or ≥2 recipients: those are the candidates worth naming.
  const candidates = [...agg].filter(([, a]) => a.pumps.size >= 2 || a.recipients.size >= 2);
  console.log(`labeling ${candidates.length} candidate funders on Solscan`);
  const purses = [];
  for (const [addr, a] of candidates) {
    const label = await solscanLabel(addr).catch(() => ({ address: addr, name: null }));
    purses.push({ address: addr, label: label.name, service: isServiceLabel(label.name), pumps: [...a.pumps], pump_count: a.pumps.size, recipients: a.recipients.size, sol: +a.sol.toFixed(2), first_t: a.first, last_t: a.last });
  }
  await closeSolscan();
  purses.sort((x, y) => Number(x.service) - Number(y.service) || y.pump_count - x.pump_count || y.recipients - x.recipients);
  writeFileSync(path.join(LAB, "purses.json"), JSON.stringify(purses, null, 2));
  const real = purses.filter((p) => !p.service);
  console.log(`\nedges ${all.length} · funders ${agg.size} · candidates ${candidates.length} · services ${purses.length - real.length} · unlabeled purses ${real.length} (${real.filter((p) => p.pump_count >= 2).length} preceded ≥2 pumps)`);
  for (const p of real.slice(0, 12)) console.log(`  ${p.address} pumps ${p.pump_count} · recipients ${p.recipients} · ${p.sol} SOL${p.label ? ` · "${p.label}"` : ""}`);
}

if (process.argv[1]?.endsWith("fundgraph.ts")) main();
