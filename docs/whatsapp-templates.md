# WhatsApp Message Templates — Aarna

Submission-ready templates for the WhatsApp BSP (**Interakt**). All must be
submitted to Meta for approval (1–7 day cycle) before they can be sent.

## Scope decision

WhatsApp sends **key milestones only**. Shipping-in-progress updates
(shipped, out for delivery, in transit) are **not** sent here — Delhivery's own
customer-comms system owns those, and we don't duplicate them.

| Event | Channel |
|---|---|
| Order placed | **WhatsApp** + email (email carries the invoice PDF) |
| Shipped / out for delivery / in transit | Delhivery only |
| Delivered | **WhatsApp** |
| Return/exchange requested | **WhatsApp** |
| Return/exchange approved | **WhatsApp** |
| Return/exchange rejected | **WhatsApp** |
| Return received (item back in our hands) | **WhatsApp** |
| QC failed (partial/no refund) | **WhatsApp** |
| Refund processed (QC passed) | **WhatsApp** + email |

**Templates to submit: `order_placed`, `delivered`, `return_received`, `refund_processed`,
`return_requested`, `return_approved`, `return_rejected`, `return_qc_failed`,
`exchange_received`, `exchange_shipped` (both added Dec 4, 2026).**

`exchange_shipped` (§10) tells an exchange customer their replacement is on its way.
It exists because most real exchanges (5 of the first 9 shipped) were sent by Porter
or in person, where **no one** else tells the customer anything — Delhivery's own
updates only cover parcels Delhivery carries. It fires for Delhivery-booked
replacements too: it announces our decision ("cleared, shipping"), which
`exchange_received` promised, not the parcel's progress.

Deliberately **no** `exchange_delivered` template: it could only ever fire for
Delhivery-booked replacements (a manual shipment has no tracking, so nothing marks it
delivered on its own — an admin does that with the "Replacement arrived?" button on
`/studio/returns`, which sends no message), and Delhivery sends its own delivered notice. If it's ever wanted, the
existing approved `delivered` template reads fine for it ("your Aarna order X has
been delivered") — it only needs wiring, not a new template.

## Submission notes

- **Category:** all eight are **UTILITY** (transactional, order-triggered) — not
  Marketing. Utility templates approve faster and can be business-initiated.
- **Language:** English (`en`).
- **Variables** use Meta's `{{1}}`, `{{2}}`… positional placeholders. Body
  variables and button-URL variables are numbered **separately**.
- Meta requires a **sample value** for every variable at submission (given below).
- **Copy is a draft** — Vismaya owns brand voice; she should sign off on wording
  before submission. Amounts are passed as formatted rupees (e.g. `4,999`), not paise.

---

## 1. `order_placed`  ·  UTILITY · en

**Body**
```
Hi {{1}}, thank you for choosing Aarna 🤍

Your order *{{2}}* is confirmed and being prepared with care.
Order total: ₹{{3}}

We'll let you know the moment it arrives. 💛
```
**Footer:** `Aarna by Arpitha Abhishek`
**Button:** URL · `View my orders` → `https://shopaarna.in/account`

| Var | Meaning | Sample |
|---|---|---|
| {{1}} | Customer first name | Priya |
| {{2}} | Order number | AARNA-000123 |
| {{3}} | Order total (₹) | 4,999 |

**Trigger:** Razorpay webhook `payment.captured` (alongside the order-receipt email).

---

## 2. `delivered`  ·  UTILITY · en

**⚠️ Body below is the ORIGINAL submission draft — no longer accurate.**
Confirmed live (2026-07-26) via message_log + a direct test call to
Interakt's `/message/` endpoint: the actually-approved template now takes
**2 body variables, not 3** — Interakt rejects a 3rd value with "Number of
Body's variable values (3) does not match the expected number of params
(2)". The return-window mention below was evidently dropped at some point
during/after Meta review; the exact current wording isn't visible from the
app side (Interakt's public API has no template-fetch endpoint — template
management is dashboard-only). Check Interakt → Templates → `delivered` for
the real current copy and update this doc to match if you need it verbatim.

**Body (stale — kept for history, do not resubmit as-is)**
```
Hi {{1}}, your Aarna order *{{2}}* has been delivered. 🤍

We truly hope you love it. If anything isn't quite right, you have {{3}} days to request a return.

We'd love to see how you style it — tag us @aarna_arpithabhishek 💛
```
**Footer:** `Aarna by Arpitha Abhishek`
**Button:** URL · `View my orders` → `https://shopaarna.in/account`

| Var | Meaning | Sample |
|---|---|---|
| {{1}} | Customer first name | Priya |
| {{2}} | Order number | AARNA-000123 |

**Trigger:** the order becoming `delivered`: from Delhivery's update, or when an admin sets it by hand on an order Delhivery isn't carrying (`updateOrderFulfillmentStatus`).

---

## 3. `return_received`  ·  UTILITY · en

**Body**
```
Hi {{1}}, we've received your return for order *{{2}}*. 🤍

Our team is inspecting it now, and your refund of ₹{{3}} will be initiated shortly. We'll confirm the moment it's on its way back to you.
```
**Footer:** `Aarna by Arpitha Abhishek`

| Var | Meaning | Sample |
|---|---|---|
| {{1}} | Customer first name | Priya |
| {{2}} | Order number | AARNA-000123 |
| {{3}} | Refund amount (₹) | 4,999 |

**Trigger:** admin marks a **return** `received` (`updateReturnStatus`). **Returns
only** — an exchange gets `exchange_received` (§9) instead.

**Why exchanges don't get this one (fixed Dec 4, 2026).** This template's text is
fixed by Meta and is about a *return* and a *refund* ("we've received your
return… your refund of ₹X will be initiated shortly"), so sending it when an
exchange reached `received` told a customer who asked for a swap that money was
coming. The choice of template is made by `receivedMessage()`
(`lib/returns/messages.ts`). (Requested / approved / rejected already pass `{{2}}`
= `return` or `exchange`, so those were always fine.)

---

## 4. `refund_processed`  ·  UTILITY · en

**Body**
```
Hi {{1}}, your refund of ₹{{2}} for order *{{3}}* has been processed. 🤍

It should reflect in your original payment method within {{4}}. Thank you for your patience 💛
```
**Footer:** `Aarna by Arpitha Abhishek`

| Var | Meaning | Sample |
|---|---|---|
| {{1}} | Customer first name | Priya |
| {{2}} | Refund amount (₹) | 4,999 |
| {{3}} | Order number | AARNA-000123 |
| {{4}} | Expected window | 5–7 business days |

**Trigger:** Razorpay webhook `refund.processed` (alongside the refund email).

---

## 5. `return_requested`  ·  UTILITY · en

**Body**
```
Hi {{1}}, we've received your {{2}} request for order *{{3}}*. 🤍

Our team will review it within 24 hours — we'll let you know the moment there's an update.
```
**Footer:** `Aarna by Arpitha Abhishek`

| Var | Meaning | Sample |
|---|---|---|
| {{1}} | Customer first name | Priya |
| {{2}} | `return` or `exchange` | exchange |
| {{3}} | Order number | AARNA-000123 |

**Trigger:** customer submits a request via `requestReturn()` (`/account/returns`, `/account/exchanges`).

---

## 6. `return_approved`  ·  UTILITY · en

**Body**
```
Hi {{1}}, good news — your {{2}} request for order *{{3}}* has been approved. 🤍

We'll arrange pickup of the item shortly. Have it ready with the tags attached.
```
**Footer:** `Aarna by Arpitha Abhishek`

| Var | Meaning | Sample |
|---|---|---|
| {{1}} | Customer first name | Priya |
| {{2}} | `return` or `exchange` | exchange |
| {{3}} | Order number | AARNA-000123 |

**Trigger:** admin moves a return/exchange to `approved` (`updateReturnStatus`).

---

## 7. `return_rejected`  ·  UTILITY · en

**Body**
```
Hi {{1}}, we're unable to process your {{2}} request for order *{{3}}*.

{{4}}

Reply here or reach out at hello@shopaarna.in if you'd like to discuss.
```
**Footer:** `Aarna by Arpitha Abhishek`

| Var | Meaning | Sample |
|---|---|---|
| {{1}} | Customer first name | Priya |
| {{2}} | `return` or `exchange` | return |
| {{3}} | Order number | AARNA-000123 |
| {{4}} | Rejection reason (admin-picked label, or the "other" note) | Outside the 3-day window |

**Trigger:** admin rejects via `ReturnRejectPicker` → `updateReturnStatus(id, "rejected", {...})`.

---

## 8. `return_qc_failed`  ·  UTILITY · en

**Body**
```
Hi {{1}}, our team has finished inspecting the item you returned from order *{{2}}*.

Here's what we found: {{3}}

{{4}}

Thank you for your patience while we reviewed this — reach out at hello@shopaarna.in with any questions.
```
**Footer:** `Aarna by Arpitha Abhishek`

| Var | Meaning | Sample |
|---|---|---|
| {{1}} | Customer first name | Priya |
| {{2}} | Order number | AARNA-000123 |
| {{3}} | Admin's QC note (customer-visible explanation) | The piece showed signs of wear beyond normal try-on. |
| {{4}} | Pre-composed refund line — "A refund of ₹X has been processed…" or "No refund could be issued for this item." | A refund of ₹2,499 has been processed to your original payment method. |

**Trigger:** admin records a QC **fail** via `ReturnQcPanel` → `markReturnQc()` —
covers both a partial refund and a full deduction (previously a full-deduction
fail sent no WhatsApp message at all; a QC **pass** still sends `refund_processed`
as before).

**Submission note:** the first draft of this body (just the 4 variables with
minimal surrounding text) was rejected by Meta's own pre-validation with
"Parameters words ratio exceeds limit" — templates that are almost entirely
variables get flagged since they could be used to send arbitrary content.
Padded with more literal text around the same 4 variables and it submitted
clean.

---

## 9. `exchange_received`  ·  UTILITY · en

**Body**
```
Hi {{1}}, we've received the item you sent back for your exchange on order *{{2}}*. 🤍

Our team is inspecting it now. Once it's cleared, we'll ship your replacement to you.
```
**Footer:** `Aarna by Arpitha Abhishek`

| Var | Meaning | Sample |
|---|---|---|
| {{1}} | Customer first name | Priya |
| {{2}} | Order number | AARNA-000123 |

**Trigger:** admin marks an **exchange** `received` (`updateReturnStatus`). The
exchange counterpart of `return_received` — deliberately says nothing about a
refund, and makes no promise of a separate "shipped" message (Delhivery sends its
own shipping updates).

**Status:** created and submitted in Interakt on Dec 4, 2026 (Utility, English,
no buttons, the body/footer/samples above) and **Approved by Meta the same day**.
(Had it not been approved, a send for it would fail — a failed `message_log` row +
a `[whatsapp] send failed` log line — and the customer would simply get no message,
as with any unapproved template.)

---

## 10. `exchange_shipped`  ·  UTILITY · en

**Body**
```
Hi {{1}}, your replacement for order *{{2}}* is on its way to you. 🤍

Sent via: {{3}}

We hope this one's a perfect fit. If anything's not right, reach out at hello@shopaarna.in.
```
**Footer:** `Aarna by Arpitha Abhishek`

| Var | Meaning | Sample |
|---|---|---|
| {{1}} | Customer first name | Priya |
| {{2}} | Order number | AARNA-000123 |
| {{3}} | How it's travelling (built by `shippedViaText`) | Delhivery · tracking number 55173410000044 |

`{{3}}` is `Delhivery · tracking number <waybill>` for a Delhivery booking, or the
carrier the admin typed (plus their tracking reference, if any) for a manual one —
e.g. `Porter · ORD-9921` or `hand-delivered`. Whitespace is collapsed and the text
capped at 120 characters (`cleanTemplateVariable`), because WhatsApp rejects a
variable containing a newline, a tab or a long run of spaces and the carrier is
admin free text.

**Trigger:** the moment the replacement is booked or recorded —
`createExchangeShipment` (Delhivery) and `markExchangeShippedManually`
(Porter / hand-delivered), both in `lib/actions/admin/returns.ts`. It is sent only
after the shipment is **recorded**: a Delhivery booking whose final database write
was lost (the reconciliation-alert path) does not announce itself.

**Status:** created and submitted in Interakt on Dec 4, 2026 (Utility, English, no
buttons) — **Pending** straight after submission. Until it's Approved a send fails
(a failed `message_log` row + a `[whatsapp] send failed` log line); the admin
action itself still succeeds and the customer simply gets no message.

---

## Status — all 9 Approved (Dec 4, 2026), plus `exchange_shipped` Pending

A tenth template, `exchange_shipped` (§10), was submitted later the same day and
was **Pending** when this was written — check Interakt → Market → Templates →
Active.

`exchange_received` (§9) was created in Interakt and submitted to Meta on
Dec 4, 2026 (Utility, English, sample values Priya / AARNA-000123), was Pending
for a while, and was **Approved** later that day. At that point every one of the
9 templates showed Approved in Interakt → Market → Templates → Active. The live
wording of `return_requested`, `return_approved`, `return_rejected` and
`return_qc_failed` was re-read in Interakt on the same day and matches this doc.

## Status — the first 8 (Jul 18)

- **All 8 templates created and submitted in Interakt.** `order_placed`,
  `delivered`, `return_received`, `refund_processed`, `return_approved`,
  `return_rejected` are **Approved**. `return_requested` and
  `return_qc_failed` are **Pending** Meta review (this account's templates
  have been clearing in under a minute in some cases, up to 24h in others —
  check Interakt → Market → Templates → Active for current status).
- **Code:** ✅ done — `sendTemplate()` (Interakt) + all 8 trigger points are
  wired, opt-in gated, and log to `message_log`. Graceful no-op for any
  template Meta hasn't approved yet, so each one activates on its own the
  moment it clears review — no code changes needed.
