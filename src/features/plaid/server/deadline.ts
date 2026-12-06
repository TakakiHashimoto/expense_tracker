import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Nominal ceilings (ms). Ownership of each reserve:
 * - margin: the ROUTE ROOT's response-construction window. withRouteDeadline
 *   stops all descendant work `margin` before the route deadline and keeps
 *   waiting for the handler's own classified response until the deadline.
 *   Items, phases, commits and cleanup do NOT subtract it again.
 * - preparation: route-level preparation (Auth, body, lookups, sync-all secret
 *   lookups) is one cumulative meter per route. A normal Item owns a separate,
 *   fresh preparation meter for lease acquisition. A webhook shares ONE meter
 *   for body, verification, lookups and lease acquisition.
 * - provider / commit: cumulative meters (actual elapsed, union of overlapping
 *   operations). An unused commit share remains available to later commits.
 * - cleanup: only Items perform cleanup (failure record + lease release).
 *   Normal route-level scopes reserve no cleanup; a webhook route reserves its
 *   Item's cleanup because route and Item share one budget.
 */
export const LIMITS = {
  route: 55_000, item: 40_000, preparation: 4_000, provider: 25_000,
  commit: 8_000, cleanup: 3_000, request: 10_000, fallback: 15_000,
  exchange: 15_000, margin: 500, pages: 50,
  webhook: { route: 8_000, preparation: 2_000, provider: 2_500, commit: 2_000, cleanup: 1_000 },
} as const;
export type DeadlineCode = "PROVIDER_TIMEOUT" | "SYNC_DEADLINE_EXCEEDED" | "DATABASE_TIMEOUT" | "SYNC_PAGINATION_LIMIT";
export class WebhookVerificationUnavailable extends Error {
  constructor(cause: unknown) { super("Webhook verification temporarily unavailable", { cause }); }
}
export class DeadlineError extends Error {
  constructor(public readonly code: DeadlineCode) { super(code); this.name = "DeadlineError"; }
}
/** The commit callback was never invoked: no write was handed to the SDK. */
export class CommitAdmissionError extends DeadlineError {
  constructor() { super("SYNC_DEADLINE_EXCEEDED"); this.name = "CommitAdmissionError"; }
}
export interface Clock {
  now(): number;
  setTimer(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimer(timer: ReturnType<typeof setTimeout>): void;
}
const clock: Clock = {
  now: () => performance.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (timer) => clearTimeout(timer),
};
export class Deadline {
  constructor(public readonly end: number, public readonly clock: Clock = clock) {}
  static after(ms: number, source: Clock = clock) { return new Deadline(source.now() + ms, source); }
  remaining() { return Math.max(0, this.end - this.clock.now()); }
  child(ms: number, reserve = 0) {
    return new Deadline(Math.min(this.end - reserve, this.clock.now() + ms), this.clock);
  }
  check(required = 0) {
    if (this.remaining() <= required) throw new DeadlineError("SYNC_DEADLINE_EXCEEDED");
  }
}

/** Cumulative elapsed-time meter. Overlapping users are charged the UNION of
 * their busy intervals, so nested phases never double-charge and overlapping
 * siblings never under-charge. All concurrent users share one absolute end. */
class Meter {
  private active = 0;
  private since = 0;
  constructor(private remaining: number, private readonly clock: Clock) {}
  available() { return Math.max(0, this.remaining - (this.active > 0 ? this.clock.now() - this.since : 0)); }
  begin() { if (this.active++ === 0) this.since = this.clock.now(); }
  end() {
    if (this.active === 0) return;
    if (--this.active === 0) this.remaining = Math.max(0, this.remaining - (this.clock.now() - this.since));
  }
}

type Active = { deadline: Deadline; signal: AbortSignal };
const active = new AsyncLocalStorage<Active>();
type Budget = {
  deadline: Deadline; webhook: boolean;
  preparation: Meter; provider: Meter; commit: Meter; cleanup: number;
  commitsLeft: number; cleanupDeadline?: Deadline;
};
const budgets = new AsyncLocalStorage<Budget>();
const routes = new AsyncLocalStorage<Budget>();
function routeBudget(deadline: Deadline, webhook: boolean): Budget {
  const limits = webhook ? LIMITS.webhook : LIMITS;
  return { deadline, webhook, preparation: new Meter(limits.preparation, deadline.clock),
    provider: new Meter(limits.provider, deadline.clock), commit: new Meter(limits.commit, deadline.clock),
    cleanup: webhook ? LIMITS.webhook.cleanup : 0, commitsLeft: 1 };
}
function itemBudget(deadline: Deadline, commitsLeft: number): Budget {
  return { deadline, webhook: false, preparation: new Meter(LIMITS.preparation, deadline.clock),
    provider: new Meter(LIMITS.provider, deadline.clock), commit: new Meter(LIMITS.commit, deadline.clock),
    cleanup: LIMITS.cleanup, commitsLeft };
}

/**
 * Linearization of settlement versus timeout.
 * The FIRST observed event is terminal: the task's own settlement (recorded by
 * a reaction attached directly to its promise) or the timeout/cancellation
 * event (recorded before the abort signal is raised). Losers are never awaited.
 * - "authorize" (default; read-only work whose value permits continuation):
 *   a rejection observed first is preserved; a fulfilment is returned only if
 *   it was observed strictly before the operation deadline. A late successful
 *   read therefore never authorizes later work.
 * - "observe" (outcome-sensitive: writes, exchange, recovery status, route
 *   responses): any settlement observed first is the authoritative outcome,
 *   even if the continuation that examines it runs after the clock boundary.
 *   Timeout bounds WAITING, it never discards KNOWLEDGE. If timeout wins, the
 *   caller sees the deadline error and must classify the outcome as unconfirmed.
 * In both modes no new dispatch happens after expiry/cancellation: admission
 * is checked before invocation and the descendant signal is aborted on settle.
 */
export type SettlementPolicy = "authorize" | "observe";
export interface BoundedOptions {
  policy?: SettlementPolicy;
  /** Descendants lose dispatch permission this long before the deadline;
   * the wait for this operation's own result continues until the deadline. */
  horizonMargin?: number;
}
type Settlement<T> =
  | { kind: "fulfilled"; value: T; at: number }
  | { kind: "rejected"; error: unknown }
  | { kind: "cancelled"; reason: unknown };

/** Wall-clock cancellation in addition to Axios' inactivity timeout. Every task
 * has a rejection observer, including tasks whose SDK ignores cancellation. */
export async function runBounded<T>(
  parent: Deadline, cap: number, code: DeadlineCode,
  task: (signal: AbortSignal, timeout: number) => PromiseLike<T>,
  external?: AbortSignal,
  options: BoundedOptions = {},
): Promise<T> {
  const policy = options.policy ?? "authorize";
  const inherited = active.getStore();
  if (inherited) parent = new Deadline(Math.min(parent.end, inherited.deadline.end), parent.clock);
  // 1. Admission: nothing is started after expiry or cancellation.
  parent.check();
  if (inherited?.signal.aborted) throw inherited.signal.reason;
  if (external?.aborted) throw external.reason ?? new DeadlineError("SYNC_DEADLINE_EXCEEDED");
  if (cap <= 0) throw new DeadlineError("SYNC_DEADLINE_EXCEEDED");
  const deadline = parent.child(cap);
  const horizon = options.horizonMargin ? new Deadline(deadline.end - options.horizonMargin, deadline.clock) : deadline;
  // Parent exhaustion wins ties. Never infer our cancellation reason from Axios.
  const expiration = new DeadlineError(parent.end <= parent.clock.now() + cap ? "SYNC_DEADLINE_EXCEEDED" : code);
  // 2. Dispatch permission for this task and every descendant.
  const controller = new AbortController();
  let first: Settlement<T> | undefined;
  let wake!: () => void;
  const decided = new Promise<void>((resolve) => { wake = resolve; });
  const settle = (event: Settlement<T>) => { if (first === undefined) { first = event; wake(); } };
  // The timeout/cancellation event is recorded BEFORE descendants observe abort,
  // so a rejection caused by our own abort can never be mistaken for a result.
  const cancel = (reason: unknown) => { settle({ kind: "cancelled", reason }); controller.abort(reason); };
  const listeners = [...new Set([external, inherited?.signal].filter((signal): signal is AbortSignal => signal !== undefined))]
    .map((signal) => ({ signal, callback: () => cancel(signal.reason ?? new DeadlineError("SYNC_DEADLINE_EXCEEDED")) }));
  for (const { signal, callback } of listeners) signal.addEventListener("abort", callback, { once: true });
  // 3. Waiting bound.
  const timer = deadline.clock.setTimer(() => cancel(expiration), deadline.remaining());
  const horizonTimer = horizon === deadline ? undefined
    : deadline.clock.setTimer(() => controller.abort(new DeadlineError("SYNC_DEADLINE_EXCEEDED")), horizon.remaining());
  try {
    // 4. Observation of the task's own settlement.
    active.run({ deadline: horizon, signal: controller.signal }, () => {
      Promise.resolve().then(() => {
        if (controller.signal.aborted) throw controller.signal.reason;
        if (horizon.remaining() <= 0) throw expiration;
        return task(controller.signal, Math.max(1, Math.ceil(horizon.remaining())));
      }).then(
        (value) => settle({ kind: "fulfilled", value, at: deadline.clock.now() }),
        (error: unknown) => settle({ kind: "rejected", error }),
      );
    });
    await decided;
    // 5. Classification of the first observed event.
    const outcome = first!;
    if (outcome.kind === "cancelled") throw outcome.reason;
    if (outcome.kind === "rejected") throw outcome.error;
    if (policy === "authorize" && outcome.at >= deadline.end) throw expiration;
    return outcome.value;
  } finally {
    deadline.clock.clearTimer(timer);
    if (horizonTimer !== undefined) deadline.clock.clearTimer(horizonTimer);
    for (const { signal, callback } of listeners) signal.removeEventListener("abort", callback);
    // Prevent any late SDK retry from dispatching after this operation settles.
    if (!controller.signal.aborted) controller.abort(new DeadlineError("SYNC_DEADLINE_EXCEEDED"));
  }
}

/** Route root. Descendant work ends `margin` before the deadline; the handler's
 * own classified response is accepted until the deadline. A confirmed internal
 * outcome does not prove that the HTTP client received the response. */
export function withRouteDeadline<T>(webhook: boolean, task: () => Promise<T>, deadline = Deadline.after(webhook ? LIMITS.webhook.route : LIMITS.route)) {
  const scope = routeBudget(new Deadline(deadline.end - LIMITS.margin, deadline.clock), webhook);
  return routes.run(scope, () => budgets.run(scope, () => runBounded(deadline, deadline.remaining(), "SYNC_DEADLINE_EXCEEDED", () => task(),
    undefined, { policy: "observe", horizonMargin: LIMITS.margin })));
}
export function withDefaultDeadline<T>(task: () => Promise<T>) {
  return budgets.getStore() ? task() : budgets.run(itemBudget(Deadline.after(LIMITS.item), 1), task);
}
export function withItemDeadline<T>(refresh: boolean, task: () => Promise<T>) {
  const root = routes.getStore();
  const commitsLeft = refresh ? 2 : 1;
  if (root?.webhook) {
    // One webhook, one budget: the Item shares the route's meters and end.
    return budgets.run({ ...root, deadline: root.deadline.child(LIMITS.webhook.route), commitsLeft, cleanupDeadline: undefined }, task);
  }
  const parent = root?.deadline ?? Deadline.after(LIMITS.item);
  return budgets.run(itemBudget(parent.child(LIMITS.item), commitsLeft), task);
}
/** Exchange plus account snapshot must fit the provider meter, and both must
 * finish before the initialization commit reserve. The route root already
 * excludes the response margin; exchange performs no cleanup. */
export function admitExchange() {
  const scope = current();
  const provider = LIMITS.exchange + LIMITS.request;
  if (scope.provider.available() < provider ||
      scope.deadline.remaining() < provider + scope.commit.available() + scope.cleanup) {
    throw new DeadlineError("SYNC_DEADLINE_EXCEEDED");
  }
}
/** A new Item needs its preparation, commit and cleanup reserves to fit inside
 * the route's work window (the response margin is already excluded). */
export function canStartItem() {
  const root = routes.getStore();
  return !root || root.preparation.available() > 0 &&
    root.deadline.remaining() > LIMITS.preparation + LIMITS.commit + LIMITS.cleanup;
}
function current() { return budgets.getStore() ?? itemBudget(Deadline.after(LIMITS.item), 1); }
async function phase<T>(kind: "preparation" | "provider", task: (signal: AbortSignal, timeout: number) => PromiseLike<T>,
  cap: number, code: DeadlineCode, policy: SettlementPolicy = "authorize") {
  const scope = current();
  const meter = scope[kind];
  const available = meter.available();
  const parent = scope.deadline.child(available, scope.commit.available() + scope.cleanup);
  meter.begin();
  try { return await runBounded(parent, Math.min(cap, available), code, task, undefined, { policy }); }
  finally { meter.end(); }
}
export function preparation<T>(task: (signal: AbortSignal) => PromiseLike<T>, options: { policy?: SettlementPolicy } = {}) {
  return phase("preparation", (signal) => task(signal), Number.POSITIVE_INFINITY, "DATABASE_TIMEOUT", options.policy);
}
export async function providerRequest<T>(task: (options: { signal: AbortSignal; timeout: number }) => PromiseLike<T>,
  cap: number = LIMITS.request, policy: SettlementPolicy = "authorize") {
  try {
    return await phase("provider", (signal, timeout) => task({ signal, timeout }), cap, "PROVIDER_TIMEOUT", policy);
  } catch (error) {
    // Axios may win the race with our timer. Canceled and malformed-body errors
    // remain distinct unless our own signal/deadline established expiration.
    if (typeof error === "object" && error !== null && "isAxiosError" in error && error.isAxiosError === true && "code" in error &&
        (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT")) {
      throw new DeadlineError("PROVIDER_TIMEOUT");
    }
    throw error;
  }
}
/** Nested inside the webhook's preparation phase: the shared meter charges the
 * union of both intervals, so the key request is not charged twice. */
export function verificationRequest<T>(task: (options: { signal: AbortSignal; timeout: number }) => PromiseLike<T>) {
  return phase("preparation", (signal, timeout) => task({ signal, timeout }), LIMITS.webhook.preparation, "PROVIDER_TIMEOUT");
}

/** Admission happens BEFORE the caller's invoked-write catch. Separate each
 * atomic unit; a response lost after invocation is never proof of rollback.
 * A commit is admitted when its allotment plus the remaining commit reserve and
 * the cleanup reserve still fit. Debits use actual elapsed time. */
export function admitCommit() {
  const scope = current();
  const admit = () => {
    const available = scope.commit.available();
    const allotment = available / Math.max(1, scope.commitsLeft);
    if (allotment <= 0 || scope.deadline.remaining() < available + scope.cleanup) throw new CommitAdmissionError();
    return allotment;
  };
  const allotment = admit();
  return async <T>(task: () => PromiseLike<T>): Promise<T> => {
    // "invoked" marks entry into the write callback. It does NOT prove that a
    // request reached the wire or the server, so every failure after it is
    // conservatively unconfirmed (never a confirmed failure on this basis).
    let invoked = false;
    scope.commit.begin();
    try {
      admit();
      return await runBounded(scope.deadline.child(allotment, scope.cleanup), allotment, "DATABASE_TIMEOUT", () => {
        invoked = true;
        return task();
      }, undefined, { policy: "observe" });
    } catch (error) {
      if (!invoked) throw error instanceof CommitAdmissionError ? error : new CommitAdmissionError();
      throw error;
    } finally {
      scope.commit.end();
      scope.commitsLeft = Math.max(0, scope.commitsLeft - 1);
    }
  };
}
export function cleanup<T>(kind: "record" | "unlock", task: () => PromiseLike<T>) {
  const scope = current();
  scope.cleanupDeadline ??= scope.deadline.child(scope.cleanup);
  // Recording can never spend the unlock half. Unlock gets a fresh signal.
  const parent = kind === "record"
    ? scope.cleanupDeadline.child(scope.cleanup / 2, scope.cleanup / 2)
    : scope.cleanupDeadline;
  return runBounded(parent, scope.cleanup / 2, "DATABASE_TIMEOUT", task, undefined, { policy: "observe" });
}

// The installed PostgREST SDK rewrites some 404 response bodies into 200/204.
// Use a fixed non-array error envelope only for the F1 resources. Keep the
// original HTTP status. Neither the gateway body nor its headers are exposed.
const f1RestResource = /\/rest\/v1\/(?:plaid_items|plaid_item_secrets|rpc\/(?:commit_plaid_sync|commit_plaid_accounts|initialize_plaid_item|record_plaid_sync_failure))$/;
function isF1RestRequest(input: RequestInfo | URL) {
  const url = input instanceof Request ? input.url : input.toString();
  return f1RestResource.test(new URL(url).pathname);
}
const f1Unavailable = () => Response.json({ message: "Database resource unavailable" }, { status: 404 });

/** Installed Auth can sleep during token refresh; the outer preparation scope
 * bounds waiting and this captured context prevents dispatch of late retries.
 * Consume the body under the same signal: fetch resolves at headers otherwise.
 * A COMPLETE body received while the signal is live is delivered to the SDK;
 * the owning runBounded alone decides whether that observation won. */
export const deadlineFetch: typeof fetch = async (input, init) => {
  const operation = active.getStore();
  if (!operation) {
    // Outside a bounded operation the transport is unchanged, except that the
    // wire 404 of an F1 resource must not reach the SDK's 404 normalization.
    const response = await fetch(input, init);
    if (response.status !== 404 || !isF1RestRequest(input)) return response;
    void response.body?.cancel().catch(() => {});
    return f1Unavailable();
  }
  // Dispatch permission.
  if (operation.signal.aborted) throw operation.signal.reason;
  operation.deadline.check();
  const inputSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const signal = inputSignal ? AbortSignal.any([operation.signal, inputSignal]) : operation.signal;
  let response: Response;
  let body: ArrayBuffer;
  try {
    response = await fetch(input, { ...init, signal });
    body = await response.arrayBuffer();
  } catch {
    if (operation.signal.aborted) throw operation.signal.reason;
    // Auth logs fetch exceptions internally. Never hand it raw native errors
    // that might contain request URLs, headers, or response data.
    throw Object.assign(new Error("Database transport failed"), { code: "DATABASE_TRANSPORT_ERROR" });
  }
  // After cancellation the owner has already recorded its timeout: do not hand
  // a late body to the SDK (no late session save or cookie write from it).
  if (signal.aborted) throw signal.reason;
  if (response.status === 404 && isF1RestRequest(input)) return f1Unavailable();
  return new Response([204, 205, 304].includes(response.status) ? null : body, {
    status: response.status, statusText: response.statusText, headers: response.headers,
  });
};
export function deadlineCode(error: unknown): DeadlineCode | undefined {
  return error instanceof DeadlineError ? error.code : undefined;
}
