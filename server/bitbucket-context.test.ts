import { describe, expect, it } from "vitest";
import { addressContext, againContext } from "./bitbucket-context";
import type { BbComment } from "./bitbucket-types";

const comment = (id: number, name: string, raw: string, extra: Partial<BbComment> = {}): BbComment => ({ id, created_on: `2026-11-26T00:00:0${id}Z`, content: { raw }, user: { display_name: name }, ...extra });

describe("Bitbucket context", () => {
  it("SES-04: Address gets who requested changes and the conversation comments, not only threads in the diff", () => {
    const context = addressContext(
      [
        { state: "changes_requested", user: { display_name: "Robin Hale" } },
        { state: "approved", user: { display_name: "Sam Ortiz" } },
      ],
      [comment(1, "Robin Hale", "Please add the branch naming rules too."), comment(2, "Me", "Will do", { parent: { id: 1 } })],
    );
    expect(context).toContain("Changes requested by: Robin Hale");
    expect(context).not.toContain("Sam Ortiz");
    expect(context).toContain("- Robin Hale: Please add the branch naming rules too.\n  Me: Will do");
    expect(context).toContain("No unresolved review threads in the diff.");
  });

  it("SES-04: Address lists unresolved threads in the diff with their place, and leaves resolved ones out", () => {
    const context = addressContext(
      [],
      [
        comment(1, "A", "rename this", { inline: { path: "src/x.ts", to: 12 } }),
        comment(2, "B", "done already", { inline: { path: "src/y.ts", to: 3 }, resolution: { created_on: "2026-11-26T00:00:09Z" } }),
      ],
    );
    expect(context).toBe("Unresolved review threads:\n- src/x.ts:12\n  A: rename this");
  });

  it("REV-02: Review again gets my threads with the replies, and the commits since the newest one dated before my review", () => {
    const isMe = (user: BbComment["user"]) => user.display_name === "Me";
    const comments = [comment(1, "Me", "round half-even here", { inline: { path: "src/x.ts", to: 7 } }), comment(2, "Dana", "done", { parent: { id: 1 }, inline: { path: "src/x.ts", to: 7 } }), comment(3, "Lee", "unrelated")];
    const commits = [
      { hash: "new2", date: "2026-11-27T00:00:00+00:00" },
      { hash: "old1", date: "2026-11-25T00:00:00+00:00" },
    ];
    const context = againContext(comments, isMe, "changes_requested", "2026-11-26T00:00:00.000Z", commits, { headRefOid: "new2", baseRefName: "main" });
    expect(context).toContain("you requested changes");
    expect(context).toContain("old1 is the newest commit dated before then");
    expect(context).toContain("git log old1..new2");
    expect(context).toContain("- src/x.ts:7 (unresolved)\n  you: round half-even here\n  Dana: done");
    expect(context).not.toContain("unrelated");
    expect(againContext([], isMe, "approved", "2026-11-20T00:00:00.000Z", commits, { headRefOid: "new2", baseRefName: "main" })).toContain("review the whole diff against main");
  });
});
