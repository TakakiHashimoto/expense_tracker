"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { ComponentProps } from "react";
import { isReportingCurrency } from "@/lib/money/currency";

type Props = Omit<ComponentProps<typeof Link>, "href"> & { href: string };

/** Carry the selected report currency across internal page paths. */
export default function ReportingCurrencyLink({ href, ...props }: Props) {
  const currency = useSearchParams()?.get("currency");
  return <Link {...props} href={isReportingCurrency(currency) ? { pathname: href, query: { currency } } : href} />;
}
