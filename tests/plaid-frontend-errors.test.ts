// F2.5: frontend consumers of the structured HTTP Error Contract.
// Same harness as plaid-frontend.test.ts: React hooks are captured so the real
// component handlers run in the node environment without adding a DOM library.
import { Children, createElement, isValidElement, useEffect, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import DashboardHeader from "@/features/dashboard/components/DashboarHeader";
import ConnectButton from "@/components/connectBank/ConnectButtonComponent";
import AddAccountButton from "@/components/addAccounts/AddAccountButton";
import RepairConnectionButton from "@/features/accounts/components/RepairConnectionButton";
import SyncInstitutionButton from "@/features/accounts/components/SyncInstitutionButton";

const ui = vi.hoisted(() => ({
  state: [] as unknown[], index: 0,
  onSuccess: undefined as undefined | ((token: string, metadata: object) => Promise<void>),
  onExit: undefined as undefined | ((error: null) => void),
  linkToken: "" as string | null,
  open: vi.fn(), push: vi.fn(), refresh: vi.fn(),
  success: vi.fn(), info: vi.fn(), error: vi.fn(), warning: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useEffect: vi.fn(),
  useRef: <T,>(initial: T) => {
    const index = ui.index++;
    if (!(index in ui.state)) ui.state[index] = { current: initial };
    return ui.state[index];
  },
  useState: <T,>(initial: T) => {
    const index = ui.index++;
    if (!(index in ui.state)) ui.state[index] = initial;
    return [ui.state[index], (value: T) => { ui.state[index] = value; }];
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: ui.push, refresh: ui.refresh }) }));
vi.mock("next/link", () => ({ default: ({ href, children, className }: { href: string; children: ReactNode; className?: string }) =>
  createElement("a", { href, className }, children) }));
vi.mock("react-plaid-link", () => ({ usePlaidLink: (options: { token: string | null; onSuccess: typeof ui.onSuccess; onExit: typeof ui.onExit }) => {
  ui.onSuccess = options.onSuccess;
  ui.onExit = options.onExit;
  ui.linkToken = options.token;
  return { open: ui.open, ready: true, error: null };
} }));
vi.mock("sonner", () => ({ toast: { success: ui.success, info: ui.info, error: ui.error, warning: ui.warning } }));

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";
const NAMES = { [A]: "Alpha Bank", [B]: "Beta Credit Union" };

const request = vi.fn();
type Props = { children?: ReactNode; onClick?: () => unknown; disabled?: boolean; href?: string };

let current: () => ReactElement;
function mount(component: () => ReactElement) {
  current = component;
  ui.state = [];
  return html();
}
function tree() {
  ui.index = 0;
  return current();
}
function html() {
  ui.index = 0;
  return renderToStaticMarkup(current());
}
function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<Props>(node)) return textOf(node.props.children);
  return "";
}
function controls(node: ReactNode = tree(), found: Props[] = []): Props[] {
  if (Array.isArray(node)) { for (const child of node) controls(child, found); return found; }
  if (!isValidElement<Props>(node)) return found;
  if (node.type === "button" || node.type === "a" || typeof node.props.href === "string") found.push(node.props);
  for (const child of Children.toArray(node.props.children)) controls(child, found);
  return found;
}
function control(label: string) {
  const matches = controls().filter((props) => textOf(props.children).includes(label));
  expect(matches, `exactly one control "${label}"`).toHaveLength(1);
  return matches[0];
}
const labels = () => controls().map((props) => textOf(props.children));
async function click(label: string) {
  await control(label).onClick!();
  await flush();
  html(); // re-render so captured hook inputs (e.g. the Link token) are current
}
const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
function response(status: number, body: object) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
function sentBody(call: number) {
  const init = request.mock.calls[call][1] as RequestInit | undefined;
  return init?.body === undefined ? undefined : JSON.parse(String(init.body));
}
const urls = () => request.mock.calls.map((call) => call[0]);

beforeEach(() => {
  ui.state = [];
  ui.index = 0;
  ui.linkToken = "";
  request.mockReset();
  vi.stubGlobal("fetch", request);
});

// ---------------------------------------------------------------- Sync All
const synced = (id: string, added = 0, modified = 0) => ({ plaidItemId: id, status: "synced", addedCount: added, modifiedCount: modified, removedCount: 0 });
const busy = (id: string) => ({ plaidItemId: id, status: "busy", failure: { code: "SYNC_ALREADY_IN_PROGRESS", action: "check_status", outcome: "not_applied", message: "This bank connection is already being synced." } });
const failed = (id: string, failure: object) => ({ plaidItemId: id, status: "failed", failure: { message: "server text", ...failure } });
const LOGIN = { code: "ITEM_LOGIN_REQUIRED", action: "reconnect", outcome: "not_applied", accountRefreshStatus: "not_completed", transactionOutcome: "not_applied" };

async function syncAll(status: number, body: object | Response | Error) {
  mount(() => DashboardHeader({ institutionNames: NAMES }));
  if (body instanceof Error) request.mockRejectedValueOnce(body);
  else request.mockResolvedValueOnce(body instanceof Response ? body : response(status, body));
  await click("Sync bank");
  expect(urls()).toEqual(["/api/plaid/sync-all"]);
  return html();
}

describe("Dashboard header synchronization", () => {
  it("reports all Items synced and refreshes once", async () => {
    const page = await syncAll(200, { success: true, syncedItemCount: 2, busyItemCount: 0, itemResults: [synced(A, 2, 1), synced(B, 1, 0)] });
    expect(page).not.toContain("Synchronization result");
    expect(page).not.toContain("All banks synchronized");
    expect(ui.success).toHaveBeenCalledWith("All banks synchronized: 3 new, 1 updated");
    expect(ui.success).toHaveBeenCalledOnce();
    expect(ui.refresh).toHaveBeenCalledOnce();
  });

  it("treats a zero-change sync as success", async () => {
    const page = await syncAll(200, { success: true, itemResults: [synced(A)] });
    expect(page).not.toContain("Synchronization result");
    expect(ui.success).toHaveBeenCalledWith("All banks synchronized: 0 new, 0 updated");
    expect(ui.refresh).toHaveBeenCalledOnce();
  });

  it("never calls an all-busy HTTP 200 batch a success, nor claims a worker is running", async () => {
    const page = await syncAll(200, { success: true, syncedItemCount: 0, busyItemCount: 2, addedCount: 0, modifiedCount: 0, itemResults: [busy(A), busy(B)] });
    expect(page).not.toContain("All banks synchronized");
    expect(page).toContain("No bank was synchronized (2 could not start)");
    expect(page).toContain("Another sync may already be in progress");
    expect(page).not.toContain("already being synced");
    expect(ui.success).not.toHaveBeenCalled();
    expect(ui.refresh).not.toHaveBeenCalled();
  });

  it("shows success plus busy below the header and refreshes only once on HTTP 200", async () => {
    const page = await syncAll(200, { success: true, syncedItemCount: 1, busyItemCount: 1, itemResults: [synced(A), busy(B)] });
    expect(page).toMatch(/<\/header><div role="status" aria-label="Synchronization result"/);
    expect(page).toContain("1 synchronized, 1 could not start");
    expect(page).toContain("Alpha Bank:");
    expect(page).toContain("Beta Credit Union:");
    expect(page).not.toContain(A);
    expect(ui.success).not.toHaveBeenCalled();
    expect(ui.refresh).toHaveBeenCalledOnce();
    await click("Dismiss");
    expect(html()).not.toContain("Synchronization result");
    expect(request).toHaveBeenCalledOnce();
  });

  it("keeps a synced Item beside a provider timeout and refreshes on HTTP 504", async () => {
    const page = await syncAll(504, { success: false, code: "PROVIDER_TIMEOUT", action: "retry", outcome: "partial", itemResults: [
      synced(A, 3), failed(B, { code: "PROVIDER_TIMEOUT", action: "retry", outcome: "not_applied", accountRefreshStatus: "not_completed", transactionOutcome: "not_applied" }),
    ] });
    expect(page).toContain("Sync finished with issues (1 synchronized, 1 failed)");
    expect(page).toContain("Beta Credit Union:</span> The bank data request timed out. No changes were applied.");
    expect(page).not.toContain("Refresh dashboard");
    expect(ui.refresh).toHaveBeenCalledOnce();
  });

  it("keeps a synced Item beside an unknown commit: refresh plus a lasting warning", async () => {
    const page = await syncAll(503, { code: "SYNC_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "partial", itemResults: [
      synced(A, 1), failed(B, { code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "unknown", transactionOutcome: "unknown" }),
    ] });
    expect(page).toContain("1 synchronized, 1 unconfirmed");
    expect(page).toContain("The sync outcome could not be confirmed");
    expect(page).toContain("Refresh dashboard");
    expect(ui.refresh).toHaveBeenCalledOnce();
    expect(labels()).not.toContain("Dismiss");
    await click("Refresh dashboard");
    expect(ui.refresh).toHaveBeenCalledTimes(2);
    expect(html()).toContain("Some results could not be confirmed"); // warning survives the refresh
    expect(request).toHaveBeenCalledOnce(); // a status refresh is a read, never another sync
  });

  it("refreshes after confirmed account persistence on HTTP 500 and shows partial and unknown together", async () => {
    const page = await syncAll(500, { code: "SYNC_BATCH_INCOMPLETE", action: "check_status", outcome: "partial", error: "Failed to sync transactions", itemResults: [
      failed(A, { code: "INTERNAL_ERROR", action: "none", outcome: "partial", accountRefreshStatus: "succeeded" }),
      failed(B, { code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "unknown" }),
    ] });
    expect(page).toContain("Sync finished with issues (2 partly updated)");
    expect(page).toContain("Accounts were updated, but the transaction result is unconfirmed.");
    expect(page).toContain("Refresh dashboard");
    expect(ui.refresh).toHaveBeenCalledOnce();
  });

  it("offers one reconnect, for the login-required Item only, in a mixed batch", async () => {
    const page = await syncAll(500, { code: "SYNC_BATCH_INCOMPLETE", action: "check_status", error: "Failed to sync transactions", itemResults: [
      failed(A, LOGIN), failed(B, { code: "INTERNAL_ERROR", action: "none", outcome: "not_applied" }),
    ] });
    expect(page).toContain("1 need reconnecting, 1 failed");
    expect(labels().filter((label) => label.startsWith("Update "))).toEqual(["Update Alpha Bank"]);
    request.mockResolvedValueOnce(response(200, { link_token: "link-update-a" }));
    await click("Update Alpha Bank");
    expect(urls()[1]).toBe("/api/plaid/update-link-token");
    expect(sentBody(1)).toEqual({ plaid_item_uuid: A });
    expect(ui.open).not.toHaveBeenCalled(); // never opened automatically
    await click("Open Plaid update for Alpha Bank");
    expect(ui.open).toHaveBeenCalledOnce();
  });

  it("gives every login-required Item its own recovery target, ignoring the top-level plaidItemId", async () => {
    const page = await syncAll(409, { code: "ITEM_LOGIN_REQUIRED", action: "reconnect", outcome: "not_applied", error: "ITEM_LOGIN_REQUIRED", plaidItemId: A,
      itemResults: [failed(A, LOGIN), failed(B, LOGIN), failed(C, LOGIN)] });
    expect(page).toContain("3 need reconnecting");
    expect(labels().filter((label) => label.startsWith("Update "))).toEqual(["Update Alpha Bank", "Update Beta Credit Union", "Update Bank 3"]);
    request.mockResolvedValueOnce(response(200, { link_token: "link-update-b" }));
    await click("Update Beta Credit Union");
    expect(sentBody(1)).toEqual({ plaid_item_uuid: B });
    tree(); // Capture the sync controls’ Link callbacks after rendering Add Bank.
    expect(ui.linkToken).toBe("link-update-b");
    expect(labels()).not.toContain("Dismiss");
    // Other rows wait while B's update session is ready.
    expect(control("Update Alpha Bank").disabled).toBe(true);
    ui.onExit!(null);
    expect(control("Update Bank 3").disabled).toBe(false);
    request.mockResolvedValueOnce(response(200, { link_token: "link-update-c" }));
    await click("Update Bank 3");
    expect(sentBody(2)).toEqual({ plaid_item_uuid: C });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("does not offer reconnect for a contradictory action or an invalid Item id", async () => {
    const page = await syncAll(409, { code: "ITEM_LOGIN_REQUIRED", action: "reconnect", plaidItemId: A, itemResults: [
      failed(A, { ...LOGIN, action: "retry" }), failed("not-a-uuid", LOGIN),
    ] });
    expect(labels().some((label) => label.startsWith("Update "))).toBe(false);
    expect(page).toContain("Some results could not be read");
    expect(page).toContain("Refresh dashboard");
  });

  it("keeps the selected repair visible through a same-render dismiss and a repeated click", async () => {
    await syncAll(409, { itemResults: [failed(A, LOGIN)] });
    let finish!: (value: Response) => void;
    request.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    const prepare = control("Update Alpha Bank").onClick!;
    const dismiss = control("Dismiss").onClick!;
    const pending = prepare();
    void prepare();
    dismiss();
    expect(labels()).not.toContain("Dismiss");
    expect(control("Preparing update").disabled).toBe(true);
    finish(response(200, { link_token: "fixture-update" }));
    await pending;
    expect(control("Open Plaid update for Alpha Bank").disabled).toBe(false);
    expect(labels()).not.toContain("Dismiss");
    expect(urls()).toEqual(["/api/plaid/sync-all", "/api/plaid/update-link-token"]);
  });

  it("distinguishes Items not attempted because of the time budget", async () => {
    const notAttempted = (id: string) => ({ plaidItemId: id, status: "not_attempted", reason: "deadline_budget" });
    const page = await syncAll(500, { code: "SYNC_BATCH_INCOMPLETE", action: "check_status", outcome: "not_applied", itemResults: [notAttempted(A), notAttempted(B)] });
    expect(page).toContain("No bank was synchronized (2 not attempted)");
    expect(page).toContain("the time limit was reached before this bank&#x27;s turn");
    expect(page).not.toContain("failed");
    expect(ui.refresh).not.toHaveBeenCalled();
  });

  it("shows a route-root deadline as uncertain without inventing Items or counts", async () => {
    const page = await syncAll(504, { code: "REQUEST_DEADLINE_EXCEEDED", action: "check_status", outcome: "unknown", message: "The request did not complete in time.", error: "Bank connection request failed" });
    expect(page).toContain("The request did not complete in time. The sync result could not be confirmed. Some banks may already have been updated.");
    expect(page).not.toContain("<li");
    expect(page).not.toMatch(/\d+ new/);
    expect(page).toContain("Refresh dashboard");
    expect(ui.refresh).not.toHaveBeenCalled();
  });

  it("never reconnects from a top-level login requirement without per-Item results", async () => {
    const page = await syncAll(409, { code: "ITEM_LOGIN_REQUIRED", action: "reconnect", outcome: "not_applied", error: "ITEM_LOGIN_REQUIRED", plaidItemId: A });
    expect(page).toContain("Use Update bank connection on the Accounts page.");
    expect(labels().some((label) => label.startsWith("Update "))).toBe(false);
    expect(ui.refresh).not.toHaveBeenCalled();
  });

  it.each([
    ["network failure", 0, new TypeError("Failed to fetch")],
    ["gateway HTML", 502, new Response("<html><body>Bad gateway SECRET-DIAGNOSTIC</body></html>", { status: 502 })],
    ["empty body", 504, new Response("", { status: 504 })],
  ])("keeps %s conservative and re-enables the button", async (_, status, body) => {
    const page = await syncAll(status, body);
    expect(page).toContain("The sync result could not be confirmed");
    expect(page).not.toContain("SECRET-DIAGNOSTIC");
    expect(page).not.toContain("failed");
    expect(control("Sync bank").disabled).toBe(false);
    expect(ui.refresh).not.toHaveBeenCalled();
  });

  it("offers explicit sign-in for UNAUTHENTICATED without logout or replay", async () => {
    const page = await syncAll(401, { code: "UNAUTHENTICATED", action: "sign_in", outcome: "not_applied", error: "User is not authenticated" });
    expect(page).toContain("Please sign in to continue.");
    expect(control("Sign in").href).toBe("/login");
    expect(ui.push).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
  });

  it("dispatches one sync for repeated clicks and supports the legacy success shape", async () => {
    mount(() => DashboardHeader({}));
    let resolve!: (value: Response) => void;
    request.mockImplementationOnce(() => new Promise<Response>((r) => { resolve = r; }));
    const handler = control("Sync bank").onClick!;
    const first = handler();
    void handler(); // same render (stale closure): only the ref can block it
    expect(html()).toContain("Syncing...");
    expect(control("Syncing...").disabled).toBe(true);
    resolve(response(200, { success: true, addedCount: 4, modifiedCount: 1, syncedItemCount: 1, busyItemCount: 0 }));
    await first;
    expect(request).toHaveBeenCalledOnce();
    expect(html()).not.toContain("Synchronization result");
    expect(ui.success).toHaveBeenCalledWith("Synced 4 new, 1 updated");
    expect(ui.refresh).toHaveBeenCalledOnce();
  });

  it("runs the existing post-repair sync once after Plaid update succeeds", async () => {
    await syncAll(409, { code: "ITEM_LOGIN_REQUIRED", action: "reconnect", outcome: "not_applied", itemResults: [failed(A, LOGIN)] });
    request.mockResolvedValueOnce(response(200, { link_token: "link-update-a" }));
    await click("Update Alpha Bank");
    request.mockResolvedValueOnce(response(200, { success: true, itemResults: [synced(A)] }));
    ui.index = 0; current(); // the Link callbacks of the latest render
    await ui.onSuccess!("unused", {});
    expect(urls()).toEqual(["/api/plaid/sync-all", "/api/plaid/update-link-token", "/api/plaid/sync-all"]);
    expect(html()).not.toContain("Synchronization result");
    expect(ui.success).toHaveBeenCalledWith("All banks synchronized: 0 new, 0 updated");
  });
});

// ---------------------------------------------------------------- Connect
const ITEM = "00000000-0000-4000-8000-0000000000aa";
async function startConnect(linkTokenResponse: Response | Error = response(200, { link_token: "link-initial" })) {
  vi.mocked(useEffect).mockClear();
  mount(() => ConnectButton({ title: "Connect bank" }));
  const effect = vi.mocked(useEffect).mock.calls[0][0];
  if (linkTokenResponse instanceof Error) request.mockRejectedValueOnce(linkTokenResponse);
  else request.mockResolvedValueOnce(linkTokenResponse);
  effect();
  await flush();
  return html();
}
async function exchange(body: Response | Error, sync?: Response) {
  await startConnect();
  if (body instanceof Error) request.mockRejectedValueOnce(body); else request.mockResolvedValueOnce(body);
  if (sync) request.mockResolvedValueOnce(sync);
  ui.index = 0; current();
  await ui.onSuccess!("public-sandbox-SECRET", { institution: { name: "Alpha Bank" } });
  return html();
}
const exchangeCalls = () => urls().filter((url) => url === "/api/plaid/exchange").length;

describe("ConnectButtonComponent", () => {
  it("requests one Link Token on mount and enables the connect button", async () => {
    const page = await startConnect();
    expect(urls()).toEqual(["/api/plaid/link-token"]);
    expect(ui.linkToken).toBe("link-initial");
    expect(control("Connect bank").disabled).toBe(false);
    expect(page).not.toContain("Something went wrong");
  });

  it.each([
    ["provider timeout", response(504, { code: "PROVIDER_TIMEOUT", action: "retry", outcome: "unknown", error: { message: "Failed to create link token" } }), "The bank data request timed out."],
    ["auth unavailable", response(503, { code: "AUTH_UNAVAILABLE", action: "retry", outcome: "not_applied" }), "temporarily unavailable"],
    ["internal error", response(500, { code: "INTERNAL_ERROR", action: "none", error: { message: "Failed to create link token" } }), "An unexpected error occurred."],
    ["network failure", new TypeError("offline"), "Could not start bank connection"],
  ])("recovers from a Link Token %s with an explicit fresh request", async (_, failure, message) => {
    const page = await startConnect(failure);
    expect(page).toContain(message);
    expect(control("Connect bank").disabled).toBe(true);
    expect(request).toHaveBeenCalledOnce(); // no automatic retry
    request.mockResolvedValueOnce(response(200, { link_token: "link-fresh" }));
    await click("Try again");
    expect(urls()).toEqual(["/api/plaid/link-token", "/api/plaid/link-token"]);
    expect(ui.linkToken).toBe("link-fresh");
    expect(control("Connect bank").disabled).toBe(false);
  });

  it("offers sign-in, not a retry, for an unauthenticated Link Token request", async () => {
    const page = await startConnect(response(401, { code: "UNAUTHENTICATED", action: "sign_in", outcome: "not_applied" }));
    expect(page).toContain("Please sign in to continue.");
    expect(control("Sign in").href).toBe("/login");
    expect(labels()).not.toContain("Try again");
  });

  it("handles a confirmed pre-exchange authentication failure without replaying the public token", async () => {
    const page = await exchange(response(401, { code: "UNAUTHENTICATED", action: "sign_in", outcome: "not_applied", error: "User is not authenticated" }));
    expect(page).toContain("Please sign in to continue.");
    expect(page).not.toContain("outcome is unconfirmed");
    expect(page).not.toContain("Check dashboard");
    expect(control("Sign in").href).toBe("/login");
    expect(exchangeCalls()).toBe(1);
  });

  it.each([
    ["auth unavailable", 503, { code: "AUTH_UNAVAILABLE", action: "retry", outcome: "not_applied" }, "temporarily unavailable"],
    ["pre-exchange infrastructure failure", 500, { code: "INTERNAL_ERROR", action: "none", outcome: "not_applied", error: "Failed to connect bank account" }, "An unexpected error occurred."],
  ])("treats a confirmed %s as not applied and recovers with a new Link session", async (_, status, body, message) => {
    const page = await exchange(response(status, body));
    expect(page).toContain(message);
    expect(page).toContain("No bank connection was created.");
    expect(page).not.toContain("outcome is unconfirmed");
    expect(control("Connect bank").disabled).toBe(true);
    expect(ui.linkToken).toBe(""); // the spent Link session is released, not reusable
    request.mockResolvedValueOnce(response(200, { link_token: "link-new-session" }));
    await click("Start a new connection");
    expect(urls()).toEqual(["/api/plaid/link-token", "/api/plaid/exchange", "/api/plaid/link-token"]);
    expect(sentBody(2)).toBeUndefined(); // the public token is never resent
    expect(ui.linkToken).toBe("link-new-session");
    expect(ui.open).not.toHaveBeenCalled(); // Link is not reopened automatically
  });

  it.each([
    ["outcome unconfirmed", response(503, { code: "CONNECTION_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "unknown" })],
    ["unknown gateway 5xx", response(502, { error: "Bad gateway" })],
    ["gateway HTML", new Response("<html>504</html>", { status: 504 })],
    ["malformed response", new Response("{not json", { status: 200 })],
    ["fetch rejection", new TypeError("Network unavailable")],
    ["post-exchange INTERNAL_ERROR", response(500, { code: "INTERNAL_ERROR", action: "none", error: "Failed to connect bank account" })],
    ["contradictory not_applied", response(503, { code: "CONNECTION_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "not_applied" })],
    ["future code", response(500, { code: "BRAND_NEW", action: "none", outcome: "not_applied" })],
    ["success without UUID", response(200, { plaid_item_uuid: "synthetic-item" })],
  ])("keeps %s unconfirmed and blocks reconnecting", async (_, body) => {
    const page = await exchange(body);
    expect(page).toContain("Bank connection outcome is unconfirmed. Check your dashboard before reconnecting.");
    expect(control("Connect bank").disabled).toBe(true);
    expect(labels()).not.toContain("Start a new connection");
    expect(labels()).not.toContain("Retry transaction sync");
    await click("Check dashboard");
    expect(ui.push).toHaveBeenCalledWith("/dashboard");
    expect(exchangeCalls()).toBe(1);
    expect(urls()).not.toContain("/api/plaid/sync-transactions");
  });

  it("treats ALREADY_CONNECTED as connected without syncing", async () => {
    await exchange(response(409, { code: "ALREADY_CONNECTED", action: "check_status", error: "This bank connection is already connected." }));
    expect(ui.push).toHaveBeenCalledWith("/dashboard");
    expect(urls()).toEqual(["/api/plaid/link-token", "/api/plaid/exchange"]);
  });

  it("keeps a confirmed connection when the first sync times out, and retries only the sync", async () => {
    const page = await exchange(response(200, { plaid_item_uuid: ITEM }),
      response(504, { code: "PROVIDER_TIMEOUT", action: "retry", outcome: "not_applied", accountRefreshStatus: "not_completed", transactionOutcome: "not_applied" }));
    expect(page).toContain("Bank connected");
    expect(page).toContain("Your bank was connected successfully, but the first transaction sync did not complete. The bank data request timed out.");
    expect(page).not.toContain("outcome is unconfirmed");
    expect(ui.refresh).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(response(200, { success: true, addedCount: 1, modifiedCount: 0, removedCount: 0 }));
    await click("Retry transaction sync");
    expect(urls()).toEqual(["/api/plaid/link-token", "/api/plaid/exchange", "/api/plaid/sync-transactions", "/api/plaid/sync-transactions"]);
    expect(sentBody(3)).toEqual({ plaid_item_uuid: ITEM });
    expect(exchangeCalls()).toBe(1);
    expect(ui.push).toHaveBeenCalledWith("/dashboard");
  });

  it("refreshes after an unknown transaction commit that followed confirmed account persistence", async () => {
    const page = await exchange(response(200, { plaid_item_uuid: ITEM }),
      response(503, { code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "unknown" }));
    expect(page).toContain("connected successfully");
    expect(page).toContain("Accounts were updated, but the transaction result is unconfirmed.");
    expect(page).toContain("Check dashboard");
    expect(page).toContain("Retry transaction sync");
    expect(ui.refresh).toHaveBeenCalledOnce();
    expect(exchangeCalls()).toBe(1);
  });

  it("does not call a busy first sync a failed connection", async () => {
    const page = await exchange(response(200, { plaid_item_uuid: ITEM }),
      response(409, { code: "SYNC_ALREADY_IN_PROGRESS", action: "check_status", outcome: "not_applied", error: "SYNC_ALREADY_IN_PROGRESS" }));
    expect(page).toContain("connected successfully");
    expect(page).toContain("Another sync may already be in progress");
    expect(page).not.toContain("Something went wrong");
  });

  it("ignores a repeated Link success while the exchange is in flight", async () => {
    await startConnect();
    let resolve!: (value: Response) => void;
    request.mockImplementationOnce(() => new Promise<Response>((r) => { resolve = r; }));
    ui.index = 0; current();
    const first = ui.onSuccess!("public-1", {});
    await ui.onSuccess!("public-1", {});
    resolve(response(503, { code: "CONNECTION_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "unknown" }));
    await first;
    expect(exchangeCalls()).toBe(1);
  });
});

// ---------------------------------------------------------------- Refresh accounts
async function refreshAccounts(status: number, body: object) {
  mount(() => AddAccountButton({ plaidItemUuid: A }));
  request.mockResolvedValueOnce(response(status, body));
  ui.index = 0; current();
  await ui.onSuccess!("public-add", {});
  return html();
}

describe("AddAccountButton refresh outcomes (structured)", () => {
  it.each([
    ["account success then provider timeout", 504,
      { code: "PROVIDER_TIMEOUT", action: "retry", outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "not_applied", accountRefreshSucceeded: true, error: "Failed to sync transactions" },
      "Accounts were updated. Transactions were not updated by this attempt. The bank data request timed out.", "Dismiss", 1],
    ["account success then unknown transaction commit", 503,
      { code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "unknown", accountRefreshSucceeded: true, transactionSyncStatus: "unconfirmed" },
      "Accounts were updated, but the transaction sync outcome is unconfirmed.", "Check dashboard", 1],
    ["unknown account commit", 503,
      { code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "unknown", accountRefreshStatus: "unconfirmed", transactionOutcome: "not_applied", accountRefreshSucceeded: false },
      "Account refresh outcome is unconfirmed. Check your dashboard before trying again. Transactions were not updated by this attempt.", "Check dashboard", 0],
    ["superseded after account success", 409,
      { code: "SYNC_SUPERSEDED", action: "check_status", outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "not_applied", accountRefreshSucceeded: true },
      "Accounts were updated. This sync was superseded.", "Dismiss", 1],
    ["nothing applied", 504,
      { code: "PROVIDER_TIMEOUT", action: "retry", outcome: "not_applied", accountRefreshStatus: "not_completed", transactionOutcome: "not_applied", accountRefreshSucceeded: false },
      "Accounts could not be refreshed. No accounts or transactions were updated.", "Dismiss", 0],
    ["contradictory account fields", 500,
      { code: "INTERNAL_ERROR", action: "none", accountRefreshStatus: "succeeded", accountRefreshSucceeded: false },
      "Account refresh outcome is unconfirmed", "Check dashboard", 0],
    ["authentication unavailable", 503,
      { code: "AUTH_UNAVAILABLE", action: "retry", outcome: "not_applied", error: "Failed to refresh accounts" },
      "Authentication is temporarily unavailable", "Dismiss", 0],
  ])("presents %s", async (_, status, body, message, recovery, refreshes) => {
    const page = await refreshAccounts(status, body);
    expect(page).toContain(message);
    expect(labels()).toContain(recovery);
    expect(ui.refresh).toHaveBeenCalledTimes(refreshes);
    expect(ui.success).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce(); // no automatic retry or new Link flow
    expect(ui.linkToken).toBe("");
  });

  it("offers sign-in for an unauthenticated refresh and keeps Add Account blocked", async () => {
    const page = await refreshAccounts(401, { code: "UNAUTHENTICATED", action: "sign_in", outcome: "not_applied", error: "Failed to refresh accounts" });
    expect(page).toContain("Please sign in to continue.");
    expect(control("Sign in").href).toBe("/login");
    expect(control("Add Account").disabled).toBe(true);
    expect(ui.refresh).not.toHaveBeenCalled();
  });

  it("offers sign-in when the add-account Link Token request is unauthenticated", async () => {
    mount(() => AddAccountButton({ plaidItemUuid: A }));
    request.mockResolvedValueOnce(response(401, { code: "UNAUTHENTICATED", action: "sign_in", outcome: "not_applied", error: "User is not authenticated" }));
    await click("Add Account");
    expect(html()).toContain("Please sign in to continue.");
    expect(html()).not.toContain("User is not authenticated");
    expect(control("Sign in").href).toBe("/login");
  });
});

// ---------------------------------------------------------------- Repair
describe("RepairConnectionButton", () => {
  it("repairs its own Item and syncs once after Plaid update", async () => {
    mount(() => RepairConnectionButton({ repairPlaidItemId: A }));
    request.mockResolvedValueOnce(response(200, { link_token: "link-update" }));
    await click("Update bank connection");
    expect(sentBody(0)).toEqual({ plaid_item_uuid: A });
    expect(ui.open).not.toHaveBeenCalled();
    await click("Open bank update");
    expect(ui.open).toHaveBeenCalledOnce();
    request.mockResolvedValueOnce(response(200, { success: true, addedCount: 0, modifiedCount: 0, removedCount: 0 }));
    ui.index = 0; current();
    await ui.onSuccess!("unused", {});
    expect(urls()).toEqual(["/api/plaid/update-link-token", "/api/plaid/sync-transactions"]);
    expect(ui.success).toHaveBeenCalledWith("Bank connection updated");
    expect(ui.refresh).toHaveBeenCalledOnce();
    expect(control("Update bank connection").disabled).toBe(false);
  });

  it("explains a revoked Item without offering update mode", async () => {
    mount(() => RepairConnectionButton({ repairPlaidItemId: A }));
    request.mockResolvedValueOnce(response(409, { code: "ITEM_REVOKED", action: "check_status", outcome: "not_applied", error: "ITEM_REVOKED" }));
    await click("Update bank connection");
    const page = html();
    expect(page).toContain("This bank connection has been disconnected.");
    expect(page).not.toContain(">ITEM_REVOKED<");
    expect(control("Update bank connection").disabled).toBe(true);
    await click("Refresh connection status");
    expect(ui.refresh).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([
    ["authentication unavailable", 503, { code: "AUTH_UNAVAILABLE", action: "retry", outcome: "not_applied" }, "temporarily unavailable"],
    ["Link Token timeout", 504, { code: "PROVIDER_TIMEOUT", action: "retry", outcome: "unknown", error: "Failed to create update link token" }, "timed out"],
  ])("allows a fresh token request after %s", async (_, status, body, message) => {
    mount(() => RepairConnectionButton({ repairPlaidItemId: A }));
    request.mockResolvedValueOnce(response(status, body));
    await click("Update bank connection");
    expect(html()).toContain(message);
    expect(request).toHaveBeenCalledOnce();
    request.mockResolvedValueOnce(response(200, { link_token: "link-fresh" }));
    await click("Update bank connection");
    expect(request).toHaveBeenCalledTimes(2);
    expect(ui.linkToken).toBe("link-fresh");
  });

  it("distinguishes sign-in required from unavailable authentication", async () => {
    mount(() => RepairConnectionButton({ repairPlaidItemId: A }));
    request.mockResolvedValueOnce(response(401, { code: "UNAUTHENTICATED", action: "sign_in", outcome: "not_applied" }));
    await click("Update bank connection");
    expect(control("Sign in").href).toBe("/login");
    expect(control("Update bank connection").disabled).toBe(true);
  });

  it("refuses an invalid recovery target without any request", async () => {
    mount(() => RepairConnectionButton({ repairPlaidItemId: "not-a-uuid" }));
    await click("Update bank connection");
    expect(request).not.toHaveBeenCalled();
    expect(html()).toContain("cannot be identified");
  });
});

// ---------------------------------------------------------------- Per-institution sync
describe("SyncInstitutionButton", () => {
  async function syncOne(status: number, body: object | Error) {
    mount(() => SyncInstitutionButton({ plaidItemId: A }));
    if (body instanceof Error) request.mockRejectedValueOnce(body); else request.mockResolvedValueOnce(response(status, body));
    await click("Retry synchronization");
    expect(request).toHaveBeenCalledOnce();
    expect(sentBody(0)).toEqual({ plaid_item_uuid: A });
  }

  it("refreshes after partial account persistence on a 503", async () => {
    await syncOne(503, { code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "unknown" });
    expect(ui.refresh).toHaveBeenCalledOnce();
    expect(ui.info).toHaveBeenCalledWith(expect.stringContaining("transaction result is unconfirmed"));
  });

  it("warns and refreshes for a login requirement", async () => {
    await syncOne(409, { code: "ITEM_LOGIN_REQUIRED", action: "reconnect", outcome: "not_applied", plaidItemId: A, error: "ITEM_LOGIN_REQUIRED" });
    expect(ui.warning).toHaveBeenCalledWith("Your bank connection needs to be updated.");
    expect(ui.refresh).toHaveBeenCalledOnce();
  });

  it("never shows raw legacy or gateway text, and stays uncertain on transport loss", async () => {
    await syncOne(500, { error: "Plaid: INVALID_ACCESS_TOKEN request_id=abc" });
    expect(JSON.stringify(ui.info.mock.calls)).not.toContain("INVALID_ACCESS_TOKEN");
    expect(ui.info).toHaveBeenCalledWith(expect.stringContaining("could not be confirmed"));
    request.mockReset();
    await syncOne(0, new TypeError("offline"));
    expect(ui.refresh).not.toHaveBeenCalled();
    expect(control("Retry synchronization").disabled).toBe(false);
  });
});
