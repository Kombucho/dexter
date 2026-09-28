import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const DLMM = require("@meteora-ag/dlmm");
const { Connection, PublicKey } = require("@solana/web3.js");
const conn = new Connection(`https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`);
const pool = await DLMM.create(conn, new PublicKey("HokwvDBVQrqJ2nRCZbybdqE8x35fHkKoXDBFMLNQL9Jy"));
const a = await pool.getActiveBin();
console.log("active", a.binId, a.pricePerToken, pool.lbPair.binStep, pool.tokenX.publicKey.toBase58(), pool.tokenY.publicKey.toBase58());
