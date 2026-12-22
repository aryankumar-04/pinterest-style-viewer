/**
 * Pure-TypeScript SymSpell-style spelling corrector mirroring search-helper/app/spellcheck.py.
 * Kept intentionally identical in rules, distance metric, and tie-breaking for Python/JS parity.
 */

const TIER_GENERAL = 0;
const TIER_VISUAL = 1;
const TIER_LIBRARY = 2;

const ALPHA_RE = /^[a-z]+$/;
const SEGMENT_RE = /"[^"]*"|[^\s"]+/g;
const TOKEN_EDGE_RE =
  /^([^A-Za-z0-9\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u00FF]*)([A-Za-z0-9\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u00FF]+)([^A-Za-z0-9\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u00FF]*)$/;

const MAX_INDEXED_DELETE_LEN = 24;

export function foldForSpell(text: string): string {
  if (!text) return '';
  return text
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function maxEditDistanceFor(word: string): number {
  const n = word.length;
  if (n < 4) return 0;
  if (n <= 6) return 1;
  return 2;
}

export function osaDistance(a: string, b: string, maxDist: number): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (la === 0) return lb;
  if (lb === 0) return la;

  let prev2 = new Array<number>(lb + 1).fill(0);
  let prev1 = new Array<number>(lb + 1);
  let curr = new Array<number>(lb + 1).fill(0);
  for (let j = 0; j <= lb; j += 1) {
    prev1[j] = j;
  }

  for (let i = 1; i <= la; i += 1) {
    curr[0] = i;
    let rowMin = i;
    const ca = a[i - 1];
    for (let j = 1; j <= lb; j += 1) {
      const cb = b[j - 1];
      const cost = ca === cb ? 0 : 1;
      let val = Math.min(prev1[j] + 1, curr[j - 1] + 1, prev1[j - 1] + cost);
      if (i > 1 && j > 1 && ca === b[j - 2] && a[i - 2] === cb) {
        const swapVal = prev2[j - 2] + 1;
        if (swapVal < val) val = swapVal;
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev2;
    prev2 = prev1;
    prev1 = curr;
    curr = tmp;
  }

  return prev1[lb];
}

function generateDeletes(tail: string, maxDist: number): Set<string> {
  const deletes = new Set<string>();
  if (maxDist <= 0 || !tail) return deletes;
  let frontier = new Set<string>([tail]);
  for (let d = 0; d < maxDist; d += 1) {
    const nextFrontier = new Set<string>();
    for (const item of frontier) {
      if (item.length <= 1) continue;
      for (let idx = 0; idx < item.length; idx += 1) {
        const deleted = item.slice(0, idx) + item.slice(idx + 1);
        if (!deletes.has(deleted)) {
          deletes.add(deleted);
          nextFrontier.add(deleted);
        }
      }
    }
    frontier = nextFrontier;
    if (frontier.size === 0) break;
  }
  return deletes;
}

interface VocabInfo {
  tier: number;
  count: number;
}

interface ScoredCandidate {
  dist: number;
  negTier: number;
  negCount: number;
  word: string;
}

export class SpellChecker {
  private readonly vocab = new Map<string, VocabInfo>();
  private readonly deletes = new Map<string, Map<string, string[]>>();

  constructor(
    libraryCounts: Record<string, number> | Map<string, number>,
    visualWords: Iterable<string> = [],
    generalWords: Iterable<string> = [],
  ) {
    for (const raw of generalWords) {
      const w = foldForSpell(raw);
      if (w.length >= 2 && ALPHA_RE.test(w)) {
        this.addVocabEntry(w, TIER_GENERAL, 1);
      }
    }

    for (const raw of visualWords) {
      const w = foldForSpell(raw);
      if (w.length >= 2 && ALPHA_RE.test(w)) {
        this.addVocabEntry(w, TIER_VISUAL, 1);
      }
    }

    const entries =
      libraryCounts instanceof Map ? libraryCounts.entries() : Object.entries(libraryCounts);
    for (const [raw, count] of entries) {
      const w = foldForSpell(raw);
      if (w.length >= 2 && ALPHA_RE.test(w)) {
        this.addVocabEntry(w, TIER_LIBRARY, Math.max(1, Math.trunc(count)));
      }
    }

    for (const word of this.vocab.keys()) {
      const n = word.length;
      if (n < 4 || n > MAX_INDEXED_DELETE_LEN) continue;
      const first = word[0];
      const tail = word.slice(1);
      const maxD = maxEditDistanceFor(word);
      let bucket = this.deletes.get(first);
      if (!bucket) {
        bucket = new Map<string, string[]>();
        this.deletes.set(first, bucket);
      }
      this.pushDelete(bucket, tail, word);
      for (const deleted of generateDeletes(tail, maxD)) {
        this.pushDelete(bucket, deleted, word);
      }
    }
  }

  private pushDelete(bucket: Map<string, string[]>, key: string, word: string): void {
    const existing = bucket.get(key);
    if (existing) {
      existing.push(word);
    } else {
      bucket.set(key, [word]);
    }
  }

  private addVocabEntry(word: string, tier: number, count: number): void {
    const prev = this.vocab.get(word);
    if (!prev) {
      this.vocab.set(word, { tier, count });
      return;
    }
    if (tier > prev.tier) {
      this.vocab.set(word, { tier, count });
    } else if (tier === prev.tier && count > prev.count) {
      this.vocab.set(word, { tier, count });
    }
  }

  private collectCandidates(
    word: string,
    maxDist: number,
    minTier: number,
  ): ScoredCandidate[] {
    const bucket = this.deletes.get(word[0]);
    if (!bucket) return [];

    const tail = word.slice(1);
    const probeKeys = new Set<string>([tail]);
    if (maxDist > 0) {
      for (const d of generateDeletes(tail, maxDist)) {
        probeKeys.add(d);
      }
    }

    const seen = new Set<string>();
    const scored: ScoredCandidate[] = [];
    const wlen = word.length;

    for (const key of probeKeys) {
      const list = bucket.get(key);
      if (!list) continue;
      for (const cand of list) {
        if (seen.has(cand) || cand === word) continue;
        seen.add(cand);
        if (Math.abs(cand.length - wlen) > maxDist) continue;
        const info = this.vocab.get(cand);
        if (!info || info.tier < minTier) continue;
        const dist = osaDistance(word, cand, maxDist);
        if (dist <= maxDist) {
          scored.push({ dist, negTier: -info.tier, negCount: -info.count, word: cand });
        }
      }
    }

    scored.sort((a, b) => {
      if (a.dist !== b.dist) return a.dist - b.dist;
      if (a.negTier !== b.negTier) return a.negTier - b.negTier;
      if (a.negCount !== b.negCount) return a.negCount - b.negCount;
      return a.word < b.word ? -1 : a.word > b.word ? 1 : 0;
    });

    return scored;
  }

  correctWord(rawWord: string): string | null {
    const word = foldForSpell(rawWord);
    if (word.length < 4 || !ALPHA_RE.test(word)) return null;
    if (this.vocab.has(word)) return null;

    const maxDist = maxEditDistanceFor(word);
    // Only propose searchable library/visual words (general words protect ordinary English from wrong fixes).
    const candidates = this.collectCandidates(word, maxDist, TIER_VISUAL);
    if (candidates.length > 0) {
      return candidates[0].word;
    }
    return this.splitWord(word);
  }

  splitWord(word: string): string | null {
    const n = word.length;
    if (n < 6 || !ALPHA_RE.test(word) || this.vocab.has(word)) return null;

    let best: { negTierSum: number; negCountSum: number; left: string; right: string } | null =
      null;

    for (let i = 3; i <= n - 3; i += 1) {
      const left = word.slice(0, i);
      const right = word.slice(i);
      const lInfo = this.vocab.get(left);
      const rInfo = this.vocab.get(right);
      if (!lInfo || !rInfo) continue;
      if (lInfo.tier < TIER_VISUAL || rInfo.tier < TIER_VISUAL) continue;

      const negTierSum = -(lInfo.tier + rInfo.tier);
      const negCountSum = -(lInfo.count + rInfo.count);
      if (
        !best ||
        negTierSum < best.negTierSum ||
        (negTierSum === best.negTierSum && negCountSum < best.negCountSum) ||
        (negTierSum === best.negTierSum &&
          negCountSum === best.negCountSum &&
          (left < best.left || (left === best.left && right < best.right)))
      ) {
        best = { negTierSum, negCountSum, left, right };
      }
    }

    return best ? `${best.left} ${best.right}` : null;
  }

  suggestFuzzy(rawWord: string, limit = 5): { word: string; count: number }[] {
    const word = foldForSpell(rawWord);
    if (word.length < 4 || !ALPHA_RE.test(word)) return [];
    const maxDist = maxEditDistanceFor(word);
    const candidates = this.collectCandidates(word, maxDist, TIER_VISUAL);
    return candidates
      .slice(0, Math.max(1, limit))
      .map((c) => ({ word: c.word, count: -c.negCount }));
  }

  correctQuery(rawQuery: string): string | null {
    const trimmed = rawQuery.trim();
    if (!trimmed) return null;
    const segments = trimmed.match(SEGMENT_RE);
    if (!segments || segments.length === 0) return null;

    // Step 1: extra-space join for adjacent unquoted alpha words (e.g. "sun set" -> "sunset")
    const merged: string[] = [];
    let changed = false;
    let i = 0;
    while (i < segments.length) {
      const seg = segments[i];
      if (
        i + 1 < segments.length &&
        !seg.startsWith('"') &&
        !segments[i + 1].startsWith('"')
      ) {
        const m1 = TOKEN_EDGE_RE.exec(seg);
        const m2 = TOKEN_EDGE_RE.exec(segments[i + 1]);
        if (m1 && m2 && !m1[3] && !m2[1]) {
          const w1 = foldForSpell(m1[2]);
          const w2 = foldForSpell(m2[2]);
          if (ALPHA_RE.test(w1) && ALPHA_RE.test(w2)) {
            const joined = w1 + w2;
            const jInfo = this.vocab.get(joined);
            if (
              jInfo &&
              jInfo.tier >= TIER_VISUAL &&
              (!this.vocab.has(w1) || !this.vocab.has(w2))
            ) {
              merged.push(`${m1[1]}${joined}${m2[3]}`);
              changed = true;
              i += 2;
              continue;
            }
          }
        }
      }
      merged.push(seg);
      i += 1;
    }

    // Step 2: correct each eligible unquoted word independently
    const out: string[] = [];
    for (const seg of merged) {
      if (seg.startsWith('"') && seg.endsWith('"') && seg.length >= 2) {
        out.push(seg);
        continue;
      }
      const m = TOKEN_EDGE_RE.exec(seg);
      if (!m) {
        out.push(seg);
        continue;
      }
      const prefix = m[1];
      const core = m[2];
      const suffix = m[3];
      const folded = foldForSpell(core);
      if (folded.length < 4 || !ALPHA_RE.test(folded)) {
        out.push(seg);
        continue;
      }
      const fixed = this.correctWord(folded);
      if (fixed !== null && fixed !== folded) {
        out.push(`${prefix}${fixed}${suffix}`);
        changed = true;
      } else {
        out.push(seg);
      }
    }

    return changed ? out.join(' ') : null;
  }
}
