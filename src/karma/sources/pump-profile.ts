import { pumpFetch } from "../callouts";
import { gmgnGet } from "./gmgn";

/**
 * The pump.fun profile behind a wallet: X handle, follower count, bio, avatar, ban status. The X handle is the
 * one the account linked through pump.fun's own X sign-in, so it's the wallet's declared identity, not a guess.
 * One keyless request; null when the wallet has no pump.fun account (404) or pump.fun is unreachable.
 */
export interface PumpIdentity {
  username: string | null;
  x_username: string | null;
  followers: number | null;
  bio: string | null;
  avatar_url: string | null;
  /** An X handle written in the bio (x.com/…, twitter.com/…): self-reported, not verified like x_username. */
  x_in_bio?: string | null;
  /** pump.fun banned this account. A signal in itself, and shown on the card. */
  banned: boolean;
  is_pump_user: boolean;
  checked_at: number;
  /** "pump": read from pump.fun's Developer API (kept with the report since 3 Nov 2026). */
  source?: "pump" | "gmgn";
}

/** An X handle the profile's bio points at ("x.com/Name", "twitter.com/Name"), or null. */
export function xFromBio(bio: string | null | undefined): string | null {
  const m = (bio ?? "").match(/(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\/@?([A-Za-z0-9_]{1,15})\b/i);
  return m && !["home", "i", "intent", "share", "search"].includes(m[1].toLowerCase()) ? m[1] : null;
}

/**
 * pump.fun refused (Cloudflare since 22 Oct 2026): the X account the owner bound to the wallet on GMGN, laid over the
 * profile Karma already had (its pump.fun name, avatar and bio stay). Nothing bound and nothing on file: null.
 */
async function gmgnIdentity(wallet: string, prior: PumpIdentity | null): Promise<PumpIdentity | null> {
  const d = await gmgnGet<{ common?: { twitter_username?: string; twitter_bind?: boolean; twitter_fans_num?: number; avatar?: string } }>(
    "/v1/user/wallet_stats", { chain: "sol", wallet_address: wallet, period: "7d" },
  ).catch(() => null);
  const c = d?.common;
  const x = c?.twitter_bind && c.twitter_username ? c.twitter_username : null;
  if (!x) return prior;
  const base: PumpIdentity = prior ?? { username: null, x_username: null, followers: null, bio: null, avatar_url: null, banned: false, is_pump_user: false, checked_at: 0 };
  return { ...base, source: base.source === "pump" ? "pump" : "gmgn", x_username: base.x_username ?? x, followers: base.followers ?? c?.twitter_fans_num ?? null, avatar_url: base.avatar_url ?? c?.avatar ?? null, checked_at: Math.floor(Date.now() / 1000) };
}

export async function fetchPumpProfile(wallet: string, prior: PumpIdentity | null = null): Promise<PumpIdentity | null> {
  const res = await pumpFetch(`https://frontend-api-v3.pump.fun/users/${wallet}`).catch(() => null);
  if (res?.status === 403) return gmgnIdentity(wallet, prior);
  if (!res?.ok) return null;
  const j = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!j) return null;
  return {
    username: (j.username as string) ?? null,
    x_username: (j.x_username as string) ?? null,
    followers: typeof j.followers === "number" ? j.followers : null,
    bio: ((j.bio as string) ?? "").trim() || null,
    x_in_bio: xFromBio(j.bio as string),
    avatar_url: (j.profile_image as string) ?? null,
    // pump.fun's API terms (8.6) forbid showing that pump.fun restricted an account: the ban flag is no longer shown.
    banned: false,
    is_pump_user: !!j.is_pump_user,
    checked_at: Math.floor(Date.now() / 1000),
    source: "pump",
  };
}
