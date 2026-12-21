import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkServiceability,
  isEmbargoed,
  readServiceability,
  type DelhiveryPostalCode,
} from "./index";

// Real records from Delhivery's pincode API (Dec 21, 2026), trimmed to the
// fields we read. 571104 is the pincode behind order AARNA-001470: every
// Y/N flag says "yes", and the only sign of the embargo is `remarks`.
const EMBARGOED_571104: DelhiveryPostalCode = {
  remarks: "Embargo",
  pin: 571104,
  state_code: "KA",
  cod: "Y",
  pre_paid: "Y",
  pickup: "Y",
  district: "Mysore",
};

const NORMAL_560085: DelhiveryPostalCode = {
  remarks: "",
  pin: 560085,
  state_code: "KA",
  cod: "Y",
  pre_paid: "Y",
  pickup: "Y",
  district: "Bangalore",
};

describe("isEmbargoed", () => {
  it("is true for Delhivery's 'Embargo' remark, whatever the case or padding", () => {
    expect(isEmbargoed("Embargo")).toBe(true);
    expect(isEmbargoed("embargo")).toBe(true);
    expect(isEmbargoed("  EMBARGO ")).toBe(true);
    expect(isEmbargoed("Temporary embargo - weather")).toBe(true);
  });

  it("is false for no remark at all", () => {
    expect(isEmbargoed("")).toBe(false);
    expect(isEmbargoed("   ")).toBe(false);
    expect(isEmbargoed(undefined)).toBe(false);
    expect(isEmbargoed(null)).toBe(false);
  });

  it("does not treat an unknown remark as a block", () => {
    // We don't know what other remarks mean — never turn customers away on a guess.
    expect(isEmbargoed("ODA")).toBe(false);
    expect(isEmbargoed("Out of delivery area")).toBe(false);
  });
});

describe("readServiceability", () => {
  it("treats an embargoed pincode as not deliverable even though every flag says Y", () => {
    const r = readServiceability(EMBARGOED_571104);
    expect(r.embargo).toBe(true);
    expect(r.serviceable).toBe(false);
    expect(r.prepaid).toBe(false);
    expect(r.codServiceable).toBe(false);
  });

  it("still reports the district and state of an embargoed pincode", () => {
    const r = readServiceability(EMBARGOED_571104);
    expect(r.district).toBe("Mysore");
    expect(r.stateCode).toBe("KA");
  });

  it("leaves a normal pincode fully serviceable", () => {
    const r = readServiceability(NORMAL_560085);
    expect(r).toMatchObject({
      serviceable: true,
      prepaid: true,
      codServiceable: true,
      pickup: true,
      embargo: false,
    });
  });

  it("still honours Delhivery's own N flags with no embargo (prepaid-only pincode)", () => {
    const r = readServiceability({ ...NORMAL_560085, cod: "N" });
    expect(r.serviceable).toBe(true);
    expect(r.codServiceable).toBe(false);
    expect(r.embargo).toBe(false);
  });

  it("treats a pincode with both flags N as not serviceable (unchanged behaviour)", () => {
    const r = readServiceability({ ...NORMAL_560085, pre_paid: "N", cod: "N" });
    expect(r.serviceable).toBe(false);
    expect(r.codServiceable).toBe(false);
    expect(r.embargo).toBe(false);
  });

  it("copes with a record that has no remarks field at all", () => {
    const { remarks: _omit, ...withoutRemarks } = NORMAL_560085;
    void _omit;
    expect(readServiceability(withoutRemarks).serviceable).toBe(true);
  });
});

describe("checkServiceability (through the real request path)", () => {
  beforeEach(() => {
    vi.stubEnv("DELHIVERY_API_TOKEN", "test-token");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function answerWith(postal: DelhiveryPostalCode | null) {
    const body = JSON.stringify({
      delivery_codes: postal ? [{ postal_code: postal }] : [],
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => body,
      json: async () => JSON.parse(body),
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("blocks both prepaid and COD for the embargoed pincode", async () => {
    const fetchMock = answerWith(EMBARGOED_571104);
    const r = await checkServiceability("571104");
    expect(fetchMock.mock.calls[0][0]).toContain("filter_codes=571104");
    expect(r.serviceable).toBe(false);
    expect(r.codServiceable).toBe(false);
    expect(r.embargo).toBe(true);
  });

  it("lets a normal pincode through", async () => {
    answerWith(NORMAL_560085);
    const r = await checkServiceability("560085");
    expect(r.serviceable).toBe(true);
    expect(r.codServiceable).toBe(true);
    expect(r.embargo).toBe(false);
  });

  it("answers 'no' for a pincode Delhivery doesn't list at all", async () => {
    answerWith(null);
    const r = await checkServiceability("671541");
    expect(r).toEqual({
      serviceable: false,
      prepaid: false,
      codServiceable: false,
      pickup: false,
      embargo: false,
    });
  });
});
