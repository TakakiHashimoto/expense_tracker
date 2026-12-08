import { formatMoney } from "@/lib/money/format";

/**
 * Account balance display. A NULL balance means the provider did not report
 * it: it is shown as "Unavailable", never as $0.00 (an actual zero balance
 * still shows as 0). Unofficial codes (e.g. "DOGE") do not throw.
 */
export function formatCurrency(
  currency: string | null,
  balance: number | null,
) {
  return formatMoney(balance, currency, { unavailable: "Unavailable" });
}
