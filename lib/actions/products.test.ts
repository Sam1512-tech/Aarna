/** The order products come back in: what a collection shows first, and what paging relies on. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
}));
vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import {
  getHomepageFeaturedCollection,
  getNewArrivals,
  getProducts,
  getRelatedProducts,
} from "./products";

beforeEach(() => {
  h.fake = createFakeDb((q) => {
    if (q.table === "collections") return [{ id: "col-1" }];
    if (q.table === "products" && !q.orderBy.length) return [{ categoryId: "cat-1", count: 0 }];
    return [];
  });
});

/** How the products query was sorted. */
const sorted = () =>
  h.fake.queries.find((q) => q.table === "products" && q.orderBy.length)?.orderBy;

const newestFirst = ['"products"."created_at" desc', '"products"."id" desc'];
const arranged = ['"collection_products"."sort_order" asc', ...newestFirst];

describe("a collection", () => {
  it("shows its products in the order the admin arranged", async () => {
    await getProducts({ collection: "slow-essentials" });
    expect(sorted()).toEqual(arranged);
  });

  it("does so when the page sends its default sort too", async () => {
    await getProducts({ collection: "slow-essentials", sort: "newest" });
    expect(sorted()).toEqual(arranged);
  });

  it("still sorts by price when a customer picks that", async () => {
    await getProducts({ collection: "slow-essentials", sort: "price_asc" });
    expect(sorted()).toEqual(['"products"."base_price" asc', ...newestFirst]);
  });

  it("is in the same order on the homepage", async () => {
    await getHomepageFeaturedCollection();
    expect(sorted()).toEqual(arranged);
  });
});

describe("other lists", () => {
  it("end on the id, so equal prices or dates can't repeat or vanish between pages", async () => {
    const lists: Array<[() => Promise<unknown>, string[]]> = [
      [() => getProducts(), newestFirst],
      [() => getProducts({ sort: "price_desc" }), ['"products"."base_price" desc', ...newestFirst]],
      [() => getNewArrivals(), newestFirst],
      [() => getRelatedProducts("p-1"), newestFirst],
    ];
    for (const [read, expected] of lists) {
      h.fake.queries.length = 0;
      await read();
      expect(sorted()).toEqual(expected);
    }
  });
});
