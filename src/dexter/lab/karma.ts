import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Karma's calibrated wallet grades (~389 graded callers in Karma's validation/), read straight from the Karma
 * repo. Karma's finding: picking doesn't persist, integrity does (dumping into the crash), so a graded wallet
 * carries a real prior. Coverage of arbitrary buyers is expected to be thin (holder↔caller overlap ~0.04%).
 */
const KARMA_DIR = process.env.KARMA_DIR ?? path.join(process.env.HOME ?? "", "Desktop", "03_Code", "Karma");

export interface KarmaGrade {
  karma: number;
  grade: string;
  dump_vs_market: number | null;
  rug_vs_market: number | null;
}

let index: Map<string, KarmaGrade> | null = null;

export function karmaGrade(wallet: string): KarmaGrade | null {
  if (!index) {
    index = new Map();
    try {
      const dir = path.join(KARMA_DIR, "validation");
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".json")) continue;
        try {
          const j = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
          if (j.wallet && j.trust?.grade)
            index.set(j.wallet, { karma: j.trust.karma, grade: j.trust.grade, dump_vs_market: j.trust.dump_vs_market ?? null, rug_vs_market: j.trust.rug_vs_market ?? null });
        } catch {}
      }
    } catch {}
  }
  return index.get(wallet) ?? null;
}
