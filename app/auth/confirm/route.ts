import { NextResponse, type NextRequest } from "next/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { afterSignIn } from "@/lib/auth/after-sign-in";

/**
 * Where the "reset your password" email points. The link carries its own proof
 * (token_hash), so it works in whatever browser opens it — a mail app's own, or
 * a phone when the reset was asked for on a laptop. The older kind of link, which
 * goes through /auth/callback, only works in the browser that asked for it.
 *
 * Password resets only: every other email keeps its existing link.
 */
export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const tokenHash = url.searchParams.get("token_hash");
  if (!tokenHash || url.searchParams.get("type") !== "recovery") {
    return NextResponse.redirect(new URL("/login?error=missing_code", url));
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.verifyOtp({
    type: "recovery",
    token_hash: tokenHash,
  });

  if (error || !data.user) {
    // Let Supabase's own page have a go: it either works the old way or comes
    // back to /auth/callback with the reason (used, expired).
    console.error("[auth/confirm] reset link failed:", error?.code, error?.message);
    const old = new URL("/auth/v1/verify", process.env.NEXT_PUBLIC_SUPABASE_URL);
    old.searchParams.set("token", tokenHash);
    old.searchParams.set("type", "recovery");
    old.searchParams.set(
      "redirect_to",
      `${process.env.NEXT_PUBLIC_APP_URL}/auth/callback?next=/reset-password`,
    );
    return NextResponse.redirect(old);
  }

  await afterSignIn(data.user);
  return NextResponse.redirect(new URL("/reset-password", url));
}
