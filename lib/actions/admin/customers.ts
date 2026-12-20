"use server";

import { requireAdmin } from "@/lib/actions/auth";
import {
  listCustomerOrderSummaries,
  type CustomerOrderSummaryPage,
} from "@/lib/db/queries/loyalty";
import { parseCustomerFilter } from "@/lib/loyalty/fourth-order";

/**
 * Read-only: customers with at least one counted order, with the order count
 * Arpitha needs to spot a 4th-order reward (see lib/loyalty/fourth-order.ts
 * for what counts). Admin-only — it lists customers' contact details.
 */
export async function getAdminCustomers(params: {
  filter?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}): Promise<CustomerOrderSummaryPage> {
  await requireAdmin();
  return listCustomerOrderSummaries({
    filter: parseCustomerFilter(params.filter),
    search: params.search,
    page: params.page ?? 1,
    pageSize: params.pageSize ?? 30,
  });
}
