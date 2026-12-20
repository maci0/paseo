import { type MatchClass, tokenizeQuery } from "@getpaseo/protocol/search/text-match";
import type { ShortcutKey } from "@/utils/format-shortcut";
import type { CommandCenterContribution, CommandCenterIcon } from "./contributions";
import type { CommandCenterListMetrics } from "./list-metrics";
import type { ProjectIconTarget } from "@/projects/icon-target";
import { compareText } from "@/utils/collation";

/** Sections pinned above every contribution section. */
export const LEADING_SECTION_BAND = -1;
/** Sections that reorder by how well they match the query. */
export const CONTRIBUTION_SECTION_BAND = 0;
/** Sections pinned below every contribution section regardless of match quality. */
export const PINNED_SECTION_BAND = 1;
/** Remote search sources strictly below all local sections in deterministic source order. */
export const REMOTE_SECTION_BAND = 2;

/** Every query token matched something the user can read on the row. */
const VISIBLE_FIELD_RANK = 0;
/** At least one token only matched a hidden keyword. */
const KEYWORD_FIELD_RANK = 1;

/**
 * Left-edge match ranks for Command Center scoring, best to worst.
 *
 * Right-edge promotions (`TIER_EXACT`, `TIER_WHOLE_WORD`) are deliberately excluded here:
 * whether a word or title happens to end on the latest keystroke flips row order mid-word as
 * the user types (e.g., `"renam"` → `"rename"` jumping a shorter title ahead of `"Rename
 * workspace"`, or `"t"` → `"to"` jumping `"Pin to top"` ahead of `"Toggle Explorer sidebar"`).
 * Left-edge ranks can only stay the same or worsen as characters are appended to a token, so
 * two rows that keep matching at the same left edge never swap places.
 */
const FIELD_START_RANK = 0;
const WORD_START_RANK = 1;
const INSIDE_WORD_RANK = 2;
const SCATTERED_RANK = 3;

const WHITESPACE_RE = /\s/u;

const lowerVisibleScratch: string[] = [];
const lowerHiddenScratch: string[] = [];
const visibleRanksScratch: number[] = [];
const actionVisibleOne: [string] = [""];
const actionVisibleTwo: [string, string] = ["", ""];

function isWordCharCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

function isWhitespaceCharCode(code: number, text: string, index: number): boolean {
  if (code < 128) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  return WHITESPACE_RE.test(text[index]);
}

function hasSubsequenceMatch(token: string, text: string): boolean {
  const tokenLen = token.length;
  const first = token[0];
  let start = text.indexOf(first);
  if (start === -1) return false;
  const end = text.lastIndexOf(token[tokenLen - 1]);
  const latestStart = end - tokenLen + 1;
  if (start > latestStart || isWhitespaceCharCode(token.charCodeAt(0), token, 0)) return false;
  while (start !== -1 && start <= latestStart) {
    let tokenIndex = 1;
    let index = start + 1;
    let expectedCode = token.charCodeAt(1);
    while (tokenIndex < tokenLen && index <= end) {
      const charCode = text.charCodeAt(index);
      index += 1;
      if (isWhitespaceCharCode(charCode, text, index - 1)) break;
      if (charCode === expectedCode) {
        tokenIndex += 1;
        if (tokenIndex < tokenLen) expectedCode = token.charCodeAt(tokenIndex);
      }
    }
    if (tokenIndex === tokenLen) return true;
    start = text.indexOf(first, index);
  }
  return false;
}

export interface CommandCenterScore {
  /** VISIBLE_FIELD_RANK or KEYWORD_FIELD_RANK. Compared before match quality. */
  fieldRank: number;
  /** Sum of per-token left-edge ranks (FIELD_START..SCATTERED). Lower is better. */
  matchRank: number;
}

/**
 * Rank by which fields matched before ranking by how well they matched. A row whose visible
 * label matches always outranks one that only matches through a hidden keyword, however good
 * the keyword match is.
 *
 * Scoring purely by tier is not enough: "aut" is a string-prefix of both "Auto mode" and
 * Schedules' hidden keyword "automation", so the tiers tie and the order falls back to group
 * rank, which puts Schedules first. It only came out right at the full word "auto". Order that
 * flips mid-word as you type is worse than order that is merely wrong.
 *
 * The cost is deliberate: an exact hidden-keyword match now loses to any visible match. No
 * query over the contributions registered today hits that case — hidden keywords here are
 * synonyms nothing else displays ("automation", "recurring", "repo", "shell", "hotkeys").
 */
export function compareCommandCenterScores(
  left: CommandCenterScore,
  right: CommandCenterScore,
): number {
  return left.fieldRank - right.fieldRank || left.matchRank - right.matchRank;
}

export interface CommandCenterWorkspaceProject {
  viewKey: string;
  name: string;
  iconTarget: ProjectIconTarget | null;
}

/** An agent a workspace can be found by. Agents are never results of their own. */
export interface CommandCenterWorkspaceAgent {
  id: string;
  title: string;
  provider: string;
}

export interface CommandCenterWorkspaceResult {
  kind: "workspace";
  id: string;
  title: string;
  subtitle: string;
  serverId: string;
  workspaceId: string;
  /** Null for a workspace that belongs to no project. */
  project: CommandCenterWorkspaceProject | null;
  /** PR/MR number backing this workspace, so a number query can match it exactly. */
  changeRequestNumber: number | null;
  /** Last activity, or when it was archived for an archived workspace. */
  activityAt: Date | null;
  /** The workspace's agents, most recent first. Part of what the workspace matches on. */
  agents: readonly CommandCenterWorkspaceAgent[];
  /** The agent the query matched better than the workspace's own text. Drawn as a third line. */
  matchedAgent: CommandCenterWorkspaceAgent | null;
  archived: boolean;
  /** Started by automation rather than the user. Found by a query, never listed as recent. */
  background: boolean;
  /** Opens the workspace and lets its default tab selection apply. */
  run(): void;
  /** Opens the workspace on this agent's tab. */
  openAgent(agentId: string): void;
  /** Restores an archived workspace without opening it. Present for archived rows. */
  unarchive?(): Promise<void>;
}

export interface CommandCenterFileResult {
  kind: "file";
  id: string;
  filePath: string;
  title: string;
  subtitle: string;
  run(): void;
}

export interface CommandCenterArchivedAgentResult {
  kind: "archived-agent";
  id: string;
  serverId: string;
  workspaceId: string;
  agentId: string;
  provider: string;
  title: string;
  activityAt: Date;
  run(): void;
}

export interface CommandCenterContributionResult {
  kind: "contribution";
  id: string;
  contribution: CommandCenterContribution;
  /** Runs a leaf contribution; absent when `contribution.sublist` enters a sub-list instead. */
  run?: () => void | Promise<void>;
}

/** A row that shows more of the archive. Selecting it changes the list and keeps it open. */
export interface CommandCenterShowAllResult {
  kind: "show-all";
  id: string;
  title: string;
  icon: CommandCenterIcon;
  shortcutKeys?: ShortcutKey[][];
  testId: string;
  run(): void;
}

export type CommandCenterResult =
  | CommandCenterWorkspaceResult
  | CommandCenterFileResult
  | CommandCenterArchivedAgentResult
  | CommandCenterContributionResult
  | CommandCenterShowAllResult;

export interface CommandCenterResultSection {
  id: string;
  /** LEADING, CONTRIBUTION or PINNED_SECTION_BAND. Compared before anything else. */
  band: number;
  rank: number;
  title?: string;
  /** Best score among this section's results. Absent when the query is empty. */
  score?: CommandCenterScore;
  results: readonly CommandCenterResult[];
}

interface MutableContributionSection {
  id: string;
  band: number;
  rank: number;
  title?: string;
  score?: CommandCenterScore;
  results: CommandCenterContributionResult[];
}

export type CommandCenterListRow =
  | { kind: "section"; key: string; title?: string; divider: boolean; height: number }
  | { kind: "result"; key: string; result: CommandCenterResult; height: number };

export interface CommandCenterListProjection {
  rows: readonly CommandCenterListRow[];
  selectableResults: readonly CommandCenterResult[];
  rowIndexByResultId: ReadonlyMap<string, number>;
  offsets: readonly number[];
}

/**
 * Fields a row can be matched on, split by whether the user can read them. A row that matches
 * only through `hidden` still matches, but always ranks below one whose `visible` text did.
 */
export interface CommandCenterSearchFields {
  visible: readonly string[];
  hidden: readonly string[];
}

function scoreLowerTokenInLowerField(
  token: string,
  lowerField: string,
  allowSubsequence: boolean,
  currentBest: number | null,
): number | null {
  if (lowerField.length < token.length) return null;
  // Check start-of-field first: `scoreMatch` prefers a later whole word (tier 1) over a leading
  // prefix (tier 2), which would otherwise demote a field starting with the token when the same
  // token also appears as a standalone word later in the field.
  if (lowerField.startsWith(token)) return FIELD_START_RANK;
  // Nothing below FIELD_START_RANK can beat WORD_START_RANK.
  if (currentBest === WORD_START_RANK) return null;

  let found = lowerField.indexOf(token);
  if (found !== -1) {
    // found > 0 because startsWith(token) was already false.
    if (!isWordCharCode(lowerField.charCodeAt(found - 1))) return WORD_START_RANK;
    const maxPos = lowerField.length - token.length;
    let pos = found + 1;
    while (pos <= maxPos) {
      found = lowerField.indexOf(token, pos);
      if (found === -1) break;
      if (!isWordCharCode(lowerField.charCodeAt(found - 1))) return WORD_START_RANK;
      pos = found + 1;
    }
    return INSIDE_WORD_RANK;
  }

  if (
    !allowSubsequence ||
    token.length <= 1 ||
    (currentBest !== null && currentBest <= INSIDE_WORD_RANK)
  ) {
    return null;
  }
  return hasSubsequenceMatch(token, lowerField) ? SCATTERED_RANK : null;
}

function bestFieldRank(
  token: string,
  fields: readonly string[],
  currentBest: number | null,
  allowSubsequence = true,
): number | null {
  let best = currentBest;
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (field.length === 0) continue;
    const rank = scoreLowerTokenInLowerField(token, field.toLowerCase(), allowSubsequence, best);
    if (rank !== null && (best === null || rank < best)) {
      best = rank;
      if (best === FIELD_START_RANK) return best;
    }
  }
  return best;
}

let loweredVisibleCount = 0;
let loweredHiddenCount = 0;

function bestScratchFieldRank(
  token: string,
  fields: readonly string[],
  scratch: string[],
  isHidden: boolean,
  currentBest: number | null,
): number | null {
  let best = currentBest;
  let loweredCount = isHidden ? loweredHiddenCount : loweredVisibleCount;
  const allowSubsequence = !isHidden;
  for (let j = 0; j < fields.length; j += 1) {
    let lowerField: string;
    if (j < loweredCount) {
      lowerField = scratch[j];
    } else {
      lowerField = fields[j].toLowerCase();
      scratch[j] = lowerField;
      loweredCount = j + 1;
    }
    if (lowerField.length === 0) continue;
    const rank = scoreLowerTokenInLowerField(token, lowerField, allowSubsequence, best);
    if (rank !== null && (best === null || rank < best)) {
      best = rank;
      if (best === FIELD_START_RANK) break;
    }
  }
  if (isHidden) {
    loweredHiddenCount = loweredCount;
  } else {
    loweredVisibleCount = loweredCount;
  }
  return best;
}

function sumPreviousWithHidden(
  tokens: readonly string[],
  upTo: number,
  hidden: readonly string[],
): number {
  let sum = 0;
  for (let prev = 0; prev < upTo; prev += 1) {
    let prevBest = visibleRanksScratch[prev];
    if (prevBest !== FIELD_START_RANK) {
      prevBest =
        bestScratchFieldRank(tokens[prev], hidden, lowerHiddenScratch, true, prevBest) ?? prevBest;
    }
    sum += prevBest;
  }
  return sum;
}

function scoreSearchFieldsForTokens(
  tokens: readonly string[],
  visible: readonly string[],
  hidden: readonly string[],
): CommandCenterScore | null {
  const tokenCount = tokens.length;
  if (tokenCount === 0) return { fieldRank: VISIBLE_FIELD_RANK, matchRank: 0 };

  const hiddenCount = hidden.length;
  if (tokenCount === 1) {
    const token = tokens[0];
    const visibleRank = bestFieldRank(token, visible, null, true);
    if (visibleRank !== null) {
      return { fieldRank: VISIBLE_FIELD_RANK, matchRank: visibleRank };
    }
    if (hiddenCount === 0) return null;
    // Hidden keywords (such as raw model IDs or action synonyms) are invisible on the row, so
    // require a contiguous substring match rather than scattered character coincidences.
    const hiddenRank = bestFieldRank(token, hidden, null, false);
    return hiddenRank !== null ? { fieldRank: KEYWORD_FIELD_RANK, matchRank: hiddenRank } : null;
  }

  loweredVisibleCount = 0;
  loweredHiddenCount = 0;
  let visibleTotal = 0;
  let usedHidden = false;
  let total = 0;

  for (let i = 0; i < tokenCount; i += 1) {
    const token = tokens[i];
    let best = bestScratchFieldRank(token, visible, lowerVisibleScratch, false, null);

    if (!usedHidden) {
      if (best !== null) {
        visibleRanksScratch[i] = best;
        visibleTotal += best;
        continue;
      }
      if (hiddenCount === 0) return null;
      const hiddenBest = bestScratchFieldRank(token, hidden, lowerHiddenScratch, true, null);
      if (hiddenBest === null) return null;
      usedHidden = true;
      total = hiddenBest + sumPreviousWithHidden(tokens, i, hidden);
    } else {
      if (best !== FIELD_START_RANK) {
        best = bestScratchFieldRank(token, hidden, lowerHiddenScratch, true, best);
      }
      if (best === null) return null;
      total += best;
    }
  }

  return usedHidden
    ? { fieldRank: KEYWORD_FIELD_RANK, matchRank: total }
    : { fieldRank: VISIBLE_FIELD_RANK, matchRank: visibleTotal };
}

/**
 * The one definition of "how well did this row match", shared by every scored row kind. Null
 * means the row is filtered out, so scoring and filtering are the same pass — a separate boolean
 * predicate would throw this result away and force the token scan a second time.
 *
 * Matching is per-token (`tokenizeQuery` splits on whitespace and every token must land in
 * some field), so token order does not matter and `lab des` finds "Label as Design". This can
 * only ever widen the result set: tokens hold no whitespace, so any token that was found in the
 * old space-joined haystack lies entirely within one field and is still found here.
 *
 * Subsequence matches stay within each word on visible fields, so `lbl dsgn` finds "Label as
 * Design" while `labdes` cannot assemble a match across those words. Hidden keywords require
 * contiguous substring matches so invisible IDs never produce unexplained scattered hits.
 */
export function scoreSearchFields(
  query: string,
  fields: CommandCenterSearchFields,
): CommandCenterScore | null {
  return scoreSearchFieldsForTokens(tokenizeQuery(query), fields.visible, fields.hidden);
}

export interface WorkspaceTextMatch {
  matchClass: MatchClass;
  score: CommandCenterScore;
}

function matchClassForWeakest(weakest: number): MatchClass {
  if (weakest === INSIDE_WORD_RANK) return "inside-word";
  if (weakest === SCATTERED_RANK) return "scattered";
  return "word";
}

function bestLowerFieldRank(
  token: string,
  lowerFields: readonly string[],
  currentBest: number | null,
  allowSubsequence = true,
): number | null {
  let best = currentBest;
  for (let i = 0; i < lowerFields.length; i += 1) {
    const lowerField = lowerFields[i];
    if (lowerField.length === 0) continue;
    const rank = scoreLowerTokenInLowerField(token, lowerField, allowSubsequence, best);
    if (rank !== null && (best === null || rank < best)) {
      best = rank;
      if (best === FIELD_START_RANK) return best;
    }
  }
  return best;
}

function bestTwoLowerFieldRank(
  token: string,
  lowerTitle: string,
  lowerSubtitle: string,
): number | null {
  let best: number | null = null;
  if (lowerTitle.length > 0) {
    best = scoreLowerTokenInLowerField(token, lowerTitle, true, null);
    if (best === FIELD_START_RANK) return best;
  }
  if (lowerSubtitle.length > 0) {
    const rank = scoreLowerTokenInLowerField(token, lowerSubtitle, true, best);
    if (rank !== null && (best === null || rank < best)) {
      best = rank;
    }
  }
  return best;
}

/**
 * Score a workspace's own title and subtitle once (lowercasing each field once across all tokens)
 * and record per-token base ranks into `outBaseRanks` so agent matching can reuse them without
 * allocating a closure or per-token wrapper objects.
 */
export function scoreWorkspaceBaseFields(
  tokens: readonly string[],
  title: string,
  subtitle: string,
  outBaseRanks: (number | null)[],
): WorkspaceTextMatch | null {
  const lowerTitle = title.length > 0 ? title.toLowerCase() : "";
  const lowerSubtitle = subtitle.length > 0 ? subtitle.toLowerCase() : "";
  const tokenCount = tokens.length;
  outBaseRanks.length = tokenCount;
  let matchRank = 0;
  let weakest = FIELD_START_RANK;
  let matched = true;
  for (let i = 0; i < tokenCount; i += 1) {
    const rank = bestTwoLowerFieldRank(tokens[i], lowerTitle, lowerSubtitle);
    outBaseRanks[i] = rank;
    if (rank === null) {
      matched = false;
    } else if (matched) {
      matchRank += rank;
      if (rank > weakest) weakest = rank;
    }
  }
  if (!matched) return null;
  return {
    matchClass: matchClassForWeakest(weakest),
    score: { fieldRank: VISIBLE_FIELD_RANK, matchRank },
  };
}

/** Score an agent title combined with precomputed workspace base ranks. */
export function scoreWorkspaceAgentTitle(
  tokens: readonly string[],
  baseRanks: readonly (number | null)[],
  order: readonly number[],
  agentTitle: string,
): WorkspaceTextMatch | null {
  const lowerTitle = agentTitle.length > 0 ? agentTitle.toLowerCase() : "";
  let matchRank = 0;
  let weakest = FIELD_START_RANK;
  for (let i = 0; i < order.length; i += 1) {
    const idx = order[i];
    let rank = baseRanks[idx];
    if (lowerTitle.length > 0 && rank !== FIELD_START_RANK) {
      const titleRank = scoreLowerTokenInLowerField(tokens[idx], lowerTitle, true, rank);
      if (titleRank !== null && (rank === null || titleRank < rank)) rank = titleRank;
    }
    if (rank === null) return null;
    matchRank += rank;
    if (rank > weakest) weakest = rank;
  }
  return {
    matchClass: matchClassForWeakest(weakest),
    score: { fieldRank: VISIBLE_FIELD_RANK, matchRank },
  };
}

/** Reuse the common visible fields when testing an optional agent title against this workspace. */
export function prepareWorkspaceTextMatch(tokens: readonly string[], fields: readonly string[]) {
  const lowerFields: string[] = [];
  for (let i = 0; i < fields.length; i += 1) {
    lowerFields.push(fields[i].toLowerCase());
  }
  const tokenRanks: { token: string; base: number | null }[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    tokenRanks.push({ token, base: bestLowerFieldRank(token, lowerFields, null) });
  }
  // Reject titles missing a required token before checking whether they improve an existing match.
  tokenRanks.sort((left, right) => Number(left.base !== null) - Number(right.base !== null));
  return (title?: string): WorkspaceTextMatch | null => {
    const lowerTitle = title !== undefined ? title.toLowerCase() : undefined;
    let matchRank = 0;
    let weakest = FIELD_START_RANK;
    for (let i = 0; i < tokenRanks.length; i += 1) {
      const { token, base } = tokenRanks[i];
      let rank = base;
      if (lowerTitle !== undefined && lowerTitle.length > 0 && rank !== FIELD_START_RANK) {
        const titleRank = scoreLowerTokenInLowerField(token, lowerTitle, true, rank);
        if (titleRank !== null && (rank === null || titleRank < rank)) rank = titleRank;
      }
      if (rank === null) return null;
      matchRank += rank;
      if (rank > weakest) weakest = rank;
    }
    return {
      matchClass: matchClassForWeakest(weakest),
      score: { fieldRank: VISIBLE_FIELD_RANK, matchRank },
    };
  };
}

/** Join non-empty subtitle parts with " · ", dropping null/undefined/empty. */
export function joinSubtitleParts(parts: readonly (string | null | undefined)[]): string {
  return parts.filter((part): part is string => Boolean(part)).join(" · ");
}

/**
 * Field order carries no meaning: every token is scored against each field on its own, so
 * ["Mode", "Auto mode"] and its reverse both match "mode auto" and "auto mode".
 */
function contributionVisibleFields(contribution: CommandCenterContribution): readonly string[] {
  const presentation = contribution.presentation;
  if (presentation.kind !== "action") return presentation.path;
  const subtitle = presentation.subtitle;
  if (subtitle) {
    actionVisibleTwo[0] = presentation.title;
    actionVisibleTwo[1] = subtitle;
    return actionVisibleTwo;
  }
  actionVisibleOne[0] = presentation.title;
  return actionVisibleOne;
}

/** How many lines of text the row draws, which decides its height. */
function resultLineCount(result: CommandCenterResult): 1 | 2 | 3 {
  if (result.kind === "workspace") return result.matchedAgent ? 3 : 2;
  if (result.kind === "archived-agent") return 2;
  if (result.kind === "file" || result.kind === "show-all") return 1;
  const presentation = result.contribution.presentation;
  return presentation.kind === "action" && presentation.subtitle ? 2 : 1;
}

function resultHeight(result: CommandCenterResult, metrics: CommandCenterListMetrics): number {
  const lines = resultLineCount(result);
  if (lines === 3) return metrics.threeLineRow;
  return lines === 2 ? metrics.twoLineRow : metrics.singleLineRow;
}

/**
 * Order two sections. Total and transitive: the mixed case (one score present, one absent)
 * cannot occur, because scores exist exactly on band-0 sections with a non-empty query, band is
 * compared first so cross-band pairs never reach the score clause, and within band 0 either
 * every section has a score or none does.
 */
function compareResultSections(
  left: CommandCenterResultSection,
  right: CommandCenterResultSection,
): number {
  if (left.band !== right.band) return left.band - right.band;
  if (left.score && right.score) {
    const delta = compareCommandCenterScores(left.score, right.score);
    if (delta !== 0) return delta;
  }
  if (left.rank !== right.rank) return left.rank - right.rank;
  return left.id === right.id ? 0 : compareText(left.id, right.id);
}

/**
 * One result per contribution, the same object on every keystroke, so its list row does not
 * re-render while the contribution stays in the list. How well it matches is not part of it.
 */
const contributionResults = new WeakMap<
  CommandCenterContribution,
  CommandCenterContributionResult
>();

function contributionResult(
  contribution: CommandCenterContribution,
): CommandCenterContributionResult {
  let result = contributionResults.get(contribution);
  if (!result) {
    result = {
      kind: "contribution",
      id: contribution.id,
      contribution,
      run: contribution.run,
    };
    contributionResults.set(contribution, result);
  }
  return result;
}

/** A built-in row that orders by how recently it saw activity. */
export interface CommandCenterRecentRow {
  activityAt: Date | null;
}

/** Most recent first. A row with no timestamp sorts after every row that has one. */
export function compareByRecency(left: CommandCenterRecentRow, right: CommandCenterRecentRow) {
  return (right.activityAt?.getTime() ?? 0) - (left.activityAt?.getTime() ?? 0);
}

/**
 * Group contributions into their sections, ranked by the query. `includeQueryOnly` lists the
 * contributions that otherwise wait for a query, for a list whose whole job is browsing them.
 */
export function buildContributionSections(
  contributions: readonly CommandCenterContribution[],
  query: string,
  options: { includeQueryOnly?: boolean; hideSectionTitle?: boolean } = {},
): CommandCenterResultSection[] {
  const tokens = tokenizeQuery(query);
  const hasQuery = tokens.length > 0;
  const includeQueryOnly = Boolean(options.includeQueryOnly);
  const hideSectionTitle = Boolean(options.hideSectionTitle);

  const scoreByResult = new Map<CommandCenterContributionResult, CommandCenterScore>();
  const groupIndexById = new Map<string, number>();
  const sections: MutableContributionSection[] = [];

  for (let index = 0; index < contributions.length; index += 1) {
    const contribution = contributions[index];
    if (contribution.visibility === "query" && !hasQuery && !includeQueryOnly) continue;
    let score: CommandCenterScore | undefined;
    if (hasQuery) {
      // The score is the filter: null means no token found a home, so the row is out.
      const matched = scoreSearchFieldsForTokens(
        tokens,
        contributionVisibleFields(contribution),
        contribution.keywords,
      );
      if (!matched) continue;
      score = matched;
    }

    let sectionIndex = groupIndexById.get(contribution.group);
    let section: MutableContributionSection;
    if (sectionIndex === undefined) {
      const title =
        !hideSectionTitle && contribution.presentation.kind === "action"
          ? contribution.presentation.sectionTitle
          : undefined;
      section = {
        id: contribution.group,
        band: CONTRIBUTION_SECTION_BAND,
        rank: contribution.groupRank,
        title,
        results: [],
      };
      if (score) {
        section.score = score;
      }
      sectionIndex = sections.length;
      sections.push(section);
      groupIndexById.set(contribution.group, sectionIndex);
    } else {
      section = sections[sectionIndex];
      if (score) {
        if (!section.score || compareCommandCenterScores(score, section.score) < 0) {
          section.score = score;
        }
      }
    }

    const result = contributionResult(contribution);
    if (score) scoreByResult.set(result, score);
    section.results.push(result);
  }

  // With no query there is nothing to rank by, so leave the registry order untouched.
  if (!hasQuery) return sections;

  // Results were pushed in registry order, so ES2019 stable sort preserves registry-index
  // tie-breaking without an auxiliary Map lookup per comparison.
  for (const section of sections) {
    section.results.sort((left, right) =>
      compareCommandCenterScores(scoreByResult.get(left)!, scoreByResult.get(right)!),
    );
  }
  return sections.sort(compareResultSections);
}

/**
 * Which way the list reads from the field.
 *
 * - `top-down`: the field sits above the list, so the best match is the top row.
 * - `bottom-up`: the field sits below the list, so the best match is the bottom row, nearest the
 *   field. Rows still come in data order from the best match outward, and the list renders them
 *   inverted. Each section's label therefore follows its results, so it lands above them on
 *   screen. Offsets measure from the field, which is where an inverted list's scroll offset
 *   starts.
 */
export type CommandCenterListDirection = "top-down" | "bottom-up";

/** Which way an arrow key moves the selection: the next result is drawn further from the field. */
export function moveForArrowKey(
  direction: CommandCenterListDirection,
  key: "ArrowUp" | "ArrowDown",
): "next" | "previous" {
  const towardNext = direction === "top-down" ? "ArrowDown" : "ArrowUp";
  return key === towardNext ? "next" : "previous";
}

export function projectCommandCenterRows(
  sections: readonly CommandCenterResultSection[],
  metrics: CommandCenterListMetrics,
  direction: CommandCenterListDirection = "top-down",
): CommandCenterListProjection {
  const populated: CommandCenterResultSection[] = [];
  let needsSort = false;
  let previous: CommandCenterResultSection | undefined;
  for (let i = 0; i < sections.length; i += 1) {
    const section = sections[i];
    if (section.results.length === 0) continue;
    if (previous !== undefined && compareResultSections(previous, section) > 0) {
      needsSort = true;
    }
    previous = section;
    populated.push(section);
  }
  if (needsSort) {
    populated.sort(compareResultSections);
  }

  const rows: CommandCenterListRow[] = [];
  const selectableResults: CommandCenterResult[] = [];
  const rowIndexByResultId = new Map<string, number>();
  const offsets: number[] = [];
  let offset = 0;
  function push(row: CommandCenterListRow) {
    offsets.push(offset);
    if (row.kind === "result") rowIndexByResultId.set(row.result.id, rows.length);
    rows.push(row);
    offset += row.height;
  }

  for (const [sectionIndex, section] of populated.entries()) {
    // The rule sits on top of a section's label, between it and whatever is drawn above it.
    const divider =
      direction === "top-down" ? sectionIndex > 0 : sectionIndex < populated.length - 1;
    const labelHeight =
      (divider ? metrics.sectionDivider : 0) + (section.title ? metrics.sectionTitle : 0);
    const label: CommandCenterListRow | null =
      labelHeight > 0
        ? {
            kind: "section",
            key: `section:${section.id}`,
            title: section.title,
            divider,
            height: labelHeight,
          }
        : null;
    if (label && direction === "top-down") push(label);
    for (const result of section.results) {
      push({ kind: "result", key: result.id, result, height: resultHeight(result, metrics) });
      selectableResults.push(result);
    }
    if (label && direction === "bottom-up") push(label);
  }

  return { rows, selectableResults, rowIndexByResultId, offsets };
}

export function preserveActiveResultId(
  activeId: string | null,
  results: readonly CommandCenterResult[],
): string | null {
  if (activeId && results.some((result) => result.id === activeId)) return activeId;
  return results[0]?.id ?? null;
}

export function moveActiveResultId(
  activeId: string | null,
  results: readonly CommandCenterResult[],
  direction: "next" | "previous",
): string | null {
  if (results.length === 0) return null;
  const current = results.findIndex((result) => result.id === activeId);
  const delta = direction === "next" ? 1 : -1;
  let start = current;
  if (current < 0 && direction === "previous") start = 0;
  const next = (start + delta + results.length) % results.length;
  return results[next].id;
}
