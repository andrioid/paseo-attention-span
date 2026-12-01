import { describe, expect, it } from "vitest";
import { hostNamed, placesOf, placeText, waitingName } from "../shared/places";
import { fixtureSource, harness, now, SETTLES } from "./test-harness";

// What the service shows with these hosts beside GitHub, each with the whole fixture.
async function shown(...hosts: string[]) {
  const h = harness({ refreshMinutes: 600 }, undefined, { others: hosts.map((host) => fixtureSource(host, SETTLES)) });
  await h.start();
  await h.service.get("live");
  await h.service.get("history");
  return now(h.service);
}
// A card's place as it reads.
const reads = (view: Awaited<ReturnType<typeof shown>>, repo: string) => {
  const { owner, name, host } = placeText(placesOf(view), repo, view);
  return [owner + name, ...(host ? [host] : [])].join(" · ");
};

describe("telling hosts apart", () => {
  it("ATT-05: cards say their provider only once several are on", async () => {
    expect(placesOf(await shown()).several).toBe(false);
    expect(placesOf(await shown("gitlab.com")).several).toBe(true);
    expect(placesOf(undefined).several).toBe(false);
  });

  it("ATT-20: a host is named only where the same path is on another host of the same provider", async () => {
    const one = await shown("gitlab.com");
    expect([reads(one, "acme/shop"), reads(one, "gitlab.com/acme/shop")]).toEqual(["acme/shop", "acme/shop"]);
    const two = await shown("gitlab.com", "git.example.com");
    expect(reads(two, "acme/shop")).toBe("acme/shop");
    expect(reads(two, "gitlab.com/acme/shop")).toBe("acme/shop · gitlab.com");
    expect(reads(two, "git.example.com/Acme/shop")).toMatch(/shop · git\.example\.com$/);
    expect(hostNamed(placesOf(two), "gitlab.com/acme/only-here")).toBeNull();
  });

  it("WAI-01: the same login on two hosts is told apart in Waiting; one that isn't is named as ever", async () => {
    const names = ({ waiting }: Awaited<ReturnType<typeof shown>>) => waiting.flatMap(({ who }) => (who ? [waitingName(who, waiting)] : []));
    expect(names(await shown())).toContain("bob");
    const both = names(await shown("gitlab.com"));
    expect(both).toEqual(expect.arrayContaining(["bob · github.com", "bob · gitlab.com"]));
    expect(new Set(both).size).toBe(both.length);
  });
});
