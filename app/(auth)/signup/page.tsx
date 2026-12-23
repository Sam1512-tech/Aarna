import type { Metadata } from "next";
import { SignupView } from "@/components/storefront/signup-view";
import { isPhoneLoginEnabled } from "@/lib/auth/phone";
import { safeRedirectPath } from "@/lib/safe-redirect";

export const metadata: Metadata = {
  title: "Create account",
};

export default async function SignupPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; redirect?: string; method?: string }>;
}) {
  const params = await searchParams;
  const safeNext = safeRedirectPath(params.next ?? params.redirect, "/account");
  // Which tab opens first when mobile sign-up is on: mobile, unless the link
  // asked for email (the Sign in page's "Create an account" after an email
  // attempt does).
  const initialMethod = params.method === "email" ? "email" : "mobile";
  return (
    <SignupView
      nextPath={safeNext}
      phoneLoginEnabled={isPhoneLoginEnabled()}
      initialMethod={initialMethod}
    />
  );
}
