/**
 * F1.6 Stage C: real PostgreSQL 17 + real PostgREST 14.5 (disposable, network
 * namespace without external routes), actual installed supabase-js/postgrest-js,
 * actual Plaid SDK against a synthetic loopback provider, and an in-process
 * fault-injection proxy in front of PostgREST. Independent verification uses
 * separate psql sessions. Synthetic users, Items, tokens and transactions only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { SignJWT, generateKeyPair, exportJWK } from "jose";
import type { Configuration } from "plaid";

const loopback = vi.hoisted(() => ({ plaid: "", user: "" }));
vi.mock("@/app/api/plaid/lib/plaid.helper", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/app/api/plaid/lib/plaid.helper")>();
  return { ...actual, createPlaidClient: () => {
    const client = actual.createPlaidClient();
    (client as unknown as { configuration: Configuration }).configuration.basePath = loopback.plaid;
    return client;
  } };
});
// Supabase Auth is out of scope here (no GoTrue in the disposable stack): the
// exchange route's authenticated user is a synthetic auth.users row.
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: loopback.user } }, error: null }) },
  }),
}));
// C05b only: a controlled synchronous stall (unmetered CPU time) for one marked transaction.
const STALL_MARKER = "F16 CPU STALL";
const stall = vi.hoisted(() => ({ ms: 0 }));
vi.mock("@/lib/transactions.helper", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transactions.helper")>();
  return { ...actual, normalizeCategory: (input: Parameters<typeof actual.normalizeCategory>[0]) => {
    if (stall.ms > 0 && input.merchantName === "F16 CPU STALL") { const until = performance.now() + stall.ms; while (performance.now() < until) { /* stall */ } }
    return actual.normalizeCategory(input);
  } };
});

import { createPlaidClient } from "@/app/api/plaid/lib/plaid.helper";
import { createServerRoleClient } from "@/lib/supabase/server-role";
import { withRouteDeadline, withItemDeadline, Deadline, deadlineFetch } from "@/features/plaid/server/deadline";
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";
import { aquireSyncLease } from "@/features/plaid/server/syncLease";
import { unlockLease } from "@/features/plaid/server/unlockRelase";
import { recordSyncFailure } from "@/features/plaid/server/recordSyncFailure";
import { persistSyncResult } from "@/features/plaid/server/db";
import { persistPlaidAccounts } from "@/features/plaid/server/persitstPlaidAccounts";
import { classifyRows } from "@/features/plaid/server/rowResponse";
import { createClient } from "@supabase/supabase-js";

if (process.env.BANKOS_DB_TESTS !== "1") throw new Error("Run only with the F1.6 disposable-database runner");
if (readFileSync("/proc/net/route", "utf8").trim().split("\n").length !== 1) throw new Error("External routes present");
const REST = process.env.F16_REST_UPSTREAM!;
const JWT_SECRET = new TextEncoder().encode(process.env.F16_JWT_SECRET!);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const run = promisify(execFile);

// ---------------------------------------------------------------- psql ----
async function sql(query: string): Promise<string> {
  const { stdout } = await run("psql", ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", query], { encoding: "utf8" });
  return stdout.trim();
}
async function sqlJson<T = Record<string, unknown>>(query: string): Promise<T> { return JSON.parse((await sql(query)) || "null"); }
/** A separate long-lived PostgreSQL session for explicit row locking. */
function session() {
  const proc = spawn("psql", ["-X", "-qAt", "-v", "ON_ERROR_STOP=1"], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  proc.stdout.on("data", (d) => { out += d; });
  proc.stderr.on("data", (d) => { out += d; });
  return {
    async exec(statement: string) {
      const marker = `m${randomUUID().slice(0, 8)}`;
      proc.stdin.write(`${statement}\nselect '${marker}';\n`);
      for (let i = 0; i < 1000 && !out.includes(marker); i++) await sleep(5);
      if (!out.includes(marker)) throw new Error(`psql session did not complete: ${out.slice(-300)}`);
      return out;
    },
    async close() { proc.stdin.end(); await new Promise((resolve) => proc.once("exit", resolve)); },
  };
}

// ------------------------------------------------------------ fixtures ----
type Fixture = { name: string; user: string; item: string; provider: string; accessToken: string };
async function fixture(name: string, o: { cursor?: string | null; status?: string; lastError?: string | null; accounts?: string[];
  lockToken?: string | null; lockLive?: boolean } = {}): Promise<Fixture> {
  const user = randomUUID(); const item = randomUUID();
  const provider = `f16-${name}-${item.slice(0, 8)}`; const accessToken = `synthetic-access-${item}`;
  const q = (v: string | null | undefined) => v === null || v === undefined ? "null" : `'${v}'`;
  const lockExpiry = o.lockToken ? (o.lockLive === false ? "now() - interval '1 second'" : "now() + interval '5 minutes'") : "null";
  await sql(`insert into auth.users (id, aud, role, email, created_at, updated_at) values ('${user}','authenticated','authenticated','${user}@f16.invalid', now(), now());
    insert into public.plaid_items (id, user_id, plaid_item_id, institution_name, status, transactions_cursor, last_sync_error, sync_lock_token, sync_lock_expires_at)
      values ('${item}','${user}','${provider}','F16 Synthetic Bank',${q(o.status ?? "active")},${q(o.cursor === undefined ? "c0" : o.cursor)},${q(o.lastError)},${q(o.lockToken)},${lockExpiry});
    insert into public.plaid_item_secrets (plaid_item_id, access_token) values ('${item}','${accessToken}');
    ${(o.accounts ?? []).map((a) => `insert into public.accounts (user_id, plaid_item_id, plaid_account_id, type, name, currency) values ('${user}','${item}','${a}','depository','Synthetic ${a}','CAD');`).join("\n")}`);
  return { name, user, item, provider, accessToken };
}
async function state(f: Fixture) {
  return sqlJson(`select json_build_object(
    'item', (select json_build_object('status', status, 'cursor', transactions_cursor, 'last_sync_status', last_sync_status,
      'last_sync_error', last_sync_error, 'lock_token', sync_lock_token, 'lock_live', sync_lock_expires_at > now(), 'last_sync_at_set', last_sync_at is not null)
      from public.plaid_items where id='${f.item}'),
    'accounts', (select coalesce(json_agg(json_build_object('id', plaid_account_id, 'name', name, 'active', is_active, 'balance', current_balance) order by plaid_account_id), '[]') from public.accounts where plaid_item_id='${f.item}'),
    'transactions', (select coalesce(json_agg(json_build_object('id', plaid_transaction_id, 'amount', amount, 'pending', pending, 'removed', is_removed) order by plaid_transaction_id), '[]') from public.transactions where plaid_item_id='${f.item}'),
    'categories', (select count(*) from public.categories where user_id='${f.user}'),
    'secrets', (select count(*) from public.plaid_item_secrets where plaid_item_id='${f.item}'))`);
}

// ------------------------------------------------ fault-injection proxy ----
type Exchange = { seq: number; method: string; resource: string; query: string; request: unknown; upstreamStatus?: number;
  upstreamBody?: unknown; delivered: string; clientClosedMs?: number; upstreamMs?: number; arrivedDuring: string | null;
  attribution: string; lateAfterClose: boolean; arrivedAtMs: number };
type Rule = { match: (e: Exchange) => boolean; action: "suppress"; remaining: number };
let exchanges: Exchange[] = [];
let rules: Rule[] = [];
const held = new Set<ServerResponse>();
const SENSITIVE = new Set(["p_access_token", "access_token"]);
function redact(raw: string): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw, (k, v) => SENSITIVE.has(k) ? "<synthetic-redacted>" : v); } catch { return `<${raw.length} bytes>`; }
}
const proxy = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
  // Ownership is decided from the case active when the request ARRIVED, never
  // from whichever case is current once the body has been read.
  const arrival = activeTrace; const started = performance.now();
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks);
  const url = new URL(req.url!, "http://proxy");
  const { owner, attribution } = attribute(arrival, decodeURIComponent(url.search) + raw.toString());
  const e: Exchange = { seq: (owner?.wire.length ?? orphans.wire.length) + 1, method: req.method!, resource: url.pathname.replace("/rest/v1", ""),
    query: decodeURIComponent(url.search), request: redact(raw.toString()), delivered: "pending", arrivedDuring: arrival?.id ?? null,
    attribution, lateAfterClose: owner ? owner.closedAt !== undefined : true, arrivedAtMs: Math.round(started) };
  (owner?.wire ?? orphans.wire).push(e);
  // Client disconnect is propagated upstream exactly like a direct connection.
  const upstreamAbort = new AbortController();
  res.on("close", () => { if (!res.writableEnded) { e.clientClosedMs = Math.round(performance.now() - started); upstreamAbort.abort(); } });
  // Fault rules belong to the active case: a late event can never consume them.
  const rule = owner && owner === activeTrace ? rules.find((r) => r.remaining > 0 && r.match(e)) : undefined; if (rule) rule.remaining -= 1;
  if (!url.pathname.startsWith("/rest/v1/")) { res.writeHead(404); res.end(); return; }
  const headers: Record<string, string> = {};
  for (const h of ["authorization", "apikey", "content-type", "prefer", "accept", "accept-profile", "content-profile"]) {
    const v = req.headers[h]; if (typeof v === "string") headers[h] = v;
  }
  try {
    const upstream = await fetch(REST + url.pathname.slice("/rest/v1".length) + url.search, {
      method: req.method, headers, body: ["GET", "HEAD"].includes(req.method!) ? undefined : raw,
      // A suppressed response must still let the real mutation finish upstream.
      signal: rule ? undefined : upstreamAbort.signal,
    });
    const body = await upstream.text();
    e.upstreamStatus = upstream.status; e.upstreamBody = redact(body) ?? ""; e.upstreamMs = Math.round(performance.now() - started);
    if (rule?.action === "suppress") { e.delivered = "suppressed-after-upstream-response"; held.add(res); return; }
    if (res.destroyed || res.writableEnded) { e.delivered = "client-gone-before-response"; return; }
    const out: Record<string, string> = {};
    upstream.headers.forEach((v, k) => { if (["content-type", "content-range", "preference-applied"].includes(k)) out[k] = v; });
    res.writeHead(upstream.status, out); res.end(body); e.delivered = "delivered";
  } catch {
    e.delivered = upstreamAbort.signal.aborted ? "client-gone-upstream-aborted" : "upstream-transport-error";
    if (!res.destroyed) res.destroy();
  }
});
const suppressOnce = (match: (e: Exchange) => boolean) => rules.push({ match, action: "suppress", remaining: 1 });
const isLease = (e: Exchange) => e.method === "PATCH" && e.resource === "/plaid_items" && (e.request as { sync_lock_token?: unknown })?.sync_lock_token !== null && (e.request as { status?: unknown })?.status === undefined;
const isUnlock = (e: Exchange) => e.method === "PATCH" && e.resource === "/plaid_items" && (e.request as { sync_lock_token?: unknown })?.sync_lock_token === null && (e.request as { status?: unknown })?.status === undefined;
const rpc = (name: string) => (e: Exchange) => e.resource === `/rpc/${name}`;
const count = (m: (e: Exchange) => boolean) => exchanges.filter(m).length;

// ------------------------------------------------- per-case trace ownership ----
// Each evidence entry owns its wire and provider arrays. An event is attributed
// to the case whose synthetic identifiers (Item/user uuid, provider id, access
// token) it carries; otherwise to the case active at arrival. Events reaching a
// case after it closed are kept in that case and flagged lateAfterClose; events
// with no owner are kept in a separate orphan record, never in another case.
type ProviderCall = { seq: number; path: string; arrivedDuring: string | null; attribution: string; lateAfterClose: boolean };
type Trace = { id: string; keys: string[]; wire: Exchange[]; provider: string[]; providerDetail: ProviderCall[]; openedAtMs: number; closedAt?: number };
const traces: Trace[] = [];
let activeTrace: Trace | null = null;
const orphans = { wire: [] as Exchange[], provider: [] as ProviderCall[] };
function attribute(arrival: Trace | null, text: string): { owner: Trace | null; attribution: string } {
  const carries = (t: Trace) => t.keys.some((k) => text.includes(k));
  if (arrival && carries(arrival)) return { owner: arrival, attribution: "arrival+key" };
  for (let i = traces.length - 1; i >= 0; i--) if (carries(traces[i])) return { owner: traces[i], attribution: arrival ? "key (arrived during another case)" : "key (after test)" };
  return arrival ? { owner: arrival, attribution: "arrival (no identifying key)" } : { owner: null, attribution: "orphan" };
}
function closeTrace() {
  if (!activeTrace) return;
  activeTrace.closedAt = Math.round(performance.now());
  const entry = evidence.find((x) => x.trace === activeTrace)!;
  entry.countsAtClose = { rest: activeTrace.wire.length, provider: activeTrace.provider.length,
    restInFlight: activeTrace.wire.filter((w) => w.delivered === "pending").length };
  activeTrace = null;
}

// ------------------------------------------------- synthetic provider ----
type PlaidReply = { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }> | "hang";
let plaidHandlers: Record<string, (body: Record<string, unknown>, n: number) => PlaidReply> = {};
let plaidCalls: string[] = [];
const plaidServer = http.createServer(async (req, res) => {
  const arrival = activeTrace; const handlers = plaidHandlers;
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString();
  const path = req.url ?? "";
  const { owner, attribution } = attribute(arrival, text);
  const call: ProviderCall = { seq: (owner?.providerDetail.length ?? orphans.provider.length) + 1, path, arrivedDuring: arrival?.id ?? null, attribution,
    lateAfterClose: owner ? owner.closedAt !== undefined : true };
  if (owner) { owner.provider.push(path); owner.providerDetail.push(call); } else orphans.provider.push(call);
  // A late call never reaches the next case's handlers.
  const handler = owner === arrival && owner && owner.closedAt === undefined ? handlers[path] : undefined;
  if (!handler) { res.writeHead(500); res.end(); return; }
  const reply = handler(JSON.parse(text || "{}"), owner!.provider.filter((p) => p === path).length);
  if (reply === "hang") return;
  const r = await reply;
  if (res.destroyed) return;
  res.writeHead(r.status ?? 200, { "content-type": "application/json" }); res.end(JSON.stringify(r.body));
});
const plaidError = (code: string, status = 400) => ({ status, body: { error_type: "ITEM_ERROR", error_code: code, error_message: "synthetic", display_message: null, request_id: "synthetic" } });
const account = (id: string, balance = 100) => ({ account_id: id, name: `Synthetic ${id}`, official_name: null, mask: "0001", type: "depository", subtype: "checking",
  balances: { current: balance, available: balance, iso_currency_code: "CAD", unofficial_currency_code: null, limit: null } });
// plaid_transaction_id is globally unique: namespace synthetic ids per run.
const RUN = randomUUID().slice(0, 8);
const tid = (id: string) => `${id}@${RUN}`;
const tx = (id: string, accountId = "acc-1", amount = 12.5) => ({ transaction_id: tid(id), account_id: accountId, amount, pending: false, date: "2026-12-01",
  datetime: null, authorized_date: null, authorized_datetime: null, merchant_name: "Synthetic Merchant", name: "Synthetic purchase", payment_channel: "online",
  personal_finance_category: { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_RESTAURANT" }, location: null, pending_transaction_id: null, iso_currency_code: "CAD" });
const page = (added: unknown[], next: string, hasMore = false) => ({ body: { added, modified: [], removed: [], next_cursor: next, has_more: hasMore, request_id: "synthetic" } });

// ---------------------------------------------------------- evidence ----
const evidence: Array<Record<string, unknown>> = [];
let current: Record<string, unknown> = {};
function begin(id: string, invariant: string, f?: Fixture, keys: string[] = []) {
  closeTrace();
  const trace: Trace = { id, keys: [...(f ? [f.item, f.user, f.provider, f.accessToken] : []), ...keys], wire: [], provider: [], providerDetail: [],
    openedAtMs: Math.round(performance.now()) };
  traces.push(trace); activeTrace = trace;
  // The legacy aliases read by the cases always point at the active case's own arrays.
  exchanges = trace.wire; plaidCalls = trace.provider; rules = []; plaidHandlers = {};
  current = { id, invariant, fixture: f ? { user: f.user, item: f.item, provider: f.provider } : null, steps: [], trace };
  evidence.push(current);
}
const note = (key: string, value: unknown) => { current[key] = value; };
const step = (label: string, value: unknown) => (current.steps as unknown[]).push({ label, value });
function outcome(error: unknown, value?: unknown) {
  if (error === undefined) return { resolved: value };
  const e = error as { name?: string; message?: string; code?: string; originalError?: { name?: string; message?: string; code?: string };
    recordingStatus?: string; accountRefreshStatus?: string; cleanupOutcome?: unknown };
  return { rejected: e.name, message: e.message, code: e.code, originalError: e.originalError && { name: e.originalError.name, message: e.originalError.message, code: e.originalError.code },
    recordingStatus: e.recordingStatus, accountRefreshStatus: e.accountRefreshStatus, cleanupOutcome: e.cleanupOutcome };
}
async function settle<T>(p: Promise<T>) { try { return { value: await p, error: undefined as unknown }; } catch (error) { return { value: undefined, error }; } }

let proxyOrigin = "";
let serviceJwt = "";
const jwt = (claims: Record<string, unknown>) => new SignJWT(claims).setProtectedHeader({ alg: "HS256", typ: "JWT" }).setIssuedAt().setExpirationTime("1h").sign(JWT_SECRET);
beforeAll(async () => {
  for (const s of [proxy, plaidServer]) await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  proxyOrigin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  loopback.plaid = `http://127.0.0.1:${(plaidServer.address() as { port: number }).port}`;
  serviceJwt = await jwt({ role: "service_role", iss: "f16-synthetic" });
  Object.assign(process.env, { NEXT_PUBLIC_SUPABASE_URL: proxyOrigin, SUPABASE_SERVICE_ROLE_KEY: serviceJwt });
});
beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(async () => {
  closeTrace();
  for (const res of held) res.destroy(); held.clear();
  vi.restoreAllMocks();
});
afterAll(async () => {
  for (const s of [proxy, plaidServer]) { s.closeAllConnections(); await new Promise<void>((resolve) => s.close(() => resolve())); }
  // Serialized at the very end so that late events are recorded in their own case.
  const out = evidence.map(({ trace, ...entry }) => {
    const t = trace as Trace | undefined;
    if (!t) return entry;
    const late = t.wire.filter((w) => w.lateAfterClose).length + t.providerDetail.filter((p) => p.lateAfterClose).length;
    const byResource: Record<string, number> = {};
    for (const w of t.wire) byResource[`${w.method} ${w.resource}`] = (byResource[`${w.method} ${w.resource}`] ?? 0) + 1;
    return { ...entry, wire: t.wire, provider: t.provider, providerDetail: t.providerDetail,
      requestCounts: { rest: t.wire.length, provider: t.provider.length, byResource, lateAfterClose: late } };
  });
  out.push({ id: "unattributed-events", invariant: "events carrying no case identifier and arriving outside any case", wire: orphans.wire, providerDetail: orphans.provider });
  if (process.env.F16_EVIDENCE) writeFileSync(process.env.F16_EVIDENCE, JSON.stringify(out, null, 2), { mode: 0o600 });
});
const service = () => createServerRoleClient();
const webhookSync = (f: Fixture, extra: Partial<Parameters<typeof syncPlaidItem>[0]> = {}) =>
  withRouteDeadline(true, () => withItemDeadline(true, () => syncPlaidItem({ supabase: service(), plaidClient: createPlaidClient(), userId: f.user,
    plaidItemUuid: f.item, accessToken: f.accessToken, refreshAccount: false, ...extra })));
const normalSync = (f: Fixture, extra: Partial<Parameters<typeof syncPlaidItem>[0]> = {}, root?: Deadline) =>
  withRouteDeadline(false, () => withItemDeadline(extra.refreshAccount ?? false, () => syncPlaidItem({ supabase: service(), plaidClient: createPlaidClient(),
    userId: f.user, plaidItemUuid: f.item, accessToken: f.accessToken, refreshAccount: false, ...extra })), root);

// =============================================================== cases ====
it("C01 successful baseline: lease, accounts, atomic transactions, cursor, metadata, matching-token unlock", async () => {
  const f = await fixture("c01");
  begin("C01", "successful sync commits accounts and transactions atomically, advances cursor and releases by token", f);
  step("initial", await state(f));
  plaidHandlers = { "/transactions/sync": () => page([tx("c01-t1"), tx("c01-t2", "acc-1", 7)], "c1"), "/accounts/get": () => ({ body: { accounts: [account("acc-1")], item: {}, request_id: "s" } }) };
  const r = await settle(normalSync(f, { refreshAccount: true }));
  note("application", outcome(r.error, r.value));
  const s = await state(f); step("final", s);
  expect(r.value).toEqual({ status: "synced", addedCount: 2, modifiedCount: 0, removedCount: 0 });
  expect(s).toMatchObject({ item: { status: "active", cursor: "c1", last_sync_status: "succeeded", last_sync_error: null, lock_token: null, last_sync_at_set: true },
    accounts: [{ id: "acc-1", active: true, balance: 100 }], transactions: [{ id: tid("c01-t1"), amount: -12.5 }, { id: tid("c01-t2"), amount: -7 }] });
  const lease = exchanges.find(isLease)!; const unlock = exchanges.find(isUnlock)!;
  expect(unlock.query).toContain(`sync_lock_token=eq.${(lease.request as { sync_lock_token: string }).sync_lock_token}`);
  expect(exchanges.map((e) => `${e.method} ${e.resource} ${e.upstreamStatus}`)).toEqual([
    "PATCH /plaid_items 200", "POST /rpc/commit_plaid_accounts 200", "POST /rpc/commit_plaid_sync 204", "PATCH /plaid_items 200"]);
});

it("C02 provider timeout before commit: no transaction dispatch, cursor kept, fenced failure recorded, token cleanup", async () => {
  const f = await fixture("c02", { accounts: ["acc-1"] });
  begin("C02", "provider timeout before commit leaves financial state untouched", f);
  step("initial", await state(f));
  plaidHandlers = { "/transactions/sync": () => "hang" };
  const r = await settle(webhookSync(f));
  note("application", outcome(r.error));
  const s = await state(f); step("final", s);
  expect(r.error).toMatchObject({ recordingStatus: "recorded", cleanupOutcome: { release: "confirmed" } });
  expect(s).toMatchObject({ item: { cursor: "c0", last_sync_status: "failed", lock_token: null }, transactions: [] });
  expect(count(rpc("commit_plaid_sync"))).toBe(0);
  expect(count(rpc("record_plaid_sync_failure"))).toBe(1);
});

it.each([
  { name: "non-progressing cursor", handlers: () => ({ "/transactions/sync": () => page([tx("c03a-t1")], "c0", true) }), webhook: false, code: "SYNC_PAGINATION_LIMIT" },
  { name: "malformed pagination", handlers: () => ({ "/transactions/sync": () => ({ body: { added: [], modified: [], removed: [], next_cursor: "", request_id: "s" } }) }), webhook: false, code: "SYNC_PAGINATION_LIMIT" },
  { name: "timeout on a later page", handlers: () => ({ "/transactions/sync": (_b: Record<string, unknown>, n: number) => n === 1 ? page([tx("c03c-t1")], "p1", true) : "hang" as const }), webhook: true, code: "PROVIDER_TIMEOUT|SYNC_DEADLINE_EXCEEDED" },
  { name: "more than 50 pages", handlers: () => ({ "/transactions/sync": (_b: Record<string, unknown>, n: number) => page([tx(`c03d-t${n}`)], `p${n}`, true) }), webhook: false, code: "SYNC_PAGINATION_LIMIT" },
])("C03 pagination failure ($name): no partial commit, no cursor advancement", async ({ name, handlers, webhook, code }) => {
  const f = await fixture(`c03-${name.length}`, { accounts: ["acc-1"] });
  begin(`C03/${name}`, "incomplete pagination never commits or advances the cursor", f);
  plaidHandlers = handlers() as typeof plaidHandlers;
  const r = await settle(webhook ? webhookSync(f) : normalSync(f));
  note("application", outcome(r.error));
  const s = await state(f); step("final", s);
  const recorded = await sqlJson<{ e: string }>(`select json_build_object('e', last_sync_error) from public.plaid_items where id='${f.item}'`);
  expect(r.error).toMatchObject({ recordingStatus: "recorded" });
  expect(recorded.e).toMatch(new RegExp(`^(${code})$`));
  expect(s).toMatchObject({ item: { cursor: "c0", lock_token: null }, transactions: [] });
  expect(count(rpc("commit_plaid_sync"))).toBe(0);
  const pages = plaidCalls.filter((p) => p === "/transactions/sync").length;
  note("providerPages", pages);
  if (name === "more than 50 pages") expect(pages).toBe(50);
});

it("C04 confirmed account partial success survives transaction retrieval failure and failure recording", async () => {
  const f = await fixture("c04");
  begin("C04", "accounts committed first remain committed; transactions and cursor untouched", f);
  plaidHandlers = { "/accounts/get": () => ({ body: { accounts: [account("acc-1", 250)], item: {}, request_id: "s" } }),
    "/transactions/sync": () => ({ status: 500, body: { error_type: "API_ERROR", error_code: "INTERNAL_SERVER_ERROR", error_message: "synthetic", display_message: null, request_id: "s" } }) };
  const r = await settle(normalSync(f, { refreshAccount: true, refreshAccountsFirst: true }));
  note("application", outcome(r.error));
  const s = await state(f); step("final", s);
  expect(r.error).toMatchObject({ accountRefreshStatus: "succeeded", recordingStatus: "recorded" });
  expect(s).toMatchObject({ item: { cursor: "c0", last_sync_status: "failed", last_sync_error: "INTERNAL_SERVER_ERROR", lock_token: null },
    accounts: [{ id: "acc-1", balance: 250, active: true }], transactions: [] });
  expect(count(rpc("commit_plaid_accounts"))).toBe(1); expect(count(rpc("commit_plaid_sync"))).toBe(0);
});

it("C05a exhausted provider window: the provider is cut at the commit+cleanup reserve; no commit dispatch", async () => {
  const f = await fixture("c05a", { accounts: ["acc-1"] });
  begin("C05a", "provider work cannot consume the commit and cleanup reserves", f);
  plaidHandlers = { "/transactions/sync": async () => { await sleep(600); return page([tx("c05a-t1")], "c1"); } };
  // Root 12000 -> work 11500; reserves commit 8000 + cleanup 3000 leave a 500 ms provider window.
  const r = await settle(normalSync(f, {}, Deadline.after(12_000)));
  note("application", outcome(r.error));
  const s = await state(f); step("final", s);
  expect(r.error).toMatchObject({ originalError: { name: "DeadlineError" }, recordingStatus: "recorded", cleanupOutcome: { release: "confirmed" } });
  expect(count(rpc("commit_plaid_sync"))).toBe(0);
  expect(s).toMatchObject({ item: { cursor: "c0", lock_token: null }, transactions: [] });
});

it("C05b commit admission rejection after an unmetered stall: no commit callback/RPC, no mutation, bounded cleanup", async () => {
  const f = await fixture("c05b", { accounts: ["acc-1"] });
  begin("C05b", "insufficient remaining time refuses the commit before any dispatch", f);
  note("stall", "SYNTHETIC 700 ms synchronous CPU stall inside transaction normalization (between provider completion and commit admission)");
  plaidHandlers = { "/transactions/sync": () => page([tx("c05b-t1"), { ...tx("c05b-t2"), merchant_name: STALL_MARKER }], "c1") };
  stall.ms = 700;
  const r = await settle(normalSync(f, {}, Deadline.after(12_000)));
  stall.ms = 0;
  note("application", outcome(r.error));
  const s = await state(f); step("final", s);
  expect(r.error).toMatchObject({ originalError: { name: "CommitAdmissionError" }, recordingStatus: "recorded", cleanupOutcome: { release: "confirmed" } });
  expect(count(rpc("commit_plaid_sync"))).toBe(0);
  expect(s).toMatchObject({ item: { cursor: "c0", lock_token: null }, transactions: [] });
});

it("C06 confirmed SQL rejection rolls back atomically and is classified as a confirmed failure", async () => {
  const f = await fixture("c06", { accounts: ["acc-1"] });
  begin("C06", "a raised exception (P0001) aborts the whole commit; nothing partial persists", f);
  plaidHandlers = { "/transactions/sync": () => page([tx("c06-t1"), tx("c06-t2", "acc-missing")], "c1") };
  const r = await settle(normalSync(f));
  note("application", outcome(r.error));
  const s = await state(f); step("final", s);
  const commit = exchanges.find(rpc("commit_plaid_sync"))!;
  note("sqlstate", (commit.upstreamBody as { code?: string }).code); note("httpStatus", commit.upstreamStatus);
  expect(commit.upstreamStatus).toBe(400);
  expect(commit.upstreamBody).toMatchObject({ code: "P0001", message: "Plaid account not found for synced transaction" });
  expect(r.error).toMatchObject({ originalError: { message: "Atomic Plaid sync commit failed" }, recordingStatus: "recorded" });
  expect(s).toMatchObject({ item: { cursor: "c0", last_sync_status: "failed", lock_token: null }, transactions: [], categories: 0 });
});

it.each([
  { name: "commit_plaid_accounts", refreshFirst: true, cursor: "c0", next: "c1" },
  { name: "commit_plaid_sync", refreshFirst: false, cursor: "c0", next: "c1" },
  { name: "commit_plaid_sync (unchanged cursor)", refreshFirst: false, cursor: "c0", next: "c0" },
])("C07 real commit + HTTP response loss ($name): unknown outcome, no replay, no failure overwrite, data intact", async ({ name, refreshFirst, cursor, next }) => {
  const f = await fixture(`c07-${name.length}`, { cursor, accounts: refreshFirst ? [] : ["acc-1"] });
  begin(`C07/${name}`, "committed mutation with lost response stays unconfirmed and is never replayed or overwritten", f);
  step("initial", await state(f));
  const target = name.startsWith("commit_plaid_accounts") ? "commit_plaid_accounts" : "commit_plaid_sync";
  suppressOnce(rpc(target));
  plaidHandlers = { "/accounts/get": () => ({ body: { accounts: [account("acc-1", 321)], item: {}, request_id: "s" } }),
    "/transactions/sync": () => page([tx(`c07-${next}-t1`)], next) };
  const pending = settle(webhookSync(f, { refreshAccount: refreshFirst, refreshAccountsFirst: refreshFirst }));
  // Independent session: the mutation is committed while the client still waits.
  for (let i = 0; i < 400 && !exchanges.some((e) => rpc(target)(e) && e.delivered.startsWith("suppressed")); i++) await sleep(5);
  const duringWait = await state(f); step("independent session while application still waiting", duringWait);
  const r = await pending;
  note("application", outcome(r.error));
  const s = await state(f); step("final", s);
  const e = exchanges.find(rpc(target))!;
  expect(e.delivered).toBe("suppressed-after-upstream-response");
  expect(count(rpc(target))).toBe(1);
  expect(count(rpc("record_plaid_sync_failure"))).toBe(0);
  if (target === "commit_plaid_accounts") {
    expect(e.upstreamStatus).toBe(200); expect(e.upstreamBody).toBe(true);
    expect(duringWait).toMatchObject({ accounts: [{ id: "acc-1", balance: 321 }] });
    expect(r.error).toMatchObject({ originalError: { name: "AccountCommitUnconfirmedError" }, accountRefreshStatus: "unconfirmed", recordingStatus: "failed" });
    expect(s).toMatchObject({ item: { cursor: "c0" }, accounts: [{ id: "acc-1", balance: 321, active: true }], transactions: [] });
    expect(plaidCalls).not.toContain("/transactions/sync");
  } else {
    expect(e.upstreamStatus).toBe(204);
    expect(duringWait).toMatchObject({ item: { cursor: next, last_sync_status: "succeeded" }, transactions: [{ id: tid(`c07-${next}-t1`) }] });
    expect(r.error).toMatchObject({ originalError: { name: "SyncCommitUnconfirmedError" }, recordingStatus: "failed" });
    expect(s).toMatchObject({ item: { cursor: next, last_sync_status: "succeeded", last_sync_error: null }, transactions: [{ id: tid(`c07-${next}-t1`), removed: false }] });
  }
  // Only token-scoped cleanup follows the unknown commit.
  const lease = exchanges.find(isLease)!; const unlocks = exchanges.filter(isUnlock);
  expect(unlocks).toHaveLength(1);
  expect(unlocks[0].query).toContain(`sync_lock_token=eq.${(lease.request as { sync_lock_token: string }).sync_lock_token}`);
  expect(exchanges.filter((x) => x.method === "DELETE")).toEqual([]);
});

it("C07 initialize_plaid_item + HTTP response loss through the actual exchange route", async () => {
  const user = randomUUID(); loopback.user = user;
  await sql(`insert into auth.users (id, aud, role, email, created_at, updated_at) values ('${user}','authenticated','authenticated','${user}@f16.invalid', now(), now())`);
  const provider = `f16-c07init-${user.slice(0, 8)}`;
  begin("C07/initialize_plaid_item", "initialization committed with lost response is reported unconfirmed (503) and never replayed", undefined, [user, provider]);
  note("fixture", { user, provider });
  plaidHandlers = { "/item/public_token/exchange": () => ({ body: { access_token: `synthetic-access-${user}`, item_id: provider, request_id: "s" } }),
    "/accounts/get": () => ({ body: { accounts: [account("acc-1", 55)], item: {}, request_id: "s" } }) };
  suppressOnce(rpc("initialize_plaid_item"));
  const { POST } = await import("@/app/api/plaid/exchange/route");
  const { NextRequest } = await import("next/server");
  const dbView = () => sqlJson(`select json_build_object('items', (select json_agg(json_build_object('status', status, 'lock', sync_lock_token, 'last_sync_status', last_sync_status)) from public.plaid_items where plaid_item_id='${provider}'),
    'secrets', (select count(*) from public.plaid_item_secrets s join public.plaid_items i on i.id=s.plaid_item_id where i.plaid_item_id='${provider}'),
    'accounts', (select count(*) from public.accounts a join public.plaid_items i on i.id=a.plaid_item_id where i.plaid_item_id='${provider}'))`);
  const started = performance.now();
  let settledAtMs: number | undefined;
  const pending = POST(new NextRequest("http://bankos.invalid/api/plaid/exchange", { method: "POST",
    body: JSON.stringify({ public_token: "public-synthetic", metadata: { institution: { name: "F16 Bank", institution_id: "ins_f16" } } }), headers: { "content-type": "application/json" } }))
    .finally(() => { settledAtMs = Math.round(performance.now() - started); });
  // Wait until PostgREST has answered the RPC and the proxy is holding that answer.
  for (let i = 0; i < 1000 && !exchanges.some((x) => rpc("initialize_plaid_item")(x) && x.delivered.startsWith("suppressed")); i++) await sleep(5);
  const held0 = exchanges.find(rpc("initialize_plaid_item"));
  const appPendingBefore = settledAtMs === undefined;
  // Independent observation over a separate psql connection while the route still awaits the RPC.
  const duringDb = await dbView();
  const appPendingAfter = settledAtMs === undefined;
  const observedAtMs = Math.round(performance.now() - started);
  step("independent DB observation while the application awaits the RPC", { observedAtMs, appPendingBefore, appPendingAfter,
    rpcDelivered: held0?.delivered, rpcUpstreamStatus: held0?.upstreamStatus, db: duringDb });
  const response = await pending;
  const body = await response.json();
  note("application", { httpStatus: response.status, body, settledAtMs });
  const db = await dbView();
  step("final", db);
  const e = exchanges.find(rpc("initialize_plaid_item"))!;
  expect(appPendingBefore).toBe(true); expect(appPendingAfter).toBe(true);
  expect(duringDb).toEqual({ items: [{ status: "active", lock: null, last_sync_status: "never_synced" }], secrets: 1, accounts: 1 });
  expect(e).toMatchObject({ upstreamStatus: 200, delivered: "suppressed-after-upstream-response", upstreamBody: { status: "created" } });
  expect(response.status).toBe(503); expect(body).toMatchObject({ code: "CONNECTION_OUTCOME_UNCONFIRMED" });
  expect(settledAtMs!).toBeGreaterThan(observedAtMs);
  // Exactly one initialization mutation; no replay and no compensating write or provider call.
  expect(count(rpc("initialize_plaid_item"))).toBe(1);
  expect(exchanges).toHaveLength(1);
  expect(exchanges.filter((x) => x.method !== "POST" || x.resource !== "/rpc/initialize_plaid_item")).toEqual([]);
  expect(plaidCalls).toEqual(["/item/public_token/exchange", "/accounts/get"]);
  expect(db).toEqual(duringDb);
});

it("C08 unknown lease acquisition: token retained, no provider work, cleanup by the original token; another worker's lease is untouched", async () => {
  const f = await fixture("c08", { accounts: ["acc-1"] });
  begin("C08", "a committed lease with lost response is cleaned up only by its attempted token", f);
  suppressOnce(isLease);
  const r = await settle(webhookSync(f));
  note("application", outcome(r.error));
  const s = await state(f); step("final", s);
  const lease = exchanges.find(isLease)!; const unlock = exchanges.find(isUnlock)!;
  const token = (lease.request as { sync_lock_token: string }).sync_lock_token;
  expect(lease).toMatchObject({ upstreamStatus: 200, delivered: "suppressed-after-upstream-response" });
  expect((lease.upstreamBody as Array<{ sync_lock_token: string }>)[0].sync_lock_token).toBe(token);
  expect(r.error).toMatchObject({ name: "DeadlineError" });
  expect(plaidCalls).toEqual([]);
  expect(unlock.query).toContain(`sync_lock_token=eq.${token}`); expect(unlock.upstreamStatus).toBe(200);
  expect(s).toMatchObject({ item: { lock_token: null, cursor: "c0" }, transactions: [] });

  // Variant: worker B holds a live lease; our attempt matches nothing and its response is lost.
  const other = randomUUID();
  const g = await fixture("c08b", { lockToken: other, accounts: ["acc-1"] });
  begin("C08/other-worker", "cleanup after an unknown acquisition cannot clear another worker's lease", g);
  suppressOnce(isLease);
  const r2 = await settle(webhookSync(g));
  note("application", outcome(r2.error));
  const s2 = await state(g); step("final", s2);
  expect(exchanges.find(isLease)!.upstreamBody).toEqual([]);
  expect(exchanges.find(isUnlock)!.upstreamBody).toEqual([]);
  expect(s2).toMatchObject({ item: { lock_token: other, lock_live: true } });
  expect(plaidCalls).toEqual([]);
});

it("C09 late acquisition after cleanup: committed after cleanup found no match; no financial write; TTL recovery", async () => {
  const f = await fixture("c09", { accounts: ["acc-1"] });
  begin("C09", "a delayed lease UPDATE can commit after cleanup; it cannot authorize work and expires", f);
  const locker = session();
  await locker.exec(`begin; select id from public.plaid_items where id='${f.item}' for update;`);
  step("independent session holds row lock", true);
  const r = await settle(webhookSync(f));
  note("application", outcome(r.error));
  const lease = exchanges.find(isLease)!; const unlock = exchanges.find(isUnlock);
  const token = (lease.request as { sync_lock_token: string }).sync_lock_token;
  step("cleanup result while lease blocked", { unlockStatus: unlock?.upstreamStatus, unlockBody: unlock?.upstreamBody, leaseDelivered: lease.delivered });
  const waiting = await sql(`select count(*) from pg_stat_activity where backend_type='client backend' and wait_event_type='Lock' and query ilike '%plaid_items%'`);
  step("lease statement still waiting on the row lock after client disconnect", Number(waiting));
  await locker.exec("commit;"); await locker.close();
  await sleep(300);
  const after = await state(f); step("after lock release", after);
  const lateCommitted = (after as { item: { lock_token: string | null } }).item.lock_token === token;
  note("lateAcquisitionCommitted", lateCommitted);
  expect(r.error).toMatchObject({ name: "DeadlineError" });
  expect(unlock?.upstreamBody).toEqual([]); // cleanup found no matching token
  expect(plaidCalls).toEqual([]);
  expect(count(rpc("commit_plaid_sync")) + count(rpc("commit_plaid_accounts"))).toBe(0);
  expect(after).toMatchObject({ item: { cursor: "c0" }, transactions: [] });
  if (lateCommitted) {
    // A new worker is excluded until expiry; a SYNTHETIC expiry (not a natural 300 s wait) restores liveness.
    const busy = await withRouteDeadline(false, () => withItemDeadline(false, () => aquireSyncLease({ plaidItemUuid: f.item, supabase: service(), userId: f.user })));
    step("new worker while late lease live", busy);
    expect(busy).toEqual({ acquired: false });
    await sql(`update public.plaid_items set sync_lock_expires_at = now() - interval '1 second' where id='${f.item}' and sync_lock_token='${token}'`);
    const recovered = await withRouteDeadline(false, () => withItemDeadline(false, () => aquireSyncLease({ plaidItemUuid: f.item, supabase: service(), userId: f.user })));
    step("new worker after synthetic expiry", { acquired: recovered.acquired });
    expect(recovered.acquired).toBe(true);
  }
});

it("C10 stale worker fencing: old token cannot commit accounts/transactions, record failure, or unlock", async () => {
  const f = await fixture("c10", { accounts: ["acc-1"] });
  begin("C10", "worker A's stale token is fenced everywhere; worker B's state is preserved", f);
  const scoped = <T>(task: () => Promise<T>) => settle(withRouteDeadline(false, () => withItemDeadline(true, task)));
  const a = await withRouteDeadline(false, () => withItemDeadline(false, () => aquireSyncLease({ plaidItemUuid: f.item, supabase: service(), userId: f.user })));
  if (!a.acquired) throw new Error("A not acquired");
  await sql(`update public.plaid_items set sync_lock_expires_at = now() - interval '1 second' where id='${f.item}'`);
  step("A made stale by SYNTHETIC expiry", true);
  const b = await withRouteDeadline(false, () => withItemDeadline(false, () => aquireSyncLease({ plaidItemUuid: f.item, supabase: service(), userId: f.user })));
  if (!b.acquired) throw new Error("B not acquired");
  const accounts = await scoped(() => persistPlaidAccounts({ supabase: service(), userId: f.user, plaidItemUuid: f.item, accounts: [account("acc-1", 999)] as never,
    snapshotTime: new Date().toISOString(), leaseToken: a.token, expectedCursor: "c0" }));
  const txs = await scoped(() => persistSyncResult({ userId: f.user, itemUuid: f.item, leaseToken: a.token, expectedCursor: "c0", cursor: "c-stale",
    added: [tx("c10-t1")] as never, modified: [], removed: [] }));
  const failure = await scoped(() => recordSyncFailure({ supabase: service(), userId: f.user, plaidItemUuid: f.item, leaseToken: a.token, expectedCursor: "c0", errorCode: "SYNC_FAILED", requiresUpdate: true }));
  const unlock = await scoped(() => unlockLease({ plaidItemUuid: f.item, userId: f.user, supabase: service(), token: a.token }));
  const crossUser = await scoped(() => persistSyncResult({ userId: randomUUID(), itemUuid: f.item, leaseToken: b.token, expectedCursor: "c0", cursor: "c-x", added: [], modified: [], removed: [] }));
  note("application", { accounts: outcome(accounts.error, accounts.value), transactions: outcome(txs.error, txs.value), failure: outcome(failure.error, failure.value),
    unlock: outcome(unlock.error, unlock.value), crossUserWithValidToken: outcome(crossUser.error, crossUser.value) });
  const s = await state(f); step("final", s);
  expect(accounts.error).toMatchObject({ name: "AccountFencingRejectedError" });
  expect(txs.error).toMatchObject({ message: "Atomic Plaid sync commit failed" });
  expect(exchanges.find(rpc("commit_plaid_sync"))!.upstreamBody).toMatchObject({ code: "P0001", message: "Sync lease is no longer valid" });
  expect(failure.value).toBe(false); expect(unlock.value).toBe(false);
  expect(crossUser.error).toMatchObject({ message: "Atomic Plaid sync commit failed" });
  expect(s).toMatchObject({ item: { lock_token: b.token, lock_live: true, cursor: "c0", status: "active", last_sync_error: null },
    accounts: [{ id: "acc-1", balance: null }], transactions: [] });
});

it("C11 sticky ITEM_LOGIN_REQUIRED: recorded, survives generic timeout and stale recording, then valid recovery", async () => {
  const f = await fixture("c11", { accounts: ["acc-1"] });
  begin("C11/1-confirmed-login-required", "confirmed ITEM_LOGIN_REQUIRED is recorded and the lease released", f);
  plaidHandlers = { "/transactions/sync": () => plaidError("ITEM_LOGIN_REQUIRED") };
  const first = await settle(webhookSync(f));
  step("1 confirmed ITEM_LOGIN_REQUIRED", { app: outcome(first.error), db: await state(f) });
  expect(await state(f)).toMatchObject({ item: { status: "error", last_sync_error: "ITEM_LOGIN_REQUIRED", lock_token: null } });

  expect(exchanges.filter((x) => x.delivered === "pending")).toEqual([]);
  begin("C11/2-recovery-read-timeout", "a generic timeout of the recovery status read never clears login-required", f);
  plaidHandlers = { "/item/get": () => "hang" };
  const second = await settle(webhookSync(f));
  step("2 recovery status read times out", { app: outcome(second.error), db: await state(f), recordRequest: exchanges.find(rpc("record_plaid_sync_failure"))?.request });
  expect(second.error).toMatchObject({ recordingStatus: "recorded" });
  expect(await state(f)).toMatchObject({ item: { status: "error", last_sync_error: "ITEM_LOGIN_REQUIRED", last_sync_status: "failed", lock_token: null } });
  expect(plaidCalls).not.toContain("/transactions/sync");

  expect(exchanges.filter((x) => x.delivered === "pending")).toEqual([]);
  begin("C11/3-stale-recording", "a failure recording by a non-holder token is a confirmed no-op", f);
  const stale = await settle(withRouteDeadline(false, () => withItemDeadline(false, () => recordSyncFailure({ supabase: service(), userId: f.user, plaidItemUuid: f.item,
    leaseToken: randomUUID(), expectedCursor: "c0", errorCode: "PROVIDER_TIMEOUT", requiresUpdate: false }))));
  step("3 stale failure recording", { app: outcome(stale.error, stale.value), db: await state(f) });
  expect(stale.value).toBe(false);
  expect(count(rpc("record_plaid_sync_failure"))).toBe(1); expect(plaidCalls).toEqual([]);
  expect(await state(f)).toMatchObject({ item: { status: "error", last_sync_error: "ITEM_LOGIN_REQUIRED", lock_token: null } });

  expect(exchanges.filter((x) => x.delivered === "pending")).toEqual([]);
  begin("C11/4-authoritative-recovery", "only an authoritative healthy /item/get clears login-required", f);
  plaidHandlers = { "/item/get": () => ({ body: { item: { item_id: f.provider, error: null }, request_id: "s" } }),
    "/transactions/sync": () => page([tx("c11-t1")], "c1") };
  const recovered = await settle(webhookSync(f));
  const s = await state(f);
  step("4 authoritative recovery", { app: outcome(recovered.error, recovered.value), db: s });
  expect(recovered.value).toMatchObject({ status: "synced" });
  expect(plaidCalls).toEqual(["/item/get", "/transactions/sync"]);
  expect(s).toMatchObject({ item: { status: "active", last_sync_error: null, cursor: "c1", lock_token: null }, transactions: [{ id: tid("c11-t1") }] });
});

async function signedWebhook(payload: Record<string, unknown>) {
  const raw = JSON.stringify(payload);
  const kid = `f16-kid-${randomUUID()}`;
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const served = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig", created_at: Math.floor(Date.now() / 1000) - 60, expired_at: null };
  const header = await new SignJWT({ request_body_sha256: createHash("sha256").update(raw).digest("hex") })
    .setProtectedHeader({ alg: "ES256", kid, typ: "JWT" }).setIssuedAt().sign(privateKey);
  return { raw, header, served };
}

it("C12 revocation during synchronization invalidates the lease; stale writes fail; revoked state is protected", async () => {
  const f = await fixture("c12", { accounts: ["acc-1"] });
  begin("C12", "revocation wins over an in-flight sync", f);
  let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
  let providerEntered = false;
  plaidHandlers = { "/transactions/sync": async () => { providerEntered = true; await gate; return page([tx("c12-t1")], "c1"); } };
  const sync = settle(normalSync(f));
  for (let i = 0; i < 400 && !providerEntered; i++) await sleep(5);
  const leaseToken = (exchanges.find(isLease)!.request as { sync_lock_token: string }).sync_lock_token;
  step("lease held during provider call", await state(f));
  const webhook = await signedWebhook({ webhook_type: "ITEM", webhook_code: "USER_PERMISSION_REVOKED", item_id: f.provider });
  plaidHandlers["/webhook_verification_key/get"] = () => ({ body: { key: webhook.served, request_id: "s" } });
  const { POST } = await import("@/app/api/plaid/webhook/route");
  const { NextRequest } = await import("next/server");
  const revoked = await POST(new NextRequest("http://bankos.invalid/api/plaid/webhook", { method: "POST", body: webhook.raw, headers: { "plaid-verification": webhook.header } }));
  step("revocation webhook", { httpStatus: revoked.status, body: await revoked.json(), db: await state(f) });
  release();
  const r = await sync;
  note("application", outcome(r.error));
  const staleAccounts = await settle(withRouteDeadline(false, () => withItemDeadline(true, () => persistPlaidAccounts({ supabase: service(), userId: f.user, plaidItemUuid: f.item,
    accounts: [account("acc-1", 1)] as never, snapshotTime: new Date().toISOString(), leaseToken, expectedCursor: "c0" }))));
  const staleFailure = await settle(withRouteDeadline(false, () => withItemDeadline(false, () => recordSyncFailure({ supabase: service(), userId: f.user, plaidItemUuid: f.item,
    leaseToken, expectedCursor: "c0", errorCode: "SYNC_FAILED", requiresUpdate: false }))));
  step("stale writes after revocation", { accounts: outcome(staleAccounts.error), failure: outcome(staleFailure.error, staleFailure.value) });
  const s = await state(f); step("final", s);
  expect(revoked.status).toBe(200);
  expect(r.error).toMatchObject({ originalError: { message: "Atomic Plaid sync commit failed" }, recordingStatus: "skipped", cleanupOutcome: { release: "rejected" } });
  expect(exchanges.find(rpc("commit_plaid_sync"))!.upstreamBody).toMatchObject({ code: "P0001", message: "Sync lease is no longer valid" });
  expect(staleAccounts.error).toMatchObject({ name: "AccountFencingRejectedError" }); expect(staleFailure.value).toBe(false);
  expect(s).toMatchObject({ item: { status: "revoked", lock_token: null, cursor: "c0" }, transactions: [] });
});

it("C13 cleanup uncertainty: lost failure-recording and release responses, stalled release, confirmed release and no-match", async () => {
  // (a) failure recording committed, response lost; unlock keeps its own budget.
  const f = await fixture("c13a", { accounts: ["acc-1"] });
  begin("C13/record-response-lost", "primary error preserved; recording unknown; unlock independently confirmed", f);
  plaidHandlers = { "/transactions/sync": () => "hang" };
  suppressOnce(rpc("record_plaid_sync_failure"));
  const a = await settle(webhookSync(f));
  note("application", outcome(a.error)); const sa = await state(f); step("final", sa);
  expect(a.error).toMatchObject({ originalError: { name: "DeadlineError" }, recordingStatus: "failed", cleanupOutcome: { release: "confirmed" } });
  expect(exchanges.find(rpc("record_plaid_sync_failure"))).toMatchObject({ upstreamStatus: 200, upstreamBody: true });
  expect(sa).toMatchObject({ item: { last_sync_status: "failed", lock_token: null, cursor: "c0" } });

  // (b) release committed, response lost.
  const g = await fixture("c13b", { accounts: ["acc-1"] });
  begin("C13/release-response-lost", "release outcome reported unconfirmed although it committed", g);
  plaidHandlers = { "/transactions/sync": () => "hang" };
  suppressOnce(isUnlock);
  const b = await settle(webhookSync(g));
  note("application", outcome(b.error)); const sb = await state(g); step("final", sb);
  expect(b.error).toMatchObject({ recordingStatus: "recorded", cleanupOutcome: { release: "unconfirmed" } });
  expect(sb).toMatchObject({ item: { lock_token: null } });

  // (c) record and release stalled by another session's row lock.
  const h = await fixture("c13c", { accounts: ["acc-1"] });
  begin("C13/stalled-cleanup", "both cleanup steps time out within their budgets while an independent row lock is held; the lease stays present under the lock; " +
    "after release the delayed cleanup statements commit (final lease null). Not natural TTL expiry: TTL remains only the fallback", h);
  let locker: ReturnType<typeof session> | undefined;
  plaidHandlers = { "/transactions/sync": async () => {
    locker = session(); await locker.exec(`begin; select id from public.plaid_items where id='${h.item}' for update;`);
    return plaidError("INTERNAL_SERVER_ERROR", 500);
  } };
  const started = performance.now();
  const c = await settle(webhookSync(h));
  const elapsed = Math.round(performance.now() - started);
  note("application", { ...outcome(c.error), elapsedMs: elapsed });
  const lockedState = await state(h); step("while row lock still held", lockedState);
  const wireWhileLocked = exchanges.map((x) => ({ resource: x.resource, delivered: x.delivered, clientClosedMs: x.clientClosedMs }));
  step("wire while row lock still held", wireWhileLocked);
  const releasedAt = performance.now();
  await locker!.exec("commit;"); await locker!.close();
  let afterRelease = await state(h);
  for (let i = 0; i < 60 && (afterRelease as { item: { lock_token: string | null } }).item.lock_token !== null; i++) { await sleep(50); afterRelease = await state(h); }
  step("after independent lock released (delayed cleanup committed)", { msAfterRelease: Math.round(performance.now() - releasedAt), db: afterRelease });
  expect(c.error).toMatchObject({ recordingStatus: "failed", cleanupOutcome: { release: "unconfirmed" } });
  expect(elapsed).toBeLessThan(8_000);
  expect(lockedState).toMatchObject({ item: { lock_live: true, last_sync_status: null } });
  // Both cleanup requests were abandoned by the client while blocked...
  expect(exchanges.filter(rpc("record_plaid_sync_failure"))).toHaveLength(1);
  expect(exchanges.filter(isUnlock)).toHaveLength(1);
  for (const x of [exchanges.find(rpc("record_plaid_sync_failure"))!, exchanges.find(isUnlock)!]) {
    expect(x.delivered).toBe("client-gone-upstream-aborted"); expect(x.clientClosedMs).toBeGreaterThan(0);
  }
  // ...yet PostgREST kept the statements, which committed once the lock was released
  // well inside the 300 s lease TTL: the observed release is not TTL expiry.
  expect(afterRelease).toMatchObject({ item: { lock_token: null, last_sync_status: "failed", last_sync_error: "INTERNAL_SERVER_ERROR", cursor: "c0" } });
  expect(performance.now() - releasedAt).toBeLessThan(30_000);

  // (d) confirmed release and confirmed no-match against a real row.
  const k = await fixture("c13d", { lockToken: randomUUID() });
  begin("C13/confirmed", "matching token releases; non-matching token is a confirmed no-match", k);
  const token = (await state(k) as { item: { lock_token: string } }).item.lock_token;
  const wrong = await settle(withRouteDeadline(false, () => withItemDeadline(false, () => unlockLease({ plaidItemUuid: k.item, userId: k.user, supabase: service(), token: randomUUID() }))));
  const right = await settle(withRouteDeadline(false, () => withItemDeadline(false, () => unlockLease({ plaidItemUuid: k.item, userId: k.user, supabase: service(), token }))));
  note("application", { wrongToken: outcome(wrong.error, wrong.value), matchingToken: outcome(right.error, right.value) });
  expect(wrong.value).toBe(false); expect(right.value).toBe(true);
  expect(await state(k)).toMatchObject({ item: { lock_token: null } });
});

it("C14 actual PostgREST success contracts match the M4 classification", async () => {
  const f = await fixture("c14", { accounts: ["acc-1"] });
  begin("C14", "legitimate real database outcomes are accepted by the corrected boundary", f);
  const client = createClient(proxyOrigin, serviceJwt, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: deadlineFetch } });
  const contracts: Record<string, unknown> = {};
  const observe = async (label: string, task: () => PromiseLike<{ data: unknown; error: unknown; status: number }>) => {
    const before = exchanges.length;
    const r = await withRouteDeadline(false, () => withItemDeadline(false, () => Promise.resolve(task())));
    const w = exchanges[before];
    contracts[label] = { wire: { method: w.method, resource: w.resource, status: w.upstreamStatus, body: w.upstreamBody },
      sdk: { status: r.status, data: r.data, error: r.error }, classifyRows: Array.isArray(r.data) || r.data === null ? classifyRows(r).kind : "n/a (scalar)" };
    return r;
  };
  const select = await observe("row-returning SELECT", () => client.from("plaid_items").select("id, status").eq("id", f.item).retry(false));
  const none = await observe("zero matching rows", () => client.from("plaid_items").select("id").eq("id", randomUUID()).retry(false));
  const lease = await withRouteDeadline(false, () => withItemDeadline(false, () => aquireSyncLease({ plaidItemUuid: f.item, supabase: client, userId: f.user })));
  contracts["lease acquisition"] = { wire: exchanges.at(-1)!.upstreamStatus, app: { acquired: lease.acquired } };
  if (!lease.acquired) throw new Error("lease");
  const update = await observe("UPDATE return=representation", () => client.from("plaid_items").update({ institution_name: "F16 Synthetic Bank 2" }).eq("id", f.item).eq("sync_lock_token", lease.token).select("id").retry(false));
  const bool = await observe("boolean RPC (commit_plaid_accounts)", () => client.rpc("commit_plaid_accounts", { p_user_id: f.user, p_item_id: f.item, p_lease_token: lease.token,
    p_expected_cursor: "c0", p_accounts: [{ plaid_account_id: "acc-1", name: "Synthetic acc-1", type: "depository", currency: "CAD" }], p_snapshot_time: new Date().toISOString() }).retry(false));
  const boolFalse = await observe("boolean RPC false (record_plaid_sync_failure, wrong token)", () => client.rpc("record_plaid_sync_failure", { p_user_id: f.user, p_item_id: f.item,
    p_lease_token: randomUUID(), p_expected_cursor: "c0", p_error_code: "X", p_requires_update: false }).retry(false));
  const voidRpc = await observe("void RPC (commit_plaid_sync)", () => client.rpc("commit_plaid_sync", { p_user_id: f.user, p_item_id: f.item, p_lease_token: lease.token,
    p_expected_cursor: "c0", p_next_cursor: "c1", p_added: [], p_modified: [], p_removed: [] }).retry(false));
  const unlocked = await withRouteDeadline(false, () => withItemDeadline(false, () => unlockLease({ plaidItemUuid: f.item, userId: f.user, supabase: client, token: lease.token })));
  contracts["unlock"] = { wire: exchanges.at(-1)!.upstreamStatus, body: exchanges.at(-1)!.upstreamBody, app: unlocked };
  const otherUser = randomUUID();
  await sql(`insert into auth.users (id, aud, role, email, created_at, updated_at) values ('${otherUser}','authenticated','authenticated','${otherUser}@f16.invalid', now(), now())`);
  const init = await observe("initialization RPC", () => client.rpc("initialize_plaid_item", { p_user_id: otherUser, p_plaid_item_id: `f16-c14init-${otherUser.slice(0, 8)}`,
    p_access_token: `synthetic-access-${otherUser}`, p_institution_id: null, p_institution_name: null,
    p_accounts: [{ plaid_account_id: "acc-1", name: "Synthetic acc-1", type: "depository", currency: "CAD" }], p_snapshot_time: new Date().toISOString() }).retry(false));
  note("contracts", contracts);
  expect(select).toMatchObject({ status: 200, error: null, data: [{ id: f.item, status: "active" }] });
  expect(classifyRows(select).kind).toBe("rows");
  expect(none).toMatchObject({ status: 200, error: null, data: [] }); expect(classifyRows(none)).toEqual({ kind: "rows", rows: [] });
  expect(update).toMatchObject({ status: 200, error: null, data: [{ id: f.item }] });
  expect(bool).toMatchObject({ status: 200, error: null, data: true });
  expect(boolFalse).toMatchObject({ status: 200, error: null, data: false });
  expect(voidRpc).toMatchObject({ status: 204, error: null, data: null }); // exactly what persistSyncResult accepts
  expect(unlocked).toBe(true);
  expect(init).toMatchObject({ status: 200, error: null, data: { status: "created" } });
  expect(contracts["lease acquisition"]).toMatchObject({ wire: 200, app: { acquired: true } });
});

it("C15 authorization regression: anon, authenticated, cross-user, secrets, RPC access, ACL and RLS", async () => {
  const a = await fixture("c15a", { accounts: ["acc-1"] }); const b = await fixture("c15b", { accounts: ["acc-1"] });
  begin("C15", "privileged tables and RPCs stay restricted; users see only their own rows", a);
  const userA = await jwt({ role: "authenticated", sub: a.user, aud: "authenticated" });
  const call = async (label: string, token: string | null, path: string, init: RequestInit = {}) => {
    const res = await fetch(`${proxyOrigin}/rest/v1${path}`, { ...init, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } });
    const text = await res.text(); let body: unknown = text; try { body = JSON.parse(text); } catch { /* raw */ }
    const code = (body as { code?: string })?.code;
    step(label, { status: res.status, code, rows: Array.isArray(body) ? body.length : undefined });
    return { status: res.status, code, body };
  };
  const rpcBody = JSON.stringify({ p_user_id: a.user, p_item_id: a.item, p_lease_token: randomUUID(), p_expected_cursor: "c0", p_next_cursor: "c1", p_added: [], p_modified: [], p_removed: [] });
  const anonItems = await call("anon SELECT plaid_items", null, "/plaid_items?select=id");
  const anonSecrets = await call("anon SELECT plaid_item_secrets", null, "/plaid_item_secrets?select=access_token");
  const anonTx = await call("anon SELECT transactions", null, "/transactions?select=id");
  const anonRpc = await call("anon RPC commit_plaid_sync", null, "/rpc/commit_plaid_sync", { method: "POST", body: rpcBody });
  const ownItems = await call("authenticated A SELECT plaid_items", userA, "/plaid_items?select=id,user_id");
  const crossItem = await call("authenticated A SELECT B's plaid_items", userA, `/plaid_items?select=id&id=eq.${b.item}`);
  const ownSecrets = await call("authenticated A SELECT plaid_item_secrets", userA, "/plaid_item_secrets?select=access_token");
  const insertTx = await call("authenticated A INSERT transactions", userA, "/transactions", { method: "POST", body: JSON.stringify({ user_id: a.user, account_id: randomUUID(), amount: 1, posted_date: "2026-12-01" }) });
  const updateItem = await call("authenticated A UPDATE own plaid_items", userA, `/plaid_items?id=eq.${a.item}`, { method: "PATCH", body: JSON.stringify({ sync_lock_token: null }) });
  const args: Record<string, Record<string, unknown>> = {
    commit_plaid_sync: JSON.parse(rpcBody),
    commit_plaid_accounts: { p_user_id: a.user, p_item_id: a.item, p_lease_token: randomUUID(), p_expected_cursor: "c0", p_accounts: [], p_snapshot_time: new Date().toISOString() },
    record_plaid_sync_failure: { p_user_id: a.user, p_item_id: a.item, p_lease_token: randomUUID(), p_expected_cursor: "c0", p_error_code: "X", p_requires_update: false },
    initialize_plaid_item: { p_user_id: a.user, p_plaid_item_id: "f16-c15-x", p_access_token: "synthetic", p_institution_id: null, p_institution_name: null, p_accounts: [], p_snapshot_time: new Date().toISOString() },
  };
  const rpcs: Record<string, { status: number; code?: string }> = {};
  for (const [name, body] of Object.entries(args)) {
    rpcs[name] = await call(`authenticated A RPC ${name}`, userA, `/rpc/${name}`, { method: "POST", body: JSON.stringify(body) });
    rpcs[`anon ${name}`] = await call(`anon RPC ${name}`, null, `/rpc/${name}`, { method: "POST", body: JSON.stringify(body) });
  }
  // RLS policies use auth.uid(). In THIS disposable image auth.uid() reads only
  // request.jwt.claim.sub, which PostgREST 14 no longer sets (it sets
  // request.jwt.claims), so through PostgREST auth.uid() is NULL here. The
  // actual policies are therefore exercised in a PostgreSQL session that sets
  // the claim exactly as auth.uid() reads it, under SET LOCAL ROLE authenticated.
  const asUser = (user: string, statement: string) => sql(`begin; set local role authenticated; select set_config('request.jwt.claim.sub', '${user}', true);
    ${statement}; rollback;`).then((out) => ({ ok: true, out: out.split("\n").filter((l) => l !== "" && l !== user && l !== "SET").join("|") }), (e: { stderr?: string }) => ({ ok: false, error: (e.stderr ?? "").match(/ERROR: +([^\n]+)/)?.[1] }));
  const rls = {
    ownVisible: await asUser(a.user, `select count(*) from public.plaid_items where id='${a.item}'`),
    crossHidden: await asUser(a.user, `select count(*) from public.plaid_items where id='${b.item}'`),
    allVisible: await asUser(a.user, `select count(*) from public.plaid_items`),
    secrets: await asUser(a.user, `select count(*) from public.plaid_item_secrets`),
    insertTransaction: await asUser(a.user, `insert into public.transactions (user_id, account_id, amount, posted_date) values ('${a.user}', (select id from public.accounts where plaid_item_id='${a.item}'), 1, current_date)`),
    updateOwnItem: await asUser(a.user, `update public.plaid_items set sync_lock_token = null where id='${a.item}'`),
    crossAccounts: await asUser(a.user, `select count(*) from public.accounts where plaid_item_id='${b.item}'`),
    executeCommit: await asUser(a.user, `select public.record_plaid_sync_failure('${a.user}', '${a.item}', gen_random_uuid(), 'c0', 'X', false)`),
  };
  note("rlsSession", rls);
  note("environmentNote", "auth.uid() in the disposable image reads request.jwt.claim.sub only; PostgREST 14 sets request.jwt.claims. Production Supabase Auth defines auth.uid() to read both (INFERRED, not verified here).");
  const acl = await sqlJson(`select json_build_object(
    'tables', (select json_agg(json_build_object('table', relname, 'rls', relrowsecurity, 'acl', relacl::text[]) order by relname) from pg_class where relnamespace='public'::regnamespace and relname in ('plaid_items','plaid_item_secrets','accounts','transactions')),
    'functions', (select json_agg(json_build_object('fn', proname, 'secdef', prosecdef, 'acl', proacl::text[]) order by proname) from pg_proc where pronamespace='public'::regnamespace and proname in ('commit_plaid_sync','commit_plaid_accounts','record_plaid_sync_failure','initialize_plaid_item')),
    'grants', (select json_agg(json_build_object('role', grantee, 'table', table_name, 'privilege', privilege_type) order by grantee, table_name, privilege_type) from information_schema.role_table_grants where table_schema='public' and table_name in ('plaid_items','plaid_item_secrets','accounts','transactions') and grantee in ('anon','authenticated')))`);
  note("acl", acl);
  const s = await state(a); step("A final", s); step("B final", await state(b));
  expect(Array.isArray(anonItems.body) ? anonItems.body : []).toEqual([]);
  expect(anonSecrets.status).toBeGreaterThanOrEqual(401); expect(anonSecrets.code).toBe("42501");
  expect(Array.isArray(anonTx.body) ? anonTx.body : []).toEqual([]);
  expect(anonRpc.status).toBeGreaterThanOrEqual(401);
  step("PostgREST own-row visibility (environment: auth.uid() NULL)", { ownRows: Array.isArray(ownItems.body) ? ownItems.body.length : ownItems.status, crossRows: Array.isArray(crossItem.body) ? crossItem.body.length : crossItem.status });
  expect(crossItem.body).toEqual([]);
  expect(rls).toMatchObject({ ownVisible: { ok: true, out: "1" }, crossHidden: { ok: true, out: "0" }, allVisible: { ok: true, out: "1" }, crossAccounts: { ok: true, out: "0" },
    secrets: { ok: false, error: expect.stringMatching(/permission denied/) }, insertTransaction: { ok: false, error: expect.stringMatching(/permission denied/) },
    updateOwnItem: { ok: false, error: expect.stringMatching(/permission denied/) }, executeCommit: { ok: false, error: expect.stringMatching(/permission denied/) } });
  expect(ownSecrets).toMatchObject({ status: 403, code: "42501" });
  expect(insertTx).toMatchObject({ status: 403, code: "42501" });
  expect(updateItem.status === 403 || (Array.isArray(updateItem.body) && updateItem.body.length === 0) || updateItem.status === 204).toBe(true);
  for (const [name, r] of Object.entries(rpcs)) expect(r, name).toMatchObject({ status: name.startsWith("anon") ? 401 : 403, code: "42501" });
  expect(s).toMatchObject({ item: { status: "active", cursor: "c0" }, transactions: [] });
  expect((acl as { functions: Array<{ acl: string[] }> }).functions.every((x) => x.acl.every((g) => !/^(anon|authenticated|)=/.test(g)))).toBe(true);
});
