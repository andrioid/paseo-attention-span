import { describe, expect, it } from "vitest";
import { addressContext } from "./bitbucket-context";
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
});
