"use client";

import { Landmark } from "lucide-react";
import Link from "next/link";
import Spinner from "../common/Spinner";
import { usePlaidLink } from "react-plaid-link";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  classifyExchange,
  jsonPost,
  readLinkToken,
  requestPlaid,
} from "@/features/plaid/client/response";
import {
  LOGIN_PATH,
  failureMessage,
  needsSignIn,
  presentItemSync,
  presentLinkTokenFailure,
} from "@/features/plaid/client/presentation";

const UNCONFIRMED =
  "Bank connection outcome is unconfirmed. Check your dashboard before reconnecting.";

/**
 * Three operations, kept apart: Link Token generation, public-token Exchange,
 * and the first transaction sync. Only Link Token generation is ever repeated
 * by this component, and only on a click; the public token is never resent.
 */
type ConnectState =
  | { kind: "loading_link_token" }
  | {
      kind: "link_token_failed";
      message: string;
      recovery: "sign_in" | "fresh_token" | "check_status";
    }
  | { kind: "ready" }
  | { kind: "opening_plaid" }
  | { kind: "link_exit_error" }
  | { kind: "exchanging" }
  // Established by a validated pre-exchange response: nothing was exchanged.
  | {
      kind: "connect_not_applied";
      message: string;
      recovery: "sign_in" | "fresh_token";
    }
  // Anything else: an external Item may exist. Reconnecting stays blocked.
  | { kind: "connect_unconfirmed" }
  | { kind: "syncing"; plaidItemUuid: string }
  // The connection is confirmed; only its first sync is incomplete.
  | {
      kind: "sync_incomplete";
      plaidItemUuid: string;
      message: string;
      recovery: "retry" | "sign_in" | "repair" | "check_status";
    }
  | { kind: "success" };

function ConnectButtonComponent({ title }: { title: string }) {
  const [linkToken, setLinkToken] = useState<string | null>(null);
  const [state, setState] = useState<ConnectState>({
    kind: "loading_link_token",
  });
  // Blocks re-entry (double clicks, StrictMode effects) before React re-renders.
  const inFlight = useRef(false);

  const router = useRouter();

  async function requestLinkToken() {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      setState({ kind: "loading_link_token" });
      setLinkToken(null);
      const result = readLinkToken(
        await requestPlaid("/api/plaid/link-token", { method: "POST" }),
      );
      if (result.kind === "token") {
        setLinkToken(result.token);
        setState({ kind: "ready" });
        return;
      }
      setState({
        kind: "link_token_failed",
        ...presentLinkTokenFailure(
          result.failure,
          "Could not start bank connection. Please try again.",
        ),
      });
    } finally {
      inFlight.current = false;
    }
  }

  // One request on mount. Later requests only follow an explicit click.
  useEffect(() => {
    void requestLinkToken();
  }, []);

  async function syncConnectedItem(plaidItemUuid: string) {
    setState({ kind: "syncing", plaidItemUuid });
    const result = presentItemSync(
      await requestPlaid(
        "/api/plaid/sync-transactions",
        jsonPost({ plaid_item_uuid: plaidItemUuid }),
      ),
    );
    if (result.synced) {
      setState({ kind: "success" });
      router.push("/dashboard");
      router.refresh();
      return;
    }
    // Persisted progress is shown now; the connection itself stays successful.
    if (result.persisted) router.refresh();
    setState({
      kind: "sync_incomplete",
      plaidItemUuid,
      message: `Your bank was connected successfully, but the first transaction sync did not complete. ${result.message}`,
      recovery:
        result.recovery === "sign_in" || result.recovery === "repair"
          ? result.recovery
          : result.recovery === "check_status"
            ? "check_status"
            : "retry",
    });
  }

  const { open, ready } = usePlaidLink({
    token: linkToken ?? "",

    onExit: (err) => {
      if (err) {
        setState({ kind: "link_exit_error" });
        return;
      }
      setState({ kind: "ready" });
    },

    onSuccess: async (public_token, metadata) => {
      if (inFlight.current) return;
      inFlight.current = true;
      try {
        setState({ kind: "exchanging" });
        const exchange = classifyExchange(
          await requestPlaid(
            "/api/plaid/exchange",
            jsonPost({ public_token, metadata }),
          ),
        );
        if (exchange.kind === "already_connected") {
          setState({ kind: "success" });
          router.push("/dashboard");
          return;
        }
        if (exchange.kind === "unconfirmed") {
          setState({ kind: "connect_unconfirmed" });
          return;
        }
        if (exchange.kind === "not_applied") {
          // This public token is spent either way: recovery is a new Link session.
          setLinkToken(null);
          setState(
            needsSignIn(exchange.failure)
              ? {
                  kind: "connect_not_applied",
                  message: failureMessage(exchange.failure, ""),
                  recovery: "sign_in",
                }
              : {
                  kind: "connect_not_applied",
                  recovery: "fresh_token",
                  message: `${failureMessage(exchange.failure, "Failed to connect your bank.")} No bank connection was created.`,
                },
          );
          return;
        }
        await syncConnectedItem(exchange.plaidItemUuid);
      } finally {
        inFlight.current = false;
      }
    },
  });

  function handleClick() {
    if (!ready || (state.kind !== "ready" && state.kind !== "link_exit_error"))
      return;
    setState({ kind: "opening_plaid" });
    open();
  }

  async function retrySync() {
    if (state.kind !== "sync_incomplete" || inFlight.current) return;
    inFlight.current = true;
    try {
      // A fresh sync: the backend takes a new lease and its authoritative cursor.
      await syncConnectedItem(state.plaidItemUuid);
    } finally {
      inFlight.current = false;
    }
  }

  const isBusy =
    state.kind === "loading_link_token" ||
    state.kind === "opening_plaid" ||
    state.kind === "exchanging" ||
    state.kind === "syncing";

  const frontError =
    state.kind === "link_token_failed" ||
    state.kind === "connect_not_applied" ||
    state.kind === "sync_incomplete"
      ? state.message
      : state.kind === "connect_unconfirmed"
        ? UNCONFIRMED
        : state.kind === "link_exit_error"
          ? "Bank connection was closed before completion."
          : null;

  const recovery =
    state.kind === "link_token_failed" ||
    state.kind === "connect_not_applied" ||
    state.kind === "sync_incomplete"
      ? state.recovery
      : state.kind === "connect_unconfirmed"
        ? "check_status"
        : null;

  return (
    <div className="flex flex-col gap-6 relative shadow-lg rounded-2xl">
      <button
        className="btn-primary shadow-lg"
        onClick={handleClick}
        disabled={
          !ready ||
          !linkToken ||
          (state.kind !== "ready" && state.kind !== "link_exit_error")
        }
      >
        {isBusy && <Spinner />}
        {state.kind === "loading_link_token" && "Preparing connection..."}
        {state.kind === "opening_plaid" && "Opening Plaid..."}
        {state.kind === "exchanging" && "Connecting bank..."}
        {state.kind === "syncing" && "Syncing transactions..."}

        {!isBusy && `${title}`}

        {!isBusy && <Landmark />}
      </button>
      {frontError && (
        <div
          className="rounded-xl bg-tertiary border border-tertiary/30 p-4 text-sm text-on-tertiary absolute top-13 "
          role="status"
        >
          <p className="font-semibold">
            {state.kind === "connect_unconfirmed"
              ? "Check connection status"
              : state.kind === "sync_incomplete"
                ? "Bank connected"
                : "Something went wrong"}
          </p>
          <p>{frontError}</p>
          {recovery === "check_status" && (
            <button
              type="button"
              className="underline"
              onClick={() => router.push("/dashboard")}
            >
              Check dashboard
            </button>
          )}
          {recovery === "sign_in" && (
            <Link href={LOGIN_PATH} className="underline">
              Sign in
            </Link>
          )}
          {recovery === "fresh_token" && (
            <button
              type="button"
              className="underline"
              onClick={() => void requestLinkToken()}
            >
              {state.kind === "connect_not_applied"
                ? "Start a new connection"
                : "Try again"}
            </button>
          )}
          {recovery === "repair" && (
            <button
              type="button"
              className="underline"
              onClick={() => router.push("/accounts")}
            >
              Review bank connection
            </button>
          )}
        </div>
      )}

      {/* A fresh sync is safe whenever no sign-in or bank repair is required. */}
      {state.kind === "sync_incomplete" &&
        (recovery === "retry" || recovery === "check_status") && (
          <button
            type="button"
            onClick={retrySync}
            className="w-fit rounded-xl border border-primary/40 px-6 py-3 text-sm font-bold text-primary hover:bg-primary/10 transition-colors"
          >
            Retry transaction sync
          </button>
        )}
    </div>
  );
}

export default ConnectButtonComponent;
