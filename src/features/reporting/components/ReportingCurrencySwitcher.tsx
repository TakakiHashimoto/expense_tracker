"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import {
  REPORTING_CURRENCIES,
  type ReportingCurrency,
} from "@/lib/money/currency";

const active = "bg-surface-container-highest text-primary shadow-lg";
const inactive = "text-on-surface-variant hover:text-on-surface";

type Props = { currency: ReportingCurrency };

/**
 * Explicit reporting scope. Totals are never converted between currencies:
 * choosing USD shows only USD transactions and USD budgets.
 */
function ReportingCurrencySwitcher({ currency }: Props) {
  const pathname = usePathname();
  const searchParams = useSearchParams();

  function hrefFor(target: ReportingCurrency) {
    const params = new URLSearchParams(searchParams);
    params.delete("page");
    params.set("currency", target);
    return `${pathname}?${params.toString()}`;
  }

  return (
    <div
      className="flex items-center gap-2"
      aria-label="Reporting currency"
      role="group"
    >
      <span className="text-xs font-semibold uppercase tracking-widest text-on-surface-variant">
        Totals in
      </span>
      <div className="flex gap-1 rounded-xl bg-surface-container-low p-1">
        {REPORTING_CURRENCIES.map((code) => (
          <Link
            key={code}
            href={hrefFor(code)}
            aria-current={code === currency ? "true" : undefined}
            className={`rounded-lg px-3 py-1 text-sm font-semibold transition-all ${code === currency ? active : inactive}`}
          >
            {code}
          </Link>
        ))}
      </div>
    </div>
  );
}

export default ReportingCurrencySwitcher;
