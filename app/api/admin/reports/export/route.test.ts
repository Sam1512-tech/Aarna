import ExcelJS from "exceljs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ general: vi.fn(), gst: vi.fn(), creditNotes: vi.fn(), pdf: vi.fn() }));
vi.mock("@/lib/actions/auth", () => ({ requireAdmin: vi.fn(async () => ({ id: "admin-1" })) }));
vi.mock("@/lib/actions/admin/reports", () => ({
  getGeneralSalesReportRows: h.general,
  getGstSalesRegisterRows: h.gst,
  getGstCreditNotesRegisterRows: h.creditNotes,
}));
vi.mock("@/lib/reports/report-pdf", () => ({ generateReportPdf: h.pdf }));

import { GET } from "./route";

const order = (orderNumber: string, paymentStatus: string, total: number) => ({
  orderNumber,
  orderDate: "10 Dec 2026",
  customerName: "=HYPERLINK(1)",
  email: "someone@example.com",
  phone: "9999999999",
  itemCount: 1,
  subtotal: total,
  discount: 0,
  shippingFee: 0,
  codFee: 0,
  total,
  couponCode: "",
  paymentMethod: "prepaid",
  paymentStatus,
  fulfillmentStatus: "pending",
  invoiceNumber: "",
  awbNumber: "",
});

const get = (query: string) =>
  GET(new Request(`https://example.com/api/admin/reports/export?${query}`));

async function sheetOf(res: Response) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await res.arrayBuffer());
  return book.worksheets[0];
}

beforeEach(() => {
  // 23 Dec 2026, 10:00 in India
  vi.useFakeTimers({ now: new Date("2026-12-23T04:30:00.000Z"), toFake: ["Date"] });
  h.general.mockResolvedValue([
    order("A-1", "paid", 1999.05),
    order("A-2", "partially_refunded", 100000.1),
    order("A-3", "refunded", 500.05),
    order("A-4", "failed", 2599),
    order("A-5", "pending", 2599),
    order("A-6", "cod_pending", 2599),
  ]);
});
afterEach(() => vi.useRealTimers());

describe("sales report", () => {
  it("lists every order but totals only the money that came in, and says so", async () => {
    const sheet = await sheetOf(await get("type=general&format=xlsx&preset=this_month"));
    expect(sheet.rowCount).toBe(3 + 6 + 1);
    const total = sheet.getRow(10);
    expect(total.getCell(1).value).toBe("TOTAL COLLECTED (before refunds)");
    expect(total.getCell(6).value).toBe(3);
    expect(total.getCell(11).value).toBe(102499.2);
  });

  it("writes amounts to Excel as numbers, and still neutralises formulas", async () => {
    const sheet = await sheetOf(await get("type=general&format=xlsx&preset=this_month"));
    const cell = sheet.getRow(4).getCell(11);
    expect(cell.value).toBe(1999.05);
    expect(cell.numFmt).toBe("#,##0.00");
    expect(sheet.getRow(4).getCell(3).value).toBe("'=HYPERLINK(1)");
  });

  it("writes plain amounts to CSV, with no commas to split or misread", async () => {
    const text = await (await get("type=general&format=csv&preset=this_month")).text();
    const lines = text.trim().split("\r\n");
    expect(lines[2]).toContain(",100000.10,0.00,0.00,0.00,100000.10,");
    expect(lines.at(-1)).toMatch(/^TOTAL COLLECTED \(before refunds\),,,,,3,102499\.20,/);
  });

  it("keeps commas in the PDF", async () => {
    h.pdf.mockResolvedValue(Buffer.from("pdf"));
    await get("type=general&format=pdf&preset=this_month");
    const { rows, totalsRow } = h.pdf.mock.calls[0][0];
    expect(rows[1][10]).toBe("1,00,000.10");
    expect(totalsRow[10]).toBe("1,02,499.20");
  });

  it("names the file by the Indian days it covers", async () => {
    const name = async (query: string) =>
      (await get(`type=general&format=csv&${query}`)).headers.get("Content-Disposition");
    expect(await name("preset=this_month")).toContain("2026-12-01-to-2026-12-31.csv");
    expect(await name("preset=custom&from=2026-12-05&to=2026-12-05")).toContain(
      "2026-12-05-to-2026-12-05.csv",
    );
  });
});

describe("GST registers", () => {
  it("totals every invoiced row as numbers", async () => {
    const tax = { gstRatePercent: 5, taxableValue: 0.1, cgst: 0.2, sgst: 0.2, igst: 0, total: 0.5 };
    h.gst.mockResolvedValue([
      { ...tax, paymentStatus: "paid" },
      { ...tax, taxableValue: 0.2, paymentStatus: "cod_pending" },
    ]);
    const sheet = await sheetOf(await get("type=gst&format=xlsx&preset=this_month"));
    const total = sheet.getRow(6);
    expect(total.getCell(9).value).toBe("TOTAL");
    expect(total.getCell(10).value).toBe(0.3);
    expect(total.getCell(14).value).toBe(1);
  });
});
