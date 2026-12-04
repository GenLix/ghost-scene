const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const LATIN_WORD = /[a-z0-9_]{2,}/gi;

export function extractSearchTokens(text: string): string[] {
  const normalized = text.normalize("NFKC").toLowerCase();
  const tokens = new Set<string>();

  for (const match of normalized.matchAll(LATIN_WORD)) {
    const token = match[0];
    if (token.length <= 64) tokens.add(token);
  }

  for (const match of normalized.matchAll(CJK_RUN)) {
    const chars = [...match[0]];
    for (let i = 0; i < chars.length; i += 1) {
      tokens.add(chars[i]!);
      if (i + 1 < chars.length) {
        tokens.add(`${chars[i]!}${chars[i + 1]!}`);
      }
    }
  }

  return [...tokens];
}

export function tokenizeForSearch(text: string): string {
  return extractSearchTokens(text).join(" ");
}

export function buildFtsMatchQuery(queryText: string, maxTerms = 64): string | undefined {
  const tokens = extractSearchTokens(queryText);
  if (tokens.length === 0) return undefined;
  // Prefer multi-char tokens (bigrams / words) before single CJK chars for higher precision
  const prioritized = [
    ...tokens.filter((token) => [...token].length >= 2),
    ...tokens.filter((token) => [...token].length === 1),
  ].slice(0, maxTerms);
  if (prioritized.length === 0) return undefined;
  return prioritized
    .map((token) => `"${token.replaceAll('"', '""')}"`)
    .join(" OR ");
}
