import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
  mrp: null as number | null,
  print: vi.fn(async () => Buffer.from("pdf")),
}));
vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));
vi.mock("@/lib/actions/auth", () => ({ requireAdmin: vi.fn(async () => ({ id: "admin-1" })) }));
vi.mock("@/lib/labels/barcode", () => ({ generateCode128Png: async () => Buffer.from("png") }));
vi.mock("@/lib/labels/generate", () => ({ generateHangTagPdf: h.print }));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import { generateHangTagsForProduct, generateHangTagsForVariants } from "./labels";

const size = (id: string, price: number) => ({
  id,
  variantId: id,
  size: id.toUpperCase(),
  color: null,
  sku: `DR001-${id}`,
  price,
});

beforeEach(() => {
  h.print.mockClear();
  h.fake = createFakeDb((q) =>
    q.table === "products"
      ? [{ id: "p-1", title: "Linen dress", mrp: h.mrp }]
      : [size("m", 199900), size("xxl", 219900)].map((s) => ({ ...s, mrp: h.mrp })),
  );
});

/** The MRPs on the printed tags, whichever button printed them. */
async function printed() {
  await generateHangTagsForProduct("p-1");
  await generateHangTagsForVariants([
    { variantId: "m", quantity: 1 },
    { variantId: "xxl", quantity: 1 },
  ]);
  return (h.print.mock.calls as unknown as [Array<{ mrp: number }>][]).map(([tags]) =>
    tags.map((t) => t.mrp),
  );
}

describe("the MRP on a hang tag", () => {
  it("is the product's MRP when it has one", async () => {
    h.mrp = 299900;
    expect(await printed()).toEqual([[299900, 299900], [299900, 299900]]);
  });

  it("is the size's own price when the product has none, never blank", async () => {
    h.mrp = null;
    expect(await printed()).toEqual([[199900, 219900], [199900, 219900]]);
  });
});
