import Link from "next/link";
import { StatusPill, tableClasses } from "@/components/admin/admin-primitives";
import type { CustomerOrderSummary } from "@/lib/db/queries/loyalty";
import {
  FOURTH_ORDER_PROGRAMME_START,
  FOURTH_ORDER_RANK,
  isFourthOrderMilestone,
} from "@/lib/loyalty/fourth-order";
import { formatINR } from "@/lib/utils";

// Admin dates render in IST regardless of the server clock (Vercel runs UTC).
function fmtDate(d: Date | null) {
  if (!d) return "—";
  return d.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  });
}

/**
 * Server-rendered (no interactivity needed). The "4th order" column answers
 * Arpitha's actual question — who has reached it, and when — and says plainly
 * when someone reached it before this started, so she doesn't think she
 * missed a reward the client decided not to give.
 */
export function CustomersTable({ items }: { items: CustomerOrderSummary[] }) {
  const t = tableClasses();
  const startedOn = fmtDate(FOURTH_ORDER_PROGRAMME_START);

  return (
    <div className={t.wrapper}>
      <table className={t.table}>
        <thead className={t.thead}>
          <tr>
            <th className={t.th}>customer</th>
            <th className={t.th}>orders</th>
            <th className={t.th}>spent</th>
            <th className={t.th}>last order</th>
            <th className={t.th}>4th order</th>
            <th className={t.th}></th>
          </tr>
        </thead>
        <tbody>
          {items.map((c) => (
            <tr key={c.id} className={t.tr}>
              <td className={t.td}>
                <p className="font-medium text-charcoal">{c.fullName ?? c.email}</p>
                {c.fullName ? <p className="text-xs text-charcoal/72">{c.email}</p> : null}
                {c.phone ? <p className="text-xs text-charcoal/72">{c.phone}</p> : null}
              </td>
              <td className={`${t.td} tabular-nums`}>{c.orderCount}</td>
              <td className={`${t.td} tabular-nums`}>{formatINR(c.netSpent)}</td>
              <td className={t.td}>{fmtDate(c.lastOrderAt)}</td>
              <td className={t.td}>
                {c.fourthOrderAt ? (
                  isFourthOrderMilestone(FOURTH_ORDER_RANK, c.fourthOrderAt) ? (
                    <div>
                      <StatusPill label="reached" tone="ok" />
                      <p className="mt-1 text-xs text-charcoal/72">{fmtDate(c.fourthOrderAt)}</p>
                    </div>
                  ) : (
                    <div>
                      <StatusPill label="before this started" tone="muted" />
                      <p className="mt-1 text-xs text-charcoal/72">
                        {fmtDate(c.fourthOrderAt)} · not counted (started {startedOn})
                      </p>
                    </div>
                  )
                ) : c.orderCount === FOURTH_ORDER_RANK - 1 ? (
                  <StatusPill label="their next order" tone="muted" />
                ) : (
                  <span className="text-charcoal/50">—</span>
                )}
              </td>
              <td className={t.td}>
                <Link
                  href={`/studio/orders?search=${encodeURIComponent(c.email)}`}
                  className="soft-link text-[11px] font-bold uppercase tracking-[0.16em] text-cocoa"
                >
                  orders
                </Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
