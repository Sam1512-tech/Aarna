import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PhoneLoginView } from "@/components/storefront/phone-login-view";
import { isPhoneLoginEnabled } from "@/lib/auth/phone";
import { safeRedirectPath } from "@/lib/safe-redirect";

export const metadata: Metadata = {
  title: "Sign in with mobile",
};

// The on/off switch is an environment variable read at REQUEST time. Without
// this, Next prerenders the page during `next build` — while the feature is
// still off — and bakes the "not found" into a static page that no later
// config change could ever undo.
export const dynamic = "force-dynamic";

export default async function LoginPhonePage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;

  // Mobile sign-in is switched off until it's fully configured — until then
  // this route simply doesn't exist, so nobody can land on a dead form.
  if (!isPhoneLoginEnabled()) notFound();

  // Same validation /login and /login/otp apply — ?next= is attacker-controlled.
  const safeNext = safeRedirectPath(next, "/account");
  return <PhoneLoginView nextPath={safeNext} />;
}
