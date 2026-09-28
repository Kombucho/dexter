import { createRequire } from "node:module";
import { lpOwners, pools, WSOL } from "../meteora";
import { closePosition, connection, getPositions, openSolSidedSpot, simulate, swapTokenToSol, type Built } from "./executor";
import { botPubkey, generate } from "./wallet";

/**
 * `npm run lp:live -- <command>`: build + guard + SIMULATE only. There is deliberately no send command.
 *   generate-wallet <path>                   new bot keypair file (0600), prints the public address only
 *   simulate-open [pool] [sizeSol] [equity]  SOL-sided Spot open as the bot (default: busiest SOL pool, 0.5 of 5 SOL)
 *   simulate-close [pool]                    close a REAL position someone holds in the pool, simulated as its owner
 *   simulate-swap <mint> <amountRaw>         token → SOL through Jupiter, as the bot
 *   positions                                the bot's open positions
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
    const pool = a[0] ?? (await busiestPool()).address;
    const b = await openSolSidedSpot(pool, Number(a[1] ?? 0.5), actor(), { equitySol: Number(a[2] ?? 5), openCount: 0 });
    return show(await simulate(b));
  }
  if (cmd === "simulate-close") {
    const pool = a[0] ?? (await busiestPool()).address;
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
  console.log("usage: generate-wallet <path> | simulate-open [pool] [sizeSol] [equity] | simulate-close [pool] | simulate-swap <mint> <amountRaw> | positions");
  void connection;
}

main().catch((e) => {
  console.error(`${e.name === "GuardError" ? "GUARD REFUSED" : "error"}: ${e.message}`);
  if (process.env.DEBUG) console.error(e.stack);
  process.exit(1);
});
