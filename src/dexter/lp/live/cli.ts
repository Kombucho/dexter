import { createRequire } from "node:module";
import { lpOwners, pools, WSOL } from "../meteora";
import { closePosition, connection, getPositions, openSolSidedSpot, openWide, planWideSpot, simulate, swapTokenToSol, type Built } from "./executor";
import { botPubkey, generate, loadKeypair, ownerAddress } from "./wallet";
import { send } from "./send";
import { TEST_MAX_SOL } from "./guard";
import { plan as maintenancePlan } from "./maintain";

/**
 * `npm run lp:live -- <command>`: build + guard + SIMULATE only. There is deliberately no send command.
 *   generate-wallet <path>                   new bot keypair file (0600), prints the public address only
 *   simulate-open [pool] [sizeSol] [equity]  SOL-sided Spot open as the bot (default: busiest SOL pool, 0.5 of 5 SOL)
 *   simulate-close [pool]                    close a REAL position someone holds in the pool, simulated as its owner
 *   simulate-swap <mint> <amountRaw>         token → SOL through Jupiter, as the bot
 *   positions                                the bot's open positions
 *   maintain [--send]                        close empty token accounts (rent back), sell or burn dust
 *   test-roundtrip [pool] [--send]           the pre-pilot plumbing test: open a TEST_MAX_SOL (0.05) SOL-sided
 *                                            position, close it, swap any leftover token to SOL, report costs.
 *                                            Simulates unless --send; --send still needs LIVE=1 + LIVE_ARMED.
 * Simulations run as the bot's public key (DEXTER_BOT_PUBKEY is enough); an unfunded bot account fails with
 * AccountNotFound, which is expected: the point is that construction and the guard pass. SIM_AS=<funded pubkey>
 * simulates as any funded wallet instead (signatures are off), to exercise the program logic end to end.
 */
const require = createRequire(import.meta.url);
const { PublicKey } = require("@solana/web3.js") as typeof import("@solana/web3.js");

function show(b: Built) {
  const sim = b.simulation;
  console.log(`\n${b.what}: guard OK (${b.guard.instructions} instructions · programs ${b.guard.programs.map((p) => p.slice(0, 6)).join(", ")}) · extra signers ${b.signers.length}`);
  console.log(`  ${JSON.stringify(b.detail)}`);
  if (sim) console.log(`  simulation: ${sim.err ? `ERR ${JSON.stringify(sim.err)}` : "OK"} · units ${sim.unitsConsumed ?? "?"}\n    ${sim.logs.join("\n    ")}`);
}

const actor = () => (process.env.SIM_AS ? new PublicKey(process.env.SIM_AS) : botPubkey());

async function busiestPool() {
  const r = await pools({ sortBy: "volume_24h:desc", filterBy: `tvl>=20000 && volume_24h>=500000 && is_blacklisted=false && token_y=${WSOL}`, pageSize: 5 });
  return r.data[0];
}

async function main() {
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === "generate-wallet") return generate(a[0] ?? "bot-wallet.json");
  if (cmd === "simulate-open") {
    const pool = a[0] || (await busiestPool()).address;
    const b = await openSolSidedSpot(pool, Number(a[1] ?? 0.5), actor(), { equitySol: Number(a[2] ?? 5), openCount: 0 });
    return show(await simulate(b));
  }
  if (cmd === "simulate-close") {
    const pool = a[0] || (await busiestPool()).address;
    const owners = [...(await lpOwners(pool))].sort((x, y) => y[1] - x[1]);
    for (const [owner] of owners.slice(0, 5)) {
      const ps = (await getPositions(new PublicKey(owner))).filter((p) => p.pool === pool).sort((x, y) => Number(y.totalY) + Number(y.totalX) - Number(x.totalY) - Number(x.totalX));
      if (!ps.length) continue;
      console.log(`closing ${ps[0].position} held by ${owner} (simulated as the owner)`);
      for (const b of await closePosition(pool, ps[0].position, new PublicKey(owner))) show(await simulate(b));
      return;
    }
    throw new Error("no owner with a readable position in the top 5");
  }
  if (cmd === "simulate-swap") return show(await simulate(await swapTokenToSol(a[0], a[1], actor())));
  if (cmd === "positions") return console.log(await getPositions(botPubkey()));
  if (cmd === "maintain") {
    const bot = botPubkey();
    // Manual runs only close EMPTY accounts unless --dust (the CLI doesn't know which tokens sit in open positions;
    // the runner's own post-close maintenance does).
    const pl = await maintenancePlan(bot, new Set(), { emptyOnly: !a.includes("--dust") });
    console.log(`maintenance: ${pl.closes} accounts to close (+${pl.rentBackSol.toFixed(6)} SOL rent back), ${pl.burns} dust burns, ${pl.swaps.length} dust swaps`);
    if (!a.includes("--send")) {
      for (const b of pl.builds) show(await simulate(b));
      return;
    }
    const kp = loadKeypair();
    if (!kp) throw new Error("no bot keypair loaded (DEXTER_BOT_KEYFILE)");
    for (const b of pl.builds) console.log(`${b.what}: https://solscan.io/tx/${await send(b, kp, ownerAddress(), pl.swaps)}`);
    return;
  }
  if (cmd === "test-roundtrip") {
    const sendIt = a.includes("--send");
    const bi = a.indexOf("--bins");
    const bins = bi >= 0 ? Number(a[bi + 1]) : 69;
    const pool = a.filter((x, i) => !x.startsWith("--") && i !== bi + 1)[0] || (await busiestPool()).address;
    const bot = botPubkey();
    const c = connection();
    const bal = async () => (await c.getBalance(bot, "confirmed")) / 1e9;
    const before = await bal();
    console.log(`test-roundtrip on ${pool} · ${TEST_MAX_SOL} SOL · bot ${bot.toBase58()} · balance ${before} SOL · ${sendIt ? "SENDING" : "simulate only"}`);
    console.log(`range ${bins} bins${a.includes("--spot") ? " · TWO-SIDED spot" : ""}`);
    if (a.includes("--spot")) {
      const plan = await planWideSpot(pool, TEST_MAX_SOL, bot, { equitySol: before, openCount: 0, test: true }, bins);
      if (!sendIt) return show(await simulate(plan.swap));
      const kp = loadKeypair();
      if (!kp) throw new Error("no bot keypair loaded (DEXTER_BOT_KEYFILE)");
      const owner = ownerAddress();
      console.log(`swap SOL→token: https://solscan.io/tx/${await send(plan.swap, kp, owner, [plan.tokenMint])}`);
      await new Promise((r) => setTimeout(r, 5_000));
      const accts = await c.getParsedTokenAccountsByOwner(bot, { mint: new PublicKey(plan.tokenMint) });
      const tokenRaw = accts.value.reduce((s2, x) => s2 + BigInt(x.account.data.parsed.info.tokenAmount.amount), 0n);
      console.log(`token received: ${tokenRaw} raw · balance ${await bal()} SOL`);
      const f = await plan.finish(tokenRaw);
      console.log(`create: https://solscan.io/tx/${await send(f.create, kp, owner, [plan.tokenMint])}`);
      for (const b of await f.addLiquidity()) console.log(`${b.what}: https://solscan.io/tx/${await send(b, kp, owner, [plan.tokenMint])}`);
      await new Promise((r) => setTimeout(r, 15_000));
      const mine = (await getPositions(bot)).filter((p) => p.position === f.detail.position);
      console.log(`test position found: ${mine.length} · ${JSON.stringify(mine[0] ?? {}).slice(0, 200)} · balance ${await bal()} SOL`);
      for (const p of mine) for (const b of await closePosition(pool, p.position, bot)) console.log(`closed: https://solscan.io/tx/${await send(b, kp, owner, [plan.tokenMint])}`);
      await new Promise((r) => setTimeout(r, 10_000));
      const left = (await c.getParsedTokenAccountsByOwner(bot, { mint: new PublicKey(plan.tokenMint) })).value.reduce((s2, x) => s2 + BigInt(x.account.data.parsed.info.tokenAmount.amount), 0n);
      if (left > 0n) console.log(`swapped leftover: https://solscan.io/tx/${await send(await swapTokenToSol(plan.tokenMint, left.toString(), bot), kp, owner, [plan.tokenMint])}`);
      const after = await bal();
      console.log(`DONE · balance ${before} → ${after} SOL · round-trip cost ${(before - after).toFixed(6)} SOL (swaps both ways + fees + unrecovered rent)`);
      return;
    }
    const wide = bins > 69 ? await openWide(pool, TEST_MAX_SOL, bot, { equitySol: before, openCount: 0, test: true }, bins) : null;
    const open = wide ? wide.create : await openSolSidedSpot(pool, TEST_MAX_SOL, bot, { equitySol: before, openCount: 0, test: true }, bins);
    if (!sendIt) return show(await simulate(open));
    const kp = loadKeypair();
    if (!kp) throw new Error("no bot keypair loaded (DEXTER_BOT_KEYFILE)");
    const owner = ownerAddress();
    console.log(`opened: https://solscan.io/tx/${await send(open, kp, owner)}`);
    if (wide) {
      const afterCreate = await bal();
      console.log(`empty ${bins}-bin position created · rent ${(before - afterCreate).toFixed(6)} SOL`);
      for (const b of await wide.addLiquidity()) console.log(`${b.what}: https://solscan.io/tx/${await send(b, kp, owner)}`);
    }
    await new Promise((r) => setTimeout(r, 15_000));
    // Only the position this test opened: the live bot may hold real positions, even in the same pool.
    const mine = (await getPositions(bot)).filter((p) => p.position === open.detail.position);
    const afterOpen = await bal();
    console.log(`test position found: ${mine.length} · balance after open ${afterOpen} SOL (${(afterOpen - before).toFixed(6)})`);
    for (const p of mine) for (const b of await closePosition(pool, p.position, bot)) console.log(`closed: https://solscan.io/tx/${await send(b, kp, owner)}`);
    await new Promise((r) => setTimeout(r, 10_000));
    const mintX = open.detail.tokenMint as string | undefined; // the non-SOL side
    if (mintX) {
      const accts = await c.getParsedTokenAccountsByOwner(bot, { mint: new PublicKey(mintX) });
      const raw = accts.value.reduce((s2, x) => s2 + BigInt(x.account.data.parsed.info.tokenAmount.amount), 0n);
      if (raw > 0n) console.log(`swapped leftover: https://solscan.io/tx/${await send(await swapTokenToSol(mintX, raw.toString(), bot), kp, owner, [mintX])}`);
    }
    const after = await bal();
    console.log(`DONE · balance ${before} → ${after} SOL · round-trip cost ${(before - after).toFixed(6)} SOL (fees + unrecovered rent)`);
    return;
  }
  console.log("usage: generate-wallet <path> | simulate-open [pool] [sizeSol] [equity] | simulate-close [pool] | simulate-swap <mint> <amountRaw> | positions | maintain [--send] | test-roundtrip [pool] [--send]");
  void connection;
}

main().catch((e) => {
  console.error(`${e.name === "GuardError" ? "GUARD REFUSED" : "error"}: ${e.message}`);
  if (process.env.DEBUG) console.error(e.stack);
  process.exit(1);
});
