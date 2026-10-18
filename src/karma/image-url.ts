/**
 * Coin images from pump.fun often point at a public IPFS gateway (ipfs.io), which has been failing
 * (certificate errors, 2026-10-15). pump.fun's own gateway serves the same content: any IPFS address,
 * whatever gateway it names, is rewritten to it. Other URLs pass through unchanged.
 */
const GATEWAY = "https://pump.mypinata.cloud/ipfs/";

export function imageUrl(src: string | null | undefined): string | null {
  if (!src) return null;
  if (src.startsWith("ipfs://")) return GATEWAY + src.slice("ipfs://".length).replace(/^ipfs\//, "");
  const m = src.match(/^https?:\/\/[^/]+\/ipfs\/(.+)$/);
  return m ? GATEWAY + m[1] : src;
}
