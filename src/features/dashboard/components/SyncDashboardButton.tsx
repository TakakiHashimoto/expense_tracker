"use client";

import Spinner from "@/components/common/Spinner";
import { RefreshCw, Wrench } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { usePlaidLink } from "react-plaid-link";
import { toast } from "sonner";
import { jsonPost, readLinkToken, requestPlaid } from "@/features/plaid/client/response";
import {
  LOGIN_PATH,
  presentLinkTokenFailure,
  presentSyncAll,
  type BatchRow,
  type BatchSummary,
} from "@/features/plaid/client/presentation";

type Props = {
  /** plaid_items.id -> institution name, from the authorized dashboard data. */
  institutionNames?: Record<string, string>;
};

/** One explicit state: never "syncing" and "repairing" at once. */
type SyncState =
  | { kind: "idle" }
  | { kind: "syncing" }
  | { kind: "done"; summary: BatchSummary };

/** Update mode for ONE validated Item; other reconnect rows wait their turn. */
type RepairState =
  | { kind: "none" }
  | { kind: "creating_token"; plaidItemId: string }
  | { kind: "ready"; plaidItemId: string; token: string }
  | { kind: "failed"; plaidItemId: string; message: string };

const ROW_STYLE: Record<BatchRow["state"], string> = {
  synced: "text-primary",
  partial: "text-tertiary",
  uncertain: "text-tertiary",
  busy: "text-on-surface-variant",
  reconnect: "text-tertiary",
  not_attempted: "text-on-surface-variant",
  failed: "text-tertiary",
  sign_in: "text-tertiary",
};

function SyncDashboardButton({ institutionNames = {} }: Props) {
  const [sync, setSync] = useState<SyncState>({ kind: "idle" });
  const [repair, setRepair] = useState<RepairState>({ kind: "none" });
  // State disables the UI; the ref also blocks a second click before re-render.
  const inFlight = useRef(false);
  const router = useRouter();

  async function handleSync() {
    if (inFlight.current) return;
    inFlight.current = true;
    setSync({ kind: "syncing" });
    try {
      const response = await requestPlaid("/api/plaid/sync-all", { method: "POST" });
      // The body is classified before the HTTP status: a 409/500/503/504 can
      // still carry confirmed per-Item persistence.
      const summary = presentSyncAll(response, institutionNames);
      setSync({ kind: "done", summary });
      setRepair({ kind: "none" });
      toast[summary.tone](summary.headline);
      // One read-only refresh after confirmed persistence. Never a new sync.
      if (summary.refresh) router.refresh();
    } finally {
      inFlight.current = false;
    }
  }

  async function prepareRepair(plaidItemId: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setRepair({ kind: "creating_token", plaidItemId });
    try {
      const result = readLinkToken(await requestPlaid("/api/plaid/update-link-token", jsonPost({ plaid_item_uuid: plaidItemId })));
      if (result.kind === "token") {
        setRepair({ kind: "ready", plaidItemId, token: result.token });
        toast.success("Bank update is ready. Open Plaid to continue.");
        return;
      }
      const { message } = presentLinkTokenFailure(result.failure, "Could not prepare the bank update. Please try again.");
      setRepair({ kind: "failed", plaidItemId, message });
      toast.error(message);
    } finally {
      inFlight.current = false;
    }
  }

  const { open, ready } = usePlaidLink({
    token: repair.kind === "ready" ? repair.token : null,
    onSuccess: async () => {
      // Existing callback: a completed update is followed by one user-visible sync.
      setRepair({ kind: "none" });
      toast.info("Bank connection updated. Syncing transactions...");
      await handleSync();
    },
    onExit: () => {
      setRepair({ kind: "none" });
      toast.warning("Bank update was cancelled. Your connection still needs repair.");
    },
  });

  function handleOpenUpdate() {
    if (!ready) {
      toast.info("Plaid Link is still loading. Please try again in a moment.");
      return;
    }
    open();
  }

  const busy = sync.kind === "syncing" || repair.kind === "creating_token";
  const summary = sync.kind === "done" ? sync.summary : null;

  function renderRepair(row: BatchRow) {
    const target = row.reconnectTarget;
    if (!target) return null;
    const mine = repair.kind !== "none" && repair.plaidItemId === target;
    const otherActive = repair.kind !== "none" && repair.kind !== "failed" && !mine;
    return (
      <span className="flex flex-col gap-1">
        <button
          type="button"
          className="inline-flex h-8 w-fit items-center gap-2 rounded-xl border border-primary/25 bg-primary/10 px-3 text-xs font-bold text-primary hover:bg-primary/15 disabled:pointer-events-none disabled:opacity-60"
          onClick={() => (mine && repair.kind === "ready" ? handleOpenUpdate() : prepareRepair(target))}
          disabled={busy || otherActive}
        >
          <Wrench className="h-3.5 w-3.5" />
          {mine && repair.kind === "creating_token" ? "Preparing update"
            : mine && repair.kind === "ready" ? `Open Plaid update for ${row.label}`
              : `Update ${row.label}`}
        </button>
        {mine && repair.kind === "failed" && <span className="text-xs">{repair.message}</span>}
      </span>
    );
  }

  return (
    <div className="flex flex-col relative shadow-lg rounded-2xl">
      <button className="btn-primary" onClick={handleSync} disabled={busy}>
        <RefreshCw className={`h-4 w-4 ${sync.kind === "syncing" ? "animate-spin" : ""}`} />
        {sync.kind === "syncing" ? (
          <div>
            <Spinner />
            Syncing...
          </div>
        ) : (
          "Sync bank"
        )}
      </button>
      {summary && (
        <div className="mt-2 flex flex-col gap-2 rounded-xl border border-tertiary/30 bg-surface-container-high p-3 text-xs text-on-surface" role="status">
          <p className="font-semibold">{summary.headline}</p>
          {summary.rows.length > 0 && (
            <ul className="flex flex-col gap-2">
              {summary.rows.map((row) => (
                <li key={row.plaidItemId} className="flex flex-col gap-1">
                  <span className={ROW_STYLE[row.state]}>
                    <span className="font-semibold">{row.label}:</span> {row.detail}
                  </span>
                  {renderRepair(row)}
                </li>
              ))}
            </ul>
          )}
          {summary.uncertain && (
            <p>
              Some results could not be confirmed. A refresh shows the latest saved data but may not settle every result.{" "}
              <button type="button" className="underline" onClick={() => router.refresh()}>
                Refresh dashboard
              </button>
            </p>
          )}
          {summary.signIn && (
            <Link href={LOGIN_PATH} className="underline">
              Sign in
            </Link>
          )}
          {!busy && (
            <button type="button" className="w-fit underline" onClick={() => { setSync({ kind: "idle" }); setRepair({ kind: "none" }); }}>
              Dismiss
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export default SyncDashboardButton;
