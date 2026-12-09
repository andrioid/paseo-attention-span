// Problems in a provider's own words, for the log, once for as long as they stay the same: an error's id and time don't count.
const logged = new Map<string, string>();
export function log(what: string, problems: string[]): void {
  const same = problems
    .map((problem) => problem.replace(/`[^`]*`|\d{2,}/g, ""))
    .sort()
    .join();
  if (problems.length && same !== logged.get(what)) console.error(`${what}:`, problems.join("; "));
  if (problems.length) logged.set(what, same);
  else logged.delete(what);
}
