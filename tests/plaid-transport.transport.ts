import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { createClient } from "@supabase/supabase-js";
const loopback = vi.hoisted(() => ({ origin: "" }));
// Actual installed Plaid SDK and client factory; only basePath is redirected to
// the isolated loopback server (also for clients created inside BankOS code).
vi.mock("@/app/api/plaid/lib/plaid.helper", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/app/api/plaid/lib/plaid.helper")>();
  return { ...actual, createPlaidClient: () => {
    const client = actual.createPlaidClient();
    (client as unknown as { configuration: Configuration }).configuration.basePath = loopback.origin;
    return client;
  } };
});
import { createPlaidClient } from "@/app/api/plaid/lib/plaid.helper";
import { Readable } from "node:stream";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { createHash } from "node:crypto";
import { verifyPlaidWebhook, KEY_POLICY } from "@/app/api/plaid/webhook/verifyWebhooks";
import { readRequestBytes, RequestBodyError } from "@/app/api/plaid/lib/requestBody";
import type { Configuration } from "plaid";
import { Deadline, DeadlineError, runBounded, withRouteDeadline, withItemDeadline, deadlineFetch, verificationRequest, LIMITS, WebhookVerificationUnavailable } from "@/features/plaid/server/deadline";
import { persistPlaidAccounts } from "@/features/plaid/server/persitstPlaidAccounts";
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";

if (process.env.BANKOS_LOOPBACK_TESTS !== "1") throw new Error("Run only with the isolated F1 transport runner");
if (readFileSync("/proc/net/route", "utf8").trim().split("\n").length !== 1) throw new Error("External routes present");
Object.assign(process.env, { PLAID_CLIENT_ID: "synthetic-client", PLAID_SECRET: "synthetic-secret", PLAID_ENV: "sandbox" });
const ITEM_UUID = "00000000-0000-4000-8000-0000000000a1";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let server: http.Server;
let origin: string;
let handler: (req: IncomingMessage, res: ServerResponse) => void;
let requests: Array<{ path: string; at: number; closed?: number; socketClosed?: number; retry?: string }>;
let sockets: Set<Socket>;
let timers: Set<ReturnType<typeof setInterval>>;
let caseStarted: number;
let metricStart: number;
const metrics: Array<Record<string, unknown>> = [];
function json(res: ServerResponse, value: unknown, status = 200) { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); }
function plaid() {
  const client = createPlaidClient();
  // Test-only endpoint replacement; production has no URL override or env knob.
  const internals = client as unknown as { configuration: Configuration };
  expect(internals.configuration.baseOptions.timeout).toBe(15_000);
  expect(internals.configuration.basePath).toBe(origin);
  return client;
}
function db() { return createClient(origin, "synthetic-key", { global: { fetch: deadlineFetch }, auth: { persistSession: false, autoRefreshToken: false } }); }
function call(parent = 2000, cap = 150) {
  const client = plaid();
  return runBounded(Deadline.after(parent), cap, "PROVIDER_TIMEOUT", (signal, timeout) => client.accountsGet({ access_token: "synthetic-access" }, { signal, timeout }));
}
async function measured(id: string, parent: number, cap: number, task: () => Promise<unknown> = () => call(parent, cap)) {
  const start = performance.now();
  let error: unknown;
  try { await task(); } catch (caught) { error = caught; }
  const elapsed = performance.now() - start;
  await sleep(60);
  const count = requests.length;
  const allClosed = requests.every((x) => x.closed !== undefined);
  const allSocketsClosed = requests.every((x) => x.socketClosed !== undefined);
  metrics.push({ id, parentMs: parent, requestCapMs: cap, elapsedMs: elapsed,
    // L2: the callback outcome is NOT an HTTP or database success label.
    callbackOutcome: error === undefined ? "resolved" : "rejected",
    errorClass: error instanceof Error ? error.name : null,
    code: error === undefined ? null : error instanceof DeadlineError ? error.code : error && typeof error === "object" && "code" in error ? error.code : "OTHER",
    requests: count, retries: requests.filter((x) => x.retry !== undefined).length,
    closeMs: requests.map((x) => x.closed === undefined ? null : x.closed - start), allClosed,
    socketCloseMs: requests.map((x) => x.socketClosed === undefined ? null : x.socketClosed - start), allSocketsClosed,
  });
  return { error, elapsed, allClosed, allSocketsClosed, count };
}
beforeEach(async () => {
  caseStarted = performance.now(); metricStart = metrics.length;
  requests = []; sockets = new Set(); timers = new Set();
  handler = (_req, res) => json(res, { accounts: [] });
  server = http.createServer((req, res) => {
    const entry = { path: req.url ?? "", at: performance.now(), closed: undefined as number | undefined, socketClosed: undefined as number | undefined, retry: req.headers["x-retry-count"] as string | undefined };
    requests.push(entry);
    res.on("close", () => { entry.closed = performance.now(); });
    req.socket.once("close", () => { entry.socketClosed = performance.now(); });
    handler(req, res);
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No loopback address");
  origin = `http://127.0.0.1:${address.port}`;
  loopback.origin = origin;
});
afterEach(async () => {
  for (const timer of timers) clearInterval(timer);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const socket of sockets) socket.destroy();
  await sleep(10);
  expect(sockets.size).toBe(0);
  for (const entry of metrics.slice(metricStart)) {
    entry.resourcesClosed = true;
    entry.totalCaseMs = performance.now() - caseStarted;
    entry.serverRequests = requests.map((x) => ({ path: x.path, receivedMs: x.at - caseStarted, closedMs: x.closed === undefined ? null : x.closed - caseStarted, socketClosedMs: x.socketClosed === undefined ? null : x.socketClosed - caseStarted, retry: x.retry ?? null }));
    entry.requestCountAtTeardown = requests.length;
  }
});
afterAll(() => { if (process.env.BANKOS_TRANSPORT_EVIDENCE) writeFileSync(process.env.BANKOS_TRANSPORT_EVIDENCE, JSON.stringify(metrics, null, 2), { mode: 0o600 }); });
it("T01/T11 fast actual SDK response and timer disposal", async () => {
  const { error, count } = await measured("T01/T11", 2000, 150);
  expect(error).toBeUndefined(); expect(count).toBe(1);
  await sleep(180); expect(requests).toHaveLength(1);
});
it("T02 delayed success stays within its configured request budget", async () => {
  handler = (_req, res) => { const timer = setTimeout(() => json(res, { accounts: [] }), 40); timers.add(timer); };
  const result = await measured("T02", 2000, 300); expect(result.error).toBeUndefined(); expect(result.elapsed).toBeGreaterThan(30);
});
it.each(["no-headers", "body-stall", "trickle"])("T03/T04/T05/T06/T07 %s is aborted and server observes close", async (mode) => {
  handler = (_req, res) => {
    if (mode === "no-headers") return;
    res.writeHead(200, { "content-type": "application/json" }); res.write('{"accounts":[');
    if (mode === "trickle") {
      const timer = setInterval(() => res.write(" "), 10); timers.add(timer);
      res.on("close", () => { clearInterval(timer); timers.delete(timer); });
    }
  };
  const result = await measured(`T03-T07/${mode}`, 2000, 150);
  expect(result.error).toMatchObject({ code: "PROVIDER_TIMEOUT" });
  expect(result.elapsed).toBeGreaterThan(80); expect(result.elapsed).toBeLessThan(1500);
  expect(result.allClosed).toBe(true); expect(result.allSocketsClosed).toBe(true); expect(result.count).toBe(1);
  await sleep(180); expect(requests).toHaveLength(1);
});
it("T08 actual SDK already-aborted signal sends no HTTP request", async () => {
  const client = plaid();
  await expect(client.accountsGet({ access_token: "synthetic" }, { signal: AbortSignal.abort(), timeout: 150 })).rejects.toMatchObject({ code: "ERR_CANCELED" });
  await sleep(50); expect(requests).toHaveLength(0);
  metrics.push({ id: "T08", requests: 0, retries: 0, code: "ERR_CANCELED" });
});
it("T09 several fast SDK calls share an absolute operation deadline", async () => {
  handler = (_req, res) => { const timer = setTimeout(() => json(res, { accounts: [] }), 40); timers.add(timer); };
  const parent = Deadline.after(150); const client = plaid();
  const result = await measured("T09", 150, 100, async () => {
    for (let i = 0; i < 50; i++) await runBounded(parent, 100, "PROVIDER_TIMEOUT", (signal, timeout) => client.accountsGet({ access_token: "synthetic" }, { signal, timeout }));
  });
  expect(result.error).toMatchObject({ code: "SYNC_DEADLINE_EXCEEDED" });
  expect(result.count).toBeGreaterThan(1); expect(result.count).toBeLessThan(10);
  await sleep(150); expect(requests).toHaveLength(result.count);
});
it("T10 parent expiry wins over a longer per-request timeout", async () => {
  handler = () => {};
  const result = await measured("T10", 100, 1000);
  expect(result.error).toMatchObject({ code: "SYNC_DEADLINE_EXCEEDED" }); expect(result.allClosed).toBe(true);
});
it("T12 installed SDK propagates per-method signal and timeout overrides", async () => {
  handler = () => {};
  const client = plaid(); const controller = new AbortController();
  const task = client.itemGet({ access_token: "synthetic" }, { signal: controller.signal, timeout: 3000 });
  const caught = task.catch((e: unknown) => e);
  await sleep(50); controller.abort();
  expect(await caught).toMatchObject({ code: "ERR_CANCELED" });
  await sleep(50); expect(requests).toHaveLength(1); expect(requests[0].closed).toBeDefined();
  metrics.push({ id: "T12", requestCapMs: 3000, externalAbortMs: 50, requests: 1, retries: 0, serverObservedClose: true });
});
it("T13 simultaneous real transports have independent cancellation", async () => {
  let count = 0;
  handler = (_req, res) => { if (++count === 2) { const timer = setTimeout(() => json(res, { accounts: [] }), 150); timers.add(timer); } };
  const first = call(2000, 80).catch((e: unknown) => e);
  const second = call(2000, 500);
  expect(await first).toMatchObject({ code: "PROVIDER_TIMEOUT" });
  expect((await second).status).toBe(200);
  metrics.push({ id: "T13", requests: requests.length, retries: 0, firstCode: "PROVIDER_TIMEOUT", secondHttpStatus: 200 });
});
it("T14/T15 worker cancels stalled webhook sync while a synthetic lease is held", async () => {
  let held = false; const writes: string[] = [];
  handler = (req, res) => {
    if (req.url?.startsWith("/transactions/sync")) { expect(held).toBe(true); return; }
    if (req.url?.startsWith("/rest/v1/plaid_items")) {
      const chunks: Buffer[] = []; req.on("data", (chunk) => chunks.push(chunk)); req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        held = body.sync_lock_token !== null; writes.push(held ? "lease" : "unlock");
        json(res, held ? [{ id: ITEM_UUID, user_id: "synthetic-user", sync_lock_token: body.sync_lock_token, transactions_cursor: null,
          status: "active", last_sync_error: null, plaid_item_id: "synthetic-item" }] : [{ id: ITEM_UUID }]);
      }); return;
    }
    if (req.url?.includes("record_plaid_sync_failure")) { writes.push("record"); json(res, true); return; }
    throw new Error("Unexpected synthetic boundary");
  };
  const client = plaid(); const supabase = db();
  const result = await measured("T14/T15", 8000, 2500, () => withRouteDeadline(true, () => syncPlaidItem({
    supabase, plaidClient: client, userId: "synthetic-user", plaidItemUuid: ITEM_UUID, accessToken: "synthetic", refreshAccount: true,
  })));
  expect(result.error).toMatchObject({ originalError: { code: "SYNC_DEADLINE_EXCEEDED" }, recordingStatus: "recorded" });
  expect(writes).toEqual(["lease", "record", "unlock"]); expect(held).toBe(false); expect(result.allClosed).toBe(true);
});
it("T16 real webhook key transport is bounded during a stalled response", async () => {
  handler = () => {}; const client = plaid();
  const result = await measured("T16", 8000, 2000, () => withRouteDeadline(true, () => verificationRequest((options) => client.webhookVerificationKeyGet({ key_id: "synthetic" }, options))));
  expect(result.error).toBeInstanceOf(DeadlineError); expect(result.allClosed).toBe(true); expect(result.count).toBe(1);
});
it("T17 actual PostgREST body waiting uses the same cancellation signal", async () => {
  handler = (_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.write("["); };
  const client = db();
  const result = await measured("T17", 2000, 150, () => runBounded(Deadline.after(2000), 150, "DATABASE_TIMEOUT", () => client.from("synthetic").select("id").retry(false)));
  expect(result.error).toMatchObject({ code: "DATABASE_TIMEOUT" }); expect(result.allClosed).toBe(true); expect(result.count).toBe(1);
});
it("T18 actual SDK ignores large Retry-After when BankOS disables read retries (L2: fields reported separately)", async () => {
  handler = (_req, res) => { res.setHeader("Retry-After", "86400"); json(res, { message: "synthetic unavailable" }, 503); };
  // Wire capture as observed by the client below the SDK.
  const wire: Array<{ status: number; retryAfter: string | null }> = [];
  const client = createClient(origin, "synthetic-key", { auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => { const r = await deadlineFetch(input, init); wire.push({ status: r.status, retryAfter: r.headers.get("retry-after") }); return r; } } });
  let envelope: { data: unknown; error: unknown; status: number } | undefined;
  const result = await measured("T18", 2000, 150, async () => {
    envelope = await runBounded(Deadline.after(2000), 150, "DATABASE_TIMEOUT", () => client.from("synthetic").select("id").retry(false));
  });
  await sleep(1100);
  const entry = metrics.at(-1)!;
  Object.assign(entry, {
    verificationResult: "PASS: one request, no retry despite Retry-After: 86400",
    httpStatus: envelope?.status, wire,
    sdkRepresentation: envelope && { kind: "resolved error envelope (not thrown)", success: (envelope as { success?: unknown }).success,
      dataIsNull: envelope.data === null, errorMessage: (envelope.error as { message?: unknown } | null)?.message },
    requestCountAfterObservation: requests.length, retryHeaderCount: requests.filter((x) => x.retry !== undefined).length,
  });
  expect(result.error).toBeUndefined(); expect(envelope?.status).toBe(503); expect(envelope?.data).toBeNull();
  expect(envelope?.error).toMatchObject({ message: "synthetic unavailable" });
  expect(wire).toEqual([{ status: 503, retryAfter: "86400" }]);
  expect(result.count).toBe(1); expect(result.elapsed).toBeLessThan(500);
  expect(requests).toHaveLength(1); expect(requests[0].retry).toBeUndefined();
});
it("T19 accepted synthetic mutation with lost response is unconfirmed and never replayed", async () => {
  let accepted = 0;
  handler = (req) => { req.resume(); req.on("end", () => { accepted++; }); };
  const client = db();
  const result = await measured("T19", 40_000, 4000, () => withItemDeadline(true, () => persistPlaidAccounts({
    supabase: client, userId: "synthetic-user", plaidItemUuid: "synthetic-item", accounts: [], snapshotTime: new Date().toISOString(), leaseToken: "synthetic-lease", expectedCursor: null,
  })));
  expect(result.error).toMatchObject({ name: "AccountCommitUnconfirmedError" }); expect(accepted).toBe(1);
  expect(result.allClosed).toBe(true); expect(result.count).toBe(1);
});

it("T17/Auth actual getUser HTTP waiting is bounded before headers", async () => {
  handler = () => {};
  const result = await measured("T17/Auth", 2000, 150, () => runBounded(Deadline.after(2000), 150, "DATABASE_TIMEOUT", async () => {
    const client = db(); return client.auth.getUser("synthetic-jwt");
  }));
  expect(result.error).toMatchObject({ code: "DATABASE_TIMEOUT" }); expect(result.allClosed).toBe(true); expect(result.count).toBe(1);
});

it("T11 actual SDK success clears every injected BankOS deadline timer", async () => {
  const live = new Set<ReturnType<typeof setTimeout>>();
  const source = {
    now: () => performance.now(),
    setTimer: (callback: () => void, ms: number) => { const timer = setTimeout(callback, ms); live.add(timer); return timer; },
    clearTimer: (timer: ReturnType<typeof setTimeout>) => { clearTimeout(timer); live.delete(timer); },
  };
  const client = plaid();
  const result = await measured("T11/instrumented", 2000, 150, () => runBounded(Deadline.after(2000, source), 150, "PROVIDER_TIMEOUT", (signal, timeout) => client.accountsGet({ access_token: "synthetic" }, { signal, timeout })));
  expect(result.error).toBeUndefined(); expect(live.size).toBe(0);
  metrics.at(-1)!.remainingDeadlineTimers = live.size;
});
it("T12 installed Axios honors the per-method timeout independently of our signal", async () => {
  handler = () => {}; const client = plaid();
  const result = await measured("T12/timeout-override", 2000, 80, () => client.itemGet({ access_token: "synthetic" }, { timeout: 80 }));
  expect(result.error).toMatchObject({ code: "ECONNABORTED" }); expect(result.elapsed).toBeLessThan(1500);
  expect(result.allSocketsClosed).toBe(true); expect(result.count).toBe(1);
});

// ---------------------------------------------------------------------------
// F1 corrections: focused transport cases for the changed boundaries.
// ---------------------------------------------------------------------------
async function signingKey(kid: string) {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = await exportJWK(publicKey);
  const served = { ...jwk, kid, alg: "ES256", use: "sig", created_at: Math.floor(Date.now() / 1000) - 60, expired_at: null };
  const sign = (body: string) => new SignJWT({ request_body_sha256: createHash("sha256").update(body).digest("hex") })
    .setProtectedHeader({ alg: "ES256", kid, typ: "JWT" }).setIssuedAt().sign(privateKey);
  return { served, sign };
}
function bodyOf(req: IncomingMessage) {
  return new Promise<string>((resolve) => { const chunks: Buffer[] = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => resolve(Buffer.concat(chunks).toString())); });
}

it("T20 key-cache refresh after monotonic expiry times out through the actual SDK and never falls back to the stale key", async () => {
  const kid = "synthetic-kid-t20";
  const key = await signingKey(kid);
  let mode: "serve" | "stall" = "serve";
  handler = (req, res) => {
    expect(req.url).toBe("/webhook_verification_key/get");
    if (mode === "serve") json(res, { key: key.served, request_id: "synthetic" });
  };
  const body = '{"item_id":"x"}';
  const header = await key.sign(body);
  const real = performance.now.bind(performance);
  let offset = 0;
  const spy = vi.spyOn(performance, "now").mockImplementation(() => real() + offset);
  try {
    expect(await withRouteDeadline(true, () => verifyPlaidWebhook({ rawBody: new TextEncoder().encode(body), plaidVerificationHeader: header }))).toBe(true);
    expect(await withRouteDeadline(true, () => verifyPlaidWebhook({ rawBody: body, plaidVerificationHeader: header }))).toBe(true);
    expect(requests).toHaveLength(1); // cached within freshness
    offset += KEY_POLICY.freshMs; // monotonic expiry of the cached entry
    mode = "stall";
    const result = await measured("T20", LIMITS.webhook.route, LIMITS.webhook.preparation,
      () => withRouteDeadline(true, () => verifyPlaidWebhook({ rawBody: body, plaidVerificationHeader: header })));
    expect(result.error).toBeInstanceOf(WebhookVerificationUnavailable);
    expect(result.elapsed).toBeGreaterThan(LIMITS.webhook.preparation - 200);
    expect(result.elapsed).toBeLessThan(LIMITS.webhook.route);
    expect(requests).toHaveLength(2); expect(requests[1].closed).toBeDefined();
    // No stale fallback: the next verification must refetch.
    mode = "serve";
    expect(await withRouteDeadline(true, () => verifyPlaidWebhook({ rawBody: body, plaidVerificationHeader: header }))).toBe(true);
    expect(requests).toHaveLength(3);
    Object.assign(metrics.at(-1)!, { verificationResult: "503-class (WebhookVerificationUnavailable)", keyRequests: 3, staleFallback: false });
  } finally { spy.mockRestore(); }
});

it.each(["stalled", "oversized"])("T21 incoming %s request body over a real socket is bounded by the route (M1)", async (mode) => {
  let outcome: unknown;
  let serverDone!: () => void;
  const done = new Promise<void>((resolve) => { serverDone = resolve; });
  let incomingClosed: number | undefined;
  handler = (req, res) => {
    req.socket.once("close", () => { incomingClosed = performance.now(); });
    const request = new Request(`${origin}/body`, { method: "POST", body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: "half" } as RequestInit);
    withRouteDeadline(true, () => readRequestBytes(request, 64 * 1024))
      .then(() => { outcome = "complete"; res.end(); }, (error: unknown) => {
        outcome = error;
        if (!res.destroyed) { res.writeHead(error instanceof RequestBodyError ? error.status : 503); res.end(); }
      })
      .finally(serverDone);
  };
  const start = performance.now();
  const client = http.request(`${origin}/body`, { method: "POST", headers: { "transfer-encoding": "chunked" } });
  client.on("error", () => {});
  const clientStatus = new Promise<number | string>((resolve) => { client.on("response", (r) => { r.resume(); resolve(r.statusCode ?? 0); }); client.on("close", () => resolve("closed")); });
  if (mode === "stalled") client.write("{");
  else { const chunk = Buffer.alloc(16 * 1024, 0x20); for (let i = 0; i < 5; i++) client.write(chunk); }
  await done;
  const elapsed = performance.now() - start;
  const status = await Promise.race([clientStatus, sleep(500).then(() => "pending")]);
  client.destroy(); await sleep(50);
  if (mode === "stalled") {
    expect(outcome).toBeInstanceOf(DeadlineError);
    expect(elapsed).toBeGreaterThan(LIMITS.webhook.preparation - 200); expect(elapsed).toBeLessThan(LIMITS.webhook.route);
  } else {
    expect(outcome).toMatchObject({ name: "RequestBodyError", status: 413 });
    expect(elapsed).toBeLessThan(1000);
  }
  metrics.push({ id: `T21/${mode}`, elapsedMs: elapsed, outcome: outcome instanceof Error ? outcome.name : outcome,
    httpStatusSeenByClient: status, serverRequests: requests.length,
    // Observation only: in Next.js the body may be cloned/teed, so cancelling the
    // route's reader does not guarantee socket closure (documented limitation).
    incomingSocketClosedBeforeClientDestroyMs: incomingClosed === undefined || incomingClosed > start + elapsed + 500 ? null : incomingClosed - start });
});

it.each(["observe", "authorize"] as const)("T22 H1: event-loop stall after a real PostgREST commit response (%s policy)", async (policy) => {
  let accepted = 0;
  handler = async (req, res) => { await bodyOf(req); accepted++; json(res, true); };
  const client = db();
  let settledAfterMs = 0;
  const start = performance.now();
  // Parent 2000 ms, request cap 200 ms: the operation deadline is the cap.
  const result = await measured(`T22/${policy}`, 2000, 200, () => runBounded(Deadline.after(2000), 200, "DATABASE_TIMEOUT",
    () => client.rpc("synthetic_commit", {}).retry(false).then((envelope) => {
      // The response is complete; then the event loop stalls past the deadline.
      const stallUntil = start + 400; while (performance.now() < stallUntil) { /* busy */ }
      settledAfterMs = performance.now() - start;
      return envelope;
    }), undefined, { policy }));
  expect(accepted).toBe(1); expect(result.count).toBe(1);
  expect(settledAfterMs).toBeGreaterThan(200);
  if (policy === "observe") expect(result.error).toBeUndefined(); // the first observed event was the settlement
  else expect(result.error).toMatchObject({ code: "DATABASE_TIMEOUT" }); // a read authorized only before the deadline
  Object.assign(metrics.at(-1)!, { policy, synthetic: "synthetic HTTP response; not a PostgreSQL commit", settledAfterMs,
    outcome: policy === "observe" ? "confirmed result kept (no false timeout)" : "expired (fulfilment observed at/after deadline)" });
});

it("T23 malformed empty 200 lease acquisition triggers same-token cleanup and no provider work (M4)", async () => {
  const seen: Array<{ kind: string; token?: string | null; query?: string }> = [];
  handler = async (req, res) => {
    if (!req.url?.startsWith("/rest/v1/plaid_items")) { seen.push({ kind: `unexpected ${req.url}` }); res.writeHead(500); res.end(); return; }
    const body = JSON.parse(await bodyOf(req));
    if (body.sync_lock_token !== null) { seen.push({ kind: "lease", token: body.sync_lock_token }); res.writeHead(200, { "content-type": "application/json" }); res.end(""); return; }
    const query = decodeURIComponent(req.url);
    seen.push({ kind: "unlock", query }); json(res, [{ id: ITEM_UUID }]);
  };
  const result = await measured("T23", 8000, 2000, () => withRouteDeadline(true, () => syncPlaidItem({
    supabase: db(), plaidClient: plaid(), userId: "synthetic-user", plaidItemUuid: ITEM_UUID, accessToken: "synthetic", refreshAccount: true,
  })));
  expect(result.error).toMatchObject({ name: "LeaseAcquisitionUnconfirmedError" });
  expect(seen.map((x) => x.kind)).toEqual(["lease", "unlock"]);
  expect(seen[1].query).toContain(`sync_lock_token=eq.${seen[0].token}`);
  expect(result.allClosed).toBe(true);
  Object.assign(metrics.at(-1)!, { leaseHttpStatus: 200, leaseBody: "empty", classification: "unconfirmed", cleanup: "same-token unlock confirmed", providerRequests: 0 });
});

it.each([
  { name: "object instead of array", lookup: { id: ITEM_UUID, user_id: "synthetic-user", plaid_item_id: "synthetic-item", status: "active" } },
  { name: "empty body", lookup: "" },
])("T24 malformed webhook Item lookup ($name) is a retryable 503 through the actual route, SDKs and verifier", async ({ name, lookup }) => {
  const { POST } = await import("@/app/api/plaid/webhook/route");
  const { NextRequest } = await import("next/server");
  Object.assign(process.env, { NEXT_PUBLIC_SUPABASE_URL: origin, SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-key" });
  const kid = `synthetic-kid-t24-${name.length}`;
  const key = await signingKey(kid);
  const paths: string[] = [];
  handler = (req, res) => {
    paths.push(req.url ?? "");
    if (req.url === "/webhook_verification_key/get") return json(res, { key: key.served, request_id: "synthetic" });
    if (req.url?.startsWith("/rest/v1/plaid_items") && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" }); res.end(typeof lookup === "string" ? lookup : JSON.stringify(lookup)); return;
    }
    res.writeHead(500); res.end();
  };
  const raw = JSON.stringify({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: "synthetic-item" });
  const header = await key.sign(raw);
  let status = 0; let retryAfter: string | null = null;
  const result = await measured(`T24/${name}`, 8000, 2000, async () => {
    const response = await POST(new NextRequest(`${origin}/api/plaid/webhook`, { method: "POST", body: raw, headers: { "plaid-verification": header, "content-type": "application/json" } }));
    status = response.status; retryAfter = response.headers.get("retry-after");
  });
  expect(result.error).toBeUndefined();
  expect(status).toBe(503); expect(retryAfter).toBe("30");
  expect(paths.map((p) => p.split("?")[0])).toEqual(["/webhook_verification_key/get", "/rest/v1/plaid_items"]);
  Object.assign(metrics.at(-1)!, { httpStatus: status, retryAfter, verificationResult: "verified (synthetic key)", lookupResult: "unconfirmed", mutations: 0, providerSync: 0 });
});
