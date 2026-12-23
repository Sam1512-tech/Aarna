import type { Metadata } from "next";
import { AdminLoadError, AdminPageHeader } from "@/components/admin/admin-primitives";
import { getAdminCategories } from "@/lib/actions/admin/categories";
import { loadFailed } from "@/lib/admin/load";
import { NewProductForm } from "./new-product-form";

export const metadata: Metadata = { title: "Admin · add product" };

export default async function AdminNewProductPage() {
  const categories = await getAdminCategories().catch(loadFailed("categories"));
  return (
    <div>
      <AdminPageHeader
        eyebrow="Catalog · products"
        title="Add product"
        intro="Fill in the essentials — MRP, fabric, and care are legally required on the hang tag. Add variants and images after saving."
      />
      {categories ? (
        <NewProductForm
          categories={categories.map((c) => ({
            id: c.id,
            name: c.isActive ? c.name : `${c.name} — inactive`,
          }))}
        />
      ) : (
        <div className="mt-6">
          <AdminLoadError what="the categories" />
        </div>
      )}
    </div>
  );
}
