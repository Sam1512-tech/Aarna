import type { Metadata } from "next";
import { getCurrentCustomer } from "@/lib/actions/auth";
import { AccountProfileView } from "@/components/storefront/account-profile-view";
import { AccountMobileSignin } from "@/components/storefront/account-mobile-signin";
import { isPhoneLoginEnabled } from "@/lib/auth/phone";
import { maskIndianMobile } from "@/lib/auth/phone-format";
import { getVerifiedPhone, isAdminAccount } from "@/lib/db/queries/phone-login";

export const metadata: Metadata = {
  title: "Your profile",
};

/**
 * The "mobile sign-in" card — only when the feature is switched on (read at
 * request time: this page is dynamic because it reads the session) and the
 * account isn't an admin's. Any failure here must never break the profile page
 * itself, so a problem just hides the card.
 */
async function loadMobileSignin(customerId: string, email: string) {
  if (!isPhoneLoginEnabled()) return null;
  try {
    if (await isAdminAccount(customerId, email)) return null;
    const verified = await getVerifiedPhone(customerId);
    return { linkedMasked: verified ? maskIndianMobile(verified) : null };
  } catch (err) {
    console.error("[profile] mobile sign-in card unavailable:", err instanceof Error ? err.name : "error");
    return null;
  }
}

export default async function AccountProfilePage() {
  const customer = await getCurrentCustomer();
  // Layout redirects if not logged in, but keep the null-check for the type.
  if (!customer) return null;

  const mobileSignin = await loadMobileSignin(customer.id, customer.email);

  return (
    <>
      <AccountProfileView
        fullName={customer.fullName ?? ""}
        phone={customer.phone ?? ""}
        whatsappOptIn={customer.whatsappOptIn}
      />
      {mobileSignin ? <AccountMobileSignin linkedMasked={mobileSignin.linkedMasked} /> : null}
    </>
  );
}
