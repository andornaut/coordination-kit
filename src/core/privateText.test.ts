import { describe, expect, it } from "vitest";

import { privateText } from "./privateText.ts";

describe("privateText", () => {
  it("names each kind of private text one value holds", () => {
    const home = ["", "home", "someone", "notes"].join("/");
    const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
    expect(privateText("host-1", `${home} ${uuid} on HOST-1`)).toEqual([
      "home-path",
      "session-uuid",
      "host-name",
    ]);
    expect(privateText("host-1", "Use the shared cache.")).toEqual([]);
    // A host name shorter than three characters matches nothing.
    expect(privateText("ab", "about")).toEqual([]);
    expect(privateText("cedar", "Cedarwood, cedars and cedar-box")).toEqual([]);
    expect(privateText("cedar", "Built on Cedar.")).toEqual(["host-name"]);
    expect(privateText("cedar", "ssh cedar.lan")).toEqual(["host-name"]);
    expect(privateText("a.b", "axb")).toEqual([]);
  });
});
