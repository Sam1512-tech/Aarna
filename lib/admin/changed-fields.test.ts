import { describe, expect, it } from "vitest";
import { changedFields } from "./changed-fields";

describe("changedFields", () => {
  it("keeps only what differs, including a cleared field", () => {
    const loaded = { title: "Linen dress", fabric: "Linen" as string | null, price: 199900 };
    expect(changedFields(loaded, { ...loaded })).toEqual({});
    expect(changedFields(loaded, { ...loaded, price: 249900 })).toEqual({ price: 249900 });
    expect(changedFields(loaded, { ...loaded, fabric: null })).toEqual({ fabric: null });
  });
});
