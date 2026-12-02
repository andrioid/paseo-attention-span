import { describe, expect, it } from "vitest";
import { sameName } from "../../shared/names";
import type { CoverageCheck, CoverageKind } from "../../shared/setup";
import { checkCoverage } from "./setup";

// GitHub, asked whether an org or repo is there: only acme and acme/shop are.
const found = async (kind: CoverageKind, name: string): Promise<CoverageCheck> => {
  const known = (kind === "org" ? ["acme"] : ["acme/shop"]).find((candidate) => sameName(candidate, name));
  return known ? { name: known, error: null } : { name: null, error: `${name} wasn't found on GitHub` };
};

describe("coverage", () => {
  it("SRC-02: checks an org or repo before it's saved, keeping GitHub's exact name", async () => {
    expect(await checkCoverage("repo", " https://github.com/ACME/Shop/ ", found)).toEqual({ name: "acme/shop", error: null });
    expect(await checkCoverage("org", "Acme", found)).toEqual({ name: "acme", error: null });
    expect((await checkCoverage("repo", "acme/shpo", found)).error).toMatch(/acme\/shpo wasn't found/);
    expect((await checkCoverage("repo", "shop", found)).error).toMatch(/owner\/name/);
    expect((await checkCoverage("org", "acme/shop", found)).error).toMatch(/organization's name/);
  });
});
