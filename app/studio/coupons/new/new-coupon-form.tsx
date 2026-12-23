"use client";

import { useRouter } from "next/navigation";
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
import { createCoupon } from "@/lib/actions/admin/coupons";
import { actionErrorMessage } from "@/lib/action-error";
import { parseCouponValue } from "@/lib/coupons/value";
import { istDay, istDayEnd, istDayStart } from "@/lib/ist";
import { RUPEE_INPUT_ERROR, parseRupeesToPaise } from "@/lib/money";

type CouponType = "flat" | "percent";

export function NewCouponForm() {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [type, setType] = useState<CouponType>("percent");
  const [value, setValue] = useState("");
  const [minOrderRupees, setMinOrderRupees] = useState("");
  const [usageLimit, setUsageLimit] = useState("");
  const [perCustomerLimit, setPerCustomerLimit] = useState("1");
  const [startsAt, setStartsAt] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [isActive, setIsActive] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  // The Indian day, wherever the admin's laptop is. The server checks this again.
  const today = istDay(new Date());
  const codeValid = /^[A-Z0-9_-]{3,32}$/.test(code);
  const discount = parseCouponValue(type, value);
  const minOrderPaise = minOrderRupees.trim() ? parseRupeesToPaise(minOrderRupees) : 0;
  // A coupon may start and end on the same day. This only helps while typing;
  // createCoupon is the real check.
  const rangeValid = !startsAt || !expiresAt || expiresAt >= startsAt;
  const canSubmit =
    codeValid && discount.value !== null && minOrderPaise !== null && rangeValid && !pending;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit || discount.value === null || minOrderPaise === null) return;
    const discountValue = discount.value;
    setError(null);
    startTransition(async () => {
      try {
        await createCoupon({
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
        router.push("/studio/coupons");
        router.refresh();
      } catch (err) {
        setError(
          actionErrorMessage(err, "Couldn't create coupon."),
        );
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
            placeholder="WELCOME10"
            autoFocus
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
            placeholder={type === "percent" ? "10" : "200"}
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
            placeholder="1500"
            className="max-w-[140px]"
          />
        </Field>
        <Field
          label="Starts on"
          hint="Optional — works from the start of this day."
        >
          <TextInput
            type="date"
            min={today}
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
          hint="Cap across all customers. Blank = unlimited."
        >
          <TextInput
            inputMode="numeric"
            value={usageLimit}
            onChange={(e) =>
              setUsageLimit(e.target.value.replace(/\D/g, ""))
            }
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
            placeholder="1"
            className="max-w-[140px]"
          />
        </Field>
        <CheckboxRow
          label="Active — customers can use this code right away"
          checked={isActive}
          onChange={setIsActive}
        />
      </FormSection>

      <SubmitBar
        cancelHref="/studio/coupons"
        pending={pending}
        label="Create coupon"
        error={error}
        disabled={!canSubmit}
      />
    </FormShell>
  );
}
