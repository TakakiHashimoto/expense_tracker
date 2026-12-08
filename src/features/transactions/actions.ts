import { grabUser } from "@/lib/getUser";
import { createClient } from "@/lib/supabase/server";
import {
  TransactionDetail,
  TransactionFilters,
  TransactionsPageData,
  CategoryType,
  TransactionItem,
  kindForFilter,
} from "./types";
import type { ReportingCurrency } from "@/lib/money/currency";
import {
  REPORTING_TIME_ZONE,
  isMonthStartDate,
  nextMonthStartDate,
} from "@/lib/reportingCalendar";
import { fetchFinancialReport } from "@/features/reporting/server";
import {
  TRANSACTION_SEMANTIC_COLUMNS,
  parseTransactionSemantics,
} from "./domain/transactionSemantics";

type TransactionDetailReturn = {
  transaction: TransactionDetail;
  categories: CategoryType[];
};

type ArgumentType = {
  filters: TransactionFilters;
  q: string;
  /** YYYY-MM-01 */
  month: string;
  page: string | undefined;
  currency: ReportingCurrency;
};

const PAGE_SIZE = 50;

function parsePageParam(value: string | undefined) {
  const page = Number(value);

  if (!Number.isInteger(page) || page < 1) {
    return 1;
  }

  return page;
}

export async function getTransactionPageData({
  filters,
  q,
  month,
  page,
  currency,
}: ArgumentType): Promise<TransactionsPageData> {
  const supabase = await createClient();
  const user = await grabUser(supabase);

  if (!isMonthStartDate(month)) {
    return { ok: false, error: "Invalid month" };
  }

  const nextMonthStart = nextMonthStartDate(month);

  // Totals come from the shared SQL report (same rules as the Dashboard).
  const report = await fetchFinancialReport(
    supabase,
    { startDate: month, endDate: nextMonthStart },
    currency,
  );

  // The list itself shows every currency; each row in its own currency.
  let query = supabase
    .from("transactions")
    .select(
      `id, name, merchant, amount, posted_date, category_id, ${TRANSACTION_SEMANTIC_COLUMNS}, category: categories(name), account: accounts!transactions_user_id_account_id_fkey(name, plaid_item: plaid_items!accounts_user_id_plaid_item_id_fkey(institution_name))`,
      { count: "exact" },
    )
    .eq("user_id", user.id)
    .eq("is_removed", false)
    .gte("posted_date", month)
    .lt("posted_date", nextMonthStart);

  const parsedPage = parsePageParam(page);

  const from = (parsedPage - 1) * PAGE_SIZE;
  const to = from + PAGE_SIZE - 1;

  if (q) {
    query = query.or(`name.ilike.%${q}%,merchant.ilike.%${q}%`);
  }

  const kind = kindForFilter(filters.type);
  if (kind) {
    query = query.eq("transaction_kind", kind);
  }

  if (filters.type === "uncategorized") {
    query = query.is("category_id", null);
  }

  if (filters.sort === "date_desc") {
    query = query
      .order("posted_date", { ascending: false })
      .order("id", { ascending: false });
  }

  if (filters.sort === "date_asc") {
    query = query
      .order("posted_date", { ascending: true })
      .order("id", { ascending: true });
  }

  if (filters.sort === "amount_asc") {
    query = query
      .order("amount", { ascending: true })
      .order("posted_date", { ascending: true })
      .order("id", { ascending: true });
  }

  if (filters.sort === "amount_desc") {
    query = query
      .order("amount", { ascending: false })
      .order("posted_date", { ascending: false })
      .order("id", { ascending: false });
  }

  const {
    data: transactionData,
    error: transactionError,
    count,
  } = await query.range(from, to);

  if (transactionError) {
    if (transactionError.code === "PGRST103" && parsedPage > 1) {
      return {
        ok: false,
        error: "Page out of range",
        code: "PAGE_OUT_OF_RANGE",
      };
    }

    console.error("Failed to fetch transactions", transactionError);

    return { ok: false, error: "Failed to fetch transactions" };
  }

  const totalCount = count ?? 0;
  const totalPages = Math.ceil(totalCount / PAGE_SIZE);

  const result = transactionData.map(
    (t): TransactionItem => ({
      id: t.id,
      name: t.name ?? "Unknown",
      merchant: t.merchant ?? "Unknown merchant",
      amount: Number(t.amount),
      postedDate: t.posted_date,
      categoryId: t.category_id,
      categoryName: t.category?.name ?? null,
      accountName: t.account?.name ?? null,
      institutionName: t.account?.plaid_item?.institution_name ?? null,
      ...parseTransactionSemantics(t, t.id),
    }),
  );

  return {
    ok: true,
    transactions: result,
    currency,
    timeZone: REPORTING_TIME_ZONE,
    report,
    pagination: {
      page: parsedPage,
      pageSize: PAGE_SIZE,
      totalCount,
      totalPages,
    },
  };
}

export async function getTransactionDetail(
  transactionId: string,
): Promise<TransactionDetailReturn> {
  const supabase = await createClient();
  const user = await grabUser(supabase);

  const { data: transactionData, error: transactionError } = await supabase
    .from("transactions")
    .select(
      `id, amount, merchant, note, name, payment_channel, posted_date, posted_datetime, authorized_date, ${TRANSACTION_SEMANTIC_COLUMNS}, category: categories(id, name, kind), institution_name: plaid_items!transactions_user_id_plaid_item_id_fkey(institution_name), account: accounts!transactions_user_id_account_id_fkey(name, type, mask, currency)`,
    )
    .eq("user_id", user.id)
    .eq("id", transactionId)
    .eq("is_removed", false)
    .single();

  if (!transactionData || transactionError) {
    console.error("Failed to fetch transaction data", transactionError);
    throw new Error("Failed to fetch transaction data");
  }

  const { data: categData, error: categError } = await supabase
    .from("categories")
    .select("id, name, kind")
    .eq("user_id", user.id);

  if (!categData || categError) {
    console.error("Failed to fetch categories", categError);
    throw new Error("Failed to fetch categories");
  }

  const categories: CategoryType[] = categData.map((category) => {
    if (category.kind !== "income" && category.kind !== "expense") {
      throw new Error(
        `Category ${category.id} has invalid kind: ${category.kind}`,
      );
    }

    return { id: category.id, name: category.name, kind: category.kind };
  });

  let transactionCategory: TransactionDetail["category"] = null;

  if (transactionData.category) {
    const kind = transactionData.category.kind;

    if (kind !== "income" && kind !== "expense") {
      throw new Error(
        `Transaction ${transactionData.id} has invalid category kind: ${kind}`,
      );
    }

    transactionCategory = {
      id: transactionData.category.id,
      name: transactionData.category.name,
      kind,
    };
  }

  const transaction: TransactionDetail = {
    id: transactionData.id,
    amount: Number(transactionData.amount),
    merchant: transactionData.merchant,
    note: transactionData.note,
    name: transactionData.name,

    postedDate: transactionData.posted_date,
    postedDatetime: transactionData.posted_datetime,
    authorizedDate: transactionData.authorized_date,

    paymentChannel: transactionData.payment_channel,

    category: transactionCategory,

    institutionName: transactionData.institution_name?.institution_name ?? null,

    account: transactionData.account
      ? {
          name: transactionData.account.name,
          type: transactionData.account.type,
          mask: transactionData.account.mask,
          currency: transactionData.account.currency,
        }
      : null,

    ...parseTransactionSemantics(transactionData, transactionData.id),
  };

  return { transaction, categories };
}
