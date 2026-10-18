import { pumpFetch } from "../callouts";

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
}

/** An X handle the profile's bio points at ("x.com/Name", "twitter.com/Name"), or null. */
export function xFromBio(bio: string | null | undefined): string | null {
  const m = (bio ?? "").match(/(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\/@?([A-Za-z0-9_]{1,15})\b/i);
  return m && !["home", "i", "intent", "share", "search"].includes(m[1].toLowerCase()) ? m[1] : null;
}

export async function fetchPumpProfile(wallet: string): Promise<PumpIdentity | null> {
  const res = await pumpFetch(`https://frontend-api-v3.pump.fun/users/${wallet}`).catch(() => null);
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
    banned: !!j.is_banned,
    is_pump_user: !!j.is_pump_user,
    checked_at: Math.floor(Date.now() / 1000),
  };
}
