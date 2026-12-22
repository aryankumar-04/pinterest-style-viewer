/**
 * In-browser library suggestion vocabulary and spellchecker for Basic mode (helper off).
 * Mirrors the helper's ranking rules while intentionally omitting visual terms.
 */

import commonEnglishData from '../data/common_english.json';
import visualTermsList from '../data/visual_terms.json';
import type { PinSidecarMeta, SearchSuggestion } from '../types/search';
import { SpellChecker } from '../utils/spelling';

const PHRASE_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'in',
  'is', 'it', 'of', 'on', 'or', 'that', 'the', 'to', 'was', 'were', 'with',
  'about', 'after', 'all', 'also', 'any', 'been', 'before', 'being', 'but',
  'can', 'com', 'could', 'did', 'does', 'get', 'got', 'had', 'have', 'her',
  'here', 'him', 'his', 'how', 'http', 'https', 'into', 'its', 'just', 'like',
  'more', 'most', 'my', 'not', 'now', 'off', 'our', 'out', 'over', 'pin',
  'pins', 'pinterest', 'quick', 'read', 'save', 'saved', 'saves', 'see', 'she',
  'some', 'than', 'their', 'them', 'then', 'there', 'these', 'they', 'this',
  'those', 'through', 'too', 'very', 'via', 'vs', 'what', 'when', 'where',
  'which', 'while', 'who', 'why', 'will', 'would', 'www', 'you', 'your',
]);

const BOILERPLATE_SEGMENTS = new Set([
  'saved pins',
  'quick saves',
  'pin',
  'pins',
  'pinterest',
  'read more',
  'daily mail online',
]);

const URL_RE = /https?:\/\/\S+|www\.\S+/gi;
const HANDLE_RE = /@\w+/g;
const TOKEN_RE = /[0-9\p{L}']+/gu;
const ALPHA_RE = /\p{L}+/gu;
const PURE_DIGIT_RE = /^\d+$/;
const NAME_BOOST_FACTOR = 2.0;

function foldText(input: string): string {
  if (!input) return '';
  return input
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
}

function cleanText(text: string): string {
  if (!text) return '';
  return text.replace(URL_RE, ' ').replace(HANDLE_RE, ' ').replace(/\s+/g, ' ').trim();
}

function extractRawTokens(text: string): string[] {
  const matches = text.match(TOKEN_RE);
  if (!matches) return [];
  const out: string[] = [];
  for (const tok of matches) {
    const stripped = tok.replace(/^'+|'+$/g, '');
    if (stripped) out.push(stripped);
  }
  return out;
}

function isTitleWord(rawTok: string): boolean {
  if (rawTok.length < 2) return false;
  const first = rawTok[0];
  const rest = rawTok.slice(1);
  if (first !== first.toUpperCase() || first === first.toLowerCase()) return false;
  if (rawTok.length > 2 && rawTok === rawTok.toUpperCase()) return false;
  return rest === rest.toLowerCase();
}

function isValidPhrase(foldedTokens: string[]): boolean {
  if (foldedTokens.length === 0 || foldedTokens.length > 5) return false;
  if (PHRASE_STOPWORDS.has(foldedTokens[0]) || PHRASE_STOPWORDS.has(foldedTokens[foldedTokens.length - 1])) {
    return false;
  }
  if (foldedTokens.every((t) => PURE_DIGIT_RE.test(t))) return false;
  if (foldedTokens[0].length < 2 || foldedTokens[foldedTokens.length - 1].length < 2) return false;
  const joined = foldedTokens.join(' ');
  if (BOILERPLATE_SEGMENTS.has(joined)) return false;
  return joined.length >= 2 && joined.length <= 64;
}

interface VocabEntry {
  text: string;
  folded: string;
  words: string[];
  count: number;
  nameLike: boolean;
  rankScore: number;
}

let cachedCommonEnglishWords: string[] | null = null;
let cachedVisualSpellWords: string[] | null = null;

function getCommonEnglishWords(): string[] {
  if (cachedCommonEnglishWords === null) {
    cachedCommonEnglishWords = Array.isArray(commonEnglishData?.words)
      ? commonEnglishData.words
      : [];
  }
  return cachedCommonEnglishWords;
}

function getVisualSpellWords(): string[] {
  if (cachedVisualSpellWords === null) {
    const set = new Set<string>();
    if (Array.isArray(visualTermsList)) {
      for (const term of visualTermsList) {
        if (typeof term !== 'string') continue;
        for (const tok of foldText(term).split(/\s+/)) {
          if (tok.length >= 2 && /^[a-z]+$/.test(tok)) {
            set.add(tok);
          }
        }
      }
    }
    cachedVisualSpellWords = Array.from(set);
  }
  return cachedVisualSpellWords;
}

let entries: VocabEntry[] = [];
let wordToIndices = new Map<string, number[]>();
// Lazily constructed on first Basic-mode use so Smart-mode startup pays zero SpellChecker cost.
let basicSpellchecker: SpellChecker | null = null;
let indexedMetaCount = -1;

export function rebuildBasicSuggestions(metaList: PinSidecarMeta[]): void {
  if (metaList.length === indexedMetaCount && metaList.length > 0) {
    return;
  }

  const phraseCounts = new Map<string, number>();
  const phraseNameHits = new Set<string>();
  const wordDocCounts = new Map<string, number>();

  for (const meta of metaList) {
    const itemPhrases = new Set<string>();
    const itemNamePhrases = new Set<string>();
    const itemWords = new Set<string>();

    const recordWords = (foldedToks: string[]) => {
      for (const ft of foldedToks) {
        if (ft.length >= 2 && !PURE_DIGIT_RE.test(ft)) {
          itemWords.add(ft);
        }
      }
    };

    if (meta.board) {
      const rawToks = extractRawTokens(cleanText(meta.board));
      const foldedToks = rawToks.map(foldText);
      recordWords(foldedToks);
      if (foldedToks.length <= 5 && isValidPhrase(foldedToks)) {
        itemPhrases.add(foldedToks.join(' '));
      }
    }

    if (meta.search_text) {
      for (const seg of meta.search_text.split('|')) {
        const rawToks = extractRawTokens(cleanText(seg));
        const foldedToks = rawToks.map(foldText);
        if (foldedToks.length === 0) continue;
        recordWords(foldedToks);
        if (foldedToks.length <= 5 && isValidPhrase(foldedToks)) {
          const key = foldedToks.join(' ');
          itemPhrases.add(key);
          if (rawToks.length >= 2 && isTitleWord(rawToks[0]) && isTitleWord(rawToks[1])) {
            itemNamePhrases.add(key);
          }
        }
      }
    }

    for (const field of [meta.title, meta.description, meta.alt_text]) {
      if (!field) continue;
      const cleaned = cleanText(field);
      if (!cleaned) continue;
      const rawToks = extractRawTokens(cleaned);
      if (rawToks.length === 0) continue;
      const foldedToks = rawToks.map(foldText);
      recordWords(foldedToks);

      const isLongSentence = rawToks.length > 8 || cleaned.length > 60;
      for (const len of [1, 2, 3]) {
        if (len > rawToks.length) break;
        for (let start = 0; start <= rawToks.length - len; start += 1) {
          const subRaw = rawToks.slice(start, start + len);
          const subFolded = foldedToks.slice(start, start + len);
          const nameLike = len >= 2 && subRaw.every(isTitleWord);
          if (isLongSentence && !nameLike) continue;
          if (!isValidPhrase(subFolded)) continue;
          const key = subFolded.join(' ');
          itemPhrases.add(key);
          if (nameLike) itemNamePhrases.add(key);
        }
      }
    }

    for (const p of itemPhrases) {
      phraseCounts.set(p, (phraseCounts.get(p) ?? 0) + 1);
    }
    for (const p of itemNamePhrases) {
      phraseNameHits.add(p);
    }
    for (const w of itemWords) {
      const alphaParts = w.match(ALPHA_RE);
      if (!alphaParts) continue;
      for (const part of alphaParts) {
        if (part.length >= 2) {
          wordDocCounts.set(part, (wordDocCounts.get(part) ?? 0) + 1);
        }
      }
    }
  }

  const nextEntries: VocabEntry[] = [];
  for (const [key, count] of phraseCounts.entries()) {
    const nameLike = phraseNameHits.has(key);
    nextEntries.push({
      text: key,
      folded: key,
      words: key.split(' '),
      count,
      nameLike,
      rankScore: count * (nameLike ? NAME_BOOST_FACTOR : 1.0),
    });
  }

  const nextWordMap = new Map<string, number[]>();
  for (let idx = 0; idx < nextEntries.length; idx += 1) {
    const seenW = new Set<string>();
    for (const w of nextEntries[idx].words) {
      if (w.length < 2 || seenW.has(w)) continue;
      seenW.add(w);
      const list = nextWordMap.get(w);
      if (list) {
        list.push(idx);
      } else {
        nextWordMap.set(w, [idx]);
      }
    }
  }

  entries = nextEntries;
  wordToIndices = nextWordMap;
  basicSpellchecker = new SpellChecker(
    wordDocCounts,
    getVisualSpellWords(),
    getCommonEnglishWords(),
  );
  indexedMetaCount = metaList.length;
}

export function resetBasicSuggestions(): void {
  entries = [];
  wordToIndices = new Map();
  basicSpellchecker = null;
  indexedMetaCount = -1;
}

export function getBasicSpellchecker(): SpellChecker {
  if (basicSpellchecker === null) {
    basicSpellchecker = new SpellChecker(
      {},
      getVisualSpellWords(),
      getCommonEnglishWords(),
    );
  }
  return basicSpellchecker;
}

export function queryBasicSuggestions(rawQuery: string, limit = 10): SearchSuggestion[] {
  const queryNorm = extractRawTokens(rawQuery).map(foldText).join(' ');
  if (!queryNorm || entries.length === 0) {
    return [];
  }

  const clampedLimit = Math.max(1, Math.min(20, limit));
  const bestTier = new Map<number, number>();
  const isMulti = queryNorm.includes(' ');

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.folded.startsWith(queryNorm)) {
      bestTier.set(i, 0);
    } else if (isMulti) {
      if (` ${entry.folded}`.includes(` ${queryNorm}`)) {
        bestTier.set(i, 1);
      }
    } else if (entry.words.some((w) => w.startsWith(queryNorm))) {
      bestTier.set(i, 1);
    }
  }

  const ranked = Array.from(bestTier.entries()).map(([idx, tier]) => ({
    tier,
    entry: entries[idx],
  }));

  ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (b.entry.rankScore !== a.entry.rankScore) return b.entry.rankScore - a.entry.rankScore;
    if (a.entry.folded.length !== b.entry.folded.length) {
      return a.entry.folded.length - b.entry.folded.length;
    }
    return a.entry.folded.localeCompare(b.entry.folded);
  });

  const exclude = new Set<string>();
  const out: SearchSuggestion[] = [];
  for (const row of ranked.slice(0, clampedLimit)) {
    exclude.add(row.entry.folded);
    out.push({
      text: row.entry.folded,
      type: 'library',
      count: row.entry.count,
    });
  }

  // Fuzzy fill if fewer than 3 matches (still no visual terms in Basic mode)
  if (out.length < 3) {
    const tokens = queryNorm.split(' ');
    const probeWord = tokens[tokens.length - 1];
    if (probeWord.length >= 4) {
      const fuzzy = getBasicSpellchecker().suggestFuzzy(probeWord, 6);
      const prefixHead = tokens.slice(0, -1).join(' ');
      for (const cand of fuzzy) {
        if (out.length >= clampedLimit) break;
        const phraseQuery = prefixHead ? `${prefixHead} ${cand.word}` : cand.word;
        let bestPhrase: string | null = null;
        let bestCount = cand.count;
        let bestScore = -1;

        for (const idx of wordToIndices.get(cand.word) ?? []) {
          const entry = entries[idx];
          if (exclude.has(entry.folded)) continue;
          if (prefixHead && !entry.folded.startsWith(phraseQuery)) continue;
          const score = entry.rankScore + (entry.folded.startsWith(phraseQuery) ? 1000 : 0);
          if (score > bestScore) {
            bestScore = score;
            bestPhrase = entry.folded;
            bestCount = entry.count;
          }
        }

        const chosen = bestPhrase ?? (!prefixHead ? phraseQuery : null);
        if (chosen && !exclude.has(chosen)) {
          exclude.add(chosen);
          out.push({ text: chosen, type: 'fuzzy', count: bestCount });
        }
      }
    }
  }

  return out.slice(0, clampedLimit);
}
