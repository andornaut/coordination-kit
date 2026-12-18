import { describe, expect, it } from "vitest";

import { clockAt } from "../core/testFixtures.ts";
import { MEMORY, Store } from "./db.ts";
import { RENAME_KIND, renameEventKey } from "./renames.ts";
import { legacyProposalApp, UPGRADE_KEY } from "./upgrade.ts";

const OWNER = { nativeId: "00000000-0000-4000-8000-000000000001", role: "maintainer" };
const BEFORE = "2026-11-25T11:00:00.000Z";
const MARKED = "2026-11-25T12:00:00.000Z";

/** A store with one earlier event and, unless `marker` is undefined, the marker recorded after it. */
function store(marker?: { readonly app: string | null }): Store {
  const result = Store.open(clockAt(BEFORE), MEMORY);
  result.append({ actor: OWNER, key: "test.write:1", kind: "test.write", payload: {} });
  if (marker !== undefined) {
    result.append({
      actor: { nativeId: null, role: "coordination-kit/watchdog" },
      at: MARKED,
      key: UPGRADE_KEY,
      kind: "store.upgraded",
      payload: marker,
    });
  }
  return result;
}

describe("upgrade marker", () => {
  it("binds a proposal without an app to the marker's app under its current name", () => {
    expect(legacyProposalApp(store(), "product")).toBe("product");
    expect(legacyProposalApp(store({ app: null }), "product")).toBeNull();
    const renamed = store({ app: "product" });
    const step = { from: "product", kind: "app", to: "renamed" } as const;
    renamed.append({
      actor: OWNER,
      key: renameEventKey(step),
      kind: RENAME_KIND,
      payload: { ...step },
    });
    expect(legacyProposalApp(renamed, "other")).toBe("renamed");
  });
});
