import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Dexter's memory. One local SQLite file, because the whole point is a ledger that compounds:
 * every coin seen, every read taken, every outcome graded, and every wallet that was in a loading
 * cohort. The last table is the moat: a cohort wallet that shows up again on a new coin after its
 * last coin ran is the strongest early signal we can have, and nobody else keeps that book for us.
 */
const DB_PATH = process.env.DEXTER_DB ?? path.join(process.cwd(), "data", "dexter.db");

let _db: DatabaseSync | null = null;

export function db(): DatabaseSync {
  if (_db) return _db;
  mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const d = new DatabaseSync(DB_PATH);
  d.exec(`
    pragma journal_mode = wal;
    pragma synchronous = normal;

    -- Every coin any feed surfaced. created_t is launch (unix s); source says which feed saw it first.
    create table if not exists coins (
      mint text primary key,
      symbol text, name text,
      creator text,
      created_t integer,
      source text not null,
      first_seen_t integer not null,
      dev_buy_pct real, dev_buy_sol real,
      curve text,
      graduated_t integer,
      peak_mcap_sol real default 0,
      last_mcap_sol real,
      last_t integer,
      dead integer default 0
    );
    create index if not exists coins_live on coins(dead, graduated_t, created_t);

    -- Paid attention: DexScreener boosts / profiles. Someone spent money on this coin at time t.
    create table if not exists attention (
      mint text not null, kind text not null, t integer not null, amount real,
      primary key (mint, kind, t)
    );

    -- A loading read: the expensive holder-book pass. features is the full JSON; score/verdict summarise.
    create table if not exists reads (
      id integer primary key autoincrement,
      mint text not null,
      t integer not null,
      trigger text not null,
      age_s integer,
      mcap_usd real,
      score real,
      verdict text,
      features text not null
    );
    create index if not exists reads_mint on reads(mint, t);

    -- Cohort wallets per read, with the token account so a re-check is one getMultipleAccounts.
    create table if not exists cohort (
      read_id integer not null,
      mint text not null,
      wallet text not null,
      account text,
      role text not null,
      pct real not null,
      primary key (read_id, wallet)
    );
    create index if not exists cohort_wallet on cohort(wallet);

    -- Cheap follow-ups on a read: how much of supply the cohort still holds, and the price then.
    create table if not exists tracks (
      read_id integer not null, t integer not null, cohort_pct real, mcap_usd real,
      primary key (read_id, t)
    );

    -- Outcome of a read at fixed horizons. peak is the best mcap we observed between read and horizon.
    create table if not exists outcomes (
      read_id integer not null, horizon_h integer not null,
      t integer not null, mcap_usd real, peak_mcap_usd real,
      primary key (read_id, horizon_h)
    );

    -- Shadow upside signals. One row per (mint, trigger): the first t0 wins. No orders are sent.
    create table if not exists upside_signals (
      id integer primary key autoincrement,
      mint text not null,
      trigger text not null,
      t0 integer not null,
      launch_t integer,
      features text,
      rules_score real,
      dump_pctl real,
      dump_gate integer,
      p_jev real,
      jev_cost_usd real,
      latency_ms integer,
      depth_sol real,
      depth_tokens real,
      depth_t integer,
      real_sol real,
      fill_price real,
      fill_t integer,
      cost_frac real,
      priceable integer,
      y integer,
      outcome text,
      time_to_hit_s integer,
      mfe real,
      mae real,
      end_multiple real,
      priced_from text,
      path_json text,
      resolved_t integer,
      ca_json text,
      rules_selected integer,
      jev_selected integer,
      rules_intent integer,
      jev_intent integer,
      note text,
      unique (mint, trigger)
    );

    -- Frozen thresholds. Written by upside:train after validation + test confirmation. Shadow only.
    create table if not exists upside_policy (
      id integer primary key check (id = 1),
      rules_threshold real,
      jev_threshold real,
      confirmed integer not null default 0,
      target_hit real not null,
      min_picks integer not null,
      jev_calibrated integer not null default 0,
      updated_t integer not null,
      detail text
    );
  `);
  _db = d;
  return d;
}

export const now = () => Math.floor(Date.now() / 1000);
