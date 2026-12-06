/**
 * F1.6 Stage A (A3): wire-404 normalization through the ACTUAL installed
 * supabase-js/postgrest-js on every outcome-bearing F1 statement, against an
 * isolated loopback server. Genuine success shapes stay accepted.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import type { Configuration } from "plaid";

const loopback = vi.hoisted(() => ({ origin: "" }));
vi.mock("@/app/api/plaid/lib/plaid.helper", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/app/api/plaid/lib/plaid.helper")>();
  return { ...actual, createPlaidClient: () => {
    const client = actual.createPlaidClient();
    (client as unknown as { configuration: Configuration }).configuration.basePath = loopback.origin;
    return client;
  } };
});
import { Deadline, deadlineFetch, runBounded } from "@/features/plaid/server/deadline";
import { unlockLease } from "@/features/plaid/server/unlockRelase";
import { recordItemError } from "@/features/plaid/server/recordItemError";
import { recordSyncFailure } from "@/features/plaid/server/recordSyncFailure";
import { persistSyncResult, SyncCommitUnconfirmedError } from "@/features/plaid/server/db";
import { persistPlaidAccounts } from "@/features/plaid/server/persitstPlaidAccounts";
import { AccountCommitUnconfirmedError } from "@/features/plaid/server/rpcCommitOutcome";
import { DatabaseOutcomeUnconfirmedError } from "@/features/plaid/server/rowResponse";

if (process.env.BANKOS_LOOPBACK_TESTS !== "1" || readFileSync("/proc/net/route", "utf8").trim().split("\n").length !== 1)
  throw new Error("Isolated loopback network required");

const ITEM = "00000000-0000-4000-8000-0000000000a1";
type Reply = { status: number; body: string };
let reply: (req: IncomingMessage) => Reply;
let wire: Array<{ method: string; path: string; status: number; body: string }>;
const metrics: object[] = [];
const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
  for await (const chunk of req) void chunk;
  const r = reply(req);
  wire.push({ method: req.method ?? "", path: (req.url ?? "").split("?")[0], status: r.status, body: r.body });
  res.writeHead(r.status, r.body === "" ? {} : { "content-type": "application/json" }); res.end(r.body);
});
let origin = "";
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No port");
  origin = `http://127.0.0.1:${address.port}`; loopback.origin = origin;
  Object.assign(process.env, { NEXT_PUBLIC_SUPABASE_URL: origin, SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-key",
    PLAID_CLIENT_ID: "synthetic-client", PLAID_SECRET: "synthetic-secret", PLAID_ENV: "sandbox" });
});
afterAll(async () => {
  server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
  if (process.env.BANKOS_TRANSPORT_EVIDENCE) writeFileSync(process.env.BANKOS_TRANSPORT_EVIDENCE + ".m4-routes.json", JSON.stringify(metrics, null, 2), { mode: 0o600 });
});
beforeEach(() => { wire = []; vi.spyOn(console, "error").mockImplementation(() => {}); });
const db = () => createClient(origin, "synthetic-key", { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: deadlineFetch } });
type Outcome = { value?: unknown; error?: unknown };
const outcome = (p: Promise<unknown>): Promise<Outcome> => p.then((value) => ({ value }), (error: unknown) => ({ error }));
function record(id: string, result: { value?: unknown; error?: unknown }, classification: string) {
  const error = result.error as { name?: string } | undefined;
  metrics.push({ id, wire: wire.map(({ method, path, status, body }) => ({ method, path, status, body })), requests: wire.length,
    application: error ? `throws ${error.name}` : `returns ${JSON.stringify(result.value)}`, classification });
}

it.each([
  { wireStatus: 404, body: "[]", expected: "unconfirmed" },
  { wireStatus: 404, body: `[{"id":"${ITEM}"}]`, expected: "unconfirmed" },
  { wireStatus: 200, body: "[]", expected: "no-match" },
  { wireStatus: 200, body: `[{"id":"${ITEM}"}]`, expected: "released" },
])("A3 unlock: wire $wireStatus $body -> $expected", async ({ wireStatus, body, expected }) => {
  reply = () => ({ status: wireStatus, body });
  const result = await outcome(unlockLease({ plaidItemUuid: ITEM, userId: "user", supabase: db(), token: "attempted" }));
  if (expected === "unconfirmed") expect(result).toMatchObject({ error: { message: expect.stringMatching(/release/) } });
  else expect(result).toEqual({ value: expected === "released" });
  expect(wire).toHaveLength(1);
  record(`unlock/${wireStatus}/${body.length}`, result, expected);
});

it.each([
  { wireStatus: 404, body: "[]", expected: "unconfirmed" },
  { wireStatus: 404, body: "", expected: "unconfirmed" },
  { wireStatus: 200, body: "[]", expected: "no-match" },
])("A3 recordItemError: wire $wireStatus '$body' -> $expected", async ({ wireStatus, body, expected }) => {
  reply = () => ({ status: wireStatus, body });
  const result = await outcome(recordItemError({ supabase: db(), userId: "user", plaidItemUuid: ITEM }));
  if (expected === "unconfirmed") expect(result.error).toBeInstanceOf(DatabaseOutcomeUnconfirmedError);
  else expect(result).toEqual({ value: false });
  expect(wire).toHaveLength(1);
  record(`recordItemError/${wireStatus}/${body.length}`, result, expected);
});

const syncArgs = { userId: "user", itemUuid: ITEM, leaseToken: "lease", expectedCursor: null, cursor: "next", added: [], modified: [], removed: [] };
it.each([
  { wireStatus: 404, body: "", expected: "unconfirmed" },
  { wireStatus: 404, body: "[]", expected: "unconfirmed" },
  { wireStatus: 200, body: "[]", expected: "unconfirmed" },
  { wireStatus: 400, body: '{"code":"P0001","message":"Plaid sync lease is not held","details":null,"hint":null}', expected: "rejected" },
  { wireStatus: 400, body: '{"code":"PGRST100","message":"parse","details":null,"hint":null}', expected: "unconfirmed" },
  { wireStatus: 204, body: "", expected: "success" },
])("A3 transaction commit (void RPC): wire $wireStatus '$body' -> $expected, exactly one POST", async ({ wireStatus, body, expected }) => {
  reply = () => ({ status: wireStatus, body });
  const result = await outcome(persistSyncResult(syncArgs));
  if (expected === "success") expect(result).toEqual({ value: { success: true, message: "Successfully updated database" } });
  else if (expected === "rejected") expect(result).toMatchObject({ error: { message: "Atomic Plaid sync commit failed" } });
  else expect(result.error).toBeInstanceOf(SyncCommitUnconfirmedError);
  expect(wire.map((w) => `${w.method} ${w.path}`)).toEqual(["POST /rest/v1/rpc/commit_plaid_sync"]);
  record(`commit_plaid_sync/${wireStatus}/${body.length}`, result, expected);
});

const accountArgs = { userId: "user", plaidItemUuid: ITEM, accounts: [], snapshotTime: "2026-12-05T00:00:00Z", leaseToken: "lease", expectedCursor: null };
it.each([
  { wireStatus: 404, body: "[]", expected: "unconfirmed" },
  { wireStatus: 404, body: "true", expected: "unconfirmed" },
  { wireStatus: 204, body: "", expected: "unconfirmed" },
  { wireStatus: 200, body: "false", expected: "fenced" },
  { wireStatus: 200, body: "true", expected: "success" },
])("A3 account commit: wire $wireStatus '$body' -> $expected", async ({ wireStatus, body, expected }) => {
  reply = () => ({ status: wireStatus, body });
  const result = await outcome(persistPlaidAccounts({ supabase: db(), ...accountArgs }));
  if (expected === "success") expect(result).toEqual({ value: undefined });
  else if (expected === "fenced") expect(result.error).toMatchObject({ name: "AccountFencingRejectedError" });
  else expect(result.error).toBeInstanceOf(AccountCommitUnconfirmedError);
  expect(wire).toHaveLength(1);
  record(`commit_plaid_accounts/${wireStatus}/${body.length}`, result, expected);
});

it.each([
  { wireStatus: 404, body: "true", expected: "unconfirmed" },
  { wireStatus: 404, body: "", expected: "unconfirmed" },
  { wireStatus: 200, body: "true", expected: "recorded" },
])("A3 failure recording: wire $wireStatus '$body' -> $expected", async ({ wireStatus, body, expected }) => {
  reply = () => ({ status: wireStatus, body });
  const result = await outcome(recordSyncFailure({ supabase: db(), userId: "user", plaidItemUuid: ITEM, leaseToken: "lease",
    expectedCursor: null, errorCode: "PROVIDER_TIMEOUT", requiresUpdate: false }));
  if (expected === "recorded") expect(result).toEqual({ value: true });
  else expect(result.error).toBeInstanceOf(Error);
  expect(wire).toHaveLength(1);
  record(`record_plaid_sync_failure/${wireStatus}/${body.length}`, result, expected);
});

async function signedWebhook(body: string) {
  // A fresh kid per case: the verifier caches keys by kid for five minutes.
  const kid = `synthetic-kid-${crypto.randomUUID()}`;
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const served = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig", created_at: Math.floor(Date.now() / 1000) - 60, expired_at: null };
  const header = await new SignJWT({ request_body_sha256: createHash("sha256").update(body).digest("hex") })
    .setProtectedHeader({ alg: "ES256", kid, typ: "JWT" }).setIssuedAt().sign(privateKey);
  return { served, header };
}
it.each([
  { name: "lookup 404 []", code: "SYNC_UPDATES_AVAILABLE", type: "TRANSACTIONS", lookup: { status: 404, body: "[]" }, ack: null },
  { name: "lookup 404 [row]", code: "SYNC_UPDATES_AVAILABLE", type: "TRANSACTIONS", lookup: { status: 404, body: "ROW" }, ack: null },
  { name: "revoke ack 404 []", code: "USER_PERMISSION_REVOKED", type: "ITEM", lookup: { status: 200, body: "ROW" }, ack: { status: 404, body: "[]" } },
  { name: "repair ack 404 ''", code: "LOGIN_REPAIRED", type: "ITEM", lookup: { status: 200, body: "ROW" }, ack: { status: 404, body: "" } },
])("A3 webhook $name through the actual route is a retryable 503, never 200", async ({ code, type, lookup, ack }) => {
  const { POST } = await import("@/app/api/plaid/webhook/route");
  const { NextRequest } = await import("next/server");
  const raw = JSON.stringify({ webhook_type: type, webhook_code: code, item_id: "provider-item" });
  const key = await signedWebhook(raw);
  const row = JSON.stringify([{ id: ITEM, user_id: "user", plaid_item_id: "provider-item", status: "active" }]);
  reply = (req) => {
    if (req.url === "/webhook_verification_key/get") return { status: 200, body: JSON.stringify({ key: key.served, request_id: "synthetic" }) };
    const r = req.method === "GET" ? lookup : ack ?? { status: 500, body: "" };
    return { status: r.status, body: r.body === "ROW" ? row : r.body };
  };
  const response = await POST(new NextRequest(`${origin}/api/plaid/webhook`, { method: "POST", body: raw, headers: { "plaid-verification": key.header } }));
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("30");
  expect(wire.filter((w) => w.path.startsWith("/rest/v1/")).length).toBe(ack ? 2 : 1);
  record(`webhook/${code}/${lookup.status}`, { value: response.status }, "retryable 503");
});

it.each(["unbounded", "bounded"])("A3 concurrent statements keep independent outcomes, %s (no shared last-response state)", async (mode) => {
  reply = (req) => req.url?.includes("eq.a") ? { status: 404, body: "[]" } : { status: 200, body: "[]" };
  const client = db();
  const run = <T>(task: () => PromiseLike<T>) => mode === "bounded"
    ? runBounded(Deadline.after(3000), 2000, "DATABASE_TIMEOUT", task) : Promise.resolve(task());
  const [a, b] = await Promise.all([
    run(() => client.from("plaid_items").select("id").eq("id", "a").retry(false)),
    run(() => client.from("plaid_items").select("id").eq("id", "b").retry(false)),
  ]);
  expect(a).toMatchObject({ status: 404, data: null }); expect(a.error).not.toBeNull();
  expect(b).toMatchObject({ status: 200, data: [], error: null });
});
