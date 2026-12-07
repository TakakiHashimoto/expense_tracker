/**
 * Plain-text presentation of parsed Plaid responses (F2.5). Pure functions:
 * components decide which recovery control to render from the returned
 * `recovery`; nothing here performs a request.
 *
 * Messages are owned by the client, keyed by validated code. A body's own
 * `message` or `error` text is never displayed, so a gateway page, an
 * exception text or provider diagnostics cannot reach the user.
 */
import {
  hasAction,
  isCount,
  outcomeUncertain,
  persistenceConfirmed,
  type BatchItem,
  type FailureCode,
  type ParsedFailure,
  type PlaidResponse,
  parseFailure,
  parseItemResults,
} from "./response";

const CODE_MESSAGES: Record<FailureCode, string> = {
  UNAUTHENTICATED: "Please sign in to continue.",
  AUTH_UNAVAILABLE: "Authentication is temporarily unavailable. Please try again in a moment.",
  AUTH_UNVERIFIED: "Authentication could not be verified. If your session has expired, sign in again.",
  PROVIDER_TIMEOUT: "The bank data request timed out.",
  SYNC_OUTCOME_UNCONFIRMED: "The sync outcome could not be confirmed. Some changes may already have been saved.",
  // A lease that was not acquired does not prove that another sync is running.
  SYNC_ALREADY_IN_PROGRESS: "The sync could not start. Another sync may already be in progress.",
  SYNC_SUPERSEDED: "This sync attempt is no longer valid.",
  ITEM_LOGIN_REQUIRED: "Your bank connection needs to be updated.",
  SYNC_BATCH_INCOMPLETE: "Some bank connections could not be synchronized.",
  ITEM_REVOKED: "This bank connection has been disconnected.",
  CONNECTION_OUTCOME_UNCONFIRMED: "Bank connection outcome is unconfirmed. Check your dashboard before reconnecting.",
  ALREADY_CONNECTED: "This bank connection is already connected.",
  REQUEST_DEADLINE_EXCEEDED: "The request did not complete in time.",
  INTERNAL_ERROR: "An unexpected error occurred.",
};

export function failureMessage(failure: ParsedFailure | null | undefined, fallback: string) {
  return failure?.code ? CODE_MESSAGES[failure.code] : fallback;
}

/** Sign-in is offered only for a validated UNAUTHENTICATED/sign_in pair. */
export function needsSignIn(failure: ParsedFailure | null | undefined) {
  return hasAction(failure, "UNAUTHENTICATED", "sign_in");
}

export const LOGIN_PATH = "/login";

/** Link Token requests (initial connect, add account, update mode) create no
 * financial state: a fresh request is offered unless sign-in is required or
 * the Item is revoked (no Link session can repair it). */
export function presentLinkTokenFailure(failure: ParsedFailure | null, fallback: string) {
  if (needsSignIn(failure)) return { message: CODE_MESSAGES.UNAUTHENTICATED, recovery: "sign_in" as const };
  if (failure?.code === "ITEM_REVOKED") {
    return { message: `${CODE_MESSAGES.ITEM_REVOKED} It cannot be repaired with an update.`, recovery: "check_status" as const };
  }
  return { message: failureMessage(failure, fallback), recovery: "fresh_token" as const };
}

export type SyncRecovery = "retry" | "sign_in" | "repair" | "check_status" | null;

/** One Item synchronization (sync-transactions). */
export type SyncPresentation = {
  synced: boolean;
  message: string;
  /** Confirmed persistence (including on a non-2xx): refresh displayed data. */
  persisted: boolean;
  uncertain: boolean;
  recovery: SyncRecovery;
};

const UNCONFIRMED_SYNC = "The sync result could not be confirmed. Check your dashboard before trying again.";

export function describeSyncFailure(failure: ParsedFailure): Omit<SyncPresentation, "synced"> {
  if (needsSignIn(failure)) {
    return { message: CODE_MESSAGES.UNAUTHENTICATED, persisted: false, uncertain: false, recovery: "sign_in" };
  }
  const persisted = persistenceConfirmed(failure);
  const uncertain = outcomeUncertain(failure);
  const base = failureMessage(failure, UNCONFIRMED_SYNC);
  let message = base;
  if (failure.accountRefreshStatus === "unconfirmed") {
    message = `${base} The account update could not be confirmed.`;
  } else if (failure.accountRefreshStatus === "succeeded") {
    message = `${base} Accounts were updated, but ${failure.transactionOutcome === "not_applied"
      ? "transactions were not updated by this attempt."
      : "the transaction result is unconfirmed."}`;
  } else if (persisted) {
    message = `${base} Some changes were saved${failure.transactionOutcome === "not_applied"
      ? "; the rest were not applied by this attempt."
      : ", but the full result is unconfirmed."}`;
  } else if (uncertain && failure.code !== null && failure.code !== "SYNC_OUTCOME_UNCONFIRMED") {
    message = `${base} The sync result could not be confirmed.`;
  }
  const recovery: SyncRecovery =
    failure.code === "ITEM_LOGIN_REQUIRED" ? "repair"
      : failure.code === "ITEM_REVOKED" || failure.code === "SYNC_ALREADY_IN_PROGRESS" ? "check_status"
        : uncertain ? "check_status"
          : "retry";
  return { message, persisted, uncertain, recovery };
}

export function presentItemSync(response: PlaidResponse): SyncPresentation {
  if (response.kind === "ok") {
    const { addedCount, modifiedCount } = response.body;
    return {
      synced: true,
      message: isCount(addedCount) && isCount(modifiedCount)
        ? `Synced ${addedCount} new and ${modifiedCount} updated transactions`
        : "Bank synchronized",
      persisted: true, uncertain: false, recovery: null,
    };
  }
  if (response.kind === "error") return { synced: false, ...describeSyncFailure(response.failure) };
  return { synced: false, message: UNCONFIRMED_SYNC, persisted: false, uncertain: true, recovery: "check_status" };
}

/** Refresh Accounts: account-first, so the account and transaction phases are
 * reported separately. accountRefreshStatus is authoritative; the legacy
 * boolean only detects contradictions. */
export type RefreshPresentation =
  | { kind: "success"; message: string }
  | { kind: "issue"; message: string; recovery: "dashboard" | "repair" | "sign_in" | null; refresh: boolean };

const ACCOUNT_UNCONFIRMED = "Account refresh outcome is unconfirmed. Check your dashboard before trying again.";

export function presentRefreshAccounts(response: PlaidResponse): RefreshPresentation {
  if (response.kind === "transport" || response.kind === "unreadable") {
    return { kind: "issue", message: ACCOUNT_UNCONFIRMED, recovery: "dashboard", refresh: false };
  }
  const { body } = response;
  if (response.kind === "ok" && body.accountRefreshStatus === "succeeded" && body.accountRefreshSucceeded !== false &&
      body.transactionSyncStatus === "synced" && isCount(body.addedCount) && isCount(body.removedCount) && isCount(body.modifiedCount)) {
    return { kind: "success", message: `${body.addedCount} added, ${body.removedCount} removed, ${body.modifiedCount} modified` };
  }
  const failure = response.kind === "error" ? response.failure : parseFailure(body);
  const accountsUpdated = failure.accountRefreshStatus === "succeeded";
  const issue = (message: string, recovery: "dashboard" | "repair" | "sign_in" | null, refresh = accountsUpdated) =>
    ({ kind: "issue" as const, message, recovery, refresh });
  const updatedPrefix = accountsUpdated ? "Accounts were updated. " : "";

  if (needsSignIn(failure) && !accountsUpdated) return issue(CODE_MESSAGES.UNAUTHENTICATED, "sign_in");
  if (failure.code === "AUTH_UNAVAILABLE" || failure.code === "AUTH_UNVERIFIED") {
    if (failure.accountRefreshStatus === undefined) return issue(CODE_MESSAGES[failure.code], null);
  }
  if (failure.accountRefreshStatus === "unconfirmed") {
    return issue(`${ACCOUNT_UNCONFIRMED}${failure.transactionOutcome === "not_applied" ? " Transactions were not updated by this attempt." : ""}`, "dashboard");
  }
  if (failure.transactionOutcome === "unknown" || failure.code === "SYNC_OUTCOME_UNCONFIRMED" ||
      (failure.outcome === "unknown" && accountsUpdated)) {
    return issue(`${accountsUpdated ? "Accounts were updated, but the transaction" : "Transaction"} sync outcome is unconfirmed. Check your dashboard.`, "dashboard");
  }
  if (failure.code === "ITEM_LOGIN_REQUIRED") {
    // Refresh so the Accounts page shows its existing repair control.
    return issue(`${updatedPrefix}Your bank connection needs attention. Use Update bank connection on the Accounts page.`, "repair", true);
  }
  if (failure.code === "SYNC_ALREADY_IN_PROGRESS") {
    return issue(`${updatedPrefix}The sync could not start because another sync may already be in progress. Check your dashboard shortly.`, null);
  }
  if (failure.code === "SYNC_SUPERSEDED") {
    return issue(`${updatedPrefix}This sync was superseded. Check your dashboard for the latest state.`, null);
  }
  if (accountsUpdated) {
    return issue(failure.transactionOutcome === "not_applied"
      ? `Accounts were updated. Transactions were not updated by this attempt.${failure.code === "PROVIDER_TIMEOUT" ? " The bank data request timed out." : ""}`
      : "Accounts were updated, but transaction sync did not complete. Check your dashboard.", null);
  }
  if (failure.accountRefreshStatus === "not_completed" && failure.outcome !== "unknown") {
    return issue(failure.outcome === "not_applied"
      ? "Accounts could not be refreshed. No accounts or transactions were updated."
      : "Accounts could not be refreshed. No account refresh or transaction update was confirmed.", null);
  }
  return issue(ACCOUNT_UNCONFIRMED, "dashboard");
}

/** Sync All: one validated row per Item, grouped for a compact summary. */
export type BatchRow = {
  plaidItemId: string;
  label: string;
  state: "synced" | "partial" | "uncertain" | "busy" | "reconnect" | "not_attempted" | "failed" | "sign_in";
  /** A partial Item whose transaction result is also unknown. */
  alsoUncertain: boolean;
  /** Only for state "reconnect": this Item's own validated recovery target. */
  reconnectTarget?: string;
  detail: string;
};

export type BatchSummary = {
  tone: "success" | "warning" | "error";
  headline: string;
  rows: BatchRow[];
  /** Confirmed persistence somewhere: refresh the dashboard (a read). */
  refresh: boolean;
  /** Some outcome is not established: offer a status refresh, keep the warning. */
  uncertain: boolean;
  signIn: boolean;
};

function batchRow(item: BatchItem, label: string): BatchRow {
  const base = { plaidItemId: item.plaidItemId, label, alsoUncertain: false };
  if (item.status === "synced") {
    return { ...base, state: "synced", detail: `${item.addedCount} new, ${item.modifiedCount} updated, ${item.removedCount} removed` };
  }
  if (item.status === "not_attempted") {
    return { ...base, state: "not_attempted", detail: item.budgetExhausted
      ? "Not attempted: the time limit was reached before this bank's turn. Sync again later."
      : "Not attempted." };
  }
  const failure = item.failure;
  if (item.status === "busy") {
    return outcomeUncertain(failure)
      ? { ...base, state: "uncertain", detail: UNCONFIRMED_SYNC }
      : { ...base, state: "busy", detail: CODE_MESSAGES.SYNC_ALREADY_IN_PROGRESS };
  }
  const described = describeSyncFailure(failure);
  if (described.recovery === "sign_in") return { ...base, state: "sign_in", detail: described.message };
  if (described.persisted) return { ...base, state: "partial", alsoUncertain: described.uncertain, detail: described.message,
    ...(hasAction(failure, "ITEM_LOGIN_REQUIRED", "reconnect") ? { reconnectTarget: item.plaidItemId } : {}) };
  if (described.uncertain) return { ...base, state: "uncertain", detail: described.message };
  if (hasAction(failure, "ITEM_LOGIN_REQUIRED", "reconnect")) {
    return { ...base, state: "reconnect", reconnectTarget: item.plaidItemId, detail: CODE_MESSAGES.ITEM_LOGIN_REQUIRED };
  }
  return { ...base, state: "failed", detail: `${described.message} No changes were applied.` };
}

export function presentSyncAll(response: PlaidResponse, institutionNames: Record<string, string> = {}): BatchSummary {
  if (response.kind === "transport" || response.kind === "unreadable") {
    return { tone: "warning", headline: "The sync result could not be confirmed. Refresh the dashboard to check the latest data.",
      rows: [], refresh: false, uncertain: true, signIn: false };
  }
  const parsed = parseItemResults(response.body.itemResults);
  const topFailure = response.kind === "error" ? response.failure : undefined;

  if (!parsed) {
    // No per-Item results (route-root deadline, auth, legacy server): no counts
    // or Items are reconstructed.
    if (topFailure) {
      if (needsSignIn(topFailure)) {
        return { tone: "error", headline: CODE_MESSAGES.UNAUTHENTICATED, rows: [], refresh: false, uncertain: false, signIn: true };
      }
      const described = describeSyncFailure(topFailure);
      const mayHaveApplied = described.uncertain && !described.persisted;
      return { tone: topFailure.outcome === "not_applied" && !described.uncertain ? "error" : "warning",
        // Without per-Item results no reconnect target exists: the Accounts page
        // offers repair from each Item's recorded status.
        headline: `${described.message}${mayHaveApplied ? " Some banks may already have been updated." : ""}${
          described.recovery === "repair" ? " Use Update bank connection on the Accounts page." : ""}`,
        rows: [], refresh: described.persisted, uncertain: described.uncertain, signIn: false };
    }
    const { body } = response;
    if (body.success === true && isCount(body.addedCount) && isCount(body.modifiedCount) &&
        isCount(body.syncedItemCount) && body.syncedItemCount > 0 && (body.busyItemCount === undefined || body.busyItemCount === 0)) {
      return { tone: "success", headline: `Synced ${body.addedCount} new, ${body.modifiedCount} updated`, rows: [],
        refresh: true, uncertain: false, signIn: false };
    }
    return { tone: "warning", headline: "The sync result could not be confirmed. Refresh the dashboard to check the latest data.",
      rows: [], refresh: false, uncertain: true, signIn: false };
  }

  const rows = parsed.items.map((item, index) => batchRow(item, institutionNames[item.plaidItemId] ?? `Bank ${index + 1}`));
  const count = (state: BatchRow["state"]) => rows.filter((row) => row.state === state).length;
  const refresh = rows.some((row) => row.state === "synced" || row.state === "partial");
  const uncertain = parsed.malformed || rows.some((row) => row.state === "uncertain" || row.alsoUncertain);
  const signIn = rows.some((row) => row.state === "sign_in");
  const synced = count("synced");
  const allSynced = !parsed.malformed && rows.length > 0 && synced === rows.length;
  if (allSynced) {
    const added = parsed.items.reduce((sum, item) => sum + (item.status === "synced" ? item.addedCount : 0), 0);
    const modified = parsed.items.reduce((sum, item) => sum + (item.status === "synced" ? item.modifiedCount : 0), 0);
    return { tone: "success", headline: `All banks synchronized: ${added} new, ${modified} updated`, rows, refresh, uncertain, signIn };
  }
  const parts = [
    synced && `${synced} synchronized`,
    count("partial") && `${count("partial")} partly updated`,
    count("uncertain") && `${count("uncertain")} unconfirmed`,
    count("busy") && `${count("busy")} could not start`,
    count("reconnect") && `${count("reconnect")} need reconnecting`,
    count("not_attempted") && `${count("not_attempted")} not attempted`,
    count("failed") && `${count("failed")} failed`,
  ].filter(Boolean);
  const headline = `${refresh ? "Sync finished with issues" : "No bank was synchronized"}${parts.length ? ` (${parts.join(", ")})` : ""}.${
    parsed.malformed ? " Some results could not be read; check the dashboard." : ""}`;
  return { tone: "warning", headline, rows, refresh, uncertain, signIn };
}
