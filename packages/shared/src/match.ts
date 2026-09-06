// Resolves a typed name against a list of named things, case-folded, then
// exact match, then prefix, then substring, in that order. The order is what
// stops laxity from misfiring: a character named exactly `Guard` is never
// lost to a `Guard Captain` standing beside it.
export function matchByName<T extends { name: string }>(
  candidates: readonly T[],
  input: string,
): T | undefined {
  const trimmed = input.trim();

  // An empty needle has to be rejected before the prefix pass, not left to
  // fail it: ''.startsWith('') is true, so every candidate would otherwise
  // match and the first one in the list would win by accident.
  if (trimmed === '') return undefined;

  const needle = trimmed.toLowerCase();

  for (const candidate of candidates) {
    if (candidate.name.toLowerCase() === needle) return candidate;
  }

  for (const candidate of candidates) {
    if (candidate.name.toLowerCase().startsWith(needle)) return candidate;
  }

  for (const candidate of candidates) {
    if (candidate.name.toLowerCase().includes(needle)) return candidate;
  }

  return undefined;
}
