"use client";

import { Mail, Phone } from "lucide-react";
import { useEffect, useRef } from "react";

/**
 * The "Mobile | Email" chooser shared by the Sign in page and the Create account
 * page, so the two look and behave the same. Same underline-tab look as the
 * account pages' tabs; arrow keys move between the tabs, Enter / Space picks one.
 *
 * `idPrefix` ("login" / "signup") keeps the element ids of two such choosers
 * apart and ties each tab to its panel (see `authPanelProps`).
 */
export type AuthMethod = "mobile" | "email";

const TABS: { id: AuthMethod; label: string; Icon: typeof Phone }[] = [
  { id: "mobile", label: "Mobile", Icon: Phone },
  { id: "email", label: "Email", Icon: Mail },
];

export function AuthMethodTabs({
  idPrefix,
  label,
  method,
  onSelect,
}: {
  idPrefix: string;
  /** Accessible name of the tab strip, e.g. "How would you like to sign in?". */
  label: string;
  method: AuthMethod;
  onSelect: (m: AuthMethod) => void;
}) {
  function moveFocus(e: React.KeyboardEvent<HTMLDivElement>) {
    // From whichever tab has focus now (it may not be the selected one yet).
    const focused = TABS.findIndex(
      (t) => `${idPrefix}-tab-${t.id}` === document.activeElement?.id,
    );
    const i = focused < 0 ? TABS.findIndex((t) => t.id === method) : focused;
    const next =
      e.key === "ArrowRight"
        ? (i + 1) % TABS.length
        : e.key === "ArrowLeft"
          ? (i - 1 + TABS.length) % TABS.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? TABS.length - 1
              : -1;
    if (next < 0) return;
    e.preventDefault();
    document.getElementById(`${idPrefix}-tab-${TABS[next].id}`)?.focus();
  }

  return (
    <div
      role="tablist"
      aria-label={label}
      onKeyDown={moveFocus}
      className="grid grid-cols-2 border-b border-cocoa/12"
    >
      {TABS.map(({ id, label: text, Icon }) => {
        const active = method === id;
        return (
          <button
            key={id}
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${id}`}
            aria-selected={active}
            aria-controls={`${idPrefix}-panel-${id}`}
            tabIndex={active ? 0 : -1}
            onClick={() => onSelect(id)}
            className={`relative -mb-px flex items-center justify-center gap-2 px-4 py-3 text-[11px] font-medium uppercase tracking-[0.18em] transition duration-300 ${
              active ? "text-maroon" : "text-charcoal/50 hover:text-charcoal/80"
            }`}
          >
            <Icon className="h-4 w-4" aria-hidden="true" />
            {text}
            {active ? (
              <span
                aria-hidden="true"
                className="absolute inset-x-3 -bottom-px h-0.5 rounded-full bg-maroon"
              />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The attributes of one tab's panel. Both panels stay mounted (the inactive one
 * is `hidden`) so what someone typed in one survives a look at the other.
 */
export function authPanelProps(idPrefix: string, id: AuthMethod, active: AuthMethod) {
  return {
    role: "tabpanel" as const,
    id: `${idPrefix}-panel-${id}`,
    "aria-labelledby": `${idPrefix}-tab-${id}`,
    hidden: active !== id,
  };
}

/**
 * Puts the cursor in the first field of a tab's panel after the person CLICKS
 * that tab (not on first paint, and not when they only arrow between tabs).
 * Call the returned function just before changing the method.
 */
export function useFocusPanelOnSelect(idPrefix: string, method: AuthMethod) {
  const requested = useRef(false);
  useEffect(() => {
    if (!requested.current) return;
    requested.current = false;
    document
      .getElementById(`${idPrefix}-panel-${method}`)
      ?.querySelector<HTMLElement>("input")
      ?.focus();
  }, [idPrefix, method]);
  return () => {
    requested.current = true;
  };
}
