import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ customer: null as null | { id: string }, dbError: null as null | Error }));

vi.mock("@/lib/actions/auth", () => ({ getCurrentCustomer: async () => h.customer }));
vi.mock("@/lib/whatsapp/notify", () => ({ notifyWhatsApp: async () => undefined, firstNameFromAddress: () => "" }));
vi.mock("@/lib/db", async () => ({
  schema: await vi.importActual<typeof import("@/lib/db/schema")>("@/lib/db/schema"),
  db: {
    insert: () => ({
      values: () => ({
        onConflictDoNothing: async () => {
          if (h.dbError) throw h.dbError;
        },
      }),
    }),
  },
}));

import { ActionError, isSignInRequired } from "./action-error";
import { addToWishlist } from "./actions/account";

const VARIANT = "00000000-0000-4000-8000-000000000001";
const failure = () => addToWishlist(VARIANT).then(() => null, (err: unknown) => err);

beforeEach(() => {
  h.customer = null;
  h.dbError = null;
});

describe("isSignInRequired", () => {
  it("is true for what the REAL wishlist action throws when nobody is signed in", async () => {
    expect(isSignInRequired(await failure())).toBe(true);
  });

  it("is false when a signed-in customer hits a database problem — they must not be sent to sign in", async () => {
    h.customer = { id: "cust-1" };
    h.dbError = new Error("statement timeout");
    expect(isSignInRequired(await failure())).toBe(false);
  });

  it("is false for other refusals, network failures and nonsense", () => {
    expect(isSignInRequired(new ActionError("Address not found"))).toBe(false);
    expect(isSignInRequired(new TypeError("Failed to fetch"))).toBe(false);
    expect(isSignInRequired(undefined)).toBe(false);
  });

  it("survives Next's production masking, which keeps only the digest", () => {
    const masked = { message: "An error occurred in the Server Components render", digest: new ActionError("Unauthorized — please sign in").digest };
    expect(isSignInRequired(masked)).toBe(true);
  });
});
