/**
 * Ranked text matching shared by the app's pickers and the daemon's history
 * search. A match is a tier plus the offset it was found at; lower is better on
 * both, so callers sort ascending and never have to invent a scale.
 *
 * Typo tolerance is opt-in via `fuzzy`. The pickers leave it off — a combobox
 * over a known list wants exact narrowing — while history search turns it on
 * because the user is recalling a title from memory.
 */

export interface MatchScore {
  tier: number;
  offset: number;
  spread?: number;
}

export interface MatchOptions {
  /** Omit or pass null to match exactly. `fuzzyPolicyForToken` picks a policy. */
  fuzzy?: FuzzyPolicy | null;
  /**
   * Match characters in order within one whitespace-delimited word, so `pasbab`
   * finds `paseo-babysit`, but `labdes` cannot join "Label as Design". Defaults to on.
   */
  subsequence?: boolean;
}

/** Exact tiers, best to worst. The fuzzy tier always sorts after all of them. */
const TIER_EXACT = 0;
const TIER_WHOLE_WORD = 1;
const TIER_PREFIX = 2;
const TIER_WORD_START = 3;
const TIER_SUBSTRING = 4;
const TIER_SUBSEQUENCE = 5;
const TIER_FUZZY = 6;

const WHITESPACE_RE = /\s/u;

function isWordCharCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

function isWhitespaceCharCode(code: number, text: string, index: number): boolean {
  if (code < 128) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  return WHITESPACE_RE.test(text[index]);
}

function scoreSubstringMatch(query: string, text: string): MatchScore | null {
  let bestTier = TIER_SUBSEQUENCE;
  let bestOffset = -1;
  let pos = 0;
  const queryLen = query.length;
  const textLen = text.length;
  const maxPos = textLen - queryLen;
  while (pos <= maxPos) {
    const found = text.indexOf(query, pos);
    if (found === -1) break;
    const startsAtBoundary = found === 0 || !isWordCharCode(text.charCodeAt(found - 1));
    const endPos = found + queryLen;
    if (startsAtBoundary && (endPos === textLen || !isWordCharCode(text.charCodeAt(endPos)))) {
      // Later occurrences cannot beat the first whole-word match.
      return { tier: TIER_WHOLE_WORD, offset: found };
    }
    let tier = TIER_SUBSTRING;
    if (found === 0) tier = TIER_PREFIX;
    else if (startsAtBoundary) tier = TIER_WORD_START;
    if (tier < bestTier) {
      bestTier = tier;
      bestOffset = found;
    }
    pos = found + 1;
  }
  return bestOffset === -1 ? null : { tier: bestTier, offset: bestOffset };
}

/** 0 = word-boundary substring, 1 = inside-word substring, 3 = no substring match. */
function substringMatchRank(query: string, text: string): number {
  let found = text.indexOf(query);
  if (found === -1) return 3;
  if (found === 0 || !isWordCharCode(text.charCodeAt(found - 1))) return 0;
  const maxPos = text.length - query.length;
  let pos = found + 1;
  while (pos <= maxPos) {
    found = text.indexOf(query, pos);
    if (found === -1) return 1;
    if (!isWordCharCode(text.charCodeAt(found - 1))) return 0;
    pos = found + 1;
  }
  return 1;
}

function scoreSubsequenceMatch(query: string, text: string): MatchScore | null {
  const queryLen = query.length;
  const first = query[0];
  let start = text.indexOf(first);
  if (start === -1) return null;
  const end = text.lastIndexOf(query[queryLen - 1]);
  // Even a contiguous match needs this many characters before the last possible end.
  const latestStart = end - queryLen + 1;
  if (start > latestStart || isWhitespaceCharCode(query.charCodeAt(0), query, 0)) return null;
  while (start !== -1 && start <= latestStart) {
    let queryIndex = 1;
    let index = start + 1;
    let expectedCode = query.charCodeAt(1);
    while (queryIndex < queryLen && index <= end) {
      const charCode = text.charCodeAt(index);
      index += 1;
      if (isWhitespaceCharCode(charCode, text, index - 1)) break;
      if (charCode === expectedCode) {
        queryIndex += 1;
        if (queryIndex < queryLen) expectedCode = query.charCodeAt(queryIndex);
      }
    }
    if (queryIndex === queryLen) {
      return { tier: TIER_SUBSEQUENCE, offset: start, spread: index - start };
    }
    start = text.indexOf(first, index);
  }
  return null;
}

function hasSubsequenceMatch(query: string, text: string): boolean {
  const queryLen = query.length;
  const first = query[0];
  let start = text.indexOf(first);
  if (start === -1) return false;
  const end = text.lastIndexOf(query[queryLen - 1]);
  const latestStart = end - queryLen + 1;
  if (start > latestStart || isWhitespaceCharCode(query.charCodeAt(0), query, 0)) return false;
  while (start !== -1 && start <= latestStart) {
    let queryIndex = 1;
    let index = start + 1;
    let expectedCode = query.charCodeAt(1);
    while (queryIndex < queryLen && index <= end) {
      const charCode = text.charCodeAt(index);
      index += 1;
      if (isWhitespaceCharCode(charCode, text, index - 1)) break;
      if (charCode === expectedCode) {
        queryIndex += 1;
        if (queryIndex < queryLen) expectedCode = query.charCodeAt(queryIndex);
      }
    }
    if (queryIndex === queryLen) return true;
    start = text.indexOf(first, index);
  }
  return false;
}

/**
 * Damerau-Levenshtein distance, abandoned as soon as every cell in a row is
 * over budget. Bounding it is what keeps the fuzzy tier affordable to run
 * against every word of every candidate.
 */
function boundedEditDistance(query: string, word: string, budget: number): number | null {
  const band = Math.floor(budget);
  if (!(Math.abs(query.length - word.length) <= band)) return null;

  const outside = band + 1;
  let twoRowsBack: number[] = [];
  let previousRow: number[] = [];
  let currentRow: number[] = [];
  const initialEnd = Math.min(band, word.length);
  for (let index = 0; index <= initialEnd; index++) previousRow[index] = index;
  previousRow[initialEnd + 1] = outside;

  for (let queryIndex = 1; queryIndex <= query.length; queryIndex++) {
    const start = Math.max(1, queryIndex - band);
    const end = Math.min(word.length, queryIndex + band);
    // Cells outside the band already need more insertions or deletions than allowed.
    currentRow[start - 1] = start === 1 ? queryIndex : outside;
    currentRow[end + 1] = outside;
    let rowBest = queryIndex;
    const char = query[queryIndex - 1];
    for (let wordIndex = start; wordIndex <= end; wordIndex++) {
      const substitutionCost = char === word[wordIndex - 1] ? 0 : 1;
      let cost = Math.min(
        currentRow[wordIndex - 1] + 1,
        previousRow[wordIndex] + 1,
        previousRow[wordIndex - 1] + substitutionCost,
      );
      if (
        queryIndex > 1 &&
        wordIndex > 1 &&
        char === word[wordIndex - 2] &&
        query[queryIndex - 2] === word[wordIndex - 1]
      ) {
        cost = Math.min(cost, twoRowsBack[wordIndex - 2] + 1);
      }
      currentRow[wordIndex] = cost;
      rowBest = Math.min(rowBest, cost);
    }
    if (rowBest > band) return null;
    const reusable = twoRowsBack;
    twoRowsBack = previousRow;
    previousRow = currentRow;
    currentRow = reusable;
  }

  const distance = previousRow[word.length];
  return distance <= band ? distance : null;
}

function transpositionDistance(query: string, word: string): number | null {
  return isAdjacentTransposition(query, word) ? 1 : null;
}

/** True when the two differ only by one swap of neighbouring characters. */
function isAdjacentTransposition(query: string, word: string): boolean {
  if (query.length !== word.length) return false;
  let index = 0;
  while (index < query.length && query[index] === word[index]) index += 1;
  if (index >= query.length - 1) return false;
  if (query[index] !== word[index + 1] || query[index + 1] !== word[index]) return false;
  return query.slice(index + 2) === word.slice(index + 2);
}

/**
 * How much a typo in one query token is forgiven. Short tokens get
 * transpositions and nothing else: at four characters a free substitution turns
 * "main" into "mail", "maid", and "rain", while a swap can only ever reach the
 * word the user meant. Null means the token is matched exactly.
 */
export interface FuzzyPolicy {
  maxEdits: number;
  transpositionsOnly: boolean;
}

export function fuzzyPolicyForToken(token: string): FuzzyPolicy | null {
  if (token.length <= 3) return null;
  if (token.length === 4) return { maxEdits: 1, transpositionsOnly: true };
  if (token.length <= 7) return { maxEdits: 1, transpositionsOnly: false };
  return { maxEdits: 2, transpositionsOnly: false };
}

/**
 * Words are what people mistype, so the fuzzy tier compares the query against
 * each word rather than against the whole string — otherwise a long title's
 * length difference alone would blow the budget.
 */
function scoreFuzzyMatch(query: string, text: string, policy: FuzzyPolicy): MatchScore | null {
  if (policy.maxEdits <= 0 || query.length <= policy.maxEdits) return null;

  const wordPattern = /[a-z0-9]+/g;
  for (let match = wordPattern.exec(text); match; match = wordPattern.exec(text)) {
    const word = match[0];
    const prefix = word.slice(0, query.length);
    if (policy.transpositionsOnly) {
      const distance = transpositionDistance(query, prefix);
      if (distance !== null) return { tier: TIER_FUZZY, offset: match.index, spread: distance };
      continue;
    }
    // A longer word can only match through one of these prefixes.
    const longest = word.slice(0, query.length + policy.maxEdits);
    const distance = boundedEditDistance(query, longest, policy.maxEdits);
    const prefixDistance =
      prefix.length === longest.length ? null : boundedEditDistance(query, prefix, policy.maxEdits);
    const best = Math.min(distance ?? Infinity, prefixDistance ?? Infinity);
    // Offset outranks edit distance, so later words cannot improve this score.
    if (best !== Infinity) return { tier: TIER_FUZZY, offset: match.index, spread: best };
  }
  return null;
}

function scoreMatchLower(
  q: string,
  t: string,
  fuzzy: FuzzyPolicy | null,
  allowSubsequence: boolean,
  maxTier: number = TIER_FUZZY,
): MatchScore | null {
  if (t === q) return { tier: TIER_EXACT, offset: 0 };

  const substring = scoreSubstringMatch(q, t);
  if (substring) return substring;

  if (maxTier >= TIER_SUBSEQUENCE && allowSubsequence) {
    const subsequence = scoreSubsequenceMatch(q, t);
    if (subsequence) return subsequence;
  }

  if (maxTier >= TIER_FUZZY && fuzzy) {
    return scoreFuzzyMatch(q, t, fuzzy);
  }
  return null;
}

export function scoreMatch(
  query: string,
  text: string,
  options: MatchOptions = {},
): MatchScore | null {
  if (!query) return { tier: TIER_EXACT, offset: 0 };
  return scoreMatchLower(
    query.toLowerCase(),
    text.toLowerCase(),
    options.fuzzy ?? null,
    options.subsequence !== false,
  );
}

interface CompactText {
  value: string;
  offsets: number[];
}

function compactText(value: string): CompactText {
  let compact = "";
  const offsets: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!/[a-z0-9]/i.test(value[index])) continue;
    compact += value[index].toLowerCase();
    offsets.push(index);
  }
  return { value: compact, offsets };
}

/** Match a query against a complete displayed path, including its separators. */
export function scorePathMatch(query: string, path: string): MatchScore | null {
  const direct = scoreMatch(query, path);
  if (direct) return direct;

  const compactQuery = compactText(query);
  const compactPath = compactText(path);
  if (!compactQuery.value || !compactPath.value) return null;

  const compactScore = scoreMatch(compactQuery.value, compactPath.value);
  if (!compactScore) return null;
  return {
    ...compactScore,
    offset: compactPath.offsets[compactScore.offset] ?? compactScore.offset,
  };
}

export interface MatchRange {
  start: number;
  length: number;
}

function mergeAdjacentRanges(indices: readonly number[]): MatchRange[] {
  const ranges: MatchRange[] = [];
  for (const index of indices) {
    const last = ranges.at(-1);
    if (last && last.start + last.length === index) {
      last.length += 1;
      continue;
    }
    ranges.push({ start: index, length: 1 });
  }
  return ranges;
}

function wordRangeAt(text: string, offset: number): MatchRange {
  let end = offset;
  while (end < text.length && /[a-z0-9]/.test(text[end])) end += 1;
  return { start: offset, length: Math.max(end - offset, 1) };
}

/**
 * Where a score's match actually landed, so a caller can mark it. Derived from
 * a score rather than produced alongside one: ranking touches every candidate
 * and needs no ranges, while only the handful of rows that get rendered do.
 *
 * The tier decides the shape. A substring hit is one span; a subsequence hit is
 * the scattered characters it walked; a typo hit marks the whole word, because
 * the characters the user got wrong are not in the text to point at.
 */
export function matchRanges(query: string, text: string, score: MatchScore): MatchRange[] {
  if (!query) return [];
  if (score.tier === TIER_EXACT) return [{ start: 0, length: text.length }];
  if (score.tier === TIER_FUZZY) return [wordRangeAt(text.toLowerCase(), score.offset)];
  const q = query.toLowerCase();
  if (score.tier === TIER_SUBSEQUENCE) {
    const t = text.toLowerCase();
    const indices: number[] = [];
    let queryIndex = 0;
    for (
      let textIndex = score.offset;
      textIndex < t.length && queryIndex < q.length;
      textIndex += 1
    ) {
      if (t[textIndex] !== q[queryIndex]) continue;
      indices.push(textIndex);
      queryIndex += 1;
    }
    return mergeAdjacentRanges(indices);
  }
  return [{ start: score.offset, length: q.length }];
}

export function compareMatchScores(a: MatchScore, b: MatchScore): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.offset !== b.offset) return a.offset - b.offset;
  return (a.spread ?? 0) - (b.spread ?? 0);
}

export function tokenizeQuery(query: string): string[] {
  const trimmed = query.trim();
  if (trimmed.length === 0) return [];
  const lower = trimmed.toLowerCase();
  const len = lower.length;
  let tokens: string[] | null = null;
  let start = 0;
  for (let i = 0; i < len; i += 1) {
    if (isWhitespaceCharCode(lower.charCodeAt(i), lower, i)) {
      if (i > start) {
        if (tokens === null) tokens = [lower.slice(start, i)];
        else tokens.push(lower.slice(start, i));
      }
      start = i + 1;
    }
  }
  if (tokens === null) return [lower];
  if (start < len) tokens.push(lower.slice(start));
  return tokens;
}

export interface TextFieldsOptions {
  /**
   * Forgive typos. The budget is per token rather than per query, because a
   * query mixes long words that can absorb an edit with short ones that cannot.
   */
  typoTolerant?: boolean;
  /**
   * See `MatchOptions.subsequence`. Applied per token, so turning it off means
   * every token has to appear as a run of adjacent characters in some field —
   * `lab des` still matches "Label as Design", `labdes` no longer does.
   */
  subsequence?: boolean;
}

const lowerFieldsScratch: string[] = [];

function scoreSingleTokenFields(
  token: string,
  fuzzy: FuzzyPolicy | null,
  allowSubsequence: boolean,
  fields: string[],
): MatchScore | null {
  let best: MatchScore | null = null;
  let maxTier = TIER_FUZZY;
  for (let j = 0; j < fields.length; j += 1) {
    const score = scoreMatchLower(token, fields[j].toLowerCase(), fuzzy, allowSubsequence, maxTier);
    if (!score) continue;
    if (score.tier === TIER_EXACT) {
      return { tier: TIER_EXACT, offset: score.offset, spread: score.spread ?? token.length };
    }
    if (!best || compareMatchScores(score, best) < 0) {
      best = score;
      maxTier = score.tier;
    }
  }
  if (!best) return null;
  return { tier: best.tier, offset: best.offset, spread: best.spread ?? token.length };
}

function scoreTextFieldsForTokens(
  tokens: readonly string[],
  fuzzyPolicies: readonly (FuzzyPolicy | null)[] | null,
  allowSubsequence: boolean,
  fields: string[],
): MatchScore | null {
  const tokenCount = tokens.length;
  if (tokenCount === 0) return { tier: TIER_EXACT, offset: 0, spread: 0 };
  const fieldCount = fields.length;
  if (fieldCount === 0) return null;

  if (tokenCount === 1) {
    return scoreSingleTokenFields(
      tokens[0],
      fuzzyPolicies ? fuzzyPolicies[0] : null,
      allowSubsequence,
      fields,
    );
  }

  let loweredCount = 0;
  let tier = TIER_EXACT;
  let offset = 0;
  let spread = 0;
  for (let i = 0; i < tokenCount; i += 1) {
    const token = tokens[i];
    const fuzzy = fuzzyPolicies ? fuzzyPolicies[i] : null;
    let best: MatchScore | null = null;
    let maxTier = TIER_FUZZY;
    for (let j = 0; j < fieldCount; j += 1) {
      let lowerField: string;
      if (j < loweredCount) {
        lowerField = lowerFieldsScratch[j];
      } else {
        lowerField = fields[j].toLowerCase();
        lowerFieldsScratch[j] = lowerField;
        loweredCount = j + 1;
      }
      const score = scoreMatchLower(token, lowerField, fuzzy, allowSubsequence, maxTier);
      if (!score) continue;
      if (score.tier === TIER_EXACT) {
        best = score;
        break;
      }
      if (!best || compareMatchScores(score, best) < 0) {
        best = score;
        maxTier = score.tier;
      }
    }
    if (!best) return null;
    tier += best.tier;
    offset += best.offset;
    spread += best.spread ?? token.length;
  }
  return { tier, offset, spread };
}

export function scoreTextFields(
  query: string,
  fields: string[],
  options: TextFieldsOptions = {},
): MatchScore | null {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return { tier: TIER_EXACT, offset: 0, spread: 0 };
  const allowSubsequence = options.subsequence !== false;
  const fuzzyPolicies = options.typoTolerant ? tokens.map(fuzzyPolicyForToken) : null;
  return scoreTextFieldsForTokens(tokens, fuzzyPolicies, allowSubsequence, fields);
}

/** Prepare the tokens once when scoring many rows against a single query. */
export function prepareTextFieldsScorer(
  query: string,
  options: TextFieldsOptions = {},
): (fields: string[]) => MatchScore | null {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return () => ({ tier: TIER_EXACT, offset: 0, spread: 0 });
  const allowSubsequence = options.subsequence !== false;
  const fuzzyPolicies = options.typoTolerant ? tokens.map(fuzzyPolicyForToken) : null;
  return (fields) => scoreTextFieldsForTokens(tokens, fuzzyPolicies, allowSubsequence, fields);
}

/** Prepare once when filtering many rows without ranking them. */
export function prepareTextFieldsMatcher(
  query: string,
  options: TextFieldsOptions = {},
): (fields: string[]) => boolean {
  const score = prepareTextFieldsScorer(query, options);
  return (fields) => score(fields) !== null;
}

/**
 * How closely a query matched, coarser than a tier: every token at a word boundary, some token
 * inside a word, or some token only scattered across a word or misspelled. Positional tier
 * differences ("lo" at a title's start versus a branch's middle word) stay within one class.
 */
export type MatchClass = "word" | "inside-word" | "scattered";

const MATCH_CLASS_ORDER: readonly MatchClass[] = ["word", "inside-word", "scattered"];

const MATCH_CLASS_RANK: Record<MatchClass, number> = {
  word: 0,
  "inside-word": 1,
  scattered: 2,
};

/** Closer classes first. */
export function compareMatchClasses(a: MatchClass, b: MatchClass): number {
  return MATCH_CLASS_RANK[a] - MATCH_CLASS_RANK[b];
}

function matchFieldRank(
  lowerToken: string,
  lowerField: string,
  fuzzy: FuzzyPolicy | null,
  allowSubsequence: boolean,
  bestRank: number,
): number {
  if (lowerField === lowerToken) return 0;

  const subRank = substringMatchRank(lowerToken, lowerField);
  if (subRank !== 3) return subRank;

  if (bestRank > 2) {
    if (allowSubsequence && hasSubsequenceMatch(lowerToken, lowerField)) return 2;
    if (fuzzy && scoreFuzzyMatch(lowerToken, lowerField, fuzzy) !== null) return 2;
  }
  return 3;
}

function textFieldsMatchClassForTokens(
  tokens: readonly string[],
  fuzzyPolicies: readonly (FuzzyPolicy | null)[] | null,
  allowSubsequence: boolean,
  fields: string[],
): MatchClass | null {
  const tokenCount = tokens.length;
  if (tokenCount === 0) return "word";
  const fieldCount = fields.length;
  if (fieldCount === 0) return null;

  if (tokenCount === 1) {
    const token = tokens[0];
    const fuzzy = fuzzyPolicies ? fuzzyPolicies[0] : null;
    let bestRank = 3;
    for (let j = 0; j < fieldCount; j += 1) {
      const rank = matchFieldRank(
        token,
        fields[j].toLowerCase(),
        fuzzy,
        allowSubsequence,
        bestRank,
      );
      if (rank < bestRank) {
        bestRank = rank;
        if (bestRank === 0) return "word";
      }
    }
    return bestRank === 3 ? null : MATCH_CLASS_ORDER[bestRank];
  }

  let loweredCount = 0;
  let loosestRank = 0;
  for (let i = 0; i < tokenCount; i += 1) {
    const token = tokens[i];
    const fuzzy = fuzzyPolicies ? fuzzyPolicies[i] : null;
    let bestRank = 3;
    for (let j = 0; j < fieldCount; j += 1) {
      let lowerField: string;
      if (j < loweredCount) {
        lowerField = lowerFieldsScratch[j];
      } else {
        lowerField = fields[j].toLowerCase();
        lowerFieldsScratch[j] = lowerField;
        loweredCount = j + 1;
      }
      const rank = matchFieldRank(token, lowerField, fuzzy, allowSubsequence, bestRank);
      if (rank < bestRank) {
        bestRank = rank;
        if (bestRank <= loosestRank) break;
      }
    }
    if (bestRank === 3) return null;
    if (bestRank > loosestRank) loosestRank = bestRank;
  }
  return MATCH_CLASS_ORDER[loosestRank];
}

/** Prepare the tokens once when classifying many rows against a single query. */
export function prepareTextFieldsMatchClass(
  query: string,
  options: TextFieldsOptions = {},
): (fields: string[]) => MatchClass | null {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return () => "word";
  const allowSubsequence = options.subsequence !== false;
  const fuzzyPolicies = options.typoTolerant ? tokens.map(fuzzyPolicyForToken) : null;
  return (fields) => textFieldsMatchClassForTokens(tokens, fuzzyPolicies, allowSubsequence, fields);
}

/** The class of the query's loosest token, or null when some token matches no field. */
export function textFieldsMatchClass(
  query: string,
  fields: string[],
  options: TextFieldsOptions = {},
): MatchClass | null {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return "word";
  const allowSubsequence = options.subsequence !== false;
  const fuzzyPolicies = options.typoTolerant ? tokens.map(fuzzyPolicyForToken) : null;
  return textFieldsMatchClassForTokens(tokens, fuzzyPolicies, allowSubsequence, fields);
}
