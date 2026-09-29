import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * BLACKLIST: wallets that hurt Dexter before, so they can't do it twice. Filled by post-mortems (lp/postmortem.ts)
 * with evidence (the post-mortem id and the transactions), never by hearsay. Read by the picker (veto a pool whose
 * coin they created or hold) and by the position guard (exit when they start selling in a pool we're in).
 *
 *   ban    creators/devs who dumped, clusters (shared funder) that sold together into our range
 *   watch  weaker evidence (one big sell, LP pulls before a crash, Karma D/F callers): counted, vetoes in numbers
 * A wallet seen again in a new post-mortem gains a strike; 2 strikes as "watch" promote it to "ban".
 */
const FILE = path.join(process.cwd(), "data", "lp", "blacklist.json");

// copy_dumper (Pedro, 29 Sep: "identify the wallets that dump on copytraders, blacklist them, that's a signal"): a
// wallet we copied that sold the pool's token while its LP (and our copy) sat in the range, i.e. it used the LP to
// make exit liquidity. Banned at once: never copied again, and a pool where it sells is an exit signal.
export type Role = "creator_dump" | "cluster_seller" | "big_seller" | "shared_funder" | "lp_puller" | "karma_dumper" | "copy_dumper";
export interface Entry { address: string; level: "ban" | "watch"; roles: Role[]; strikes: number; first: number; last: number; evidence: string[]; note?: string }

let book: Map<string, Entry> | null = null;
function load(): Map<string, Entry> {
  if (book) return book;
  book = new Map();
  if (existsSync(FILE)) for (const e of JSON.parse(readFileSync(FILE, "utf8")) as Entry[]) book.set(e.address, e);
  return book;
}
function save() {
  mkdirSync(path.dirname(FILE), { recursive: true });
  writeFileSync(FILE, JSON.stringify([...load().values()].sort((a, b) => b.strikes - a.strikes), null, 1));
}

// LP pullers and single big sellers stay "watch": good LPs rebalance constantly (Evil Panda runs a bot), and one
// big sell can be an honest exit. A second strike promotes them.
const BAN_ROLES: Role[] = ["creator_dump", "cluster_seller", "copy_dumper"];

export function add(address: string, role: Role, evidence: string, note?: string) {
  const b = load();
  const now = Math.floor(Date.now() / 1000);
  const e = b.get(address) ?? { address, level: "watch" as const, roles: [], strikes: 0, first: now, last: now, evidence: [] };
  if (!e.roles.includes(role)) e.roles.push(role);
  if (!e.evidence.includes(evidence)) {
    e.evidence.push(evidence);
    e.strikes++;
  }
  e.last = now;
  if (note) e.note = note;
  if (BAN_ROLES.includes(role) || e.strikes >= 2) e.level = "ban";
  b.set(address, e);
  save();
  return e;
}

export const get = (address: string) => load().get(address) ?? null;
export const all = () => [...load().values()];

/** Veto check for a coin: its creator, or its top holders, against the book. */
export function screen(creator: string | null, holders: string[]): { veto: boolean; hits: Entry[] } {
  const hits = [creator, ...holders].filter((a): a is string => !!a).map(get).filter((e): e is Entry => !!e);
  const bans = hits.filter((e) => e.level === "ban");
  return { veto: bans.length > 0 || hits.length >= 3, hits };
}

/** Seed "watch" entries from Karma's graded callers (D/F = callers whose calls dumped on followers). */
export function seedFromKarma() {
  const dir = path.join(process.env.HOME ?? "", "Desktop", "03_Code", "Karma", "validation");
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const j = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
      if (j.wallet && ["D", "F"].includes(j.trust?.grade) && !get(j.wallet)) {
        load().set(j.wallet, { address: j.wallet, level: "watch", roles: ["karma_dumper"], strikes: 0, first: Math.floor(Date.now() / 1000), last: Math.floor(Date.now() / 1000), evidence: [`karma:${f}`] });
        n++;
      }
    } catch {}
  }
  save();
  return n;
}
