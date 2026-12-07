// This button syncs transactions

"use client";
import { RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { jsonPost, requestPlaid } from "@/features/plaid/client/response";
import { presentItemSync } from "@/features/plaid/client/presentation";

type Props = { plaidItemId: string };

function SyncInstitutionButton({ plaidItemId }: Props) {
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  // Blocks a second click before React re-renders the disabled button.
  const inFlight = useRef(false);
  const router = useRouter();

  async function syncTransactions() {
    if (inFlight.current) return;
    inFlight.current = true;
    setIsSyncing(true);
    try {
      const result = presentItemSync(
        await requestPlaid("/api/plaid/sync-transactions", jsonPost({ plaid_item_uuid: plaidItemId })),
      );
      // Confirmed persistence (also on a non-2xx), or a recorded login
      // requirement that the page shows as its repair control.
      if (result.synced || result.persisted || result.recovery === "repair") router.refresh();
      if (result.synced) toast.success(result.message);
      else if (result.recovery === "repair") toast.warning(result.message);
      else if (result.uncertain || result.persisted) toast.info(result.message);
      else toast.error(result.message);
    } finally {
      inFlight.current = false;
      setIsSyncing(false);
    }
  }
  return (
    <button
      type="button"
      onClick={syncTransactions}
      disabled={isSyncing}
      className="btn-primary max-w-16"
    >
      <RefreshCw className={`h-4 w-4 ${isSyncing ? "animate-spin" : ""}`} />
      {isSyncing ? "Synchronizing" : "Retry synchronization"}
    </button>
  );
}

export default SyncInstitutionButton;
