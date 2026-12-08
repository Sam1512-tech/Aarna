# Mobile-number (SMS OTP) login — setup & go-live checklist

The code for this is built and **switched off**. Nothing on the live site changes
until every step below is done and `PHONE_LOGIN_ENABLED=true` is set.

## What it does (and deliberately doesn't)

- A customer taps **"Or sign in with your mobile number"** on `/login`, enters their
  10-digit number, gets a 6-digit SMS, types it in, and is signed in as **their
  existing account** — same orders, addresses, wishlist and cart as signing in with
  email or Google.
- It works for a number that is the phone on a **paid order** the customer placed
  (paid, partly refunded or refunded; a cash-on-delivery order counts once it has
  been delivered and paid). Deliberately **not** the profile phone or saved
  addresses: a signed-in customer types those in with nothing checking them, so
  anyone with a free account could attach a stranger's number and make us text
  it. A paid order costs real money, which is what keeps SMS spend and misuse
  bounded. On the live data this covers 214 of the 215 paying customers (the
  other has a UAE number — only Indian mobiles are accepted). Customers who
  registered but never completed an order use email or Google, as before.
- Stored numbers are only trusted when they look like a real Indian mobile (10
  digits starting 6–9, optionally with a leading `0` / `91` / `+91`), so a
  foreign number, junk text or a typo with an extra digit can never match by
  accident of its last 10 digits.
- It **never creates a new account.** Every order, invoice, return and refund email
  in this shop needs a customer email, so a phone-only account would break them.
  A brand-new visitor signs up with email or Google; after their first order their
  number is on file and works here.
- **No SMS is sent** (so no credits are spent) when the number:
  - matches no customer — they're told to use email or Google;
  - matches **two or more** customers (a shared family number — about 6 numbers /
    12 customers today) — never guesses, tells them to use email or Google;
  - belongs to an **admin** account (admins keep email / Google — a SIM swap must
    not become admin access);
  - belongs to an account whose email was never confirmed, or that is banned.
    (These last two get exactly the same "couldn't find an account" reply as an
    unknown number, so the form can't be used to find out who is an admin.)
- A **site-wide ceiling of 300 login SMS a day** stops sending and emails the
  admins once — real use is a handful a day, so hitting it means something is
  wrong. Customers just use email / Google meanwhile. It resets at midnight UTC
  (5:30 AM IST).

## One-time setup (Sam does this on Arpitha's behalf)

### 1. DLT registration (India, mandatory before any OTP SMS can be delivered)
Done on a telecom operator's DLT portal (Jio / Airtel / Vi / BSNL — pick one). Needs Aarna Label's PAN / GST and
authorised-signatory details. Costs and timing are the Sep 2026 estimates from the
briefing (about **₹5,900 once + ₹590/year**, 7–21 business days) — confirm on the portal.

Register, in this order:
1. **Principal Entity (PE)** — Aarna Label.
2. **Sender ID / header** — a 6-letter header, e.g. `AARNAL` (whatever is available).
3. **Content template** (the OTP / transactional category on the operator's portal).
   Suggested wording — `{#var#}` is the DLT placeholder for the code:

   ```
   {#var#} is your Aarna login code. It is valid for 10 minutes. Do not share it with anyone.
   ```

   The operator may ask for changes before approving; that's fine. The app only
   depends on the code arriving in the one variable.

### 2. MSG91 account
1. Sign up at msg91.com (Aarna Label's details), add credit (₹500 lasts a long time at
   about ₹0.15–0.20 per delivered OTP).
2. **Link the DLT entity** in MSG91 (add the PE ID and the approved sender header) —
   MSG91's own DLT guide / support walks through this; menu names there change.
3. **Create the OTP template** in MSG91's OTP section. Paste the approved wording,
   replacing the DLT placeholder with MSG91's `##OTP##` variable (the SendOTP API
   requires that variable in the template):

   ```
   ##OTP## is your Aarna login code. It is valid for 10 minutes. Do not share it with anyone.
   ```

   Map it to the DLT template ID. Copy the resulting **template ID**.
4. Copy the account's **Authkey** from the MSG91 dashboard.

### 3. Environment variables (Vercel → Project → Settings → Environment Variables → *Production*)

| Variable | Value |
|---|---|
| `MSG91_AUTH_KEY` | the Authkey from step 2.4 |
| `MSG91_OTP_TEMPLATE_ID` | the template ID from step 2.3 |
| `PHONE_OTP_SECRET` | any new random string, ≥ 32 chars — `openssl rand -hex 32`. Don't reuse another secret. |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project Settings → API → `service_role` (**secret** — also in `.env.local`). **Check it exists in Vercel Production** — nothing else in the app used it before this feature. |
| `PHONE_LOGIN_ENABLED` | leave **unset** until the test in step 5 passes, then set to `true` |

Paste values one at a time (bulk paste corrupts them — see CLAUDE.md). A stray
space/newline is trimmed, and an empty value counts as unset.

### 4. Database table (already applied before deploy)
`scripts/apply-phone-login-codes-schema.ts` creates the `phone_login_codes` table.
It is additive and re-runnable. It must exist **before** the code deploys (the daily
cleanup cron deletes from it — though that step is isolated and can't break the
other cron jobs).

### 5. Test on production before telling anyone
1. Deploy with `PHONE_LOGIN_ENABLED` still **unset**. Confirm `/login` looks exactly as
   before and `/login/phone` shows the site's "page not found" page (no sign-in form).
2. Set `PHONE_LOGIN_ENABLED=true`, redeploy.
3. On `/login` you should now see "Or sign in with your mobile number". Use **your own
   number**, which must be on one of your own past orders (an account that is *not*
   an admin account — admins are refused by design).
4. You should get the SMS within seconds and land signed in on `/account`, with your
   order history. If no SMS arrives, see Troubleshooting.
5. Try a number that isn't a customer's: you must see the "couldn't find an account"
   message and **no SMS must arrive**.

To switch it off at any time: unset `PHONE_LOGIN_ENABLED` and redeploy. The button and
page disappear; nothing else is affected.

## How the code is kept safe

- 6 random digits, stored only as a keyed hash (`HMAC-SHA256` with `PHONE_OTP_SECRET`),
  valid 10 minutes, **5 wrong guesses kills the code**, single use, and a newer code
  retires older ones.
- Rate limits on sending (per number, per number per day, per IP) and on guessing
  (per number, per IP); an admin alert email fires the first time a limit is breached.
- MSG91 is only the courier. We never use its "verify" endpoint. MSG91 reports errors
  as HTTP 200 with `type: "error"`, so only an explicit `type: "success"` counts as sent.
- Who a number belongs to is re-checked when the code is redeemed, and the session
  that results is checked to be for that exact customer, or it is signed straight back out.

## Known limits (decisions, not bugs)

- **A number is a key to the account, and the number isn't verified at checkout.**
  If a customer once gave a friend's or relative's number as the delivery phone, or
  the carrier later re-issues an old number to someone new (typically after ~90 days
  of inactivity), whoever holds that number can sign in as that customer — and see
  their orders and addresses. That is the nature of "link by number". The obvious
  mitigation, not built yet: email the account's address on every mobile sign-in
  ("you just signed in with your mobile number — wasn't you?").
- Anyone who knows a customer's number can use up that number's attempts, so the
  real owner sees "too many attempts" for up to 15 minutes. Email and Google
  sign-in are unaffected.
- A number shared by two customers can't be used (it never guesses which).
- Only Indian mobiles are accepted.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Button/page not showing | `PHONE_LOGIN_ENABLED` isn't exactly `true`, or a variable above is missing/empty, or `PHONE_OTP_SECRET` is under 32 chars. |
| "We couldn't send the code right now" | MSG91 refused it — check the Vercel logs for `[phone-login] SMS send failed` (the reason MSG91 gave is logged, never the code). Usual causes: wrong `MSG91_OTP_TEMPLATE_ID`, template not mapped to the DLT template, no credit, sender header not linked. |
| Customer says the SMS never arrived | MSG91 accepted it but the carrier dropped it — almost always a DLT template/wording mismatch. MSG91 dashboard → *OTP logs* shows delivery status. |
| "linked to more than one account" | The number is on two different customers (shared family number). By design it won't pick one — use email or Google. |
| "This account can't sign in with a mobile number" | Admin account, unconfirmed email, or banned. |
| Customers says "no account found" but they have ordered | The number they typed differs from the one on the order (or the order was never paid). They can sign in by email/Google; the order phone is what's matched. |
