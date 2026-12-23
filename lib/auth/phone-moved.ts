/**
 * Tells an account's owner that their mobile number now signs in to a different
 * account.
 *
 * A number belongs to whoever proves they hold it most recently (see
 * saveVerifiedPhone), so the account that had it before loses mobile sign-in.
 * That used to happen silently. For most people the email explains why the
 * Mobile tab stopped working; for someone who didn't expect it, it is the only
 * sign that another person typed a code sent to their number.
 *
 * The email never says which account the number moved to, and shows only the
 * number's last four digits.
 */
import { after } from "next/server";
import { errorTag } from "@/lib/auth/phone";
import { maskIndianMobile } from "@/lib/auth/phone-format";
import type { PreviousPhoneOwner } from "@/lib/db/queries/phone-login";
import { sendEmail } from "@/lib/resend";

/**
 * Call after the move is saved, with what saveVerifiedPhone returned (null = the
 * number wasn't anyone else's, so there is nobody to tell). The email goes out
 * after the reply. Never throws: by now the number IS linked, and a problem
 * telling the previous owner must not look like a failure to the new one.
 */
export function notifyPhoneMoved(previous: PreviousPhoneOwner | null, phone: string): void {
  if (!previous) return;
  try {
    after(async () => {
      try {
        await sendEmail({
          to: previous.email,
          subject: "Your mobile number no longer signs in to this Aarna account",
          templateKey: "phone_moved",
          data: { name: previous.fullName, maskedPhone: maskIndianMobile(phone) },
        });
      } catch (err) {
        console.error("[phone-moved] could not email the previous account:", errorTag(err));
      }
    });
  } catch (err) {
    console.error("[phone-moved] could not schedule the email:", errorTag(err));
  }
}
