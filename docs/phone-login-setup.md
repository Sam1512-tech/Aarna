# Mobile-number (SMS OTP) login — setup & go-live checklist

The code for this is built and **switched off**. Nothing on the live site changes
until every step below is done and `PHONE_LOGIN_ENABLED=true` is set.

## Where the setup stands (updated 23 Dec 2026)

| Step | State |
|---|---|
| DLT entity (SmartPing, Satzilio Telecom) | **Done** — KYC approved, fee paid, Entity ID `1701179709056925552` |
| PE–TM chain (Walkover, TM ID `1302157225275643280`) | **Done** — approved |
| Header | **`AARNLB` — Active** (`AARNAA` and `AARNAL` weren't available, see step 1.3) |
| Link in the SMS (CTA whitelisting) | **Done** — `https://aarnalabel.shopaarna.in/login` registered as CTA `Aarna Label Login` (ID `1714128822691325406`), Active. The site forwards that address to `https://shopaarna.in/login` (see "The link in the SMS" below) |
| Content template `Aarna Login OTP 6` | **Active, approved 23 Dec 2026 17:36 IST** (applied 16:00 the same day, no remarks) — **Template ID `1777179802184463900`**, reference `11-2FJEBMXZZS6FZ`. The first five attempts were rejected, see step 1.5 |
| MSG91 (workspace `aarna9`): account verified, sender ID `AARNLB` mapped to the entity, OTP template `Aarna_Login_OTP` (**MSG91 template ID `6b2bbe9fd6c55aa37908f584`**, "Approved by MSG91"), Authkey `aarnawebsite` created (rule User, IP Security off) | **Done 23 Dec 2026** — see step 2. No SMS has been sent yet |
| `customer_verified_phones` table | **Done 23 Dec 2026** — created on the live database (0 rows, primary key + customer foreign key + unique phone, row-level security on with no policies). Both tables the feature needs now exist; see step 4 |
| Vercel env vars | **partly done** — `MSG91_OTP_TEMPLATE_ID` set (Production, 23 Dec); `SUPABASE_SERVICE_ROLE_KEY` already present (since 28 Jul). **Still to add:** `MSG91_AUTH_KEY` (copy icon next to the key in MSG91 → Settings → Authkey) and `PHONE_OTP_SECRET`; both are secrets pasted by the account holder. Step 3 has the detail |
| Merge of the code (#349, then #350), test on production, flag on | not started |

The wording of the DLT template **cannot be edited once approved** — a different
sentence means a new template and a fresh approval. The wording in step 1.5 is the
approved text and is final; the MSG91 copy of it (step 2.3) has to match it exactly.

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
- **A brand-new visitor** (no order yet) gets mobile sign-in in two steps: sign up
  with email (or Google) as usual — which verifies their email — and then, signed in,
  open **Your profile → Mobile sign-in → Add mobile number**, type the number and the
  6-digit SMS code. That proves they hold the number, and from then on it signs them
  in as that same account. (The card only appears when mobile sign-in is switched
  on, and never for admin accounts.) The number is stored in its own table,
  `customer_verified_phones` — one number per account, and a number belongs to
  only one account.
- **A verified number wins** over order history, and **the latest proof wins over an
  earlier claim**: if a second account types the SMS code for a number another
  account had verified, the number moves to the second one (the first just loses
  mobile sign-in and keeps email / Google). Reason: operators recycle numbers, and
  "first claim wins for ever" would let a number's new holder sign in as its
  previous owner. A family that shared one number stops being "ambiguous" the moment
  one of them verifies it.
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
- **"Add mobile number" is the one place a signed-in customer can make us text a
  number they typed**, so it has extra brakes: only a signed-in, email-confirmed,
  non-admin account; **5 codes a day per account**; its **own site-wide budget of
  100 SMS a day** (separate from the 300 above, so abuse of one can never lock
  customers out of the other); the per-number (5 per 15 min, 10 per day) and per-IP
  caps are *shared* with sign-in. Worst case, one determined person with many free
  accounts could cost about ₹20 a day before the 100 ceiling stops it, and could
  text one stranger at most 10 codes a day. The code is bound to the account that
  asked for it, and a sign-in code can't be typed into "add number" or vice versa.

## One-time setup (Sam does this on Arpitha's behalf)

### 1. DLT registration (India, mandatory before any OTP SMS can be delivered)
TRAI's DLT is a one-time registration with **any one** operator's portal — it is
shared by all operators, so it doesn't matter whose portal is used. MSG91's own
docs recommend **SmartPing** for quick approvals (Airtel and Jio TrueConnect also
work). Costs and timing: the operator fee is about **₹5,000 + GST (≈ ₹5,900)**
once and a small yearly renewal (the earlier estimate was ₹590/year — confirm on
the portal); MSG91 says each approval takes about 3–7 days, so **plan 1–3 weeks
end to end**. MSG91's optional "Premium DLT Support" (₹1,500 + GST on top) assigns
someone to do the portal work for you.

Aarna Label's GSTIN shows a firm-type PAN (4th character `F`), so the
authorised signatory is a partner. If Sam fills the forms in, Arpitha (a partner)
signs a short **authorisation letter on the firm's letterhead** naming him.

Do these five in this order (MSG91's own order — the chain comes before the header; the link comes before the template):

1. **Principal Entity (PE) registration** — register Aarna Label on the portal.
   Typically asked for: business PAN, GST certificate, proof of address, the
   signatory's ID, and the authorisation letter. The OTP and verification link go
   to the mobile / email typed into the form. On SmartPing write
   `Referred by MSG91 (Walkover)` in the remarks. Result: a **19-digit Entity /
   PE ID** and portal login by email.
2. **PE–TM chain binding** — on the portal go to *PE-TM Chain → New Chain / New
   Request* and add **Walkover Web Solutions Pvt. Ltd**, Telemarketer ID
   `1302157225275643280`, as your telemarketer (MSG91 is the only one to add).
   Then fill MSG91's PE-TM request form (linked from MSG91's "PE-TM Chain Binding
   on DLT" help page); about an hour later the request shows *Pending at PE* and
   **you must click Approve** on the portal. Without this chain, messages are
   rejected.
3. **Header (sender ID)** — a 6-letter name close to the brand (have several
   alternatives ready; it must be free). On SmartPing: *Sender ID → Header (SMS) →
   New Header*; type **Others** (not Promotional), **Permanent**, category
   *Consumer goods and automobiles*. The form tells you straight away whether a
   name is free. For Aarna: **`AARNAA` was refused** ("a request for this header
   already exists with Operator" — taken by someone else) and **`AARNAL` was
   refused** ("already registered with a different Entity"), so the header is
   **`AARNLB`**, which went from *Work In Progress* to *Active* within hours.
   (A name already registered to another entity can only be *claimed*, with
   proof, never just taken. `AARNAA` can be retried later as a second header and
   linked to the same template.) From 6 May 2025 the operators add a suffix by
   category, so an OTP arrives from something like `AD-AARNLB-S` — nothing to do on
   our side.
4. **The link in the SMS (CTA whitelisting)** — SmartPing: *CTA → Create* (single
   CTA). A template may only contain a web address that is registered here first,
   so do this **before** the template. Name `Aarna Label Login`, type **URL**,
   **Static URL**, value `https://aarnalabel.shopaarna.in/login`; the form ends with
   a legal declaration that only the account holder can tick. The reviewers judge
   the address itself, so read "The link in the SMS" below before choosing one.
5. **Content template** — SmartPing: *Template → Template (SMS) → New Template*. Do
   this **only once the header is Active** — the form's required "Header
   Associated" field can't be left empty, and while the header was still *Work In
   Progress* it said "No header registered" and offered nothing to pick. Settings
   that were used (and are right for an OTP):

   | Field | Value |
   |---|---|
   | Template Name | `Aarna Login OTP 6` (the sixth attempt; a name can't be reused) |
   | Communication Type | SMS |
   | Template Type | **Service Implicit** — not Transactional (that is for banks; "wrong content type" is a rejection reason). *Service Explicit* no longer exists. |
   | Template Category | Consumer goods and automobiles |
   | Content Type | Text |
   | Header Associated | `AARNLB` — chosen in the *Select Header* dialog (radio button, then Submit) |
   | Message | *Copy/Paste Message* mode, text as below with `{#var#}` where the code goes. (*Create New Message (Type)* with **Add Variable** inserts the same `{#var#}`.) |
   | Variable tag | the variable is **tagged** in the *Select Variable Tag* box under the message, not typed into the text: **NUMBER (OTP, Amount, Serial Number, Reference IDs)**, with a **sample value** (`482913`). Also fill *Sample Content* with the whole sentence using that sample code. |

   **The approved wording** (157 characters with the placeholder, 156 with a six-digit
   code — **one SMS, but only 4 characters of headroom** under 160, so don't add
   words; the brand name must appear, the variable can't be the last word, one
   variable only, no emoji or curly quotes, a plain hyphen):

   ```
   Your Aarna Label login code is {#var#}. It is valid for 10 minutes. Do not share it with anyone. Login at https://aarnalabel.shopaarna.in/login - Aarna Label
   ```

   Template ID **`1777179802184463900`**, reference `11-2FJEBMXZZS6FZ`, approved by the
   operator (STPL) on 23 Dec 2026 at 17:36 IST with no remarks. The portal's list
   and detail views show the variable as `{#num#}` (that is the NUMBER tag chosen
   above, in the same position) — if MSG91 displays the DLT text with that
   placeholder, it is the same template.

   **How it got here — six attempts in eight days**, each a new template because a
   rejected one can't be edited (the *Rejected* tab shows the reason; *Status* opens
   a "Remarks" box):

   | Attempt | Rejected | Wording (as read back from the portal) | Reviewer's reason |
   |---|---|---|---|
   | `Aarna Login OTP` | 15 Dec 20:35 | `Hello from Aarna! Use {#var#} to sign in. …` — no link | a URL was needed |
   | `Aarna Login OTP 2` | 19 Dec 07:48 | the same text, resubmitted | a proper entity name was needed |
   | `Aarna Login OTP 3` | 20 Dec 10:25 | `Hello from Aarna Label! Use {#var#} to sign in. …` — brand name added, no link | a login URL was needed |
   | `Aarna Login OTP 4` | 20 Dec 16:41 | `Hello from Aarna Label! Your login code for https://shopaarna.in/login is {#var#}. …` | "Entity/brand name is not mentioned in the link" |
   | `Aarna Login OTP 5` | 23 Dec 11:48 | the wording above, but ending `Login at https://shopaarna.in/login - Aarna Label` | "Proper entity name not mention in the given link" |
   | **`Aarna Login OTP 6`** | **approved 23 Dec 17:36** | the wording above, link on `aarnalabel.shopaarna.in` | — |

   (The reasons are matched to attempts in the order the portal listed them.)
   Attempts 5 and 6 differ **only in the address**, so what fixed it was
   **putting the entity name in the address itself** — `aarnalabel` in the host —
   not the wording around it. The app only depends on the code arriving in the one
   variable.

### The link in the SMS (`aarnalabel.shopaarna.in`)

DLT reviewers want the entity name *in the web address*. `shopaarna.in` doesn't
contain "Aarna Label", so the SMS uses `aarnalabel.shopaarna.in`, a subdomain that
forwards to the real site. (Reviewers accepting an address that only *forwards* is
how it turned out; no published rule says so.) Pieces, all of which have to stay:

| Piece | Where | What |
|---|---|---|
| Redirect | `next.config.ts` → `redirects()`, tested in `next.config.test.ts` | any request whose host is `aarnalabel.shopaarna.in` gets a temporary (307) redirect to `https://shopaarna.in/<same path>`, query string kept |
| Vercel domain | project `aarna` → Settings → Domains | `aarnalabel.shopaarna.in` on Production (valid, own certificate) |
| DNS | Hostinger → `shopaarna.in` → DNS records | CNAME `aarnalabel` → `daf5776256c40dab.vercel-dns-017.com`, TTL 14400 |
| CTA | SmartPing → CTA | `Aarna Label Login`, ID `1714128822691325406`, Active. The older CTA `Aarna Login URL` (ID `1714539493115241301`, `https://shopaarna.in/login`) is still registered and unused |

- **The template can't be edited, so this link has to keep working for as long as the
  template is used.** If the subdomain, its DNS record or the redirect is removed,
  every login SMS carries a dead link. Quick check:
  `curl -sI https://aarnalabel.shopaarna.in/login` should answer `307` with
  `location: https://shopaarna.in/login`.
- The CNAME target is specific to the Vercel project. If the project is ever moved
  to another Vercel account (planned at handover), re-read the recommended value on
  the Domains page and update the DNS record.
- The login page the link lands on is titled "Sign in - Aarna" and the entity name
  "Aarna Label" does not appear on it; the reviewers did not require that. If a
  *future* template is rejected for the page not showing the entity name, putting
  "Aarna Label" on the login page is the next thing to try.

### 2. MSG91 account — **steps 1–4 done 23 Dec 2026** (control.msg91.com, workspace `aarna9`)

1. **Account and verification.** The account exists (workspace `aarna9`; wallet
   ₹50.00 on 23 Dec — a test balance, add credit before real use: ₹500 lasts a long
   time at about ₹0.15–0.20 per delivered OTP). **The SMS section is locked until the
   account is verified** — opening it shows "KYC or Manual verification needs to be
   completed". *Manual verification* asks for company and personal documents (each
   file under 1 MB; types offered: driving licence/passport, trade licence/business
   registration, NOC/declaration); an *e-KYC* route is offered too. It was completed
   on 23 Dec and SMS then opened. The OTP section's template page opens without it,
   but the sender ID mapping below needs it.
2. **Map the DLT entity to the header — done.** *SMS → Sender Id → Create Sender ID*:
   Destination Country **India**, Sender ID (Header) **`AARNLB`**, and **DLT Entity/PE
   ID `1701179709056925552`** (the Entity ID — not the header and not the template ID).
   Ticking *I confirm that my PE-TM has been registered on the DLT portal* opens a
   "PE-TM Confirmation" question; answer **PE-TM Done on DLT** or the tick doesn't
   stay. (Check the chain really is Active first: SmartPing → PE-TM Chain →
   Registered.) Result: "Sender id saved!", status **Added**.
3. **Create the OTP template — done.** *OTP → SendOTP → Templates → Add Template*:
   Template Name `Aarna Login OTP` (MSG91 stores it as `Aarna_Login_OTP`), sender
   `AARNLB`, **DLT Template ID `1777179802184463900`**, language English, and the
   approved wording with MSG91's `##OTP##` variable in place of the code (the SendOTP
   API requires that variable in the template):

   ```
   Your Aarna Label login code is ##OTP##. It is valid for 10 minutes. Do not share it with anyone. Login at https://aarnalabel.shopaarna.in/login - Aarna Label
   ```

   Everything except `##OTP##` must match the DLT text character for character — a
   difference is what makes carriers drop the SMS (the text in MSG91's box was checked
   against the wording above and matched exactly). The form also
   lists "Message Variables" (OTP → OTP); **leave it alone, and don't turn on any link
   shortening** — it would rewrite the login link the template is approved for.
   Result: "Otp template created successfully", shown as **Approved by MSG91**, with
   **MSG91 template ID `6b2bbe9fd6c55aa37908f584`** — that is the value for
   `MSG91_OTP_TEMPLATE_ID`. The row has a *Test DLT* button; it sends a real SMS, so
   it was not used.
4. **Authkey — done.** *Settings → Authkey* (the page first asks you to verify a
   mobile number by SMS code; that is the account holder's to do). It was empty;
   **`aarnawebsite`** was created on 23 Dec: rule **User** (the narrowest of Owner /
   Admin / User — a guess that it is allowed to send OTPs, see below), status active.
   Notes:
   - A key name may only contain letters and digits (no hyphens or spaces).
   - **IP Security is on by default and then demands at least one whitelisted IP.
     Vercel's servers have no fixed IP, so it was switched OFF for this key** (MSG91
     asks you to confirm: "System will accept request from any IP"). That means
     anyone who obtains the key can send SMS from the account's balance: keep it only
     in Vercel's environment variables (and gitignored `.env.local` if needed), never
     in the repo or chat. The account-wide *Enable Additional Security* switch
     (company whitelist) was already off and was left alone.
   - The page shows only a masked key with a copy icon; the full value is copied from
     there and pasted into Vercel as `MSG91_AUTH_KEY` by the account holder.
   - **If the first test send is refused as unauthorised**, the likely cause is the
     User rule lacking permission: create a second key with the **Admin** rule (same
     settings), swap it into Vercel, and delete the first.

Sources: MSG91 help — *DLT Process*, *Entity Registration on DLT Platform*,
*PE-TM Chain Binding on DLT*, *Suffix in SMS Sender Id*, *Get Approval for your SMS
Content on DLT Platform*, *Map your DLT Entity (PE) Id with DLT approved Header*,
*DLT Premium Support* (msg91.com/help/dlt-registration-in-india). Portal screens and
fees change — if something here disagrees with the portal, trust the portal.

### 3. Environment variables (Vercel → Project → Settings → Environment Variables → *Production*)

| Variable | Value | State (23 Dec 2026) |
|---|---|---|
| `MSG91_AUTH_KEY` | the Authkey `aarnawebsite` from step 2.4 (copy icon in MSG91 → Settings → Authkey). **Secret** — paste it straight into Vercel as a *Secret* variable; never into the repo or chat | **to do** |
| `MSG91_OTP_TEMPLATE_ID` | `6b2bbe9fd6c55aa37908f584` (from step 2.3; MSG91's own ID, not the DLT one) | **set** — Production, saved as a readable *Config* variable (it isn't a secret) |
| `PHONE_OTP_SECRET` | any new random string, ≥ 32 chars — `openssl rand -hex 32`. Don't reuse another secret. A *Secret* variable | **to do** |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project Settings → API → `service_role` (**secret** — also in `.env.local`) | **already there** — present in Vercel Production since 28 Jul |
| `PHONE_LOGIN_ENABLED` | leave **unset** until the test in step 5 passes, then set to `true` | unset (correct for now) |

Paste values one at a time (bulk paste corrupts them — see CLAUDE.md). A stray
space/newline is trimmed, and an empty value counts as unset. **A Vercel variable only
takes effect on a new deployment**, so redeploy after the last one is added (the
variables set so far need none yet: the code that reads them isn't deployed and the
flag is off). Vercel asks for the authenticator code to *reveal* a saved value, so a
Config variable can be checked later only with that code.

### 4. Database tables (additive; run BEFORE turning the feature on)
- `scripts/apply-phone-login-codes-schema.ts` creates `phone_login_codes` (already
  applied). It must exist **before** the code deploys (the daily cleanup cron deletes
  from it — though that step is isolated and can't break the other cron jobs).
- `scripts/apply-customer-verified-phones-schema.ts` creates
  `customer_verified_phones` (**applied 23 Dec 2026** with `npx tsx
  scripts/apply-customer-verified-phones-schema.ts` — it printed 0 rows and RLS
  enabled; checked afterwards: columns `customer_id` (uuid, primary key, references
  `customers`, deleted with the customer), `phone` (varchar(10), unique),
  `verified_at`; row-level security on with no policies; the live site was unaffected).
  It must exist before the flag is switched on or sign-in by number errors out (and
  the profile card quietly hides itself) — it does now.
Both are one new table each, re-runnable, and touch nothing existing. Because the dev
database serves production, running one is a live-database change; the script gives
up after 3 seconds if `customers` is locked rather than ever blocking live traffic.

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
6. Test the new-visitor path: with a brand-new email account (or a second test
   account), open **Your profile**, see the "Mobile sign-in" card, **Add mobile
   number**, type a number you hold, enter the SMS code, and see "Done". Sign out,
   then sign in at `/login/phone` with that number — you must land in the same
   account. Then **Remove** the number and confirm `/login/phone` no longer
   recognises it (unless it is on a paid order).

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
- A number shared by two customers can't be used (it never guesses which) — unless
  one of them verifies it under Your profile, after which it is theirs.
- **"Add mobile number" lets a signed-in customer make us text a number they
  typed** — the same code a sign-in sends, to someone who didn't ask. It is bounded
  (5 a day per account, 10 a day to any one number, 100 a day site-wide) but not
  zero; the only real fix is a CAPTCHA, which waits on a Cloudflare / Turnstile
  account (see CLAUDE.md, "Risks to Watch").
- Each account holds **one** verified number; changing it replaces the old one.
- **Adding or removing a number sends no email to the account's address**, and doesn't
  ask the person to re-confirm with their password or an email code. Someone with a
  stolen, still-signed-in session could add their own number as a sign-in method that
  survives a password reset. The fix is the same one noted above — email the account
  owner on "mobile sign-in added / removed / used" — and needs a new email template
  (Vismaya's voice), so it isn't built.
- The SMS wording is the same for both purposes ("Your Aarna Label login code is …"),
  because a DLT template is fixed text; a stranger who is texted a code can't tell
  which request caused it. It also ends with a login link, which reads oddly in the
  "Add mobile number" case (the person is already signed in) — harmless, and not
  changeable without a new template and a fresh approval.
- The link in the SMS depends on the `aarnalabel.shopaarna.in` forwarding staying in
  place for as long as this template is used — see "The link in the SMS".
- Only Indian mobiles are accepted.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Button/page not showing | `PHONE_LOGIN_ENABLED` isn't exactly `true`, or a variable above is missing/empty, or `PHONE_OTP_SECRET` is under 32 chars. |
| "We couldn't send the code right now" | MSG91 refused it — check the Vercel logs for `[phone-login] SMS send failed` (the reason MSG91 gave is logged, never the code). Usual causes: wrong `MSG91_OTP_TEMPLATE_ID`, template not mapped to the DLT template, no credit, sender header not linked, or the Authkey's rule (`User`) not being allowed to send — see the fallback at the end of step 2.4. |
| Customer says the SMS never arrived | MSG91 accepted it but the carrier dropped it — almost always a DLT template/wording mismatch. MSG91 dashboard → *OTP logs* shows delivery status. |
| Customer says phone sign-in "stopped working" for a number that used to | Someone else verified that number under their own profile since (it moves to the latest proof). They can sign in with email / Google, or verify the number again under Your profile. |
| "linked to more than one account" | The number is on two different customers (shared family number). By design it won't pick one — use email or Google. |
| "This account can't sign in with a mobile number" | Admin account, unconfirmed email, or banned. |
| Customers says "no account found" but they have ordered | The number they typed differs from the one on the order (or the order was never paid). They can sign in by email/Google; the order phone is what's matched. |
