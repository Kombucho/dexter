// Tiny supervisor for the Fly Machine: runs Dexter's long-lived loops and restarts any that exit (5s backoff,
// capped at 5 min on repeated crashes). Secrets arrive as env vars from `fly secrets`; the gmgn key is written to
// ~/.config/gmgn/.env from GMGN_ENV at boot. Which loops run: DEXTER_SERVICES (default: paper + notify).
// The live runner is never started here unless DEXTER_SERVICES names it explicitly (and it still needs its own
// LIVE=1 + dated LIVE_ARMED file to send anything).
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const SERVICES = {
  paper: ["src/dexter/lp/paper.ts"],
  notify: ["src/dexter/lp/notify.ts"],
  harvest: ["src/dexter/lp/harvest.ts"],
  // Peer data for the decision ledger: other LPs' recent positions, refreshed every 6h (lp/harvest.ts refresh).
  peers: ["src/dexter/lp/harvest.ts", "refresh"],
  // LIVE: only runs when DEXTER_SERVICES names it; it still refuses to send unless LIVE=1 and data/lp/LIVE_ARMED
  // holds a date ≥ today (Pedro arms it for a week at a time, so it stops itself at the weekly review).
  runner: ["src/dexter/lp/live/runner.ts"],
  // Paper copier (lp/copy.ts): the same copy list with NO veto/screens, the control for the live copier.
  copypaper: ["src/dexter/lp/copy.ts"],
  // Rising wallets (lp/rising.ts): human vs bot profiles from the harvest + Claude's daily strategy brief
  // (data/lp/rising/YYYY-MM-DD.md), 06:00 UTC and on start when today's is missing. Needs ANTHROPIC_API_KEY.
  rising: ["src/dexter/lp/rising.ts", "daemon"],
  // DEGEN (Pedro, 29 Sep): Dexter as a fast memecoin spot trader, PAPER (3.5 SOL). GMGN trending/signals/hot +
  // pump.fun buzz, Karma's 1m chart read, Jev apes, Jupiter-quoted fills, TP1 + trail; every trade to Telegram;
  // Claude tunes the params every 10 trades.
  degen: ["src/dexter/degen/trader.ts"],
  // Robinhood Chain PAPER watcher (Pedro, 1 Oct): the degen's rules on Robinhood memecoins, no wallet, no swaps.
  robinhood: ["src/dexter/degen/robinhood.ts"],
  // YOUNG (Pedro, 29 Oct): the young-coin hunter, alone on its own app (fly.young.toml). Paper unless YOUNG_LIVE=1.
  young: ["src/dexter/young/hunter.ts"],
};
const wanted = (process.env.DEXTER_SERVICES ?? "paper,notify").split(",").map((s) => s.trim()).filter(Boolean);

if (process.env.GMGN_ENV) {
  const dir = path.join(homedir(), ".config", "gmgn");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, ".env"), process.env.GMGN_ENV.replace(/\\n/g, "\n") + "\n", { mode: 0o600 });
}
mkdirSync("data/lp", { recursive: true });

function run(name, attempt = 0) {
  const args = SERVICES[name];
  if (!args) return console.log(`[supervise] unknown service ${name}`);
  const started = Date.now();
  const child = spawn("npx", ["tsx", "--no-warnings", ...args], { stdio: "inherit", env: process.env });
  console.log(`[supervise] ${name} started (pid ${child.pid})`);
  child.on("exit", (code) => {
    const ranLong = Date.now() - started > 10 * 60_000;
    const next = ranLong ? 0 : attempt + 1;
    const wait = Math.min(300_000, 5_000 * 2 ** Math.min(next, 6));
    console.log(`[supervise] ${name} exited (${code}); restarting in ${wait / 1000}s`);
    setTimeout(() => run(name, next), wait);
  });
}
for (const s of wanted) run(s);
