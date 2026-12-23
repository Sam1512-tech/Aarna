import type { Metadata } from "next";
import { LoginView } from "@/components/storefront/login-view";
import { isPhoneLoginEnabled } from "@/lib/auth/phone";
import { safeRedirectPath } from "@/lib/safe-redirect";

export const metadata: Metadata = {
  title: "Sign in",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{
    next?: string;
    redirect?: string;
    error?: string;
    method?: string;
  }>;
}) {
  const params = await searchParams;
  const safeNext = safeRedirectPath(params.next ?? params.redirect, "/account");
  // Which tab opens first when mobile sign-in is on: mobile, unless the link
  // asked for email — or it carries an error from an email / Google link, which
  // is shown on the email tab.
  const initialMethod =
    params.method === "email" || params.error ? "email" : "mobile";
  return (
    <LoginView
      nextPath={safeNext}
      initialError={params.error}
      phoneLoginEnabled={isPhoneLoginEnabled()}
      initialMethod={initialMethod}
    />
  );
}
