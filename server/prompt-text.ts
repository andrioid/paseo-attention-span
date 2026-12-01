// What goes into a session's prompt, of any provider's [SES-04].

// Cuts long text, but lists every link from the cut part so the agent can still open them, like a Jam recording at the
// bottom of a support issue.
export function clip(text: string | null | undefined, max: number): string {
  const value = (text ?? "").trim();
  if (value.length <= max) return value;
  const links = (part: string) => [...part.matchAll(/(.?)(https?:\/\/[^\s<>"'`\[\]]+)/gi)].map(([, before, url]) => trimLink(url, before));
  const kept = new Set(links(value.slice(0, max)));
  // A link the cut splits in half is listed whole.
  const cut = [...new Set(links(value))].filter((url) => !kept.has(url));
  const listed = cut.length ? `\nLinks in the cut part:\n${cut.map((url) => `- ${url}`).join("\n")}` : "";
  return `${value.slice(0, max)}\n…(truncated)${listed}`;
}

// A link runs to the first space, quote or square bracket. Trailing punctuation belongs to the sentence, a closing
// parenthesis only when the link has no opening one (Markdown's [text](url)), and * or _ only when they also open it
// (**url**, _url_).
function trimLink(url: string, before: string): string {
  let link = url;
  for (let previous = ""; previous !== link; ) {
    previous = link;
    link = link.replace(/[.,;:!?]+$/, "");
    if (link.endsWith(")") && (link.match(/\(/g)?.length ?? 0) < (link.match(/\)/g)?.length ?? 0)) link = link.slice(0, -1);
    if ((before === "*" || before === "_") && link.endsWith(before)) link = link.replace(before === "*" ? /\*+$/ : /_+$/, "");
  }
  return link;
}

export const join = (...parts: string[]) => parts.filter(Boolean).join("\n\n");

// What one page of a review query leaves out, with where to read the rest.
export const notShown = (count: number, what: string, url: string) => (count > 0 ? `${count} ${what} not shown, see ${url}` : "");

// How to find the commits since the one I reviewed: they follow it, perhaps with the base merged in, or the branch was
// rebased or force-pushed past it. The
// rebase case compares the two versions from where they meet, as the base may have moved too, a stack's parent with it.
export function sinceSteps(reviewed: string | undefined, head: string, base: string, { gone, pr }: { gone: string; pr: string }): string {
  if (!reviewed) return `${gone}, so review the whole diff against ${base} and say you couldn't narrow it down.`;
  if (reviewed === head) return `No commits since: the head is still ${head}. What's new is in the replies below.`;
  return [
    `You reviewed commit ${reviewed}; the head is now ${head}.`,
    `- \`git fetch origin ${reviewed} ${head}\``,
    `- If \`git merge-base --is-ancestor ${reviewed} ${head}\`: the new commits are \`git log ${reviewed}..${head}\`, their changes \`git diff ${reviewed}..${head}\`. If one of them merges ${base} in, what came with it isn't the ${pr}'s: review the author's own commits (\`git log --first-parent --no-merges ${reviewed}..${head}\`, each with \`git show\`) and the merge's conflict resolutions (\`git show --remerge-diff <merge>\`) instead of the whole diff.`,
    `- Otherwise the branch was rebased or force-pushed: compare the two versions with \`git range-diff ${reviewed}...${head}\`. Commits that came with ${base} or a rebased parent show up too, as added, dropped or matched; leave those out.`,
    `- If ${reviewed} can't be fetched, review the whole diff against ${base} and say you couldn't narrow it down.`,
  ].join("\n");
}
