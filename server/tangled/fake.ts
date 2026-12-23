import { at } from "../test-harness";
const HOUR = 3600000;
const path = "team.example/shop";
export const repo = "tangled.org/" + path;
export const me = "did:plc:me";
const did = "did:plc:shop";
export function ticket(id: number, kind: "pull" | "issue", author: string, assignees: string[] = []) {
  return {
    uri: `at://${did}/org.tangled.track.ticket/${id}`,
    cid: "ticket" + id,
    id,
    kind,
    author,
    state: "open",
    fork: false,
    head: "b".repeat(40),
    round: "first",
    status: "success",
    createdAt: at(-HOUR),
    comments: [] as { editor: string; body: { text: string; mentions?: { did: string; handle: string }[] }; createdAt: string; uri: string }[],
    value: { createdAt: at(-HOUR), title: { text: `Ticket ${id}` }, body: { text: "Broken link" }, assignees, ...(kind === "pull" ? { targetBranch: "main" } : {}) },
  };
}
export function tangled(items: ReturnType<typeof ticket>[]) {
  const site = { items, login: me, merged: "", conflicts: false };
  const json = (data: unknown) => ({ stdout: JSON.stringify(data), stderr: "", code: 0 });
  async function run(args: string[], input?: string) {
    const option = (key: string) => args.find((arg) => arg.startsWith(key + "="))?.slice(key.length + 1);
    if (args.includes("auth")) return json([{ current: true, valid: true, did: site.login, handle: "me.example" }]);
    if (args.includes("repo") && (args.includes(did) || args.includes(path))) return json({ did, owner: me, ownerHandle: "team.example", name: "shop" });
    if (args.includes("org.tangled.repo.listIssues")) return json({ items: items.filter((i) => i.kind === "issue" && i.state === "open") });
    if (args.includes("org.tangled.search.query")) {
      const q = option("q") ?? "";
      const all = items.filter((t) => t.kind === option("kind") && q.includes("is:" + t.state) && (q.includes("author:") ? t.author === me : t.value.assignees.includes(me)));
      const start = Number(option("cursor") ?? 0);
      return json({ hits: all.slice(start, start + 1), total: all.length, cursor: start + 1 < all.length ? String(start + 1) : undefined });
    }
    if (args.includes("org.tangled.temp.git.getRef")) return json({ oid: "a".repeat(40) });
    if (args.includes("org.tangled.temp.git.mergeCheck")) return json({ isConflicted: site.conflicts });
    if (args.includes("org.tangled.feed.listReactionsBy")) return json({ items: [] });
    const item = items.find((t) => t.uri === option("ticket") || args.includes(String(t.id)) || args.includes(t.head));

    if (args.includes("retry")) {
      const failed = items.find((t) => t.status === "failed");
      if (failed) failed.status = "running";
      return { code: 0, stdout: "3n5cp5rh5dn22", stderr: "" };
    }
    if (!item) throw new Error("Missing Tangled ticket");
    if (args.includes("org.tangled.temp.track.listTicketEvents")) return json({ events: [{ state: item.state, createdAt: at(-HOUR), actor: me }] });
    if (args.includes("org.tangled.temp.review.listPatches"))
      return json({ items: [{ cid: item.round, value: { head: { oid: item.head }, source: { repo: item.fork ? "did:plc:fork" : did, branch: "fix-" + item.id }, createdAt: item.createdAt } }] });
    if (args.includes("pipeline")) return json(item.status ? [{ commit: item.head, id: "test", trigger: { pull: item.uri }, workflows: [{ name: "test.yml", status: item.status }] }] : []);
    if (args.includes("view")) return json({ ...item, author: { did: item.author } });
    if (args.includes("merge")) {
      site.merged = item.head;
      item.state = "completed";
      return json({ head: item.head, branch: "main", ticket: { uri: item.uri } });
    }
    if (args.includes("comment")) item.comments.push({ editor: me, createdAt: at(0), body: { text: input ?? "" }, uri: "comment" });
    else if (args.includes("assign")) item.value.assignees = args.includes("--remove") ? item.value.assignees.filter((did) => did !== site.login) : [...item.value.assignees, site.login];
    else if (args.includes("close")) item.state = "closed";
    else if (args.includes("reopen")) item.state = "open";
    else throw new Error("Unknown Tangled command");
    return json({ uri: item.uri });
  }
  return { site, run };
}
