import Link from "next/link";
import type { Metadata } from "next";
import {
  AdminEmpty,
  AdminLoadError,
  AdminPageHeader,
  StatusPill,
  tableClasses,
} from "@/components/admin/admin-primitives";
import { DeleteButton } from "@/components/admin/delete-button";
import { ReorderButtons } from "@/components/admin/reorder-buttons";
import {
  deleteCategory,
  getAdminCategories,
  reorderCategories,
} from "@/lib/actions/admin/categories";
import { loadFailed } from "@/lib/admin/load";

export const metadata: Metadata = { title: "Admin · categories" };

export default async function AdminCategoriesPage() {
  const categories = await getAdminCategories().catch(loadFailed("categories"));
  const t = tableClasses();

  return (
    <div>
      <AdminPageHeader
        eyebrow="Catalog"
        title="Categories"
        intro="The wardrobe paths customers browse by — only active ones appear on the storefront, in the nav and homepage exactly in this order."
        action={{ href: "/studio/categories/new", label: "Add category" }}
      />

      <div className="mt-6">
        {categories === null ? (
          <AdminLoadError what="categories" />
        ) : categories.length === 0 ? (
          <AdminEmpty
            title="No categories yet"
            description="Add at least one category so products have somewhere to live on the storefront."
            cta={{ href: "/studio/categories/new", label: "Add your first category" }}
          />
        ) : (
          <div className={t.wrapper}>
            <table className={t.table}>
              <thead className={t.thead}>
                <tr>
                  <th className={t.th}>#</th>
                  <th className={t.th}>name</th>
                  <th className={t.th}>slug</th>
                  <th className={t.th}>status</th>
                  <th className={t.th}></th>
                </tr>
              </thead>
              <tbody>
                {categories.map((c) => (
                  <tr key={c.id} className={t.tr}>
                    <td className={`${t.td} tabular-nums text-charcoal/60`}>
                      <div className="flex items-center gap-2">
                        <span>{c.sortOrder}</span>
                        <ReorderButtons
                          items={categories}
                          id={c.id}
                          action={reorderCategories}
                        />
                      </div>
                    </td>
                    <td className={t.td}>
                      <p className="text-charcoal">{c.name}</p>
                    </td>
                    <td className={`${t.td} font-mono text-xs text-charcoal/60`}>
                      /{c.slug}
                    </td>
                    <td className={t.td}>
                      <StatusPill
                        label={c.isActive ? "active" : "inactive"}
                        tone={c.isActive ? "ok" : "muted"}
                      />
                    </td>
                    <td className={t.td}>
                      <div className="flex items-center justify-end gap-3">
                        <Link
                          href={`/studio/categories/${c.id}`}
                          className="soft-link text-[11px] font-bold uppercase tracking-[0.16em] text-cocoa"
                        >
                          edit
                        </Link>
                        <DeleteButton
                          action={deleteCategory}
                          id={c.id}
                          label={`delete ${c.name}`}
                          confirmMessage={`Delete "${c.name}"? Products in this category must be reassigned first — this cannot be undone.`}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
