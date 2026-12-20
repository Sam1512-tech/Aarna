import type { Metadata } from "next";
import { AdminEmpty, AdminPageHeader } from "@/components/admin/admin-primitives";
import { AutoSubmitForm } from "@/components/admin/auto-submit-form";
import { Pagination } from "@/components/admin/pagination";
import { getAdminCustomers } from "@/lib/actions/admin/customers";
import { parseCustomerFilter } from "@/lib/loyalty/fourth-order";
import { CustomersTable } from "./customers-table";

export const metadata: Metadata = { title: "Admin · customers" };

const FILTER_LABELS = {
  ordered: "everyone who has ordered",
  "one-away": "one order away from their 4th",
  reached: "reached their 4th order",
} as const;

export default async function AdminCustomersPage({
  searchParams,
}: {
  searchParams: Promise<{ filter?: string; search?: string; page?: string }>;
}) {
  const params = await searchParams;
  const page = Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1);
  const filter = parseCustomerFilter(params.filter);
  const search = params.search?.trim() || undefined;

  const result = await getAdminCustomers({ filter, search, page, pageSize: 30 }).catch(
    () => null,
  );

  const totalPages = result ? Math.max(1, Math.ceil(result.total / result.pageSize)) : 1;

  return (
    <div>
      <AdminPageHeader
        eyebrow="Commerce"
        title="Customers"
        intro="Who has ordered, and how often. Cancelled, refunded and returned orders don't count, and a cash-on-delivery order counts once it has been delivered."
      />

      <AutoSubmitForm className="mt-6 grid gap-3 sm:grid-cols-[1fr_auto_auto] sm:items-end">
        <label>
          <span className="block text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/72">
            search
          </span>
          <input
            name="search"
            defaultValue={search ?? ""}
            placeholder="name, email, phone"
            className="mt-1.5 block w-full rounded-xl border border-cocoa/20 bg-cream px-4 py-2.5 text-base text-charcoal outline-none transition duration-500 focus:border-cocoa sm:text-sm"
          />
        </label>
        <label>
          <span className="block text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/72">
            show
          </span>
          <select
            name="filter"
            defaultValue={filter}
            className="mt-1.5 block rounded-xl border border-cocoa/20 bg-cream px-4 py-2.5 text-base text-charcoal outline-none transition duration-500 focus:border-cocoa sm:text-sm"
          >
            {Object.entries(FILTER_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="submit"
          className="rounded-full bg-cocoa px-4 py-2 text-[11px] font-medium uppercase tracking-[0.16em] text-cream transition duration-500 hover:bg-cocoa/90"
        >
          filter
        </button>
      </AutoSubmitForm>

      <div className="mt-6">
        {result === null ? (
          <AdminEmpty
            title="Couldn't load customers"
            description="Something went wrong reading the customer list. Refresh the page to try again."
          />
        ) : result.items.length === 0 ? (
          <AdminEmpty
            title={filter === "ordered" ? "No customers match" : "Nobody here yet"}
            description={
              filter === "reached"
                ? "No customer has placed their 4th order since this started. They'll show up here the moment they do."
                : filter === "one-away"
                  ? "Nobody is currently on exactly 3 orders."
                  : "Try clearing the search."
            }
          />
        ) : (
          <CustomersTable items={result.items} />
        )}
      </div>

      <Pagination
        page={result?.page ?? page}
        totalPages={totalPages}
        basePath="/studio/customers"
        params={{ filter: filter === "ordered" ? undefined : filter, search }}
      />
    </div>
  );
}
