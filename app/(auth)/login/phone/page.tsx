import { redirect } from "next/navigation";
import { safeRedirectPath } from "@/lib/safe-redirect";

// Mobile sign-in is now the "Mobile number" tab on /login itself (people pick
// mobile or email on the same page). This route stays only so an old link or
// bookmark still lands somewhere useful.
export default async function LoginPhonePage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;
  // ?next= is attacker-controlled — same validation /login applies.
  const safeNext = safeRedirectPath(next, "/account");
  redirect(`/login?method=mobile&next=${encodeURIComponent(safeNext)}`);
}
