import { describe, expect, it } from "vitest";
import { alsoWaitingOn } from "../shared/item-view";
import { placesOf, waitingName } from "../shared/places";
import { changeModel, personAt } from "../shared/test-builders";
import { mockHost } from "./mock/source";
import { fixtureHost, harness, HOST, MINUTE, now, ours } from "./test-harness";

// What the service shows with these hosts beside GitHub, each with the whole fixture.
async function shown(...hosts: string[]) {
  const h = harness({ refreshMinutes: 600 }, undefined, {
    gitHub: false,
    mocks: (clock) => ["github.com", ...hosts].map((host) => fixtureHost(host, clock, { provider: host === "github.com" ? "github" : "gitlab" })),
  });
  await h.start();
  await h.service.get("live");
  await h.service.get("history");
  return now(h.service);
}

describe("telling hosts apart", () => {
  it("ATT-05: cards say their provider only once several are on", async () => {
    expect(placesOf(await shown()).several).toBe(false);
    expect(placesOf(await shown("gitlab.com")).several).toBe(true);
    expect(placesOf(undefined).several).toBe(false);
  });

  it("WAI-01: the same login on two hosts is told apart in Waiting; one that isn't is named as ever", async () => {
    const names = ({ waiting }: Awaited<ReturnType<typeof shown>>) => waiting.flatMap(({ who }) => (who ? [waitingName(who, waiting)] : []));
    expect(names(await shown())).toContain("bob");
    const both = names(await shown("gitlab.com"));
    expect(both).toEqual(expect.arrayContaining(["bob · github.com", "bob · gitlab.com"]));
    expect(new Set(both).size).toBe(both.length);
  });

  it("WAI-01, WAI-02: someone whose login is only an id is shown by name, and two called the same are still two, whose names may change", async () => {
    const [me, kim, other] = [personAt("id-me", HOST), { ...personAt("id-1", HOST), name: "Kim Lee" }, { ...personAt("id-2", HOST), name: "Kim Lee" }];
    const asked = (number: number, ...requested: (typeof kim)[]) => changeModel(ours(`acme/shop#${number}`), me, { decision: "undecided", requested });
    const facts = { mine: [asked(1, kim, other), asked(2, kim)] };
    const h = harness({ refreshMinutes: 600 }, undefined, { gitHub: false, mocks: (clock) => [mockHost("gitlab", HOST, clock, { has: { login: me.login, live: facts } })] });
    await h.start();
    const groups = async () => {
      const { waiting } = await now(h.service);
      return waiting
        .filter(({ who }) => who?.host === HOST)
        .map(({ who, items }) => [
          waitingName(who!, waiting),
          items.map(({ number }) => number).sort((a, b) => a - b),
          alsoWaitingOn(
            items.find(({ number }) => number === 1)!,
            who,
          ),
        ]);
    };
    expect(await groups()).toEqual([
      ["Kim Lee", [1, 2], ["Kim Lee"]],
      ["Kim Lee", [1], ["Kim Lee"]],
    ]);
    kim.name = "Kim Holm";
    h.jump(MINUTE);
    await h.service.get("live");
    expect((await groups()).map(([name]) => name)).toEqual(["Kim Holm", "Kim Lee"]);
  });
});
