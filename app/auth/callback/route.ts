import { NextResponse, type NextRequest } from "next/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { safeRedirectPath } from "@/lib/safe-redirect";
import { callbackErrorCode } from "@/lib/auth/callback-error";
import { afterSignIn } from "@/lib/auth/after-sign-in";
import { AFTER_CONFIRM_COOKIE, AFTER_CONFIRM_PATH } from "@/lib/auth/cookies";

/**
 * Supabase email-confirmation and OAuth callbacks land here with a ?code=...
 * query param. We exchange the code for a session (which sets the auth
 * cookies), then redirect to ?next=, else to where the person was heading when
 * they signed up (signup() left a cookie), else to /account.
 *
 * When `type=recovery` (Supabase's password reset flow), we forward to
 * /reset-password instead so the user can choose a new one.
 */
export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const type = url.searchParams.get("type");
  const next = url.searchParams.get("next");

  // Only allow same-origin relative redirects, defaulting to /account.
  const remembered = next === null ? request.cookies.get(AFTER_CONFIRM_COOKIE)?.value : undefined;
  const safeNext = safeRedirectPath(next ?? remembered, "/account");
  const fallback = type === "recovery" ? "/reset-password" : safeNext;
  const isPasswordReset = fallback === "/reset-password";
  // Our Google buttons always send ?next=; the only email link that does is the
  // password reset.
  const isGoogle = next !== null && !isPasswordReset;

  if (!code) {
    const reason = callbackErrorCode({ supabaseCode: url.searchParams.get("error_code"), isGoogle });
    return NextResponse.redirect(new URL(`/login?error=${reason}`, url));
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.exchangeCodeForSession(code);

  if (error) {
    console.error("[auth/callback] exchange failed:", error.message);
    const reason = callbackErrorCode({
      exchangeCode: error.code ?? "unknown",
      isPasswordReset,
      isGoogle,
    });
    return NextResponse.redirect(new URL(`/login?error=${reason}`, url));
  }

  if (data.user) await afterSignIn(data.user);

  const response = NextResponse.redirect(new URL(fallback, url));
  if (remembered) response.cookies.set(AFTER_CONFIRM_COOKIE, "", { path: AFTER_CONFIRM_PATH, maxAge: 0 });
  return response;
}
