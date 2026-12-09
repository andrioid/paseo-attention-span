// GitHub's logins, owner and repo names, and so item keys ("owner/name#number"), ignore case; so do org issue field
// names, as people type them in config.json. Compare them only through these.

// The same name, whatever its case; nothing matches a missing one.
export function sameName(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

// What someone is called on screen; a login is what tells accounts apart, and where it isn't a name, there's one beside it.
export const shownName = ({ login, name }: { login: string; name?: string }): string => name ?? login;

// Each name once, ignoring case, in the first spelling seen.
export function uniqueKeys(keys: string[]): string[] {
  const unique = new Map<string, string>();
  for (const key of keys) if (!unique.has(key.toLowerCase())) unique.set(key.toLowerCase(), key);
  return [...unique.values()];
}

// Names for looking up, ignoring case: `keySet(keys).has(key.toLowerCase())`.
export const keySet = (keys: Iterable<string>): Set<string> => new Set([...keys].map((key) => key.toLowerCase()));

// Some of them by name, for a sentence.
export const named = (names: string[]): string => (names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", "));

// What isn't known of changes, in the words of every provider.
export const cantTellBehind = (keys: string[]): string => `Couldn't tell how far ${named(keys)} ${keys.length > 1 ? "are behind their base" : "is behind its base"}.`;
export const cantTellMerge = (keys: string[]): string => `Couldn't tell if ${named(keys)} can merge.`;
