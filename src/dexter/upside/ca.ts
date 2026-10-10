/**
 * Contract-address post classifier.
 *
 * Approach adapted from hypebiscus-quickdraw `worker/src/jev.ts`
 * (https://github.com/hypebiscus/hypebiscus-quickdraw), MIT License.
 * This file is a reimplementation for Dexter: no source from that repository is copied.
 *
 * X posts come from the API v2 collector when X_BEARER_TOKEN is set
 * (see x.ts). DEXTER_X_POSTS_JSONL is the fallback and the cache the collector
 * appends to. Pump.fun callouts are positions, not post text, so they are not
 * classified here. Mention velocity and the organic/shill split are computed
 * in code from the per-post judgments.
 */

import { readFileSync } from "node:fs";
import { checkQuestion, checkState } from "./hygiene";
import type { RubricQuestion } from "../../karma/quant/types";
import { collectCaPosts } from "./x";

export type AddressRole = "token_promo" | "token_neutral" | "wallet" | "scam_prompt" | "unclear";

export interface CaJudgment {
  address_role: AddressRole;
  shill_intensity: 0 | 1 | 2 | 3;
  phishing_p: number;
  source: "heuristic" | "jev";
}

export interface SocialPost {
  id: string;
  t: number;
  text: string;
  author?: string | null;
  mint?: string;
}

export interface SocialSource {
  /** Posts whose text contains the mint and whose timestamp is at or before t0. */
  posts(mint: string, t0: number): Promise<SocialPost[]>;
}

export interface CaAggregate {
  n: number;
  mention_velocity_per_h: number;
  organic_share: number | null;
  shill_share: number | null;
  mean_phishing_p: number | null;
  mean_shill_intensity: number | null;
}

/** One judgment each. The score question has four anchors. */
export const CA_QUESTIONS: Record<string, RubricQuestion> = {
  address_role: {
    type: "choice",
    instructions: "In this post, what role does the coin address play?",
    criteria: {
      token_promo: "The post is promoting the token",
      token_neutral: "The post mentions the token without a sales pitch",
      wallet: "The address is presented as a wallet, not as the token",
      scam_prompt: "The post asks the reader to connect, import, or send to a wallet, or to claim",
      unclear: "The role of the address is not clear",
    },
  },
  shill_intensity: {
    type: "score",
    instructions: "How hard does this post push the reader to buy?",
    criteria: ["0 none: no buy pressure", "1 mild: a mention with light enthusiasm", "2 strong: explicit buy language", "3 urgent: last chance, guaranteed multiple, or all-caps push"],
  },
  phishing: {
    type: "noul",
    instructions: "Is this post a phishing or impersonation attempt?",
    criteria: { true: "It impersonates a project, exchange, or admin, or it asks for a secret or a wallet connection", false: "It does not" },
  },
};

const SCAM = [/seed phrase/i, /private key/i, /secret phrase/i, /mnemonic/i, /connect (your )?wallet/i, /validate (your )?wallet/i, /import (your )?wallet/i, /claim (your )?airdrop/i, /limited claim/i, /send .{0,40}sol to/i];
const IMPERSONATION = [/official support/i, /admin will/i, /\bbinance\b/i, /\belon\b/i, /vitalik/i, /solana team/i, /never dm/i];
const PROMO = [/\bbuy\b/i, /\bape\b/i, /\bmoon\b/i, /100x/i, /\bgem\b/i, /don't miss/i, /dont miss/i, /just launched/i, /last chance/i, /\bca\b/i, /pumping/i];
const WALLET = [/dev wallet/i, /my wallet/i, /send to/i, /wallet address/i];

export function heuristicJudgment(text: string): CaJudgment {
  const scam = SCAM.some((r) => r.test(text));
  const impersonation = IMPERSONATION.some((r) => r.test(text));
  const promoHits = PROMO.reduce((n, r) => n + (r.test(text) ? 1 : 0), 0);
  const wallet = WALLET.some((r) => r.test(text));
  let shill: 0 | 1 | 2 | 3 = 0;
  if (promoHits >= 3 || /100x|last chance/i.test(text)) shill = 3;
  else if (promoHits >= 2) shill = 2;
  else if (promoHits >= 1) shill = 1;
  let address_role: AddressRole = "unclear";
  if (scam) address_role = "scam_prompt";
  else if (wallet && shill === 0) address_role = "wallet";
  else if (shill >= 1) address_role = "token_promo";
  else if (text.trim().length > 0) address_role = "token_neutral";
  const phishing_p = scam ? 0.85 : impersonation ? 0.7 : shill >= 2 ? 0.15 : 0.05;
  return { address_role, shill_intensity: shill, phishing_p, source: "heuristic" };
}

export interface JevLike {
  answers?: Record<string, { noul?: number; choice?: string; score?: number }>;
}

/** Map a Jev score answer onto 0..3. Values already on 0..3 are rounded; fractions in 0..1 are scaled. */
export function intensityFromScore(score: number | undefined): 0 | 1 | 2 | 3 | null {
  if (score === undefined || !Number.isFinite(score)) return null;
  const n = score <= 1 ? Math.round(score * 3) : Math.round(score);
  return Math.min(3, Math.max(0, n)) as 0 | 1 | 2 | 3;
}

const ROLES: AddressRole[] = ["token_promo", "token_neutral", "wallet", "scam_prompt", "unclear"];

export function judgmentFromJev(j: JevLike | null): CaJudgment | null {
  if (!j?.answers) return null;
  const role = j.answers.address_role?.choice;
  const shill = intensityFromScore(j.answers.shill_intensity?.score);
  const phish = j.answers.phishing?.noul;
  if (!role || !ROLES.includes(role as AddressRole) || shill === null || typeof phish !== "number") return null;
  return { address_role: role as AddressRole, shill_intensity: shill, phishing_p: Math.min(1, Math.max(0, phish)), source: "jev" };
}

export function caQuestionErrors(): string[] {
  const errors: string[] = [];
  for (const [name, q] of Object.entries(CA_QUESTIONS)) errors.push(...checkQuestion(name, q));
  return errors;
}

/** State for one post. The mint string is included so Jev can see it; counts are not asked of Jev. */
export function caState(post: SocialPost, mint: string): Record<string, unknown> {
  return { mint, post_text: post.text.slice(0, 500), author: post.author ?? null };
}

export async function classifyPost(post: SocialPost, mint: string, ask: ((state: unknown, questions: Record<string, RubricQuestion>) => Promise<JevLike | null>) | null): Promise<CaJudgment> {
  const fallback = heuristicJudgment(post.text);
  if (!ask) return fallback;
  const state = caState(post, mint);
  const stateErrors = checkState(state);
  const qErrors = caQuestionErrors();
  if (stateErrors.length || qErrors.length) return fallback;
  const jev = await ask(state, CA_QUESTIONS).catch(() => null);
  return judgmentFromJev(jev) ?? fallback;
}

/** Velocity and the organic/shill split. Posts after t0 are dropped here even if a source leaked them. */
export function aggregateCa(judged: { t: number; judgment: CaJudgment }[], t0: number, windowS = 3600): CaAggregate {
  const xs = judged.filter((j) => j.t <= t0 && j.t > t0 - windowS);
  const n = xs.length;
  const tokenish = xs.filter((j) => j.judgment.address_role === "token_promo" || j.judgment.address_role === "token_neutral");
  const organic = tokenish.filter((j) => j.judgment.address_role === "token_neutral").length;
  const shill = xs.filter((j) => j.judgment.shill_intensity >= 2 || j.judgment.address_role === "token_promo").length;
  return {
    n,
    mention_velocity_per_h: n / (windowS / 3600),
    organic_share: tokenish.length ? organic / tokenish.length : null,
    shill_share: n ? shill / n : null,
    mean_phishing_p: n ? xs.reduce((s, j) => s + j.judgment.phishing_p, 0) / n : null,
    mean_shill_intensity: n ? xs.reduce((s, j) => s + j.judgment.shill_intensity, 0) / n : null,
  };
}

export function jsonlSocialSource(file: string): SocialSource {
  return {
    async posts(mint, t0) {
      let text = "";
      try {
        text = readFileSync(file, "utf8");
      } catch {
        return [];
      }
      const out: SocialPost[] = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const j = JSON.parse(line) as SocialPost;
          if (j.mint !== mint || !(j.t <= t0) || typeof j.text !== "string" || !j.text.includes(mint)) continue;
          out.push({ id: String(j.id ?? `${j.t}`), t: j.t, text: j.text, author: j.author ?? null, mint });
        } catch {
          /* skip a bad line */
        }
      }
      return out;
    },
  };
}

/**
 * API search when a bearer token is set, otherwise the JSONL file, and the
 * file as well when the API returns nothing. Null only when both are unset.
 */
export function socialSourceFromEnv(): SocialSource | null {
  const file = process.env.DEXTER_X_POSTS_JSONL;
  const token = process.env.X_BEARER_TOKEN;
  if (!file && !token) return null;
  return {
    async posts(mint, t0) {
      const fromFile = file ? await jsonlSocialSource(file).posts(mint, t0) : [];
      if (!token) return fromFile;
      const api = await collectCaPosts(mint, t0).catch(() => null);
      const fromApi = api?.posts ?? [];
      if (!fromApi.length) return fromFile;
      const seen = new Set(fromApi.map((p) => p.id));
      return [...fromApi, ...fromFile.filter((p) => !seen.has(p.id))];
    },
  };
}
