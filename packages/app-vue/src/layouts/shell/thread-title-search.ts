// T3 Code e783df705 (MIT). Only the local title predicate and its string helpers.
// packages/shared/src/path.ts

// Latin letters NFKD leaves whole (ł, ø, ß) or splits with a spacing mark (Ŀ, ŉ).
const LATIN_FOLDS: Record<string, string> = {
  Ŀ: 'L',
  ŀ: 'l',
  ŉ: 'n',
  Đ: 'D',
  đ: 'd',
  Ð: 'D',
  ð: 'd',
  ß: 'ss',
  ẞ: 'SS',
  Ł: 'L',
  ł: 'l',
  Ø: 'O',
  ø: 'o',
  Æ: 'AE',
  æ: 'ae',
  Œ: 'OE',
  œ: 'oe',
  Þ: 'TH',
  þ: 'th',
  Ħ: 'H',
  ħ: 'h',
  ı: 'i',
  ĸ: 'q',
  Ŋ: 'N',
  ŋ: 'n',
  Ŧ: 'T',
  ŧ: 't',
};
const LATIN_FOLD_PATTERN = new RegExp(`[${Object.keys(LATIN_FOLDS).join('')}]`, 'g');

/** Folds accented Latin letters to ASCII ("tìm" -> "tim"); other scripts pass through. */
export function foldLatinDiacritics(text: string): string {
  return text
    .replace(LATIN_FOLD_PATTERN, (letter) => LATIN_FOLDS[letter] ?? letter)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
}

// packages/shared/src/paletteSearch.ts
const COMBINING_MARKS = /\p{M}/gu;

// Letters with a stroke or no dot do not decompose, so NFKD leaves them; each has one plain look-alike.
const STROKE_LETTERS: Readonly<Record<string, string>> = {
  ł: 'l',
  ø: 'o',
  đ: 'd',
  ð: 'd',
  ħ: 'h',
  ı: 'i',
};

function foldCharacter(character: string): string {
  // A typed straight apostrophe finds a curly one: iOS keyboards type "’".
  return character
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .toLowerCase()
    .replace('ς', 'σ')
    .replace(/[‘’]/, "'")
    .replace(/[łøđðħı]/, (letter) => STROKE_LETTERS[letter]!);
}

/**
 * `text` with case and accents folded one UTF-16 unit at a time, so offsets
 * and word starts still read from `text` and highlights need no mapping. A
 * letter that folds to more or less than one unit ("ß", "ﬁ") stays as it is.
 */
function foldInPlace(text: string): string {
  return text
    .replace(/[\u0080-\uffff]/g, (character) => {
      const folded = foldCharacter(character);
      return folded.length === 1 ? folded : character;
    })
    .toLowerCase();
}

const QUOTE_OR_SPACE = /["'`“”‘’\s]/;
const DOUBLE_QUOTE = /["“”]/;

// Without the quotes and spaces around a query, so its words never start or end with a
// quote: 'fix sidebar'. A loop: a pattern for mixed runs backtracks on a long run of quotes.
function unwrapQuery(query: string): string {
  let start = 0;
  let end = query.length;
  while (start < end && QUOTE_OR_SPACE.test(query[start]!)) start++;
  while (end > start && QUOTE_OR_SPACE.test(query[end - 1]!)) end--;
  return query.slice(start, end);
}

/** Double quotes around the whole query ask for its words together, as typed: "fix sidebar". */
function isExactQuery(query: string): boolean {
  const trimmed = query.trim();
  return (
    trimmed.length > 2 && DOUBLE_QUOTE.test(trimmed[0]!) && DOUBLE_QUOTE.test(trimmed.slice(-1))
  );
}

/** `text` folded like a query's words, with its quotes kept and whitespace collapsed. */
export function foldWords(text: string): string {
  return foldInPlace(text.normalize('NFC'))
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .join(' ');
}

function foldQueryWords(query: string): string {
  return foldWords(unwrapQuery(query));
}

/**
 * Folded, whitespace-collapsed query; empty when there is nothing to match.
 * An exact query keeps straight double quotes around its words, so scoring sees it.
 */
export function foldSearchQuery(query: string): string {
  const words = foldQueryWords(query);
  return words.length > 0 && isExactQuery(query) ? `"${words}"` : words;
}

// packages/client-runtime/src/state/threadSearch.ts
/**
 * Local title filter for pickers that also show server title search results.
 * Folds like the server search, so it keeps the older threads that search returned.
 */
export function threadTitleMatchesQuery(title: string, query: string): boolean {
  // Locale-free like the server: Turkish casing would turn the folded "I" of "İ" into "ı".
  const needle = foldSearchQuery(foldLatinDiacritics(query));
  if (needle.length === 0) return true;
  // An exact query ("fix sidebar") matches its words together; otherwise each word matches anywhere.
  const words = needle.startsWith('"') ? [needle.slice(1, -1)] : needle.split(' ');
  const folded = foldWords(foldLatinDiacritics(title));
  return words.every((word) => folded.includes(word));
}
