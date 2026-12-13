import {
  compareMatchScores,
  type MatchScore,
  prepareTextFieldsScorer,
} from "@getpaseo/protocol/search/text-match";

export type ComboboxOptionKind = "directory" | "file";

export interface ComboboxOptionModel {
  id: string;
  label: string;
  description?: string;
  /** Additional text to match without displaying it in the option row. */
  searchText?: string;
  kind?: ComboboxOptionKind;
  /** Stays above the other options, set apart by a divider, even while searching. */
  pinned?: boolean;
}

const SECONDARY_TEXT_FALLBACK_TIER = 99;

function scoreOption(
  opt: ComboboxOptionModel,
  scoreFields: ReturnType<typeof prepareTextFieldsScorer>,
): MatchScore | null {
  const best = scoreFields([opt.label, opt.id]);
  if (best) return best;
  const secondaryFields = opt.searchText
    ? [opt.label, opt.id, opt.description ?? "", opt.searchText]
    : [opt.description ?? ""];
  const secondaryScore = scoreFields(secondaryFields);
  if (!secondaryScore) return null;
  return { ...secondaryScore, tier: secondaryScore.tier + SECONDARY_TEXT_FALLBACK_TIER };
}

export interface BuildVisibleComboboxOptionsInput {
  options: ComboboxOptionModel[];
  searchQuery: string;
  searchable: boolean;
  allowCustomValue: boolean;
  customValuePrefix: string;
  customValueDescription?: string;
  customValueKind?: ComboboxOptionKind;
}

export function shouldShowCustomComboboxOption(input: {
  options: ComboboxOptionModel[];
  searchQuery: string;
  searchable: boolean;
  allowCustomValue: boolean;
}): boolean {
  const sanitizedSearchValue = input.searchQuery.trim();
  if (!input.searchable || !input.allowCustomValue || sanitizedSearchValue.length === 0) {
    return false;
  }

  const normalizedSearch = sanitizedSearchValue.toLowerCase();
  const previous = previousSearch.get(input.options);
  // An exact label or ID necessarily matched every search token.
  const candidates = previous?.query === normalizedSearch ? previous.ranked : input.options;
  return !candidates.some(
    (opt) =>
      opt.id.toLowerCase() === normalizedSearch || opt.label.toLowerCase() === normalizedSearch,
  );
}

interface ComboboxSearch {
  query: string;
  matches: ComboboxOptionModel[];
  ranked: ComboboxOptionModel[];
}

const previousSearch = new WeakMap<ComboboxOptionModel[], ComboboxSearch>();

export function filterAndRankComboboxOptions(
  options: ComboboxOptionModel[],
  search: string,
): ComboboxOptionModel[] {
  if (!search) return options;
  const query = search.trim().toLowerCase();
  const previous = previousSearch.get(options);
  if (previous?.query === query) return previous.ranked;
  // Extending a token or appending another token cannot introduce a match.
  const source = previous?.query && query.startsWith(previous.query) ? previous.matches : options;
  const scoreFields = prepareTextFieldsScorer(query);
  const scored: { opt: ComboboxOptionModel; score: MatchScore }[] = [];
  for (const opt of source) {
    const score = scoreOption(opt, scoreFields);
    if (score) scored.push({ opt, score });
  }
  // Keep input order for the next query, including exact ties after scoring.
  const matches = scored.length === source.length ? source : scored.map((entry) => entry.opt);
  scored.sort((a, b) => {
    const pinnedFirst = Number(Boolean(b.opt.pinned)) - Number(Boolean(a.opt.pinned));
    if (pinnedFirst !== 0) return pinnedFirst;
    const cmp = compareMatchScores(a.score, b.score);
    if (cmp !== 0) return cmp;
    return a.opt.label.localeCompare(b.opt.label);
  });
  const ranked = scored.map((entry) => entry.opt);
  previousSearch.set(options, { query, matches, ranked });
  return ranked;
}

export function buildVisibleComboboxOptions(
  input: BuildVisibleComboboxOptionsInput,
): ComboboxOptionModel[] {
  const normalizedSearch = input.searchable ? input.searchQuery.trim().toLowerCase() : "";
  const filteredOptions = filterAndRankComboboxOptions(input.options, normalizedSearch);

  const sanitizedSearchValue = input.searchQuery.trim();
  const showCustomOption = shouldShowCustomComboboxOption({
    options: input.options,
    searchQuery: input.searchQuery,
    searchable: input.searchable,
    allowCustomValue: input.allowCustomValue,
  });

  if (!showCustomOption) return filteredOptions;

  const trimmedPrefix = input.customValuePrefix.trim();
  const customLabel =
    trimmedPrefix.length > 0 ? `${trimmedPrefix} "${sanitizedSearchValue}"` : sanitizedSearchValue;
  const customOption: ComboboxOptionModel = {
    id: sanitizedSearchValue,
    label: customLabel,
    description: input.customValueDescription,
    kind: input.customValueKind,
  };
  return [customOption].concat(filteredOptions);
}

export function orderVisibleComboboxOptions(
  visibleOptions: ComboboxOptionModel[],
  optionsPosition: "below-search" | "above-search",
): ComboboxOptionModel[] {
  if (optionsPosition !== "above-search") {
    return visibleOptions;
  }
  return visibleOptions.toReversed();
}

export function getComboboxFallbackIndex(
  itemCount: number,
  optionsPosition: "below-search" | "above-search",
): number {
  if (itemCount <= 0) {
    return -1;
  }
  return optionsPosition === "above-search" ? itemCount - 1 : 0;
}
