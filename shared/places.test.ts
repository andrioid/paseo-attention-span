import { describe, expect, it } from "vitest";
import { placeText } from "./places";

describe("placeText", () => {
  it("ATT-20: an older server's GitHub login, without logins, still leaves my own repos' owner out", () => {
    const older = { login: "me", hosts: {} };
    expect([placeText("me/shop", older), placeText("acme/shop", older), placeText("git.example.com/me/shop", older)]).toEqual([
      { owner: "", name: "shop" },
      { owner: "acme/", name: "shop" },
      { owner: "me/", name: "shop" },
    ]);
  });

  it("ATT-20: GitHub's in logins goes before the older login", () => {
    expect(placeText("me/shop", { login: "other", logins: { "github.com": "me" } })).toEqual({ owner: "", name: "shop" });
  });
});
