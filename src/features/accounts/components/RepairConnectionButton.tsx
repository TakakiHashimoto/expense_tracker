// This button is for updating user's plaid item
// 1. first click prepares update-link-token for plaid modal
// 2. second click opens plaid modal
// 3. once user update is successfull, sync new changes to my db

"use client";
import { Wrench } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { usePlaidLink } from "react-plaid-link";
import { toast } from "sonner";
import { isUuid, jsonPost, readLinkToken, requestPlaid } from "@/features/plaid/client/response";
import { LOGIN_PATH, presentItemSync, presentLinkTokenFailure } from "@/features/plaid/client/presentation";

type Props = { repairPlaidItemId: string };

/** "revoked": no update-mode session can repair the Item, so no new token is offered. */
type RepairState =
  | { kind: "idle" }
  | { kind: "creating_token" }
  | { kind: "ready"; token: string }
  | { kind: "syncing" }
  | { kind: "error"; message: string; recovery: "sign_in" | "fresh_token" | "check_status" };

function RepairConnectionButton({ repairPlaidItemId }: Props) {
  const [state, setState] = useState<RepairState>({ kind: "idle" });
  const inFlight = useRef(false);

  const router = useRouter();

  async function createUpdateToken() {
    // Only this component's own validated Item is ever a repair target.
    if (!isUuid(repairPlaidItemId)) {
      setState({ kind: "error", message: "This bank connection cannot be identified. Reload the page.", recovery: "check_status" });
      return;
    }
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      setState({ kind: "creating_token" });
      const result = readLinkToken(await requestPlaid("/api/plaid/update-link-token", jsonPost({ plaid_item_uuid: repairPlaidItemId })));
      if (result.kind === "token") {
        setState({ kind: "ready", token: result.token });
        return;
      }
      const failure = presentLinkTokenFailure(result.failure, "Failed to prepare bank update");
      setState({ kind: "error", ...failure });
      toast.error(failure.message);
    } finally {
      inFlight.current = false;
    }
  }

  async function syncRepairedItem() {
    setState({ kind: "syncing" });
    const result = presentItemSync(await requestPlaid("/api/plaid/sync-transactions", jsonPost({ plaid_item_uuid: repairPlaidItemId })));
    // Refresh whenever persistence is confirmed, and after a login requirement
    // so the page reflects the Item's recorded status.
    if (result.synced || result.persisted || result.recovery === "repair") router.refresh();
    if (result.synced) {
      toast.success("Bank connection updated");
      setState({ kind: "idle" });
      return;
    }
    const message = `Connection updated, but synchronization did not complete. ${result.message}`;
    toast.error(message);
    setState({ kind: "error", message, recovery: result.recovery === "sign_in" ? "sign_in" : result.uncertain ? "check_status" : "fresh_token" });
  }

  const { open, ready } = usePlaidLink({
    token: state.kind === "ready" ? state.token : null,
    onSuccess: async () => {
      toast.info("Connection updated. Synchronizing...");
      await syncRepairedItem();
    },
    onExit: () => {
      setState({ kind: "idle" });
    },
  });

  function handleRepairClick() {
    if (state.kind === "ready") {
      if (!ready) {
        toast.info("Plaid Link is still loading");
        return;
      }
      open();
      return;
    }
    if (state.kind === "error" && state.recovery !== "fresh_token") return;
    void createUpdateToken();
  }

  const blocked = state.kind === "creating_token" || state.kind === "syncing" ||
    (state.kind === "error" && state.recovery !== "fresh_token");

  return (
    <div className="flex min-w-64 flex-col items-start gap-2">
      <button
        type="button"
        onClick={handleRepairClick}
        disabled={blocked}
        className="btn-primary"
      >
        <Wrench className="h-4 w-4" />

        {state.kind === "creating_token"
          ? "Preparing update"
          : state.kind === "ready"
            ? "Open bank update"
            : state.kind === "syncing"
              ? "Synchronizing"
              : "Update bank connection"}
      </button>
      {state.kind === "error" && (
        <div className="text-sm text-tertiary" role="status">
          <p>{state.message}</p>
          {state.recovery === "sign_in" && (
            <Link href={LOGIN_PATH} className="underline">
              Sign in
            </Link>
          )}
          {state.recovery === "check_status" && (
            <button type="button" className="underline" onClick={() => { setState({ kind: "idle" }); router.refresh(); }}>
              Refresh connection status
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export default RepairConnectionButton;
