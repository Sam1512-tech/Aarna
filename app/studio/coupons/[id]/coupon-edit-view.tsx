"use client";

import { useState, useTransition } from "react";
import {
  CheckboxRow,
  Field,
  FormSection,
  FormShell,
  Select,
  SubmitBar,
  TextInput,
} from "@/components/admin/admin-form";
import { updateCoupon, type Coupon } from "@/lib/actions/admin/coupons";
import { actionErrorMessage } from "@/lib/action-error";
import { parseCouponValue } from "@/lib/coupons/value";
import { istDay, istDayEnd, istDayStart } from "@/lib/ist";
import { RUPEE_INPUT_ERROR, paiseToRupeesInput, parseRupeesToPaise } from "@/lib/money";

type CouponType = "flat" | "percent";

function toDateInputValue(d: Date | string | null): string {
  return d ? istDay(new Date(d)) : "";
}

export function CouponEditView({ coupon }: { coupon: Coupon }) {
  const [code, setCode] = useState(coupon.code);
  const [type, setType] = useState<CouponType>(coupon.type);
  const [value, setValue] = useState(
    coupon.type === "percent" ? String(coupon.value) : paiseToRupeesInput(coupon.value),
  );
  const [minOrderRupees, setMinOrderRupees] = useState(
    coupon.minOrderAmount > 0 ? paiseToRupeesInput(coupon.minOrderAmount) : "",
  );
  const [usageLimit, setUsageLimit] = useState(
    coupon.usageLimit ? String(coupon.usageLimit) : "",
  );
  const [perCustomerLimit, setPerCustomerLimit] = useState(
    String(coupon.perCustomerLimit),
  );
  const [startsAt, setStartsAt] = useState(toDateInputValue(coupon.startsAt));
  const [expiresAt, setExpiresAt] = useState(toDateInputValue(coupon.expiresAt));
  const [isActive, setIsActive] = useState(coupon.isActive);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  // The Indian day, wherever the admin's laptop is. The server checks this again.
  const today = istDay(new Date());
  // The picker's own min stays "today" (no picking a NEW past date), but an
  // already-past start date the coupon already has shouldn't be blocked
  // from just being displayed/kept — only the min-selectable date going
  // forward is constrained, never the initial value itself.
  const startsAtMin =
    coupon.startsAt && toDateInputValue(coupon.startsAt) < today
      ? toDateInputValue(coupon.startsAt)
      : today;
  const codeValid = /^[A-Z0-9_-]{3,32}$/.test(code);
  const discount = parseCouponValue(type, value);
  const minOrderPaise = minOrderRupees.trim() ? parseRupeesToPaise(minOrderRupees) : 0;
  // A coupon may start and end on the same day. This only helps while typing;
  // updateCoupon is the real check.
  const rangeValid = !startsAt || !expiresAt || expiresAt >= startsAt;
  const canSubmit =
    codeValid && discount.value !== null && minOrderPaise !== null && rangeValid && !pending;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit || discount.value === null || minOrderPaise === null) return;
    const discountValue = discount.value;
    setError(null);
    setSaved(null);
    startTransition(async () => {
      try {
        await updateCoupon(coupon.id, {
          code: code.toUpperCase(),
          type,
          value: discountValue,
          minOrderAmount: minOrderPaise,
          usageLimit:
            usageLimit.length > 0 ? Number.parseInt(usageLimit, 10) : null,
          perCustomerLimit:
            perCustomerLimit.length > 0
              ? Number.parseInt(perCustomerLimit, 10)
              : 1,
          startsAt: startsAt ? istDayStart(startsAt) : null,
          expiresAt: expiresAt ? istDayEnd(expiresAt) : null,
          isActive,
        });
        setSaved("Saved.");
      } catch (err) {
        setError(actionErrorMessage(err, "Couldn't save coupon."));
      }
    });
  }

  return (
    <FormShell onSubmit={handleSubmit}>
      <FormSection
        title="Code"
        description="3-32 characters, letters/digits/dash/underscore. Auto-uppercased."
      >
        <Field label="Coupon code" required wide>
          <TextInput
            value={code}
            onChange={(e) =>
              setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, ""))
            }
          />
        </Field>
      </FormSection>

      <FormSection title="Discount">
        <Field label="Type" required>
          <Select
            value={type}
            onChange={(e) => setType(e.target.value as CouponType)}
          >
            <option value="percent">Percentage off</option>
            <option value="flat">Flat rupee amount off</option>
          </Select>
        </Field>
        <Field
          label={type === "percent" ? "value (%)" : "value (₹)"}
          required
          hint={type === "percent" ? "Whole number, 1-100" : "e.g. 200 for ₹200 off"}
          error={discount.error}
        >
          <TextInput
            inputMode="decimal"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            className="max-w-[140px]"
          />
        </Field>
        <Field
          label="Minimum order (₹)"
          hint="Order subtotal required to redeem. Leave blank for none."
          error={minOrderPaise === null ? RUPEE_INPUT_ERROR : undefined}
        >
          <TextInput
            inputMode="decimal"
            value={minOrderRupees}
            onChange={(e) => setMinOrderRupees(e.target.value)}
            className="max-w-[140px]"
          />
        </Field>
        <Field
          label="Starts on"
          hint="Optional — works from the start of this day."
        >
          <TextInput
            type="date"
            min={startsAtMin}
            value={startsAt}
            onChange={(e) => setStartsAt(e.target.value)}
          />
        </Field>
        <Field
          label="Expires on"
          hint="Optional — works until the end of this day."
          error={!rangeValid ? "Must be on or after the start date" : undefined}
        >
          <TextInput
            type="date"
            min={startsAt || today}
            value={expiresAt}
            onChange={(e) => setExpiresAt(e.target.value)}
          />
        </Field>
      </FormSection>

      <FormSection title="Usage limits">
        <Field
          label="Total uses"
          hint={`Cap across all customers. Already used ${coupon.usedCount} time(s). Blank = unlimited.`}
        >
          <TextInput
            inputMode="numeric"
            value={usageLimit}
            onChange={(e) => setUsageLimit(e.target.value.replace(/\D/g, ""))}
            placeholder="unlimited"
            className="max-w-[140px]"
          />
        </Field>
        <Field
          label="Per customer"
          hint="How many times one customer can use it."
        >
          <TextInput
            inputMode="numeric"
            value={perCustomerLimit}
            onChange={(e) =>
              setPerCustomerLimit(e.target.value.replace(/\D/g, ""))
            }
            className="max-w-[140px]"
          />
        </Field>
        <CheckboxRow
          label="Active — customers can use this code right away"
          checked={isActive}
          onChange={setIsActive}
        />
      </FormSection>

      {saved ? <p className="text-xs text-cocoa">{saved}</p> : null}
      <SubmitBar
        cancelHref="/studio/coupons"
        pending={pending}
        label="Save changes"
        error={error}
        disabled={!canSubmit}
      />
    </FormShell>
  );
}
