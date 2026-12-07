"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";

import { useEffect, useRef, useState } from "react";
import { usePlaidLink } from "react-plaid-link";
import { toast } from "sonner";
import Spinner from "../common/Spinner";
import {
  jsonPost,
  readLinkToken,
  requestPlaid,
} from "@/features/plaid/client/response";
import {
  LOGIN_PATH,
  presentLinkTokenFailure,
  presentRefreshAccounts,
} from "@/features/plaid/client/presentation";

type Props = { plaidItemUuid: string | null };

type AddAccountStatus =
  | "idle"
  | "preparing_link"
  | "adding_account"
  | "syncing";

function AddAccountButton({ plaidItemUuid }: Props) {
  const [linkToken, setLinkToken] = useState<string | null>(null);
  const [frontError, setFrontError] = useState<string | null>(null);
  const [status, setStatus] = useState<AddAccountStatus>("idle");
  const [recovery, setRecovery] = useState<
    "dashboard" | "repair" | "sign_in" | null
  >(null);
  // State disables the UI; the ref also guards clicks before React re-renders.
  const requestStage = useRef<"idle" | "link" | "sync">("idle");

  const router = useRouter();

  async function obtainLinkToken() {
    requestStage.current = "link";
    setStatus("preparing_link");
    // A Link Token creates no financial state: a later click may request a fresh one.
    const result = readLinkToken(
      await requestPlaid("/api/plaid/add-account", jsonPost({ plaidItemUuid })),
    );
    if (result.kind === "token") {
      setLinkToken(result.token);
      setStatus("adding_account");
      return;
    }
    const failure = presentLinkTokenFailure(
      result.failure,
      "Failed to obtain link token",
    );
    setFrontError(failure.message);
    if (failure.recovery === "sign_in") setRecovery("sign_in");
    toast.error("Failed to obtain link token");
    setStatus("idle");
    requestStage.current = "idle";
  }

  const { open, ready, error } = usePlaidLink({
    token: linkToken ?? "",
    onSuccess: async () => {
      if (requestStage.current === "sync") return;
      requestStage.current = "sync";
      try {
        setFrontError(null);
        setStatus("syncing");
        // The body is read before the status: a non-2xx can carry committed accounts.
        const result = presentRefreshAccounts(
          await requestPlaid(
            "/api/plaid/refresh-accounts",
            jsonPost({ plaidItemUuid }),
          ),
        );
        if (result.kind === "success") {
          router.refresh();
          toast.success(result.message);
          return;
        }
        // Reflect committed balances and the existing connection repair control.
        if (result.refresh) router.refresh();
        // No automatic retry and no new account-selection flow: recovery is a choice.
        if (result.recovery) setRecovery(result.recovery);
        setFrontError(result.message);
        toast.info(result.message);
      } finally {
        setStatus("idle");
        setLinkToken(null);
        requestStage.current = "idle";
      }
    },
    onExit: (err) => {
      if (requestStage.current === "sync") return;
      if (err) {
        // Only a fixed line: Link's error object can carry provider diagnostics.
        console.error("Plaid Link exited with an error");
        setFrontError("Something went wrong while opening your account modal");
      }
      setStatus("idle");
      setLinkToken(null);
      requestStage.current = "idle";
    },
  });

  const disabled =
    status !== "idle" || !!frontError || !!error || recovery !== null;

  function handleClick() {
    if (disabled || requestStage.current !== "idle") return;
    if (!plaidItemUuid) {
      toast.error("Select an institution first", {
        className:
          "!bg-tertiary !text-on-tertiary border-tertiary !shadow-lg !text-lg",
      });
      return;
    }

    obtainLinkToken();
  }

  useEffect(() => {
    if (linkToken && ready && status === "adding_account") {
      open();
    }
  }, [open, ready, linkToken, status]);

  return (
    <div>
      {(frontError || error) && (
        <div
          className="rounded-xl bg-tertiary border border-tertiary/30 p-4 text-sm text-on-tertiary absolute top-13"
          role="status"
        >
          <p className="font-semibold">Account refresh</p>
          <p>
            {frontError ??
              "Bank link could not load. Check your dashboard and reload this page before trying again."}
          </p>
          {recovery === "sign_in" ? (
            <Link href={LOGIN_PATH} className="underline">
              Sign in
            </Link>
          ) : recovery || error ? (
            <button
              type="button"
              className="underline"
              onClick={() =>
                router.push(recovery === "repair" ? "/accounts" : "/dashboard")
              }
            >
              {recovery === "repair"
                ? "Review bank connection"
                : "Check dashboard"}
            </button>
          ) : (
            <button
              type="button"
              className="underline"
              onClick={() => setFrontError(null)}
            >
              Dismiss
            </button>
          )}
        </div>
      )}
      <div className="flex gap-2 items-center">
        {status !== "idle" && <Spinner />}
        <button
          className={
            disabled
              ? "btn-secondary my-3 cursor-not-allowed"
              : "btn-primary my-3"
          }
          onClick={handleClick}
          disabled={disabled}
        >
          {status === "preparing_link"
            ? "Preparing Link..."
            : status === "adding_account"
              ? "Adding Account..."
              : status === "syncing"
                ? "Syncing..."
                : "Add Account"}
        </button>
      </div>
    </div>
  );
}

export default AddAccountButton;
