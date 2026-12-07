/**
 * Client-safe parsing of BankOS Plaid HTTP responses (F2.5).
 *
 * Every response crosses a runtime trust boundary (our route, the auth proxy,
 * a platform gateway, or a lost connection), so each field is checked here at
 * runtime; nothing is accepted through a TypeScript assertion alone.
 *
 * Browser module: it must never import server-only code. The contract lists
 * below mirror src/features/plaid/server/failure.ts, and a type-level test
 * (response.test.ts) fails the typecheck if the two drift apart.
 */

export const FAILURE_CODES = [
  "UNAUTHENTICATED",
  "AUTH_UNAVAILABLE",
  "AUTH_UNVERIFIED",
  "PROVIDER_TIMEOUT",
  "SYNC_OUTCOME_UNCONFIRMED",
  "SYNC_ALREADY_IN_PROGRESS",
  "SYNC_SUPERSEDED",
  "ITEM_LOGIN_REQUIRED",
  "SYNC_BATCH_INCOMPLETE",
  "ITEM_REVOKED",
  "CONNECTION_OUTCOME_UNCONFIRMED",
  "ALREADY_CONNECTED",
  "REQUEST_DEADLINE_EXCEEDED",
  "INTERNAL_ERROR",
] as const;
export const FAILURE_ACTIONS = ["retry", "check_status", "reconnect", "sign_in", "none"] as const;
export const FAILURE_OUTCOMES = ["not_applied", "unknown", "partial"] as const;
export const ACCOUNT_REFRESH_STATUSES = ["not_requested", "not_completed", "succeeded", "unconfirmed"] as const;
const TRANSACTION_OUTCOMES = ["not_applied", "unknown"] as const;

export type FailureCode = (typeof FAILURE_CODES)[number];
export type FailureAction = (typeof FAILURE_ACTIONS)[number];
export type FailureOutcome = (typeof FAILURE_OUTCOMES)[number];
export type AccountRefreshStatus = (typeof ACCOUNT_REFRESH_STATUSES)[number];
export type TransactionOutcome = (typeof TRANSACTION_OUTCOMES)[number];

/** Actions the backend pairs with each code. Any other action is dropped, so a
 * contradictory payload can never unlock a recovery the contract does not give. */
const ALLOWED_ACTIONS: Record<FailureCode, readonly FailureAction[]> = {
  UNAUTHENTICATED: ["sign_in"],
  AUTH_UNAVAILABLE: ["retry"],
  AUTH_UNVERIFIED: ["none"],
  PROVIDER_TIMEOUT: ["retry"],
  SYNC_OUTCOME_UNCONFIRMED: ["retry", "check_status"],
  SYNC_ALREADY_IN_PROGRESS: ["check_status"],
  SYNC_SUPERSEDED: ["check_status"],
  ITEM_LOGIN_REQUIRED: ["reconnect"],
  SYNC_BATCH_INCOMPLETE: ["check_status"],
  ITEM_REVOKED: ["check_status"],
  CONNECTION_OUTCOME_UNCONFIRMED: ["check_status"],
  ALREADY_CONNECTED: ["check_status"],
  REQUEST_DEADLINE_EXCEEDED: ["retry", "check_status"],
  INTERNAL_ERROR: ["none"],
};

/** Codes that by definition mean "not established": never not_applied. */
const UNCERTAIN_CODES = new Set<FailureCode>(["SYNC_OUTCOME_UNCONFIRMED", "CONNECTION_OUTCOME_UNCONFIRMED"]);

/** Pre-contract `error` strings that consumers already relied on. They give a
 * code only: no action and no outcome is inferred from a legacy body. */
const LEGACY_ERROR_CODES = new Map<string, FailureCode>([
  ["ITEM_LOGIN_REQUIRED", "ITEM_LOGIN_REQUIRED"],
  ["SYNC_BUSY", "SYNC_ALREADY_IN_PROGRESS"],
  ["SYNC_ALREADY_IN_PROGRESS", "SYNC_ALREADY_IN_PROGRESS"],
  ["SYNC_SUPERSEDED", "SYNC_SUPERSEDED"],
  ["TRANSACTION_SYNC_OUTCOME_UNCONFIRMED", "SYNC_OUTCOME_UNCONFIRMED"],
  ["ITEM_REVOKED", "ITEM_REVOKED"],
]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oneOf<T extends string>(list: readonly T[], value: unknown): T | undefined {
  return typeof value === "string" && (list as readonly string[]).includes(value) ? (value as T) : undefined;
}

export function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * A validated failure. `code` is null when absent or unrecognized (a future
 * code is never guessed). `outcome` undefined means "not established": it is
 * never read as not_applied.
 */
export type ParsedFailure = {
  code: FailureCode | null;
  source: "structured" | "legacy" | "unrecognized" | "none";
  action?: FailureAction;
  outcome?: FailureOutcome;
  accountRefreshStatus?: AccountRefreshStatus;
  transactionOutcome?: TransactionOutcome;
  contradictory: boolean;
};

export function parseFailure(input: unknown): ParsedFailure {
  const body = isRecord(input) ? input : {};
  let code: FailureCode | null = null;
  let source: ParsedFailure["source"] = "none";
  if (body.code !== undefined) {
    code = oneOf(FAILURE_CODES, body.code) ?? null;
    source = code ? "structured" : "unrecognized";
  } else if (typeof body.error === "string" && LEGACY_ERROR_CODES.has(body.error)) {
    code = LEGACY_ERROR_CODES.get(body.error)!;
    source = "legacy";
  }

  let contradictory = false;
  // Action and outcome are interpreted only alongside a recognized structured code.
  let action = source === "structured" ? oneOf(FAILURE_ACTIONS, body.action) : undefined;
  if (code && action && !ALLOWED_ACTIONS[code].includes(action)) {
    contradictory = true;
    action = undefined;
  }
  let outcome = source === "structured" ? oneOf(FAILURE_OUTCOMES, body.outcome) : undefined;

  // Progress fields are facts independent of the code (legacy refresh bodies carry them).
  let accountRefreshStatus = oneOf(ACCOUNT_REFRESH_STATUSES, body.accountRefreshStatus);
  let transactionOutcome = oneOf(TRANSACTION_OUTCOMES, body.transactionOutcome);

  const legacySucceeded = body.accountRefreshSucceeded;
  if (typeof legacySucceeded === "boolean" && accountRefreshStatus !== undefined &&
      legacySucceeded !== (accountRefreshStatus === "succeeded")) {
    contradictory = true;
    accountRefreshStatus = "unconfirmed";
  }
  if (body.transactionSyncStatus === "unconfirmed") {
    if (transactionOutcome === "not_applied") contradictory = true;
    transactionOutcome = "unknown";
  }

  // A not_applied claim that another field contradicts is dropped (never kept).
  if (outcome === "not_applied" && (
    (code !== null && UNCERTAIN_CODES.has(code)) ||
    accountRefreshStatus === "succeeded" ||
    accountRefreshStatus === "unconfirmed" ||
    transactionOutcome === "unknown"
  )) {
    contradictory = true;
    outcome = undefined;
  }
  // Confirmed account persistence beside a not_applied claim: neither is trusted.
  if (contradictory && accountRefreshStatus === "succeeded" && body.outcome === "not_applied") {
    accountRefreshStatus = "unconfirmed";
  }

  return { code, source, action, outcome, accountRefreshStatus, transactionOutcome, contradictory };
}

/** A structured code with its validated action (legacy codes carry no action). */
export function hasAction(failure: ParsedFailure | null | undefined, code: FailureCode, action: FailureAction) {
  return failure?.source === "structured" && failure.code === code && failure.action === action;
}

/** Confirmed financial persistence (accounts committed or a partial outcome). */
export function persistenceConfirmed(failure: ParsedFailure) {
  return failure.outcome === "partial" || failure.accountRefreshStatus === "succeeded";
}

/** The result is not established: an unknown or omitted outcome, an
 * unconfirmed commit, or a partial outcome without a transaction outcome. */
export function outcomeUncertain(failure: ParsedFailure) {
  return failure.outcome === undefined ||
    failure.outcome === "unknown" ||
    failure.accountRefreshStatus === "unconfirmed" ||
    failure.transactionOutcome === "unknown" ||
    (failure.outcome === "partial" && failure.transactionOutcome === undefined);
}

/** Transport versus business failure, before any HTTP-status interpretation. */
export type PlaidResponse =
  | { kind: "transport" }
  | { kind: "unreadable"; status: number }
  | { kind: "ok"; status: number; body: Record<string, unknown> }
  | { kind: "error"; status: number; body: Record<string, unknown>; failure: ParsedFailure };

/** Never throws. The body is read before any decision on the HTTP status, so a
 * non-2xx response keeps its confirmed progress. No raw body is logged. */
export async function requestPlaid(url: string, init?: RequestInit): Promise<PlaidResponse> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    return { kind: "transport" };
  }
  let body: unknown;
  try {
    body = JSON.parse(await res.text());
  } catch {
    return { kind: "unreadable", status: res.status };
  }
  if (!isRecord(body)) return { kind: "unreadable", status: res.status };
  if (res.status >= 200 && res.status < 300) return { kind: "ok", status: res.status, body };
  return { kind: "error", status: res.status, body, failure: parseFailure(body) };
}

export function jsonPost(body: Record<string, unknown>): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

/** Link Token (link-token, add-account, update-link-token). failure is null
 * when nothing could be classified (transport, unreadable, missing token). */
export type LinkTokenResult = { kind: "token"; token: string } | { kind: "failed"; failure: ParsedFailure | null };

export function readLinkToken(response: PlaidResponse): LinkTokenResult {
  if (response.kind === "ok") {
    const token = response.body.link_token;
    return typeof token === "string" && token !== "" ? { kind: "token", token } : { kind: "failed", failure: null };
  }
  return { kind: "failed", failure: response.kind === "error" ? response.failure : null };
}

/**
 * Exchange: the only consumer whose wrong answer could cause a duplicate
 * connection. Anything not positively established is "unconfirmed".
 * not_applied requires one of the exact pre-exchange contracts below
 * (code, action, outcome and HTTP status all matching), or the pre-existing
 * 4xx (other than 409) request rejection, which the route emits only before
 * the exchange (authentication, request body).
 */
const EXCHANGE_NOT_APPLIED: Partial<Record<FailureCode, { action: FailureAction; status: number }>> = {
  UNAUTHENTICATED: { action: "sign_in", status: 401 },
  AUTH_UNAVAILABLE: { action: "retry", status: 503 },
  AUTH_UNVERIFIED: { action: "none", status: 500 },
  INTERNAL_ERROR: { action: "none", status: 500 },
};

export type ExchangeResult =
  | { kind: "created"; plaidItemUuid: string }
  | { kind: "already_connected" }
  | { kind: "not_applied"; failure: ParsedFailure | null }
  | { kind: "unconfirmed" };

export function classifyExchange(response: PlaidResponse): ExchangeResult {
  if (response.kind === "transport" || response.kind === "unreadable") return { kind: "unconfirmed" };
  const { body, status } = response;
  if (response.kind === "ok") {
    return body.code === undefined && isUuid(body.plaid_item_uuid)
      ? { kind: "created", plaidItemUuid: body.plaid_item_uuid }
      : { kind: "unconfirmed" };
  }
  const failure = response.failure;
  if (status === 409) {
    return failure.source === "structured" && failure.code === "ALREADY_CONNECTED"
      ? { kind: "already_connected" }
      : { kind: "unconfirmed" };
  }
  // Fields no pre-exchange response carries make the payload unsupported.
  const unsupported = failure.contradictory || body.plaid_item_uuid !== undefined ||
    failure.accountRefreshStatus !== undefined || failure.transactionOutcome !== undefined;
  if (failure.source === "structured") {
    const expected = failure.code ? EXCHANGE_NOT_APPLIED[failure.code] : undefined;
    if (expected && !unsupported && failure.action === expected.action &&
        failure.outcome === "not_applied" && status === expected.status) {
      return { kind: "not_applied", failure };
    }
    return { kind: "unconfirmed" };
  }
  if (status >= 400 && status < 500 && failure.source !== "unrecognized" && !unsupported) {
    return { kind: "not_applied", failure: null };
  }
  return { kind: "unconfirmed" };
}

/** Sync All per-Item result, validated (mirrors sync-all/route.ts). */
export type BatchItem =
  | { plaidItemId: string; status: "synced"; addedCount: number; modifiedCount: number; removedCount: number }
  | { plaidItemId: string; status: "busy" | "failed"; failure: ParsedFailure }
  | { plaidItemId: string; status: "not_attempted"; budgetExhausted: boolean };

/** undefined when absent or not an array (fall back to the top level);
 * malformed when any entry had to be dropped or was internally invalid. */
export function parseItemResults(value: unknown): { items: BatchItem[]; malformed: boolean } | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: BatchItem[] = [];
  const seen = new Set<string>();
  let malformed = value.length === 0;
  for (const entry of value) {
    if (!isRecord(entry) || !isUuid(entry.plaidItemId) || seen.has(entry.plaidItemId.toLowerCase())) {
      malformed = true;
      continue;
    }
    const plaidItemId = entry.plaidItemId;
    seen.add(plaidItemId.toLowerCase());
    if (entry.status === "synced" && isCount(entry.addedCount) && isCount(entry.modifiedCount) && isCount(entry.removedCount)) {
      items.push({ plaidItemId, status: "synced", addedCount: entry.addedCount, modifiedCount: entry.modifiedCount, removedCount: entry.removedCount });
    } else if ((entry.status === "busy" || entry.status === "failed") && isRecord(entry.failure)) {
      items.push({ plaidItemId, status: entry.status, failure: parseFailure(entry.failure) });
    } else if (entry.status === "not_attempted") {
      items.push({ plaidItemId, status: "not_attempted", budgetExhausted: entry.reason === "deadline_budget" });
    } else {
      // Unknown status or a malformed synced/failed entry: its result is not
      // established, so it is kept as an unknown failure, never dropped.
      malformed = true;
      items.push({ plaidItemId, status: "failed", failure: parseFailure({}) });
    }
  }
  return { items, malformed };
}
