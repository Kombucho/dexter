import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

/**
 * Reader for the committed corpus: seed/*.json and validation/*.json.
 *
 * A deploy ships each folder as one gzipped pack (.pack/<dir>.json.gz, written by
 * scripts/pack-corpus.ts before `next build`), so every function carries ~10MB instead of
 * ~65MB of loose files (Vercel bills function storage per copy). Without a pack (dev, scripts,
 * a build that skipped the pack step) it reads the folders, so local edits show up live.
 */

export type CorpusDir = "seed" | "validation";

// Hidden from build tracing: the fallback reads loose folders the deploy deliberately leaves out.
const ROOT = path.join(/* turbopackIgnore: true */ process.cwd());
const packs = new Map<CorpusDir, Record<string, string> | null>();

function pack(dir: CorpusDir): Record<string, string> | null {
  if (!packs.has(dir)) {
    let p: Record<string, string> | null = null;
    if (process.env.NODE_ENV === "production") {
      try {
        p = JSON.parse(gunzipSync(readFileSync(path.join(ROOT, ".pack", `${dir}.json.gz`))).toString("utf8"));
      } catch {
        /* no pack: read the folder */
      }
    }
    packs.set(dir, p);
  }
  return packs.get(dir)!;
}

/** Raw text of one corpus file. Throws when it isn't there, like readFileSync. */
export function readCorpus(dir: CorpusDir, file: string): string {
  const p = pack(dir);
  if (!p) return readFileSync(path.join(ROOT, dir, file), "utf8");
  const text = p[file];
  if (text === undefined) throw new Error(`ENOENT: ${dir}/${file} is not in the corpus pack`);
  return text;
}

export function readCorpusJson<T = unknown>(dir: CorpusDir, file: string): T {
  return JSON.parse(readCorpus(dir, file)) as T;
}

export function corpusHas(dir: CorpusDir, file: string): boolean {
  const p = pack(dir);
  return p ? file in p : existsSync(path.join(ROOT, dir, file));
}

/** Top-level .json file names in a corpus folder. */
export function listCorpus(dir: CorpusDir): string[] {
  const p = pack(dir);
  if (p) return Object.keys(p);
  try {
    return readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
}
