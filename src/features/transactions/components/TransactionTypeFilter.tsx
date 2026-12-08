"use client";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import type { TransactionTypeFilter } from "../types";

const activeFilterClass = "bg-surface-container-highest text-primary shadow-lg";
const inactiveFilterClass = "text-on-surface-variant hover:text-on-surface";

type Props = { filterType: TransactionTypeFilter };

// Kind filters use the reporting kind; "Unclassified" also lists rows whose
// classification conflicts with the amount direction.
const FILTERS: { type: TransactionTypeFilter; label: string }[] = [
  { type: "all", label: "All" },
  { type: "income", label: "Income" },
  { type: "expense", label: "Expenses" },
  { type: "refund", label: "Refunds" },
  { type: "transfer", label: "Transfers" },
  { type: "unclassified", label: "Unclassified" },
  { type: "uncategorized", label: "Uncategorized" },
];

function buildHref({
  pathname,
  searchParams,
  type,
}: {
  pathname: string;
  searchParams: URLSearchParams;
  type: TransactionTypeFilter;
}) {
  const params = new URLSearchParams(searchParams);
  params.delete("page");

  if (type === "all") {
    params.delete("type");
  } else {
    params.set("type", type);
  }

  const queryString = params.toString();

  return queryString ? `${pathname}?${queryString}` : pathname;
}

function TransactionTypeFilter({ filterType }: Props) {
  const searchParams = useSearchParams();
  const pathname = usePathname();

  return (
    <div className="grid w-full grid-cols-2 gap-2 bg-surface-container-low p-1.5 rounded-xl sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:justify-around">
      {FILTERS.map(({ type, label }) => (
        <Link
          key={type}
          href={buildHref({ pathname, searchParams, type })}
          className={`px-2 lg:px-4 py-2 rounded-lg text-sm font-semibold ${filterType === type ? activeFilterClass : inactiveFilterClass} transition-all`}
        >
          {label}
        </Link>
      ))}
    </div>
  );
}

export default TransactionTypeFilter;
