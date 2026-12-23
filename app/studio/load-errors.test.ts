/** Admin pages when the database read fails: they must say so, never look empty. */
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/actions/auth", () => ({ requireAdmin: vi.fn(async () => ({ id: "admin-1" })) }));
vi.mock("@/lib/db", async () => {
  const { createFakeDb } = await import("@/lib/test-utils/fake-db");
  const { db } = createFakeDb(() => {
    throw new Error("connection dropped");
  });
  return { db, schema: await import("@/lib/db/schema") };
});

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => undefined));

const PAGES = {
  dashboard: () => import("./page"),
  products: () => import("./products/page"),
  "new product": () => import("./products/new/page"),
  coupons: () => import("./coupons/page"),
  inventory: () => import("./inventory/page"),
  banners: () => import("./banners/page"),
  collections: () => import("./collections/page"),
  categories: () => import("./categories/page"),
  reviews: () => import("./reviews/page"),
  returns: () => import("./returns/page"),
  "homepage videos": () => import("./homepage-videos/page"),
  "audit log": () => import("./audit-log/page"),
  customers: () => import("./customers/page"),
};

describe("when the read fails", () => {
  it.each(Object.entries(PAGES))("%s says it couldn't load", async (name, load) => {
    const Page = (await load()).default as (props: object) => Promise<ReactElement>;
    const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
    expect(html).toMatch(/Couldn(&#x27;|')t load/);
    expect(html).not.toMatch(/All clear|comfortably stocked|Queue is clear|No [a-z]+ (yet|match)/);
    // A form that opened empty by mistake would wipe what is there when saved.
    if (["homepage videos", "new product"].includes(name)) expect(html).not.toContain("<form");
  });
});
