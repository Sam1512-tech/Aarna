import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/actions/auth";
import {
  getGeneralSalesReportRows,
  getGstCreditNotesRegisterRows,
  getGstSalesRegisterRows,
} from "@/lib/actions/admin/reports";
import { resolveReportDateRange, type ReportPreset } from "@/lib/reports/date-range";
import { istDay } from "@/lib/ist";
import { buildCsv, CSV_BOM } from "@/lib/reports/csv";
import { isCollected, moneyAsText, sumRupees, type ReportRow } from "@/lib/reports/money";
import { buildReportXlsx } from "@/lib/reports/xlsx";
import { generateReportPdf } from "@/lib/reports/report-pdf";
import { ActionError } from "@/lib/action-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ReportType = "general" | "gst" | "credit_notes";
type ReportFormat = "csv" | "xlsx" | "pdf";

const REPORT_TYPES: ReportType[] = ["general", "gst", "credit_notes"];
const REPORT_FORMATS: ReportFormat[] = ["csv", "xlsx", "pdf"];
const PRESETS: ReportPreset[] = [
  "this_month",
  "last_month",
  "this_quarter",
  "this_financial_year",
  "custom",
];

const GENERAL_HEADERS = [
  "Order Number",
  "Order Date",
  "Customer",
  "Email",
  "Phone",
  "Items",
  "Subtotal (Rs.)",
  "Discount (Rs.)",
  "Shipping (Rs.)",
  "COD Fee (Rs.)",
  "Total (Rs.)",
  "Coupon",
  "Payment Method",
  "Payment Status",
  "Fulfillment Status",
  "Invoice Number",
  "AWB Number",
];

// Relative PDF column widths, same order as GENERAL_HEADERS — see the
// comment on ReportPdfData.columnWidths (lib/reports/report-pdf.tsx) for
// why every column can't just share one flex value. Sized by content type:
// free text (Customer, Email) gets the most room, fixed-length numbers
// (Items, money columns) stay narrow, everything else lands in between.
const GENERAL_COL_WIDTHS = [
  1.4, // Order Number
  1.3, // Order Date
  1.8, // Customer
  2.0, // Email
  1.0, // Phone
  0.6, // Items
  1.1, // Subtotal (Rs.)
  1.1, // Discount (Rs.)
  1.1, // Shipping (Rs.)
  1.1, // COD Fee (Rs.)
  1.1, // Total (Rs.)
  1.0, // Coupon
  1.1, // Payment Method
  1.1, // Payment Status
  1.3, // Fulfillment Status
  1.4, // Invoice Number
  1.2, // AWB Number
];

const GST_HEADERS = [
  "Invoice Number",
  "Invoice Date",
  "Order Number",
  "Customer",
  "Customer GSTIN",
  "Place of Supply",
  "Supply Type",
  "HSN Code",
  "GST Rate (%)",
  "Taxable Value (Rs.)",
  "CGST (Rs.)",
  "SGST (Rs.)",
  "IGST (Rs.)",
  "Total (Rs.)",
  "Payment Status",
];

// Same reasoning as GENERAL_COL_WIDTHS. Customer GSTIN gets deliberately
// generous width — it's a fixed 15-character alphanumeric string with no
// spaces or punctuation, so it has no opportunity to wrap onto a second
// line if the column is too narrow; it must fit on one line or it overflows
// into the next column instead.
const GST_COL_WIDTHS = [
  1.4, // Invoice Number
  1.2, // Invoice Date
  1.3, // Order Number
  1.7, // Customer
  1.6, // Customer GSTIN
  1.2, // Place of Supply
  1.0, // Supply Type
  0.7, // HSN Code
  0.8, // GST Rate (%)
  1.1, // Taxable Value (Rs.)
  0.9, // CGST (Rs.)
  0.9, // SGST (Rs.)
  0.9, // IGST (Rs.)
  1.1, // Total (Rs.)
  1.0, // Payment Status
];

const CREDIT_NOTE_HEADERS = [
  "Credit Note Number",
  "Credit Note Date",
  "Against Invoice",
  "Order Number",
  "Customer",
  "GST Rate (%)",
  "Taxable Value (Rs.)",
  "CGST (Rs.)",
  "SGST (Rs.)",
  "IGST (Rs.)",
  "Total Credit (Rs.)",
  "Needs Review",
];

const CREDIT_NOTE_COL_WIDTHS = [
  1.5, // Credit Note Number
  1.2, // Credit Note Date
  1.4, // Against Invoice
  1.3, // Order Number
  1.7, // Customer
  0.8, // GST Rate (%)
  1.2, // Taxable Value (Rs.)
  0.9, // CGST (Rs.)
  0.9, // SGST (Rs.)
  0.9, // IGST (Rs.)
  1.2, // Total Credit (Rs.)
  1.0, // Needs Review
];

// GET /api/admin/reports/export?type=general|gst&format=csv|xlsx|pdf
//   &preset=this_month|last_month|this_quarter|this_financial_year|custom
//   &from=YYYY-MM-DD&to=YYYY-MM-DD (only used when preset=custom)
export async function GET(req: Request) {
  try {
    await requireAdmin();
  } catch {
    return NextResponse.json({ error: "unauthorized" }, { status: 403 });
  }

  const url = new URL(req.url);
  const type = url.searchParams.get("type") as ReportType | null;
  const format = url.searchParams.get("format") as ReportFormat | null;
  const preset = url.searchParams.get("preset") as ReportPreset | null;
  const from = url.searchParams.get("from") ?? undefined;
  const to = url.searchParams.get("to") ?? undefined;

  if (!type || !REPORT_TYPES.includes(type)) {
    return NextResponse.json({ error: "invalid or missing 'type'" }, { status: 400 });
  }
  if (!format || !REPORT_FORMATS.includes(format)) {
    return NextResponse.json({ error: "invalid or missing 'format'" }, { status: 400 });
  }
  if (!preset || !PRESETS.includes(preset)) {
    return NextResponse.json({ error: "invalid or missing 'preset'" }, { status: 400 });
  }

  let range;
  try {
    range = resolveReportDateRange(preset, from, to);
  } catch (err) {
    console.error("[admin reports export] date range resolution failed:", err);
    // Only ActionError messages are safe to show an admin verbatim — route
    // handlers don't get Next's server-action digest masking.
    if (err instanceof ActionError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json(
      { error: "Something went wrong — please try again" },
      { status: 500 },
    );
  }

  const title =
    type === "gst"
      ? "GST Sales Register"
      : type === "credit_notes"
        ? "GST Credit Notes Register"
        : "Sales Report";

  let headers: string[];
  let columnWidths: number[];
  // Amounts stay numbers here, in rupees. Each file type writes them its own way
  // below: numbers Excel can add up, plain digits in CSV, commas in the PDF.
  let rows: ReportRow[];
  let totalsRow: ReportRow | undefined;

  try {
    if (type === "gst") {
      const data = await getGstSalesRegisterRows(range.from, range.to);
      headers = GST_HEADERS;
      columnWidths = GST_COL_WIDTHS;
      rows = data.map((r) => [
        r.invoiceNumber,
        r.invoiceDate,
        r.orderNumber,
        r.customerName,
        r.customerGstin,
        r.placeOfSupply,
        r.supplyType,
        r.hsnCode,
        r.gstRatePercent,
        r.taxableValue,
        r.cgst,
        r.sgst,
        r.igst,
        r.total,
        r.paymentStatus,
      ]);
      if (data.length > 0) {
        const sum = (f: (r: (typeof data)[number]) => number) => sumRupees(data.map(f));
        totalsRow = [
          "", "", "", "", "", "", "", "", "TOTAL",
          sum((r) => r.taxableValue),
          sum((r) => r.cgst),
          sum((r) => r.sgst),
          sum((r) => r.igst),
          sum((r) => r.total),
          "",
        ];
      }
    } else if (type === "credit_notes") {
      const data = await getGstCreditNotesRegisterRows(range.from, range.to);
      headers = CREDIT_NOTE_HEADERS;
      columnWidths = CREDIT_NOTE_COL_WIDTHS;
      rows = data.map((r) => [
        r.creditNoteNumber,
        r.creditNoteDate,
        r.originalInvoiceNumber,
        r.orderNumber,
        r.customerName,
        r.gstRatePercent,
        r.taxableValue,
        r.cgst,
        r.sgst,
        r.igst,
        r.total,
        r.needsReview,
      ]);
      if (data.length > 0) {
        const sum = (f: (r: (typeof data)[number]) => number) => sumRupees(data.map(f));
        totalsRow = [
          "", "", "", "", "", "TOTAL",
          sum((r) => r.taxableValue),
          sum((r) => r.cgst),
          sum((r) => r.sgst),
          sum((r) => r.igst),
          sum((r) => r.total),
          "",
        ];
      }
    } else {
      const data = await getGeneralSalesReportRows(range.from, range.to);
      headers = GENERAL_HEADERS;
      columnWidths = GENERAL_COL_WIDTHS;
      rows = data.map((r) => [
        r.orderNumber,
        r.orderDate,
        r.customerName,
        r.email,
        r.phone,
        r.itemCount,
        r.subtotal,
        r.discount,
        r.shippingFee,
        r.codFee,
        r.total,
        r.couponCode,
        r.paymentMethod,
        r.paymentStatus,
        r.fulfillmentStatus,
        r.invoiceNumber,
        r.awbNumber,
      ]);
      if (data.length > 0) {
        // Every order is listed, but the total is money that came in: failed,
        // unpaid and not-yet-delivered COD orders don't count towards it.
        const collected = data.filter((r) => isCollected(r.paymentStatus));
        const sum = (f: (r: (typeof data)[number]) => number) => sumRupees(collected.map(f));
        totalsRow = [
          "TOTAL COLLECTED (before refunds)", "", "", "", "",
          sum((r) => r.itemCount),
          sum((r) => r.subtotal),
          sum((r) => r.discount),
          sum((r) => r.shippingFee),
          sum((r) => r.codFee),
          sum((r) => r.total),
          "", "", "", "", "", "",
        ];
      }
    }
  } catch (err) {
    console.error(`[admin reports export] ${type} report query failed:`, err);
    // Route handlers don't get Next's server-action digest masking, so only
    // an explicit ActionError (e.g. the date-range-too-wide guard) is safe
    // to forward to the client verbatim — anything else stays generic.
    if (err instanceof ActionError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json(
      { error: "Something went wrong — please try again" },
      { status: 500 },
    );
  }

  // The range runs from midnight to midnight in India, which is the day before in
  // UTC: name the file by the Indian days the admin picked.
  const lastDay = istDay(new Date(range.to.getTime() - 1));
  const filenameBase = `aarna-${type}-report-${istDay(range.from)}-to-${lastDay}`;

  try {
    if (format === "csv") {
      const lines = [...rows, ...(totalsRow ? [totalsRow] : [])];
      const csv =
        CSV_BOM + buildCsv(headers, moneyAsText(headers, lines, (n) => n.toFixed(2)));
      return new NextResponse(csv, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filenameBase}.csv"`,
          "Cache-Control": "private, no-store",
        },
      });
    }

    if (format === "xlsx") {
      const buffer = await buildReportXlsx(title, range.label, headers, rows, totalsRow);
      return new NextResponse(new Uint8Array(buffer), {
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${filenameBase}.xlsx"`,
          "Cache-Control": "private, no-store",
        },
      });
    }

    const generatedAtLabel = new Date().toLocaleString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Asia/Kolkata",
    });
    const withCommas = (n: number) =>
      n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const buffer = await generateReportPdf({
      title,
      dateRangeLabel: range.label,
      headers,
      columnWidths,
      rows: moneyAsText(headers, rows, withCommas),
      totalsRow: totalsRow && moneyAsText(headers, [totalsRow], withCommas)[0],
      generatedAtLabel,
    });
    return new NextResponse(new Uint8Array(buffer), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filenameBase}.pdf"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (err) {
    console.error(`[admin reports export] ${type} ${format} export failed:`, err);
    // Only ActionError messages are safe to show an admin verbatim — route
    // handlers don't get Next's server-action digest masking, so anything
    // else (DB hiccup, xlsx/PDF-lib exception) must stay generic.
    const message =
      err instanceof ActionError ? err.message : "Something went wrong — please try again";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
