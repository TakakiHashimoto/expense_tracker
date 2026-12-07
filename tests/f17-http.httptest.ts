/**
 * F1.7 Stage C: full local HTTP integration.
 *
 * Actual components: the Next.js server (child process) reached over loopback HTTP:
 * `next dev`, or with F17_APP_MODE=production `next start` on the prebuilt production
 * artifact in /work/.next (F1.8.1; the build inlines NEXT_PUBLIC_*, so F17_ANON_KEY must be
 * the anon key that artifact was built with); GoTrue v2.196.0; PostgreSQL 17.6.1.063 with the eleven
 * unchanged migrations; PostgREST v14.5; the installed @supabase/ssr,
 * supabase-js and Plaid SDKs; a synthetic Plaid HTTPS provider (test CA,
 * sandbox.plaid.com -> 127.0.0.1 in the isolated namespace).
 *
 * The in-process gateway on :54321 stands where the Supabase API gateway stands
 * (/auth/v1 -> GoTrue, /rest/v1 -> PostgREST, API key required) and is the only
 * fault-injection boundary. Every Auth decision is made by GoTrue itself.
 *
 * Synthetic users, Items, tokens and transactions only. Cookie values, JWTs and
 * tokens stay in memory and are never written to evidence.
 */
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import net from "node:net";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync, writeFileSync, createWriteStream } from "node:fs";
import { SignJWT, generateKeyPair, exportJWK, decodeJwt } from "jose";
import { createServerClient } from "@supabase/ssr";

if (process.env.BANKOS_HTTP_TESTS !== "1") throw new Error("Run only with the F1.7 disposable-environment runner");
if (readFileSync("/proc/net/route", "utf8").trim().split("\n").length !== 1) throw new Error("External routes present");

const GATEWAY_PORT = 54321, APP_PORT = 3002;
const GATEWAY = `http://127.0.0.1:${GATEWAY_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const AUTH_UP = "http://127.0.0.1:9999", REST_UP = "http://127.0.0.1:38420";
const SECRET = new TextEncoder().encode(process.env.F17_JWT_SECRET!);
const EVIDENCE = process.env.F17_EVIDENCE_DIR!;
const TLS = process.env.F17_TLS_DIR!;
const SOURCE = process.env.F17_SOURCE_SNAPSHOT ?? "unknown";
const RUN = randomUUID().slice(0, 8);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const run = promisify(execFile);
const T0 = performance.now();
const now = () => Math.round(performance.now() - T0);

// ---------------------------------------------------------------- psql ----
async function sql(query: string): Promise<string> {
  const { stdout } = await run("psql", ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", query], { encoding: "utf8" });
  return stdout.trim();
}
async function sqlJson<T = Record<string, unknown>>(query: string): Promise<T> { return JSON.parse((await sql(query)) || "null"); }
// ------------------------------------------------------------ evidence ----
type GwEvent = { seq: number; service: "auth" | "rest" | "other"; method: string; path: string; query?: string; request?: unknown;
  status?: number; upstreamBody?: unknown; delivered: string; fault?: string; arrivedAtMs: number; upstreamMs?: number; completedAtMs?: number;
  clientClosedAtMs?: number; arrivedDuring: string | null; attribution: string; lateAfterClose: boolean; origin: "app" | "test-client"; credential: string;
  ambiguousWith?: string[] };
type PlaidEvent = { seq: number; path: string; item: string | null; clientUserId?: string; keyId?: string; arrivedAtMs: number; reply: string;
  arrivedDuring: string | null; attribution: string; lateAfterClose: boolean; ambiguousWith?: string[] };
type CookieMeta = { name: string; cleared: boolean; valueChanged: boolean | null; valueBytes: number; httpOnly: boolean; sameSite: string | null;
  path: string | null; maxAge: string | null };
type HttpResult = { label: string; method: string; path: string; sentCookies: string[]; status: number; location?: string | null; contentType: string;
  body: unknown; setCookies: CookieMeta[]; elapsedMs: number; startedAtMs: number; error?: string };
type Case = { id: string; invariant: string; keys: string[]; gateway: GwEvent[]; provider: PlaidEvent[]; http: HttpResult[];
  steps: Array<{ label: string; value: unknown }>; assertions: Array<{ label: string; ok: boolean }>; timings: Array<Record<string, unknown>>;
  auth: Array<Record<string, unknown>>; openedAtMs: number; closedAtMs?: number; result?: string };
const cases: Case[] = [];
let active: Case | null = null;
const orphans = { gateway: [] as GwEvent[], provider: [] as PlaidEvent[] };
const timings: Array<Record<string, unknown>> = [];

function begin(id: string, invariant: string, keys: string[] = []) {
  close();
  active = { id, invariant, keys: keys.filter(Boolean), gateway: [], provider: [], http: [], steps: [], assertions: [], timings: [], auth: [], openedAtMs: now() };
  cases.push(active); rules = []; plaid.handlers = {}; plaid.byItem = new Map();
  return active;
}
function close() { if (active) { active.closedAtMs = now(); active = null; } }
const own = (...keys: string[]) => { active!.keys.push(...keys.filter(Boolean)); };
const step = (label: string, value: unknown) => active!.steps.push({ label, value });
/** Recorded assertion: the label and its outcome are part of the case evidence. */
function check(label: string, assertion: () => void) {
  try { assertion(); active!.assertions.push({ label, ok: true }); } catch (error) { active!.assertions.push({ label, ok: false }); throw error; }
}
function timing(label: string, observedMs: number, boundMs: number, toleranceMs: number) {
  const t = { case: active!.id, label, observedMs, boundMs, toleranceMs, within: observedMs <= boundMs + toleranceMs };
  active!.timings.push(t); timings.push(t); return t;
}
/** F1.8.1 A2: which case owns a gateway or provider event. User ownership alone never decides it.
 * 1. The harness's own direct gateway calls carry `x-f17-origin: test-client` (test-only header; the application never
 *    sends it): synchronous calls of the active case.
 * 2. Application requests made with a user's access token carry GoTrue's session_id: owned by the case whose app
 *    requests used that session (independent request correlation, exact).
 * 3. Service-role application requests name an Item (UUID or provider item id) and/or a user. The arrival case owns
 *    such an event only if one of ITS application requests is in flight and could make the app act on it. A closed
 *    earlier case is a candidate only if one of its application requests could: it named the Item, or it was a
 *    sync-all (the only route that enumerates a user's Items for service-role work) authenticated as the Item's owner
 *    and started after the Item existed. Both qualify -> owned by the arrival case and flagged ambiguousWith (a delayed
 *    earlier request is not excluded by the data). Only an earlier case qualifies -> that case (late).
 *    Events that name a user but no Item: the arrival case owns them only while one of its requests for that user is in
 *    flight; such attributions are labelled user-scoped (a delayed same-user request in that window is not excluded).
 * 4. Otherwise the previous key rule (the arrival case first, then the most recent case carrying a key). */
const ENUMERATES_ITEMS = new Set(["/api/plaid/sync-all"]);
type Flight = { c: Case; path: string; user: string | null; names: string; start: number; end?: number };
const flights: Flight[] = [];
const itemOwner = new Map<string, string>();       // Item UUID -> owning user
const itemProviderId = new Map<string, string>();  // Item UUID -> provider item id
const itemCreatedAt = new Map<string, number>();   // Item UUID -> harness time of creation
const uuidByKey = new Map<string, string>();       // fixture key -> Item UUID
const jarUser = new WeakMap<Map<string, string>, string>();
const jarSession = new WeakMap<Map<string, string>, string>();
const sessionCases = new Map<string, Case[]>();    // GoTrue session_id -> cases whose app requests used it
function flightStart(path: string, user: string | null, names: string): Flight | null {
  if (!active) return null;
  const f: Flight = { c: active, path, user, names, start: now() }; flights.push(f); return f;
}
const namesItem = (f: Flight, item: string) => f.names.includes(item) || (itemProviderId.has(item) && f.names.includes(itemProviderId.get(item)!));
const couldActOnItem = (f: Flight, item: string) => namesItem(f, item)
  || (f.user === itemOwner.get(item) && ENUMERATES_ITEMS.has(f.path) && f.start >= (itemCreatedAt.get(item) ?? Infinity));
const couldActForUser = (f: Flight, user: string) => f.user === user || f.names.includes(user);
const inFlight = (f: Flight, at: number) => f.start <= at && (f.end === undefined || f.end >= at);
type Attribution = { owner: Case | null; attribution: string; ambiguousWith?: string[] };
function attribute(arrival: Case | null, raw: string, o: { origin?: "app" | "test-client"; session?: string | null; at?: number } = {}): Attribution {
  const at = o.at ?? now();
  if (o.origin === "test-client") return arrival ? { owner: arrival, attribution: "test-client (synchronous call of the active case)" } : { owner: null, attribution: "orphan" };
  if (o.session) {
    const used = sessionCases.get(o.session) ?? [];
    if (arrival && used.includes(arrival)) return { owner: arrival, attribution: "session (the arrival case's requests use it)" };
    if (used.length) return { owner: used[used.length - 1], attribution: "session (an earlier case's requests use it)" };
  }
  const items = [...itemOwner.keys()].filter((i) => raw.includes(i) || (itemProviderId.has(i) && raw.includes(itemProviderId.get(i)!)));
  if (items.length) {
    const arrivalCan = arrival !== null && flights.some((f) => f.c === arrival && inFlight(f, at) && items.some((i) => couldActOnItem(f, i)));
    const earlier = [...new Set(flights.filter((f) => f.c !== arrival && f.c.closedAtMs !== undefined && items.some((i) => couldActOnItem(f, i))).map((f) => f.c))];
    if (arrivalCan) return earlier.length ? { owner: arrival, attribution: "in-flight request of the arrival case; AMBIGUOUS (an earlier case's request could also cause it)", ambiguousWith: earlier.map((c) => c.id) }
      : { owner: arrival, attribution: "in-flight request of the arrival case (Item)" };
    if (earlier.length) return { owner: earlier[earlier.length - 1], attribution: "an earlier case's request could cause it; no request of the arrival case could",
      ...(earlier.length > 1 ? { ambiguousWith: earlier.slice(0, -1).map((c) => c.id) } : {}) };
  } else {
    const named = Object.values(users).map((u) => u.id).filter((id) => raw.includes(id));
    if (named.length) {
      if (arrival && flights.some((f) => f.c === arrival && inFlight(f, at) && named.some((u) => couldActForUser(f, u))))
        return { owner: arrival, attribution: "user-scoped: in-flight request of the arrival case for this user" };
      const earlier = flights.filter((f) => f.c !== arrival && named.some((u) => couldActForUser(f, u))).map((f) => f.c);
      if (earlier.length) return { owner: earlier[earlier.length - 1], attribution: "user-scoped: an earlier case's request for this user; none of the arrival case's is in flight" };
    }
  }
  const carries = (c: Case) => c.keys.some((k) => raw.includes(k));
  if (arrival && carries(arrival)) return { owner: arrival, attribution: "arrival+key" };
  for (let i = cases.length - 1; i >= 0; i--) if (cases[i] !== arrival && carries(cases[i])) return { owner: cases[i], attribution: arrival ? "key (arrived during another case)" : "key (between cases)" };
  return arrival ? { owner: arrival, attribution: "arrival" } : { owner: null, attribution: "orphan" };
}
/** Bearer credential of a gateway request: role, and the GoTrue session for user tokens (never stored as a token). */
function credentialOf(req: IncomingMessage): { role: string; session: string | null } {
  const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
  if (!bearer) return { role: "none", session: null };
  try { const c = decodeJwt(bearer); return { role: String(c.role ?? "unknown"), session: typeof c.session_id === "string" ? c.session_id : null }; }
  catch { return { role: "malformed", session: null }; }
}

// ------------------------------------------------------------- keys ----
let anonKey = "", serviceKey = "";
const SENSITIVE = new Set(["p_access_token", "access_token", "refresh_token", "password", "token", "link_token"]);
function redact(raw: string): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw, (k, v) => SENSITIVE.has(k) ? "<redacted>" : v); } catch { return `<${raw.length} bytes>`; }
}
/** GoTrue responses: status-relevant fields only, never tokens. */
function authSummary(raw: string) {
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    return { keys: Object.keys(j).sort(), error_code: j.error_code ?? j.code ?? null, msg: typeof j.msg === "string" ? j.msg : typeof j.message === "string" ? j.message : null,
      userId: (j.user as { id?: string } | undefined)?.id ?? (typeof j.id === "string" && typeof j.aud === "string" ? j.id : undefined) };
  } catch { return `<${raw.length} bytes>`; }
}

// ------------------------------------------------ gateway (fault boundary) ----
type Rule = { match: (e: GwEvent) => boolean; remaining: number;
  action: { kind: "hang" } | { kind: "respond"; status: number; body: string; contentType?: string } | { kind: "delay"; ms: number } |
    { kind: "hold" } | { kind: "drop" } | { kind: "delayResponse"; ms: number } | { kind: "reorder"; fn: (body: string) => string } };
let rules: Rule[] = [];
const held = new Set<ServerResponse>();
const fault = (match: (e: GwEvent) => boolean, action: Rule["action"], remaining = 1) => rules.push({ match, action, remaining });
const authPath = (url: URL) => url.pathname.slice("/auth/v1".length) + (url.searchParams.get("grant_type") ? `?grant_type=${url.searchParams.get("grant_type")}` : "");
const isRefresh = (e: GwEvent) => e.service === "auth" && e.path === "/token?grant_type=refresh_token";
const isUserLookup = (e: GwEvent) => e.service === "auth" && e.method === "GET" && e.path === "/user";
const isRpc = (name: string, item?: string) => (e: GwEvent) => e.service === "rest" && e.path === `/rpc/${name}` && (!item || JSON.stringify(e.request).includes(item));
const gw = (c: Case, m: (e: GwEvent) => boolean) => c.gateway.filter(m);

const gateway = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const arrival = active; const arrivedAtMs = now(); const started = performance.now();
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks);
  const url = new URL(req.url!, "http://gateway");
  const service = url.pathname.startsWith("/auth/v1/") ? "auth" : url.pathname.startsWith("/rest/v1/") ? "rest" : "other";
  const origin = req.headers["x-f17-origin"] === "test-client" ? "test-client" as const : "app" as const;
  const credential = credentialOf(req);
  const { owner, attribution, ambiguousWith } = attribute(arrival, service === "rest" ? decodeURIComponent(url.search) + raw.toString() : "",
    { origin, session: credential.session, at: arrivedAtMs });
  const sink = owner?.gateway ?? orphans.gateway;
  const e: GwEvent = { seq: sink.length + 1, service, method: req.method!, path: service === "auth" ? authPath(url) : url.pathname.replace("/rest/v1", ""),
    query: service === "rest" ? decodeURIComponent(url.search) : undefined, request: service === "rest" ? redact(raw.toString()) : undefined,
    delivered: "pending", arrivedAtMs, arrivedDuring: arrival?.id ?? null, attribution, lateAfterClose: owner ? owner.closedAtMs !== undefined : true,
    origin, credential: credential.role, ...(ambiguousWith ? { ambiguousWith } : {}) };
  sink.push(e);
  const upstreamAbort = new AbortController();
  res.on("close", () => { if (!res.writableEnded) { e.clientClosedAtMs = now(); upstreamAbort.abort(); } });
  if (service === "other") { e.status = 404; e.delivered = "gateway-404"; res.writeHead(404); res.end(); return; }
  // API gateway contract: a project API key is required on both services.
  const apikey = req.headers.apikey;
  if (apikey !== anonKey && apikey !== serviceKey) {
    e.status = 401; e.delivered = "gateway-rejected-api-key";
    res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ message: "Invalid API key" })); return;
  }
  const rule = owner && owner === active ? rules.find((r) => r.remaining > 0 && r.match(e)) : undefined;
  if (rule) { rule.remaining -= 1; e.fault = rule.action.kind; }
  const action = rule?.action;
  if (action?.kind === "hang") { e.delivered = "fault:hang (never forwarded)"; held.add(res); return; }
  if (action?.kind === "respond") {
    e.status = action.status; e.delivered = `fault:respond (not forwarded)`; e.upstreamBody = action.body;
    res.writeHead(action.status, { "content-type": action.contentType ?? "application/json; charset=utf-8" }); res.end(action.body); e.completedAtMs = now(); return;
  }
  if (action?.kind === "delay") await sleep(action.ms);
  const headers: Record<string, string> = {};
  for (const h of ["authorization", "apikey", "content-type", "prefer", "accept", "accept-profile", "content-profile", "x-client-info", "range", "x-supabase-api-version"]) {
    const v = req.headers[h]; if (typeof v === "string") headers[h] = v;
  }
  const upstreamUrl = (service === "auth" ? AUTH_UP + url.pathname.slice("/auth/v1".length) : REST_UP + url.pathname.slice("/rest/v1".length)) + url.search;
  try {
    const keepUpstream = action?.kind === "hold" || action?.kind === "drop" || action?.kind === "delayResponse";
    const upstream = await fetch(upstreamUrl, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method!) ? undefined : raw,
      signal: keepUpstream ? undefined : upstreamAbort.signal, redirect: "manual" });
    let body = await upstream.text();
    // F1.8.1: an unordered query's rows in one specific order (an order PostgreSQL is free to return).
    if (action?.kind === "reorder" && upstream.ok) { body = action.fn(body); e.fault = "reorder (rows forwarded in a fixed order)"; }
    e.status = upstream.status; e.upstreamMs = Math.round(performance.now() - started);
    e.upstreamBody = service === "auth" ? authSummary(body) : redact(body) ?? "";
    if (action?.kind === "hold") { e.delivered = "fault:hold (upstream answered; response withheld)"; held.add(res); return; }
    if (action?.kind === "drop") { e.delivered = "fault:drop (upstream answered; client socket destroyed)"; res.destroy(); return; }
    if (action?.kind === "delayResponse") await sleep(action.ms);
    if (res.destroyed || res.writableEnded) { e.delivered = "client-gone-before-response"; return; }
    const out: Record<string, string> = {};
    // x-supabase-api-version (F2.6): the request header is forwarded, so GoTrue answers in the 2024-01-01 error format; auth-js reads
    // that body's `code` only when the response carries this header, as the hosted gateway passes it. Without it a 403 bad_jwt loses its code.
    upstream.headers.forEach((v, k) => { if (["content-type", "content-range", "preference-applied", "location", "x-supabase-api-version"].includes(k)) out[k] = v; });
    res.writeHead(upstream.status, out); res.end(body); e.delivered = action?.kind === "delayResponse" ? "fault:delayResponse then delivered" : "delivered"; e.completedAtMs = now();
  } catch {
    e.delivered = upstreamAbort.signal.aborted ? "client-gone-upstream-aborted" : "upstream-transport-error"; e.completedAtMs = now();
    if (!res.destroyed) res.destroy();
  }
});

// --------------------------------------------------- synthetic provider ----
type Reply = { status?: number; body: unknown } | "hang";
type Handler = (body: Record<string, unknown>, n: number) => Reply | Promise<Reply>;
const plaid = { handlers: {} as Record<string, Handler>, byItem: new Map<string, Record<string, Handler>>() };
const tokenItem = new Map<string, string>();          // synthetic access token -> item key
const itemProvider = new Map<string, string>();       // item key -> provider item id
const itemUser = new Map<string, string>();           // item key -> owning user id
const webhookKeys = new Map<string, Record<string, unknown>>();
const plaidError = (code: string, status = 400, type = "ITEM_ERROR") => ({ status, body: { error_type: type, error_code: code, error_message: "synthetic", display_message: null, request_id: "synthetic" } });
const account = (id: string, balance = 100) => ({ account_id: id, name: `Synthetic ${id}`, official_name: null, mask: "0001", type: "depository", subtype: "checking",
  balances: { current: balance, available: balance, iso_currency_code: "CAD", unofficial_currency_code: null, limit: null } });
const tid = (id: string) => `${id}@${RUN}`;
const tx = (id: string, accountId = "acc-1", amount = 12.5, date = "2026-12-01", merchant = "Synthetic Merchant") => ({ transaction_id: tid(id), account_id: accountId, amount,
  pending: false, date, datetime: null, authorized_date: null, authorized_datetime: null, merchant_name: merchant, name: "Synthetic purchase", payment_channel: "online",
  personal_finance_category: { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_RESTAURANT" }, location: null, pending_transaction_id: null, iso_currency_code: "CAD" });
const page = (added: unknown[], next: string, hasMore = false) => ({ body: { added, modified: [], removed: [], next_cursor: next, has_more: hasMore, request_id: "synthetic" } });
const defaults: Record<string, Handler> = {
  "/link/token/create": () => ({ body: { link_token: `link-sandbox-${randomUUID()}`, expiration: "2026-12-31T00:00:00Z", request_id: "s" } }),
  "/accounts/get": () => ({ body: { accounts: [account("acc-1", 100)], item: {}, request_id: "s" } }),
  "/transactions/sync": () => page([], "c1"),
  "/item/get": (b) => ({ body: { item: { item_id: itemProvider.get(tokenItem.get(String(b.access_token)) ?? "") ?? "unknown", error: null }, request_id: "s" } }),
  "/webhook_verification_key/get": (b) => {
    const key = webhookKeys.get(String(b.key_id));
    return key ? { body: { key, request_id: "s" } } : plaidError("INVALID_WEBHOOK_VERIFICATION_KEY_ID", 400, "INVALID_INPUT");
  },
};
const delayed = (ms: number, reply: Reply): Handler => async () => { await sleep(ms); return reply; };
let plaidServer: https.Server;
function startPlaid() {
  plaidServer = https.createServer({ key: readFileSync(`${TLS}/leaf.key`), cert: readFileSync(`${TLS}/leaf.pem`) }, async (req, res) => {
    const arrival = active; const arrivedAtMs = now();
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString();
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text || "{}"); } catch { /* recorded below */ }
    const path = req.url ?? "";
    const item = typeof body.access_token === "string" ? tokenItem.get(body.access_token) ?? "unregistered-token" : null;
    const { owner, attribution, ambiguousWith } = attribute(arrival, [item ?? "", item ? uuidByKey.get(item) ?? "" : "", item ? itemUser.get(item) ?? "" : "",
      (body.user as { client_user_id?: string } | undefined)?.client_user_id ?? ""].join(" "), { at: arrivedAtMs });
    const sink = owner?.provider ?? orphans.provider;
    const ev: PlaidEvent = { seq: sink.length + 1, path, item, clientUserId: (body.user as { client_user_id?: string } | undefined)?.client_user_id,
      keyId: typeof body.key_id === "string" ? body.key_id : undefined, arrivedAtMs, reply: "pending", arrivedDuring: arrival?.id ?? null, attribution,
      lateAfterClose: owner ? owner.closedAtMs !== undefined : true, ...(ambiguousWith ? { ambiguousWith } : {}) };
    sink.push(ev);
    // A late call never reaches another case's handlers.
    const handler = owner && owner === active ? (item ? plaid.byItem.get(item)?.[path] : undefined) ?? plaid.handlers[path] ?? defaults[path] : undefined;
    if (!handler) { ev.reply = "500 no handler"; res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify(plaidError("INTERNAL_SERVER_ERROR", 500, "API_ERROR").body)); return; }
    const reply = await handler(body, sink.filter((p) => p.path === path && p.item === item).length);
    if (reply === "hang") { ev.reply = "hang"; return; }
    if (res.destroyed) { ev.reply = `client gone before ${reply.status ?? 200}`; return; }
    ev.reply = String(reply.status ?? 200);
    res.writeHead(reply.status ?? 200, { "content-type": "application/json" }); res.end(JSON.stringify(reply.body));
  });
  return new Promise<void>((resolve, reject) => { plaidServer.once("error", reject); plaidServer.listen(443, "127.0.0.1", resolve); });
}

// ------------------------------------------------------- HTTP client ----
type Jar = Map<string, string>;
function parseSetCookie(line: string, jar?: Jar): CookieMeta & { value: string } {
  const [pair, ...attrs] = line.split(";").map((s) => s.trim());
  const eq = pair.indexOf("="); const name = pair.slice(0, eq); const value = decodeURIComponent(pair.slice(eq + 1));
  const attr = (k: string) => attrs.find((a) => a.toLowerCase().startsWith(k.toLowerCase() + "="))?.split("=").slice(1).join("=") ?? null;
  const maxAge = attr("Max-Age"); const expires = attr("Expires");
  const cleared = value === "" || maxAge === "0" || (expires !== null && Date.parse(expires) < Date.now());
  return { name, value, cleared, valueChanged: jar ? (jar.has(name) ? jar.get(name) !== value : null) : null, valueBytes: value.length,
    httpOnly: attrs.some((a) => a.toLowerCase() === "httponly"), sameSite: attr("SameSite"), path: attr("Path"), maxAge };
}
function sanitizeBody(contentType: string, text: string): unknown {
  if (contentType.includes("json")) { try { return redact(text); } catch { return `<${text.length} bytes>`; } }
  return { bytes: text.length, kind: contentType.split(";")[0] || "none" };
}
/** F1.8.1 Stage C (smoke responses): every application response (body and all headers except Set-Cookie, where
 * session delivery is intended) is scanned for server-only credentials, provider access tokens, session cookie values
 * and any JWT other than the public anon key. Only kinds and labels are recorded, never values. */
const PLAID_CLIENT_VALUE = `synthetic-client-${RUN}`, PLAID_SECRET_VALUE = `synthetic-secret-${RUN}`;
const responseScan = { responses: 0, bytes: 0, leaks: [] as Array<{ label: string; kind: string }> };
function scanResponse(label: string, text: string) {
  responseScan.responses += 1; responseScan.bytes += text.length;
  const values: Record<string, string> = { "service-role key": serviceKey, "Plaid secret": PLAID_SECRET_VALUE, "Plaid client id": PLAID_CLIENT_VALUE,
    "JWT signing secret": process.env.F17_JWT_SECRET ?? "" };
  for (const [kind, v] of Object.entries(values)) {
    if (!v) continue;
    const forms = [v, Buffer.from(v).toString("base64").replace(/=+$/, ""), Buffer.from(v).toString("base64url"), encodeURIComponent(v), JSON.stringify(v).slice(1, -1)];
    if (forms.some((f) => text.includes(f))) responseScan.leaks.push({ label, kind });
  }
  if (/synthetic-access-[0-9a-f]{8}-/.test(text)) responseScan.leaks.push({ label, kind: "Plaid access token" });
  if (/base64-eyJ/.test(text)) responseScan.leaks.push({ label, kind: "session cookie value outside Set-Cookie" });
  for (const m of text.match(/eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g) ?? [])
    if (m !== anonKey) responseScan.leaks.push({ label, kind: "JWT outside Set-Cookie (not the public anon key)" });
}
/** One HTTP/1.1 request to the actual Next.js server. Cookies applied from the jar; Set-Cookie absorbed into it. */
async function call(label: string, method: string, path: string, o: { jar?: Jar; json?: unknown; raw?: string; headers?: Record<string, string>;
  absorb?: boolean; keepText?: boolean } = {}): Promise<HttpResult & { text?: string }> {
  const startedAtMs = now(); const started = performance.now();
  const payload = o.raw ?? (o.json === undefined ? undefined : JSON.stringify(o.json));
  const headers: Record<string, string> = { ...(payload !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}), ...o.headers };
  if (o.jar?.size) headers.cookie = [...o.jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
  const sid = o.jar ? jarSession.get(o.jar) : undefined;
  if (sid && active) { const used = sessionCases.get(sid) ?? []; if (used[used.length - 1] !== active) used.push(active); sessionCases.set(sid, used); }
  const flight = flightStart(path, o.jar ? jarUser.get(o.jar) ?? null : null, path + (payload ?? ""));
  const result = await new Promise<HttpResult & { text?: string }>((resolve) => {
    const req = http.request(`${APP}${path}`, { method, headers }, (res) => {
      const chunks: Buffer[] = []; res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString(); const contentType = String(res.headers["content-type"] ?? "");
        scanResponse(label, Object.entries(res.headers).filter(([k]) => k !== "set-cookie").map(([k, v]) => `${k}: ${String(v)}`).join("\n") + "\n" + text);
        const cookies = ([] as string[]).concat(res.headers["set-cookie"] ?? []).map((l) => parseSetCookie(l, o.jar));
        if (o.jar && o.absorb !== false) for (const c of cookies) { if (c.cleared) o.jar.delete(c.name); else o.jar.set(c.name, c.value); }
        resolve({ label, method, path, sentCookies: o.jar ? [...o.jar.keys()] : [], status: res.statusCode ?? 0, location: (res.headers.location as string) ?? null, contentType,
          body: sanitizeBody(contentType, text), setCookies: cookies.map((c) => ({ name: c.name, cleared: c.cleared, valueChanged: c.valueChanged, valueBytes: c.valueBytes, httpOnly: c.httpOnly, sameSite: c.sameSite, path: c.path, maxAge: c.maxAge })), elapsedMs: Math.round(performance.now() - started), startedAtMs,
          ...(o.keepText ? { text } : {}) });
      });
    });
    req.on("error", (error) => resolve({ label, method, path, sentCookies: [], status: 0, contentType: "", body: null, setCookies: [], elapsedMs: Math.round(performance.now() - started), startedAtMs, error: error.message }));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
  if (flight) flight.end = now();
  if (active) { const recorded: HttpResult & { text?: string } = { ...result }; delete recorded.text; active.http.push(recorded); }
  return result;
}
const authCookies = (r: HttpResult) => r.setCookies.filter((c) => c.name.startsWith("sb-"));

/** HTTP/1.1 response framing (RFC 9112 section 6.3): no body for 1xx/204/304; chunked; Content-Length; else until close.
 * `complete` is true only at a valid message boundary. Interim 100 responses are not expected (no Expect header is sent). */
type RawResponse = { complete: boolean; malformed: boolean; status: number; headers: Record<string, string>; body: Buffer; framing: string };
function parseHttpResponse(buf: Buffer, closed: boolean): RawResponse | null {
  const end = buf.indexOf("\r\n\r\n");
  if (end < 0) return null;
  const lines = buf.subarray(0, end).toString("latin1").split("\r\n");
  const m = /^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(lines[0]);
  if (!m) return { complete: false, malformed: true, status: 0, headers: {}, body: Buffer.alloc(0), framing: "malformed status line" };
  const status = Number(m[1]); const headers: Record<string, string> = {};
  for (const l of lines.slice(1)) { const i = l.indexOf(":"); if (i > 0) { const k = l.slice(0, i).trim().toLowerCase(); const v = l.slice(i + 1).trim(); headers[k] = headers[k] === undefined ? v : `${headers[k]}, ${v}`; } }
  const rest = buf.subarray(end + 4);
  const out = (complete: boolean, body: Buffer, framing: string, malformed = false): RawResponse => ({ complete, malformed, status, headers, body, framing });
  if (status < 200 || status === 204 || status === 304) return out(true, Buffer.alloc(0), "no body");
  if (/\bchunked\b/i.test(headers["transfer-encoding"] ?? "")) {
    const parts: Buffer[] = []; let p = 0;
    for (;;) {
      const le = rest.indexOf("\r\n", p); if (le < 0) return out(false, Buffer.concat(parts), "chunked");
      const size = parseInt(rest.subarray(p, le).toString("latin1").split(";")[0].trim(), 16);
      if (!Number.isFinite(size) || size < 0) return out(false, Buffer.concat(parts), "chunked", true);
      if (size === 0) {
        const done = rest.subarray(le + 2, le + 4).toString("latin1") === "\r\n" || rest.indexOf("\r\n\r\n", le) >= 0;
        return out(done, Buffer.concat(parts), "chunked");
      }
      if (rest.length < le + 2 + size + 2) return out(false, Buffer.concat(parts), "chunked");
      parts.push(rest.subarray(le + 2, le + 2 + size)); p = le + 2 + size + 2;
    }
  }
  if (headers["content-length"] !== undefined) {
    const n = Number(headers["content-length"]);
    if (!Number.isInteger(n) || n < 0) return out(false, rest, "content-length", true);
    return out(rest.length >= n, rest.subarray(0, n), "content-length");
  }
  return out(closed, rest, "until close");
}
/** Raw socket request: full control over framing, stalls and disconnects. The response is read to a valid
 * HTTP/1.1 message boundary (see parseHttpResponse); a timeout or an incomplete message is reported as such. */
async function rawRequest(label: string, head: string, parts: Array<{ data?: string | Buffer; pauseMs?: number; destroy?: boolean }>, waitMs = 15_000) {
  const started = performance.now(); const startedAtMs = now();
  const flight = flightStart(head.split(" ")[1] ?? "", null, head + parts.map((p) => (p.data === undefined ? "" : p.data.toString())).join(""));
  const sock = net.connect(APP_PORT, "127.0.0.1");
  const chunks: Buffer[] = []; let closedByServerAtMs: number | null = null; let writeErrors = 0; let responseAtMs: number | null = null;
  let destroyedByClient = false; let completeAtMs: number | null = null;
  const at = () => Math.round(performance.now() - started);
  sock.on("data", (d: Buffer) => {
    if (responseAtMs === null) responseAtMs = at();
    chunks.push(d);
    if (completeAtMs === null && parseHttpResponse(Buffer.concat(chunks), false)?.complete) completeAtMs = at();
  });
  sock.on("end", () => { closedByServerAtMs ??= at(); });
  sock.on("close", () => { closedByServerAtMs ??= at(); });
  sock.on("error", () => { writeErrors += 1; });
  await new Promise<void>((resolve) => sock.once("connect", () => resolve()));
  sock.write(head);
  let writtenAfterResponse = 0;
  for (const p of parts) {
    if (p.pauseMs) await sleep(p.pauseMs);
    if (closedByServerAtMs !== null) break;
    if (p.destroy) { destroyedByClient = true; sock.destroy(); break; }
    if (p.data !== undefined && !sock.destroyed) {
      if (responseAtMs !== null) writtenAfterResponse += Buffer.byteLength(p.data);
      await new Promise<void>((resolve) => sock.write(p.data!, () => resolve()));
    }
  }
  const until = performance.now() + waitMs;
  while (performance.now() < until && !destroyedByClient && completeAtMs === null && closedByServerAtMs === null) await sleep(10);
  // Give the platform a moment to decide what to do with the connection.
  await sleep(300);
  const parsed = parseHttpResponse(Buffer.concat(chunks), closedByServerAtMs !== null && !destroyedByClient);
  if (chunks.length) scanResponse(label, Buffer.concat(chunks).toString("latin1").split("\r\n").filter((l) => !/^set-cookie:/i.test(l)).join("\r\n"));
  const status = parsed?.status ?? 0;
  const contentType = parsed?.headers["content-type"] ?? "";
  const text = parsed ? parsed.body.toString("utf8") : "";
  const r = { label, status, complete: parsed?.complete ?? false, malformed: parsed?.malformed ?? false, framing: parsed?.framing ?? "no response",
    elapsedMs: Math.round(performance.now() - started), startedAtMs, responseAtMs, completeAtMs, serverClosedSocketAtMs: closedByServerAtMs,
    socketStillOpenAfterResponse: !sock.destroyed && closedByServerAtMs === null, writtenAfterResponseBytes: writtenAfterResponse, writeErrors, destroyedByClient,
    location: parsed?.headers.location ?? null, contentType, connectionHeader: parsed?.headers.connection ?? null, bodyBytes: parsed?.body.length ?? 0,
    body: (contentType.includes("json") && parsed?.complete ? redact(text) : text.length) as unknown };
  sock.destroy();
  if (flight) flight.end = now();
  active?.http.push({ label, method: "RAW", path: head.split(" ")[1], sentCookies: [], status, contentType, body: r, setCookies: [], elapsedMs: r.elapsedMs, startedAtMs });
  return r;
}

// ------------------------------------------------- users and sessions ----
type User = { id: string; email: string; password: string; label: string };
type Session = { jar: Jar; accessToken: string; refreshToken: string; user: User; signedAtMs: number; expiresAt: number };
/** Test-only marker on the harness's own direct gateway requests (never sent by the application). */
const TEST_CLIENT = { "x-f17-origin": "test-client" } as const;
async function admin(method: string, path: string, body?: unknown) {
  const res = await fetch(`${GATEWAY}/auth/v1${path}`, { method, headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, "content-type": "application/json", ...TEST_CLIENT },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> | null };
}
async function makeUser(label: string): Promise<User> {
  const email = `${label}-${RUN}@f17.invalid`; const password = `pw-${randomUUID()}`;
  const r = await admin("POST", "/admin/users", { email, password, email_confirm: true });
  if (r.status !== 200 || typeof r.body?.id !== "string") throw new Error(`GoTrue admin create failed: ${r.status}`);
  return { id: r.body.id, email, password, label };
}
/** A real GoTrue password sign-in through the installed @supabase/ssr server client; cookies land in the jar. */
async function signIn(user: User): Promise<Session> {
  const jar: Jar = new Map();
  const client = createServerClient(GATEWAY, anonKey, { global: { headers: TEST_CLIENT }, cookies: {
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    setAll: (cs) => { for (const c of cs) { if (!c.value || c.options?.maxAge === 0) jar.delete(c.name); else jar.set(c.name, c.value); } },
  } });
  const { data, error } = await client.auth.signInWithPassword({ email: user.email, password: user.password });
  if (error || !data.session) throw new Error(`sign-in failed: ${error?.message}`);
  if (![...jar.keys()].some((k) => k.startsWith("sb-"))) throw new Error("SSR SDK produced no session cookie");
  jarUser.set(jar, user.id);
  const sessionId = decodeJwt(data.session.access_token).session_id;
  if (typeof sessionId === "string") jarSession.set(jar, sessionId);
  return { jar, accessToken: data.session.access_token, refreshToken: data.session.refresh_token, user, signedAtMs: now(), expiresAt: data.session.expires_at! };
}
async function waitUntilMs(target: number) { while (now() < target) await sleep(Math.min(1000, target - now())); }
/** Refresh-token rows for a user, without token values. */
const refreshRows = (userId: string) => sqlJson<Array<{ id: number; revoked: boolean; parent: boolean }>>(
  `select coalesce(json_agg(json_build_object('id', id, 'revoked', revoked, 'parent', parent is not null) order by id), '[]') from auth.refresh_tokens where user_id='${userId}'`);
const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12); // compared in memory only

// ------------------------------------------------------------ fixtures ----
type Item = { key: string; user: User; item: string; provider: string; accessToken: string };
async function makeItem(user: User, name: string, o: { cursor?: string | null; status?: string; lastError?: string | null; accounts?: string[]; lockToken?: string | null;
  institution?: string; txs?: Array<{ id: string; amount: number; date?: string; merchant?: string }> } = {}): Promise<Item> {
  const item = randomUUID(); const provider = `f17-${name}-${item.slice(0, 8)}`; const accessToken = `synthetic-access-${item}`;
  const q = (v: string | null | undefined) => v === null || v === undefined ? "null" : `'${v}'`;
  const lockExpiry = o.lockToken ? "now() + interval '5 minutes'" : "null";
  await sql(`insert into public.plaid_items (id, user_id, plaid_item_id, institution_name, status, transactions_cursor, last_sync_error, sync_lock_token, sync_lock_expires_at)
      values ('${item}','${user.id}','${provider}',${q(o.institution ?? `F17 Bank ${name}`)},${q(o.status ?? "active")},${q(o.cursor === undefined ? "c0" : o.cursor)},${q(o.lastError)},${q(o.lockToken)},${lockExpiry});
    insert into public.plaid_item_secrets (plaid_item_id, access_token) values ('${item}','${accessToken}');
    ${(o.accounts ?? ["acc-1"]).map((a) => `insert into public.accounts (user_id, plaid_item_id, plaid_account_id, type, name, currency, current_balance) values ('${user.id}','${item}','${a}','depository','Synthetic ${a} ${name}','CAD', 100);`).join("\n")}
    ${(o.txs ?? []).map((t) => `insert into public.transactions (user_id, plaid_item_id, account_id, plaid_transaction_id, amount, posted_date, merchant, name, pending)
        select '${user.id}','${item}', a.id, '${tid(t.id)}', ${t.amount}, '${t.date ?? "2026-12-01"}', ${q(t.merchant ?? "F17 Merchant")}, 'F17 synthetic', false from public.accounts a where a.plaid_item_id='${item}' limit 1;`).join("\n")}`);
  tokenItem.set(accessToken, name); itemProvider.set(name, provider); itemUser.set(name, user.id); itemOwner.set(item, user.id);
  itemProviderId.set(item, provider); itemCreatedAt.set(item, now()); uuidByKey.set(name, item);
  active?.keys.push(item, name, provider);
  return { key: name, user, item, provider, accessToken };
}
async function state(i: Item) {
  return sqlJson(`select json_build_object(
    'item', (select json_build_object('status', status, 'cursor', transactions_cursor, 'last_sync_status', last_sync_status, 'last_sync_error', last_sync_error,
      'lock_token_set', sync_lock_token is not null, 'lock_live', sync_lock_expires_at > now()) from public.plaid_items where id='${i.item}'),
    'accounts', (select coalesce(json_agg(json_build_object('id', plaid_account_id, 'balance', current_balance, 'active', is_active) order by plaid_account_id), '[]') from public.accounts where plaid_item_id='${i.item}'),
    'transactions', (select coalesce(json_agg(json_build_object('id', plaid_transaction_id, 'amount', amount, 'removed', is_removed) order by plaid_transaction_id), '[]') from public.transactions where plaid_item_id='${i.item}'),
    'secrets', (select count(*) from public.plaid_item_secrets where plaid_item_id='${i.item}'))`);
}
const userWrites = (userId: string) => sqlJson<Record<string, number>>(`select json_build_object('items', (select count(*) from public.plaid_items where user_id='${userId}'),
  'accounts', (select count(*) from public.accounts where user_id='${userId}'), 'transactions', (select count(*) from public.transactions where user_id='${userId}'),
  'leases', (select count(*) from public.plaid_items where user_id='${userId}' and sync_lock_token is not null), 'secrets', (select count(*) from public.plaid_item_secrets s join public.plaid_items i on i.id=s.plaid_item_id where i.user_id='${userId}'))`);

async function signedWebhook(payload: Record<string, unknown>, o: { register?: boolean; tamper?: boolean } = {}) {
  const raw = JSON.stringify(payload);
  const kid = `f17-kid-${randomUUID()}`;
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const served = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig", created_at: Math.floor(Date.now() / 1000) - 60, expired_at: null };
  if (o.register !== false) webhookKeys.set(kid, served);
  const header = await new SignJWT({ request_body_sha256: createHash("sha256").update(o.tamper ? raw + " " : raw).digest("hex") })
    .setProtectedHeader({ alg: "ES256", kid, typ: "JWT" }).setIssuedAt().sign(privateKey);
  return { raw, header, kid };
}
const webhook = (label: string, w: { raw: string; header: string }, jar?: Jar) =>
  call(label, "POST", "/api/plaid/webhook", { raw: w.raw, headers: { "plaid-verification": w.header }, jar });

// -------------------------------------------------------- Next.js server ----
const PRODUCTION = process.env.F17_APP_MODE === "production";
const BUILD_ID = PRODUCTION ? readFileSync("/work/.next/BUILD_ID", "utf8").trim() : null;
let next: ChildProcess | undefined;
const users: Record<string, User> = {};
const early: Record<string, Session> = {};
const warmup: Array<Record<string, unknown>> = [];
beforeAll(async () => {
  const longJwt = (claims: Record<string, unknown>) => new SignJWT(claims).setProtectedHeader({ alg: "HS256", typ: "JWT" }).setIssuedAt().setExpirationTime("6h").sign(SECRET);
  // Production: the anon key is inlined into the artifact at build time and must be the one it was built with.
  if (PRODUCTION && !process.env.F17_ANON_KEY) throw new Error("F17_ANON_KEY is required in production mode");
  anonKey = process.env.F17_ANON_KEY ?? await longJwt({ iss: "supabase", role: "anon" });
  serviceKey = await longJwt({ iss: "supabase", role: "service_role" });
  await new Promise<void>((resolve) => gateway.listen(GATEWAY_PORT, "127.0.0.1", resolve));
  await startPlaid();
  const log = createWriteStream(`${EVIDENCE}/${PRODUCTION ? "next-start" : "next-dev"}.log`, { mode: 0o600 });
  // The application sees only synthetic configuration; no .env file exists in the workspace.
  const server: ChildProcess = spawn(process.execPath, ["node_modules/next/dist/bin/next", PRODUCTION ? "start" : "dev", "-p", String(APP_PORT), "-H", "127.0.0.1"], {
    cwd: "/work", stdio: ["ignore", "pipe", "pipe"],
    env: { NODE_ENV: PRODUCTION ? "production" : "development", PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/tmp", LANG: "C.UTF-8", NEXT_TELEMETRY_DISABLED: "1", NEXT_PUBLIC_SUPABASE_URL: GATEWAY,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: anonKey, SUPABASE_SERVICE_ROLE_KEY: serviceKey, PLAID_CLIENT_ID: PLAID_CLIENT_VALUE, PLAID_SECRET: PLAID_SECRET_VALUE,
      PLAID_ENV: "sandbox", APP_BASE_URL: APP, NODE_EXTRA_CA_CERTS: `${TLS}/ca.pem` },
  });
  next = server;
  server.stdout!.pipe(log); server.stderr!.pipe(log);
  const readyBy = performance.now() + 240_000;
  for (;;) {
    const r = await fetch(`${APP}/login`).then((x) => x.status).catch(() => 0);
    if (r === 200) break;
    if (performance.now() > readyBy || server.exitCode !== null) throw new Error(`next ${PRODUCTION ? "start" : "dev"} not ready (${r}, exit ${server.exitCode})`);
    await sleep(1000);
  }
  begin("setup", "users via the GoTrue admin API, early sessions, route compilation (not a test case)");
  // Users (actual GoTrue admin API) and early sessions that must age before H03/H04.
  for (const label of ["a", "b", "c", "d", "e", "f", "u18", "u19"]) users[label] = await makeUser(label);
  for (const label of ["h03api", "h03page", "h04a", "h04b", "h04c", "h04d", "h04e", "h16"]) {
    users[label] = await makeUser(label); early[label] = await signIn(users[label]);
  }
  // Compile every route and page once (dev compilation is not part of any measured deadline).
  const jar = (await signIn(users.e)).jar;
  for (const [method, path] of [["GET", "/dashboard"], ["GET", "/connect-bank"], ["GET", "/accounts"], ["GET", `/accounts/${randomUUID()}`], ["POST", "/api/plaid/link-token"],
    ["POST", "/api/plaid/add-account"], ["POST", "/api/plaid/update-link-token"], ["POST", "/api/plaid/exchange"], ["POST", "/api/plaid/refresh-accounts"],
    ["POST", "/api/plaid/sync-transactions"], ["POST", "/api/plaid/sync-all"], ["POST", "/api/plaid/webhook"]] as const) {
    const started = performance.now();
    const r = await call(`warmup ${path}`, method, path, { jar, json: method === "POST" ? {} : undefined });
    warmup.push({ method, path, status: r.status, ms: Math.round(performance.now() - started) });
  }
  close();
});
afterEach(() => { close(); for (const res of held) res.destroy(); held.clear(); rules = []; });
afterAll(async () => {
  close();
  next?.kill("SIGTERM");
  await new Promise((resolve) => { if (!next || next.exitCode !== null) resolve(null); else { next.once("exit", resolve); setTimeout(resolve, 10_000); } });
  gateway.closeAllConnections(); plaidServer?.closeAllConnections();
  await Promise.all([new Promise((r) => gateway.close(r)), new Promise((r) => plaidServer?.close(r))]);
  const out = cases.map((c) => ({ ...c, keys: undefined, source: SOURCE,
    requestCounts: { http: c.http.length, gatewayAuth: c.gateway.filter((g) => g.service === "auth").length, gatewayRest: c.gateway.filter((g) => g.service === "rest").length,
      provider: c.provider.length, lateAfterClose: c.gateway.filter((g) => g.lateAfterClose).length + c.provider.filter((p) => p.lateAfterClose).length,
      ambiguous: c.gateway.filter((g) => g.ambiguousWith?.length).length + c.provider.filter((p) => p.ambiguousWith?.length).length } }));
  // Attribution summary: every late, ambiguous and user-scoped event is listed; nothing is dropped or relabelled.
  const all = cases.flatMap((c) => [...c.gateway.map((g) => ({ case: c.id, kind: "gateway", seq: g.seq, at: g.arrivedAtMs, what: `${g.method} ${g.path}${g.query ?? ""}`,
    arrivedDuring: g.arrivedDuring, attribution: g.attribution, late: g.lateAfterClose, ambiguousWith: g.ambiguousWith, origin: g.origin })),
    ...c.provider.map((p) => ({ case: c.id, kind: "provider", seq: p.seq, at: p.arrivedAtMs, what: p.path, arrivedDuring: p.arrivedDuring, attribution: p.attribution,
      late: p.lateAfterClose, ambiguousWith: p.ambiguousWith, origin: "app" }))]);
  const injected = (e: { what: string }) => H18_INJECTED.some((q) => e.what.includes(q));
  const attributionSummary = {
    rule: "F1.8.1: test-client origin; session correlation; in-flight + could-cause rule for service-role events; key rule last",
    late: all.filter((e) => e.late).map((e) => ({ ...e, h18SyntheticInjection: injected(e) })),
    lateExcludingH18Injections: all.filter((e) => e.late && !injected(e)).length,
    ambiguous: all.filter((e) => e.ambiguousWith?.length).map((e) => ({ ...e, h18SyntheticInjection: injected(e) })),
    userScoped: all.filter((e) => e.attribution.startsWith("user-scoped")).length,
    byAttribution: all.reduce<Record<string, number>>((acc, e) => { acc[e.attribution] = (acc[e.attribution] ?? 0) + 1; return acc; }, {}),
    orphans: { gateway: orphans.gateway.length, provider: orphans.provider.length },
  };
  writeFileSync(`${EVIDENCE}/http-evidence.json`, JSON.stringify({ run: RUN, source: SOURCE, mode: PRODUCTION ? "production (next start)" : "development (next dev)", buildId: BUILD_ID,
    warmup, timings, attributionSummary, responseScan, cases: out, orphans }, null, 2), { mode: 0o600 });
});

// F2 HTTP Error Contract: the structured fields every classified error carries (errorResponse.ts).
const UNAUTHENTICATED = { code: "UNAUTHENTICATED", message: "Please sign in to continue.", action: "sign_in", outcome: "not_applied" } as const;
const AUTH_UNAVAILABLE = { code: "AUTH_UNAVAILABLE", message: "Authentication is temporarily unavailable.", action: "retry", outcome: "not_applied" } as const;

// ================================================================ cases ====
it("H01 actual GoTrue sessions: users A/B authenticate; missing/invalid sessions rejected; auth.uid() resolves through PostgREST", async () => {
  begin("H01", "real GoTrue sessions identify the right user end to end; missing or forged sessions get no provider or DB work", [users.a.id, users.b.id]);
  const a = await signIn(users.a); const b = await signIn(users.b);
  const ia = await makeItem(users.a, "h01a", { txs: [{ id: "h01-today", amount: -12.5, date: new Date().toISOString().slice(0, 10) }] });
  step("GoTrue users", await sqlJson(`select json_agg(json_build_object('id', id, 'aud', aud, 'role', role, 'confirmed', email_confirmed_at is not null) order by email) from auth.users where id in ('${users.a.id}','${users.b.id}')`));
  step("session cookies from the installed SSR SDK", { a: [...a.jar.keys()], b: [...b.jar.keys()] });
  const ra = await call("A link-token", "POST", "/api/plaid/link-token", { jar: a.jar });
  const rb = await call("B link-token", "POST", "/api/plaid/link-token", { jar: b.jar });
  check("A and B each receive a link token for their own GoTrue identity", () => {
    expect(ra.status).toBe(200); expect(rb.status).toBe(200);
    expect(active!.provider.filter((p) => p.path === "/link/token/create").map((p) => p.clientUserId)).toEqual([users.a.id, users.b.id]);
  });
  const before = await userWrites(users.a.id);
  const providerBefore = active!.provider.length;
  const missing = await Promise.all([
    call("no session link-token", "POST", "/api/plaid/link-token"),
    call("no session update-link-token", "POST", "/api/plaid/update-link-token", { json: { plaid_item_uuid: ia.item } }),
    call("no session sync-all", "POST", "/api/plaid/sync-all"),
    call("no session sync-transactions", "POST", "/api/plaid/sync-transactions", { json: { plaid_item_uuid: ia.item } }),
  ]);
  // A forged session: well-formed cookie, JWT signed with a different key, not expired.
  const forgedJwt = await new SignJWT({ sub: users.a.id, role: "authenticated", aud: "authenticated", session_id: randomUUID() }).setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(randomUUID() + randomUUID()));
  const cookieName = [...a.jar.keys()].find((k) => k.startsWith("sb-"))!.replace(/\.\d+$/, "");
  const forgedSession = { access_token: forgedJwt, refresh_token: "forged", token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: { id: users.a.id, aud: "authenticated", role: "authenticated", email: users.a.email } };
  const forged: Jar = new Map([[cookieName, "base64-" + Buffer.from(JSON.stringify(forgedSession)).toString("base64url")]]);
  const invalid = await Promise.all([
    call("forged session link-token", "POST", "/api/plaid/link-token", { jar: new Map(forged) }),
    call("forged session update-link-token", "POST", "/api/plaid/update-link-token", { jar: new Map(forged), json: { plaid_item_uuid: ia.item } }),
    call("forged session dashboard", "GET", "/dashboard", { jar: new Map(forged) }),
  ]);
  const page = await call("no session dashboard", "GET", "/dashboard");
  check("missing sessions are rejected with the F2 contract: 401 UNAUTHENTICATED/sign_in/not_applied plus each route's legacy error", () => {
    expect(missing.map((r) => r.status)).toEqual([401, 401, 401, 401]);
    expect(missing[0].body).toEqual({ error: { message: "Failed to create link token" }, success: false, ...UNAUTHENTICATED });
    expect(missing[1].body).toEqual({ error: "User is not authenticated", ...UNAUTHENTICATED });
    expect(missing[2].body).toEqual({ error: "User is not authenticated", ...UNAUTHENTICATED });
    expect(missing[3].body).toEqual({ error: "Failed to sync transactions", ...UNAUTHENTICATED });
  });
  check("forged sessions are rejected by GoTrue and never reach provider work", () => {
    expect(invalid[0]).toMatchObject({ status: 401, body: { error: { message: "Failed to create link token" }, success: false, ...UNAUTHENTICATED } });
    expect(invalid[1]).toMatchObject({ status: 401, body: { error: "User is not authenticated", ...UNAUTHENTICATED } });
    expect(invalid[2].status).toBe(307); expect(invalid[2].location).toContain("/login");
    expect(active!.gateway.filter((g) => isUserLookup(g) && g.status === 403).length).toBeGreaterThan(0);
  });
  check("an unauthenticated page request is redirected to /login", () => { expect(page.status).toBe(307); expect(page.location).toContain("/login"); });
  const afterRejected = await userWrites(users.a.id);
  check("no provider call and no DB write for any rejected request", () => { expect(active!.provider.length).toBe(providerBefore); expect(afterRejected).toEqual(before); });
  // auth.uid() through the actual PostgREST request path with each user's GoTrue access token.
  const today = new Date().toISOString().slice(0, 10);
  const rpc = async (token: string) => { const r = await fetch(`${GATEWAY}/rest/v1/rpc/get_daily_expenses`, { method: "POST", headers: { apikey: anonKey, authorization: `Bearer ${token}`, "content-type": "application/json", ...TEST_CLIENT }, body: JSON.stringify({ target_date: today }) }); return { status: r.status, body: await r.json() }; };
  const uidA = await rpc(a.accessToken); const uidB = await rpc(b.accessToken);
  step("auth.uid() via get_daily_expenses", { a: uidA, b: uidB });
  check("auth.uid() resolves to the caller through PostgREST (A sees its own spend, B none)", () => { expect(uidA).toEqual({ status: 200, body: -12.5 }); expect(uidB).toEqual({ status: 200, body: 0 }); });
  active!.auth.push({ sessionCookieNames: [...a.jar.keys()], forgedCookieName: cookieName, userLookups: active!.gateway.filter(isUserLookup).map((g) => g.status) });
});

it("H02 RLS through HTTP: own rows visible; cross-user, anon, writes, secrets and RPCs rejected", async () => {
  begin("H02", "PostgREST with real user JWTs enforces RLS and privileges; positive own-row visibility is mandatory", [users.a.id, users.b.id]);
  const a = await signIn(users.a); const b = await signIn(users.b);
  const ia = await makeItem(users.a, "h02a", { txs: [{ id: "h02-a1", amount: -5 }] });
  const ib = await makeItem(users.b, "h02b", { txs: [{ id: "h02-b1", amount: -7 }] });
  const rest = async (label: string, token: string, method: string, path: string, body?: unknown) => {
    const r = await fetch(`${GATEWAY}/rest/v1${path}`, { method, headers: { apikey: anonKey, authorization: `Bearer ${token}`, "content-type": "application/json", prefer: "return=representation", ...TEST_CLIENT },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); const out = { label, status: r.status, body: redact(text) };
    step(label, out); return out as { label: string; status: number; body: unknown };
  };
  const dbBefore = { a: await state(ia), b: await state(ib) };
  const ownItems = await rest("A own plaid_items", a.accessToken, "GET", "/plaid_items?select=id,user_id");
  const ownAccounts = await rest("A own accounts", a.accessToken, "GET", `/accounts?select=plaid_item_id&plaid_item_id=eq.${ia.item}`);
  const ownTx = await rest("A own transactions", a.accessToken, "GET", `/transactions?select=plaid_transaction_id&plaid_item_id=eq.${ia.item}`);
  const dbOwnItems = await sqlJson<string[]>(`select coalesce(json_agg(id order by id), '[]') from public.plaid_items where user_id='${users.a.id}'`);
  check("positive: A sees exactly its own Items (equal to the DB), its accounts and transactions", () => {
    expect(ownItems.status).toBe(200);
    expect((ownItems.body as Array<{ id: string; user_id: string }>).map((r) => r.id).sort()).toEqual(dbOwnItems);
    expect((ownItems.body as Array<{ user_id: string }>).every((r) => r.user_id === users.a.id)).toBe(true);
    expect(ownAccounts).toMatchObject({ status: 200, body: [{ plaid_item_id: ia.item }] });
    expect(ownTx).toMatchObject({ status: 200, body: [{ plaid_transaction_id: tid("h02-a1") }] });
  });
  const crossItem = await rest("A reads B's Item", a.accessToken, "GET", `/plaid_items?select=id&id=eq.${ib.item}`);
  const crossTx = await rest("A reads B's transactions", a.accessToken, "GET", `/transactions?select=id&user_id=eq.${users.b.id}`);
  const crossAcc = await rest("A reads B's accounts", a.accessToken, "GET", `/accounts?select=id&plaid_item_id=eq.${ib.item}`);
  check("cross-user reads return no rows", () => { for (const r of [crossItem, crossTx, crossAcc]) expect(r).toEqual({ label: r.label, status: 200, body: [] }); });
  const anon = await rest("anon reads plaid_items", anonKey, "GET", "/plaid_items?select=id");
  const anonTx = await rest("anon reads transactions", anonKey, "GET", "/transactions?select=id");
  check("anon is rejected (42501 -> 401)", () => { for (const r of [anon, anonTx]) { expect(r.status).toBe(401); expect(r.body).toMatchObject({ code: "42501" }); } });
  const writes = [
    await rest("A inserts a transaction", a.accessToken, "POST", "/transactions", { user_id: users.a.id, plaid_item_id: ia.item, plaid_transaction_id: tid("h02-forged"), amount: -1, posted_date: "2026-12-01", name: "x" }),
    await rest("A updates its own Item status", a.accessToken, "PATCH", `/plaid_items?id=eq.${ia.item}`, { status: "revoked" }),
    await rest("A updates B's Item", a.accessToken, "PATCH", `/plaid_items?id=eq.${ib.item}`, { last_sync_error: "x" }),
    await rest("A deletes its accounts", a.accessToken, "DELETE", `/accounts?plaid_item_id=eq.${ia.item}`),
    await rest("A inserts an Item", a.accessToken, "POST", "/plaid_items", { user_id: users.a.id, plaid_item_id: `forged-${RUN}`, status: "active" }),
  ];
  check("financial writes are rejected (42501 -> 403)", () => { for (const w of writes) { expect(w.status).toBe(403); expect(w.body).toMatchObject({ code: "42501" }); } });
  const secrets = await rest("A reads plaid_item_secrets", a.accessToken, "GET", `/plaid_item_secrets?select=access_token&plaid_item_id=eq.${ia.item}`);
  const anonSecrets = await rest("anon reads plaid_item_secrets", anonKey, "GET", "/plaid_item_secrets?select=access_token");
  check("secrets are never readable (403 authenticated, 401 anon)", () => { expect(secrets).toMatchObject({ status: 403, body: { code: "42501" } }); expect(anonSecrets).toMatchObject({ status: 401, body: { code: "42501" } }); });
  const lease = randomUUID();
  const rpcs = [
    await rest("A rpc commit_plaid_sync", a.accessToken, "POST", "/rpc/commit_plaid_sync", { p_user_id: users.a.id, p_item_id: ia.item, p_lease_token: lease, p_expected_cursor: "c0", p_next_cursor: "cX", p_added: [], p_modified: [], p_removed: [] }),
    await rest("A rpc commit_plaid_accounts", a.accessToken, "POST", "/rpc/commit_plaid_accounts", { p_user_id: users.a.id, p_item_id: ia.item, p_lease_token: lease, p_expected_cursor: "c0", p_accounts: [], p_snapshot_time: new Date().toISOString() }),
    await rest("A rpc record_plaid_sync_failure", a.accessToken, "POST", "/rpc/record_plaid_sync_failure", { p_user_id: users.a.id, p_item_id: ia.item, p_lease_token: lease, p_expected_cursor: "c0", p_error_code: "X", p_requires_update: false }),
    await rest("A rpc initialize_plaid_item", a.accessToken, "POST", "/rpc/initialize_plaid_item", { p_user_id: users.a.id, p_plaid_item_id: `forged-${RUN}`, p_access_token: "x", p_institution_id: null, p_institution_name: null, p_accounts: [], p_snapshot_time: new Date().toISOString() }),
    await rest("anon rpc commit_plaid_sync", anonKey, "POST", "/rpc/commit_plaid_sync", { p_user_id: users.a.id, p_item_id: ia.item, p_lease_token: lease, p_expected_cursor: "c0", p_next_cursor: "cX", p_added: [], p_modified: [], p_removed: [] }),
  ];
  check("privileged RPCs are not executable by authenticated (403) or anon (401)", () => {
    expect(rpcs.map((r) => r.status)).toEqual([403, 403, 403, 403, 401]);
    for (const r of rpcs) expect(r.body).toMatchObject({ code: "42501" });
  });
  const dbAfter = { a: await state(ia), b: await state(ib) };
  check("DB unchanged after every rejected write/RPC", () => { expect(dbAfter).toEqual(dbBefore); });
  const bOwn = await rest("B own plaid_items", b.accessToken, "GET", "/plaid_items?select=id");
  check("positive for B: B sees its own Item and not A's", () => {
    expect((bOwn.body as Array<{ id: string }>).map((r) => r.id)).toContain(ib.item);
    expect((bOwn.body as Array<{ id: string }>).map((r) => r.id)).not.toContain(ia.item);
  });
});

it("H05 the signed webhook bypasses user Auth entirely", async () => {
  begin("H05", "webhook requests never consult GoTrue, with or without user cookies", [users.f.id]);
  const i = await makeItem(users.f, "h05");
  plaid.byItem.set(i.key, { "/transactions/sync": () => page([tx("h05-t1")], "c1") });
  const w = await signedWebhook({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: i.provider });
  const plain = await webhook("signed webhook without cookies", w);
  const stale = early.h04e; // an aging user session: must not trigger a refresh on the webhook path
  const w2 = await signedWebhook({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: i.provider });
  const withCookies = await webhook("signed webhook carrying a user session cookie", w2, new Map(stale.jar));
  check("200 with sync results; the cookie-carrying request is processed identically", () => {
    expect(plain).toMatchObject({ status: 200, body: { ok: true, added: 1 } }); expect(withCookies).toMatchObject({ status: 200, body: { ok: true } });
  });
  check("zero GoTrue requests and no Set-Cookie during the case", () => {
    expect(active!.gateway.filter((g) => g.service === "auth")).toEqual([]);
    expect([...authCookies(plain), ...authCookies(withCookies)]).toEqual([]);
  });
  step("final", await state(i));
});

it("H06 request body limits over real HTTP: normal, malformed, non-object, oversized declared, chunked oversized, stalled, client disconnect", async () => {
  begin("H06", "bodies are bounded on the received stream; reader cancellation is distinguished from socket closure", [users.a.id]);
  const a = await signIn(users.a);
  const unknown = await signedWebhook({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: `unknown-${RUN}` });
  const normal = await webhook("normal webhook body (unknown Item)", unknown);
  const malformedRaw = "{not json";
  const mal = await (async () => {
    const kid = `f17-kid-${randomUUID()}`; const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
    webhookKeys.set(kid, { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig", created_at: Math.floor(Date.now() / 1000) - 60, expired_at: null });
    const sign = async (raw: string) => new SignJWT({ request_body_sha256: createHash("sha256").update(raw).digest("hex") }).setProtectedHeader({ alg: "ES256", kid, typ: "JWT" }).setIssuedAt().sign(privateKey);
    return { malformed: await webhook("malformed JSON (signed)", { raw: malformedRaw, header: await sign(malformedRaw) }),
      array: await webhook("non-object JSON array (signed)", { raw: "[1,2]", header: await sign("[1,2]") }),
      string: await webhook("non-object JSON string (signed)", { raw: "\"x\"", header: await sign("\"x\"") }) };
  })();
  check("normal -> 200 ignored; malformed and non-object -> 400", () => {
    expect(normal).toMatchObject({ status: 200, body: { ok: true, ignored: true } });
    for (const r of [mal.malformed, mal.array, mal.string]) expect(r).toMatchObject({ status: 400, body: { error: "Invalid request body" } });
  });
  const authed = await Promise.all([
    call("authenticated malformed JSON (sync-transactions)", "POST", "/api/plaid/sync-transactions", { jar: a.jar, raw: "{bad" }),
    call("authenticated non-object JSON (sync-transactions)", "POST", "/api/plaid/sync-transactions", { jar: a.jar, raw: "[]" }),
  ]);
  check("authenticated routes share the body contract (400)", () => { for (const r of authed) expect(r).toMatchObject({ status: 400, body: { error: "Invalid request body" } }); });
  const head = (len: string | null, extra = "") => `POST /api/plaid/webhook HTTP/1.1\r\nHost: 127.0.0.1:${APP_PORT}\r\nContent-Type: application/json\r\nplaid-verification: x\r\n${len === null ? "Transfer-Encoding: chunked\r\n" : `Content-Length: ${len}\r\n`}${extra}\r\n`;
  const declared = await rawRequest("declared Content-Length 70000 > 64 KiB (no body sent)", head("70000"), [], 10_000);
  const chunk = (s: string) => `${Buffer.byteLength(s).toString(16)}\r\n${s}\r\n`;
  const piece = "x".repeat(8 * 1024);
  const chunked = await rawRequest("chunked 72 KiB, no Content-Length", head(null), [...Array.from({ length: 9 }, () => ({ data: chunk(piece), pauseMs: 20 })), { data: "0\r\n\r\n" }], 10_000);
  check("oversized bodies -> 413 (declared and counted on the stream)", () => {
    expect(declared).toMatchObject({ status: 413, body: { error: "Request body too large" } });
    expect(chunked).toMatchObject({ status: 413, body: { error: "Request body too large" } });
  });
  const stalled = await rawRequest("stalled: Content-Length 100, 10 bytes sent then silence", head("100"), [{ data: "{\"item_id\"" }], 8_000);
  check("stalled body -> webhook preparation bound (2000 ms) -> 503 retryable", () => { expect(stalled).toMatchObject({ status: 503, body: { retry: true } }); });
  timing("webhook body stall -> 503 (webhook preparation 2000)", stalled.responseAtMs ?? stalled.elapsedMs, 2_000, 1_500);
  const disconnect = await rawRequest("client disconnect mid-body", head("1000"), [{ data: "{\"item_id\":" }, { pauseMs: 300 }, { destroy: true }], 1_000);
  const after = await webhook("server healthy after the disconnect", await signedWebhook({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: `unknown2-${RUN}` }));
  check("client disconnect: no response, no DB/provider work; the server keeps serving", () => {
    expect(disconnect.status).toBe(0); expect(after.status).toBe(200);
    expect(active!.provider.filter((p) => p.path !== "/webhook_verification_key/get")).toEqual([]);
    expect(active!.gateway.filter((g) => g.service === "rest" && g.method !== "GET")).toEqual([]);
  });
  // Authenticated routes keep the proxy (session refresh). While a proxy matches, Next.js receives the whole body before
  // the route runs (getCloneableBody().finalize()); record the platform's behavior for a stalled body there.
  const cookie = [...a.jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
  const authStalled = await rawRequest("authenticated stalled body (proxy-matched route; observation)",
    `POST /api/plaid/sync-transactions HTTP/1.1\r\nHost: 127.0.0.1:${APP_PORT}\r\nContent-Type: application/json\r\nCookie: ${cookie}\r\nContent-Length: 100\r\n\r\n`, [{ data: "{\"plaid_it" }], 8_000);
  step("authenticated stalled body: platform receives the body before the route (observation, not an F1 bound)", {
    status: authStalled.status, responseAtMs: authStalled.responseAtMs, waitedMs: authStalled.elapsedMs });
  check("authenticated stalled body: no provider or DB write while the platform waits", () => {
    expect(active!.provider.filter((p) => p.path !== "/webhook_verification_key/get")).toEqual([]);
    expect(active!.gateway.filter((g) => g.service === "rest" && g.method !== "GET")).toEqual([]);
  });
  // Reader cancellation is application-level; whether the socket closes is the platform's decision. Record both.
  step("reader cancellation vs socket closure", {
    chunkedOversized: { status: chunked.status, responseAtMs: chunked.responseAtMs, serverClosedSocketAtMs: chunked.serverClosedSocketAtMs,
      socketStillOpenAfterResponse: chunked.socketStillOpenAfterResponse, bytesWrittenAfterResponse: chunked.writtenAfterResponseBytes, connectionHeader: chunked.connectionHeader },
    declaredOversized: { status: declared.status, serverClosedSocketAtMs: declared.serverClosedSocketAtMs, socketStillOpenAfterResponse: declared.socketStillOpenAfterResponse, connectionHeader: declared.connectionHeader },
    stalled: { status: stalled.status, serverClosedSocketAtMs: stalled.serverClosedSocketAtMs, socketStillOpenAfterResponse: stalled.socketStillOpenAfterResponse, connectionHeader: stalled.connectionHeader },
  });
});

it("H07 every changed route follows its normal contract over HTTP", async () => {
  begin("H07", "link-token, add-account, update-link-token, exchange, refresh-accounts, sync-transactions and sync-all succeed normally", [users.a.id]);
  const a = await signIn(users.a);
  const i = await makeItem(users.a, "h07", { cursor: null });
  const before = await state(i);
  const link = await call("link-token", "POST", "/api/plaid/link-token", { jar: a.jar });
  const add = await call("add-account", "POST", "/api/plaid/add-account", { jar: a.jar, json: { plaidItemUuid: i.item } });
  const upd = await call("update-link-token", "POST", "/api/plaid/update-link-token", { jar: a.jar, json: { plaid_item_uuid: i.item } });
  check("link-token, add-account and update-link-token return link tokens", () => {
    expect(link.status).toBe(200); expect(link.body).toMatchObject({ link_token: "<redacted>" });
    expect(add.status).toBe(200); expect(add.body).toMatchObject({ ok: true, link_token: "<redacted>" });
    expect(upd.status).toBe(200); expect(upd.body).toMatchObject({ link_token: "<redacted>" });
  });
  plaid.byItem.set(i.key, { "/accounts/get": () => ({ body: { accounts: [account("acc-1", 321)], item: {}, request_id: "s" } }),
    "/transactions/sync": () => page([tx("h07-t1"), tx("h07-t2", "acc-1", 3)], "c1") });
  const refresh = await call("refresh-accounts", "POST", "/api/plaid/refresh-accounts", { jar: a.jar, json: { plaidItemUuid: i.item } });
  const afterRefresh = await state(i);
  plaid.byItem.set(i.key, { "/transactions/sync": () => page([tx("h07-t3", "acc-1", 4)], "c2") });
  const sync = await call("sync-transactions", "POST", "/api/plaid/sync-transactions", { jar: a.jar, json: { plaid_item_uuid: i.item } });
  plaid.byItem.set(i.key, { "/transactions/sync": () => page([], "c2") });
  const all = await call("sync-all", "POST", "/api/plaid/sync-all", { jar: a.jar });
  const aItems = await sqlJson<string[]>(`select coalesce(json_agg(id order by id), '[]') from public.plaid_items where user_id='${users.a.id}'`);
  const exchangeProvider = `f17-h07-exch-${RUN}`; const exchangeToken = `synthetic-access-exch-${RUN}`;
  tokenItem.set(exchangeToken, "h07-exchange"); itemUser.set("h07-exchange", users.a.id); own(exchangeProvider, "h07-exchange");
  plaid.handlers["/item/public_token/exchange"] = () => ({ body: { access_token: exchangeToken, item_id: exchangeProvider, request_id: "s" } });
  plaid.byItem.set("h07-exchange", { "/accounts/get": () => ({ body: { accounts: [account("acc-x", 50), account("acc-y", 60)], item: {}, request_id: "s" } }) });
  const exchange = await call("exchange", "POST", "/api/plaid/exchange", { jar: a.jar, json: { public_token: "public-sandbox-synthetic", metadata: { institution: { name: "F17 Exchange Bank", institution_id: "ins_f17" } } } });
  const created = await sqlJson(`select json_build_object('items', (select json_agg(json_build_object('id', id, 'user', user_id, 'status', status)) from public.plaid_items where plaid_item_id='${exchangeProvider}'),
    'secrets', (select count(*) from public.plaid_item_secrets s join public.plaid_items i on i.id=s.plaid_item_id where i.plaid_item_id='${exchangeProvider}'),
    'accounts', (select count(*) from public.accounts a join public.plaid_items i on i.id=a.plaid_item_id where i.plaid_item_id='${exchangeProvider}'))`);
  const after = await state(i);
  step("DB", { before, afterRefresh, after, created });
  check("refresh-accounts: accounts refreshed, transactions committed, cursor advanced", () => {
    expect(refresh).toMatchObject({ status: 200, body: { success: true, accountRefreshStatus: "succeeded", transactionSyncStatus: "synced", addedCount: 2 } });
    expect(afterRefresh).toMatchObject({ item: { cursor: "c1", lock_token_set: false, last_sync_status: "succeeded" }, accounts: [{ id: "acc-1", balance: 321 }] });
    expect((afterRefresh as { transactions: unknown[] }).transactions).toHaveLength(2);
  });
  check("sync-transactions and sync-all succeed", () => {
    expect(sync).toMatchObject({ status: 200, body: { success: true, addedCount: 1 } });
    expect(all).toMatchObject({ status: 200, body: { success: true, notAttemptedItems: [], unconfirmedItems: [] } });
    // F2.4.5: exactly one result per Item of A (listing order is not fixed); a zero-change sync is still "synced".
    const results = (all.body as { itemResults: Array<{ plaidItemId: string; status: string }> }).itemResults;
    expect(results.map((r) => r.plaidItemId).sort()).toEqual(aItems);
    expect(results.every((r) => r.status === "synced")).toBe(true);
    expect(results).toContainEqual({ plaidItemId: i.item, status: "synced", addedCount: 0, modifiedCount: 0, removedCount: 0 });
    expect(after).toMatchObject({ item: { cursor: "c2", lock_token_set: false } });
  });
  check("exchange creates exactly one Item with its secret and accounts for A", () => {
    expect(exchange.status).toBe(200); expect(exchange.body).toMatchObject({ plaid_item_uuid: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(created).toMatchObject({ items: [{ user: users.a.id, status: "active" }], secrets: 1, accounts: 2 });
  });
});

it("H08 provider timeouts over HTTP: per-request cap, exchange cap", async () => {
  begin("H08", "a hanging provider is cut at the request cap; the route answers within its bound and releases the lease", [users.b.id]);
  const a = await signIn(users.b);
  const i = await makeItem(users.b, "h08");
  plaid.byItem.set(i.key, { "/transactions/sync": () => "hang" });
  const sync = await call("sync-transactions with hanging provider", "POST", "/api/plaid/sync-transactions", { jar: a.jar, json: { plaid_item_uuid: i.item } });
  const s = await state(i);
  check("sync-transactions -> 504 PROVIDER_TIMEOUT/retry after ~10 s (nothing applied: the provider call precedes both commits); failure recorded; lease released", () => {
    expect(sync).toMatchObject({ status: 504, body: { error: "Failed to sync transactions", code: "PROVIDER_TIMEOUT", action: "retry", outcome: "not_applied",
      accountRefreshStatus: "not_completed", transactionOutcome: "not_applied" } });
    expect(s).toMatchObject({ item: { last_sync_status: "failed", lock_token_set: false, cursor: "c0" } });
  });
  timing("provider request cap (sync-transactions)", sync.elapsedMs, 10_000, 2_500);
  expect(sync.elapsedMs).toBeGreaterThanOrEqual(9_500);
  plaid.handlers["/link/token/create"] = () => "hang";
  const link = await call("link-token with hanging provider", "POST", "/api/plaid/link-token", { jar: a.jar });
  check("link-token -> 504 PROVIDER_TIMEOUT/retry after the request cap (a fresh token is safe; the abandoned request's outcome is unknown)", () => {
    expect(link).toMatchObject({ status: 504, body: { error: { message: "Failed to create link token" }, success: false, code: "PROVIDER_TIMEOUT", action: "retry", outcome: "unknown" } });
  });
  timing("provider request cap (link-token)", link.elapsedMs, 10_000, 2_500);
  plaid.handlers["/item/public_token/exchange"] = () => "hang";
  const ex = await call("exchange with hanging provider", "POST", "/api/plaid/exchange", { jar: a.jar, json: { public_token: "public-sandbox-synthetic", metadata: null } });
  check("exchange -> 503 outcome unconfirmed after the exchange cap (never a confirmed failure, never a replay instruction)", () => {
    expect(ex).toMatchObject({ status: 503, body: { code: "CONNECTION_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "unknown" } });
  });
  timing("exchange cap", ex.elapsedMs, 15_000, 2_500);
  expect(ex.elapsedMs).toBeGreaterThanOrEqual(14_500);
  step("final", s);
});

it("H09 unknown commit outcomes over HTTP: accounts, transactions, exchange", async () => {
  begin("H09", "a committed write whose response is lost is reported unconfirmed, never as failure-with-rollback or success, and never replayed", [users.c.id]);
  const a = await signIn(users.c);
  const i = await makeItem(users.c, "h09a"); const j = await makeItem(users.c, "h09t");
  plaid.byItem.set(i.key, { "/accounts/get": () => ({ body: { accounts: [account("acc-1", 777)], item: {}, request_id: "s" } }) });
  fault(isRpc("commit_plaid_accounts", i.item), { kind: "hold" });
  const acc = await call("refresh-accounts, accounts commit response lost", "POST", "/api/plaid/refresh-accounts", { jar: a.jar, json: { plaidItemUuid: i.item } });
  const si = await state(i);
  check("accounts: 503 SYNC_OUTCOME_UNCONFIRMED, accountRefreshStatus=unconfirmed, transactions not applied; the write did commit; exactly one commit request", () => {
    expect(acc).toMatchObject({ status: 503, body: { error: "Account refresh outcome is unconfirmed", accountRefreshStatus: "unconfirmed", accountRefreshSucceeded: false,
      code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "unknown", transactionOutcome: "not_applied" } });
    expect(si).toMatchObject({ accounts: [{ id: "acc-1", balance: 777 }] });
    expect(gw(active!, isRpc("commit_plaid_accounts", i.item))).toHaveLength(1);
    expect(gw(active!, isRpc("commit_plaid_sync", i.item))).toHaveLength(0);
  });
  timing("commit bound (accounts)", acc.elapsedMs, 8_000 + 3_000, 2_500);
  plaid.byItem.set(j.key, { "/transactions/sync": () => page([tx("h09-t1")], "c1") });
  fault(isRpc("commit_plaid_sync", j.item), { kind: "hold" });
  const txr = await call("refresh-accounts, transaction commit response lost", "POST", "/api/plaid/refresh-accounts", { jar: a.jar, json: { plaidItemUuid: j.item } });
  const sj = await state(j);
  check("transactions: 503 SYNC_OUTCOME_UNCONFIRMED (partial: accounts confirmed, transactions unknown, never a rollback); committed rows and cursor present; one commit request", () => {
    expect(txr).toMatchObject({ status: 503, body: { error: "TRANSACTION_SYNC_OUTCOME_UNCONFIRMED", transactionSyncStatus: "unconfirmed", accountRefreshStatus: "succeeded",
      accountRefreshSucceeded: true, code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry", outcome: "partial", transactionOutcome: "unknown" } });
    expect(sj).toMatchObject({ item: { cursor: "c1" }, transactions: [{ id: tid("h09-t1") }] });
    expect(gw(active!, isRpc("commit_plaid_sync", j.item))).toHaveLength(1);
  });
  const provider = `f17-h09-exch-${RUN}`; const token = `synthetic-access-h09-${RUN}`; tokenItem.set(token, "h09-exchange"); itemUser.set("h09-exchange", users.c.id); own(provider, "h09-exchange");
  plaid.handlers["/item/public_token/exchange"] = () => ({ body: { access_token: token, item_id: provider, request_id: "s" } });
  fault(isRpc("initialize_plaid_item"), { kind: "hold" });
  const ex = await call("exchange, initialization response lost", "POST", "/api/plaid/exchange", { jar: a.jar, json: { public_token: "public-sandbox-synthetic", metadata: null } });
  const created = await sqlJson(`select json_build_object('items', (select count(*) from public.plaid_items where plaid_item_id='${provider}'), 'secrets', (select count(*) from public.plaid_item_secrets s join public.plaid_items i on i.id=s.plaid_item_id where i.plaid_item_id='${provider}'))`);
  check("exchange: 503 CONNECTION_OUTCOME_UNCONFIRMED; the Item exists exactly once; no replay or compensation", () => {
    expect(ex).toMatchObject({ status: 503, body: { code: "CONNECTION_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "unknown" } });
    expect(created).toEqual({ items: 1, secrets: 1 });
    expect(gw(active!, isRpc("initialize_plaid_item"))).toHaveLength(1);
    expect(active!.gateway.filter((g) => g.method === "DELETE")).toEqual([]);
    expect(active!.provider.filter((p) => p.path === "/item/public_token/exchange")).toHaveLength(1);
  });
  timing("commit bound (exchange)", ex.elapsedMs, 8_000, 2_500);
  step("final", { accounts: si, transactions: sj, exchange: created });
});

it("H10 sync-all partial results: completed, failed, unconfirmed and unattempted Items", async () => {
  begin("H10", "every Item is classified; unconfirmed and unattempted Items are reported, never as success", [users.d.id]);
  const a = await signIn(users.d);
  const items = [await makeItem(users.d, "h10-done"), await makeItem(users.d, "h10-fail"), await makeItem(users.d, "h10-slow"), await makeItem(users.d, "h10-unconf"), await makeItem(users.d, "h10-late")];
  const [done, fail, slow, unconf, late] = items;
  plaid.byItem.set(done.key, { "/transactions/sync": () => page([tx("h10-d1")], "c1") });
  plaid.byItem.set(fail.key, { "/transactions/sync": () => plaidError("INTERNAL_SERVER_ERROR", 500, "API_ERROR") });
  // Slow but successful: 3 x 7.5 s provider time (< 25 s provider budget) pushes the route clock forward.
  plaid.byItem.set(slow.key, { "/accounts/get": delayed(7_500, { body: { accounts: [account("acc-1", 5)], item: {}, request_id: "s" } }),
    "/transactions/sync": async (_b, n) => { await sleep(7_500); return n === 1 ? page([tx("h10-s1")], "c-half", true) : page([tx("h10-s2")], "c1"); } });
  plaid.byItem.set(unconf.key, { "/accounts/get": delayed(6_000, { body: { accounts: [account("acc-1", 6)], item: {}, request_id: "s" } }),
    "/transactions/sync": async () => { await sleep(6_000); return page([tx("h10-u1")], "c1"); } });
  fault(isRpc("commit_plaid_sync", unconf.item), { kind: "hold" });
  // sync-all lists the user's Items without ORDER BY, so PostgreSQL may return them in any order (F1.8.1 found one
  // production run where the "late" Item came first and had budget left). The gateway forwards the listing rows in the
  // fixture order -- one valid database order -- so the route-budget scenario is deterministic.
  const fixtureOrder = items.map((x) => x.item);
  fault((e) => e.service === "rest" && e.method === "GET" && e.path === "/plaid_items" && (e.query ?? "").includes(`user_id=eq.${users.d.id}`), { kind: "reorder", fn: (raw) => {
    const rows = JSON.parse(raw) as Array<{ id: string }>;
    return JSON.stringify([...rows].sort((x, y) => fixtureOrder.indexOf(x.id) - fixtureOrder.indexOf(y.id)));
  } });
  const before = await Promise.all(items.map(state));
  const r = await call("sync-all", "POST", "/api/plaid/sync-all", { jar: a.jar });
  const after = Object.fromEntries(await Promise.all(items.map(async (x) => [x.key, await state(x)])));
  step("DB before/after", { before, after });
  const body = r.body as Record<string, unknown>;
  check("503 SYNC_OUTCOME_UNCONFIRMED/check_status/partial: failed + unconfirmed + not attempted are all reported (legacy arrays kept)", () => {
    expect(r.status).toBe(503);
    expect(body).toMatchObject({ success: false, syncedItemCount: 2, code: "SYNC_OUTCOME_UNCONFIRMED", action: "check_status", outcome: "partial" });
    expect(body.failedItems).toEqual(expect.arrayContaining([{ plaidItemId: fail.item, error: "SYNC_FAILED" }, { plaidItemId: unconf.item, error: "SYNC_FAILED" }]));
    expect(body.unconfirmedItems).toEqual([unconf.item]);
    expect(body.notAttemptedItems).toEqual([late.item]);
  });
  check("itemResults: exactly one result per Item, in processing order, with per-Item outcomes (confirmed and uncertain kept apart)", () => {
    expect(body.itemResults).toEqual([
      { plaidItemId: done.item, status: "synced", addedCount: 1, modifiedCount: 0, removedCount: 0 },
      { plaidItemId: fail.item, status: "failed", failure: { code: "INTERNAL_ERROR", message: "An unexpected error occurred.", action: "none", accountRefreshStatus: "not_completed" } },
      { plaidItemId: slow.item, status: "synced", addedCount: 2, modifiedCount: 0, removedCount: 0 },
      { plaidItemId: unconf.item, status: "failed", failure: { code: "SYNC_OUTCOME_UNCONFIRMED", message: "The sync outcome could not be confirmed. Some changes may already have been saved.",
        action: "retry", outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "unknown" } },
      { plaidItemId: late.item, status: "not_attempted", reason: "deadline_budget" },
    ]);
  });
  check("DB: completed Items committed; the unconfirmed commit landed; the unattempted Item untouched; no lease left", () => {
    expect(after[done.key]).toMatchObject({ item: { cursor: "c1", last_sync_status: "succeeded", lock_token_set: false } });
    expect(after[slow.key]).toMatchObject({ item: { cursor: "c1", lock_token_set: false } });
    expect(after[fail.key]).toMatchObject({ item: { cursor: "c0", last_sync_status: "failed", lock_token_set: false } });
    expect(after[unconf.key]).toMatchObject({ item: { cursor: "c1" }, transactions: [{ id: tid("h10-u1") }] });
    expect(after[late.key]).toEqual(before[4]);
    expect(active!.provider.filter((p) => p.item === late.key)).toEqual([]);
  });
  timing("route budget (sync-all)", r.elapsedMs, 55_000, 2_500);
});

it("H11 webhook outcomes over HTTP", async () => {
  begin("H11", "each webhook outcome maps to the documented status; state changes only when authoritative", [users.e.id]);
  const live = await makeItem(users.e, "h11-live"); const busy = await makeItem(users.e, "h11-busy", { lockToken: randomUUID() });
  const slow = await makeItem(users.e, "h11-slow"); const rev = await makeItem(users.e, "h11-rev"); const sticky = await makeItem(users.e, "h11-sticky");
  const ack = await makeItem(users.e, "h11-ack");
  const send = async (label: string, payload: Record<string, unknown>, o?: { register?: boolean; tamper?: boolean }) => webhook(label, await signedWebhook(payload, o));
  const sync = (x: Item) => ({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: x.provider });
  plaid.byItem.set(live.key, { "/transactions/sync": () => page([tx("h11-l1")], "c1") });
  const valid = await send("valid SYNC_UPDATES_AVAILABLE", sync(live));
  const invalid = await send("invalid signature (body hash mismatch)", sync(live), { tamper: true });
  const unknown = await send("unknown Item", { ...sync(live), item_id: `unknown-${RUN}` });
  const busyR = await send("busy (another worker holds a live lease)", sync(busy));
  plaid.byItem.set(slow.key, { "/transactions/sync": () => "hang" });
  const timeout = await send("provider timeout", sync(slow));
  plaid.handlers["/webhook_verification_key/get"] = () => "hang";
  const keyHang = await send("verification key unavailable (hang)", sync(live));
  plaid.handlers["/webhook_verification_key/get"] = () => plaidError("INTERNAL_SERVER_ERROR", 500, "API_ERROR");
  const keyErr = await send("verification key unavailable (500)", sync(live));
  delete plaid.handlers["/webhook_verification_key/get"];
  fault((e) => e.service === "rest" && e.method === "PATCH" && e.path === "/plaid_items" && (e.request as { status?: string })?.status === "revoked" && (e.query ?? "").includes(ack.item),
    { kind: "respond", status: 200, body: JSON.stringify({ id: ack.item }) });
  const malformedAck = await send("malformed DB acknowledgement (object instead of rows)", { webhook_type: "ITEM", webhook_code: "USER_PERMISSION_REVOKED", item_id: ack.provider });
  const revoked = await send("USER_PERMISSION_REVOKED", { webhook_type: "ITEM", webhook_code: "USER_PERMISSION_REVOKED", item_id: rev.provider });
  const revokedAgain = await send("sync after revocation", sync(rev));
  const login = await send("ITEM ERROR ITEM_LOGIN_REQUIRED", { webhook_type: "ITEM", webhook_code: "ERROR", item_id: sticky.provider, error: { error_code: "ITEM_LOGIN_REQUIRED" } });
  plaid.byItem.set(sticky.key, { "/item/get": () => ({ body: { item: { item_id: sticky.provider, error: { error_code: "ITEM_LOGIN_REQUIRED" } }, request_id: "s" } }) });
  const stickySync = await send("sync while login still required", sync(sticky));
  const stickyState = await state(sticky);
  const repaired = await send("LOGIN_REPAIRED", { webhook_type: "ITEM", webhook_code: "LOGIN_REPAIRED", item_id: sticky.provider });
  plaid.byItem.set(sticky.key, { "/transactions/sync": () => page([tx("h11-r1")], "c1") });
  const recovered = await send("sync after recovery", sync(sticky));
  const finals = Object.fromEntries(await Promise.all([live, busy, slow, rev, sticky, ack].map(async (x) => [x.key, await state(x)])));
  step("DB", { stickyWhileLoginRequired: stickyState, finals });
  check("valid -> 200 synced; invalid signature -> 401; unknown Item -> 200 ignored", () => {
    expect(valid).toMatchObject({ status: 200, body: { ok: true, added: 1 } });
    expect(invalid).toMatchObject({ status: 401, body: { error: "Invalid Plaid webhook signature" } });
    expect(unknown).toMatchObject({ status: 200, body: { ok: true, ignored: true } });
  });
  check("busy -> 429 Retry-After; provider timeout -> 503 retry PROVIDER_TIMEOUT; key unavailable -> 503 retry", () => {
    expect(busyR).toMatchObject({ status: 429, body: { retry: true, reason: "SYNC_ALREADY_IN_PROGRESS" } });
    expect(timeout).toMatchObject({ status: 503, body: { retry: true } });
    expect(keyHang).toMatchObject({ status: 503, body: { retry: true } }); expect(keyErr).toMatchObject({ status: 503, body: { retry: true } });
  });
  timing("webhook provider budget (2500) -> 503", timeout.elapsedMs, 8_000, 1_500);
  timing("webhook key request (preparation 2000) -> 503", keyHang.elapsedMs, 2_000, 1_500);
  check("malformed DB acknowledgement -> 503 retry, never 200", () => { expect(malformedAck).toMatchObject({ status: 503, body: { retry: true } }); });
  check("revocation -> 200 and revoked; later sync ignored; sticky login and authoritative recovery", () => {
    expect(revoked).toMatchObject({ status: 200, body: { ok: true, message: "This item has become revoked" } });
    expect(revokedAgain).toMatchObject({ status: 200, body: { ok: true, ignored: true } });
    expect(finals[rev.key]).toMatchObject({ item: { status: "revoked", lock_token_set: false } });
    expect(login).toMatchObject({ status: 200, body: { ok: true, message: "Login is required" } });
    expect(stickySync).toMatchObject({ status: 200, body: { error: "ITEM_LOGIN_REQUIRED" } });
    expect(stickyState).toMatchObject({ item: { status: "error", last_sync_error: "ITEM_LOGIN_REQUIRED", lock_token_set: false } });
    expect(repaired).toMatchObject({ status: 200, body: { ok: true } });
    expect(recovered).toMatchObject({ status: 200, body: { ok: true, added: 1 } });
    expect(finals[sticky.key]).toMatchObject({ item: { status: "active", last_sync_error: null, cursor: "c1" } });
  });
  check("busy Item keeps the other worker's lease; slow Item's lease released", () => {
    expect(finals[busy.key]).toMatchObject({ item: { lock_token_set: true, lock_live: true, cursor: "c0" } });
    expect(finals[slow.key]).toMatchObject({ item: { lock_token_set: false, cursor: "c0" } });
  });
});

it("H12 M4: wire 404 with [] or an empty body through the routes is never a confirmed outcome", async () => {
  begin("H12", "a PostgREST-boundary 404 is unavailable, not 'no rows' and not 'rejected'", [users.f.id]);
  const a = await signIn(users.f);
  const i = await makeItem(users.f, "h12"); const j = await makeItem(users.f, "h12r");
  fault((e) => e.service === "rest" && e.method === "GET" && e.path === "/plaid_items" && (e.query ?? "").includes(`plaid_item_id=eq.${i.provider}`), { kind: "respond", status: 404, body: "[]" });
  const lookup = await webhook("webhook lookup answered 404 + []", await signedWebhook({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: i.provider }));
  fault((e) => e.service === "rest" && e.method === "PATCH" && (e.query ?? "").includes(j.item) && (e.request as { status?: string })?.status === "revoked", { kind: "respond", status: 404, body: "", contentType: "text/plain" });
  const revoke = await webhook("webhook revoke answered 404 + empty", await signedWebhook({ webhook_type: "ITEM", webhook_code: "USER_PERMISSION_REVOKED", item_id: j.provider }));
  plaid.byItem.set(i.key, { "/transactions/sync": () => page([tx("h12-t1")], "c1") });
  fault(isRpc("commit_plaid_sync", i.item), { kind: "respond", status: 404, body: "" , contentType: "text/plain" });
  const commit = await call("sync-transactions, commit answered 404 + empty", "POST", "/api/plaid/sync-transactions", { jar: a.jar, json: { plaid_item_uuid: i.item } });
  fault((e) => e.service === "rest" && e.method === "GET" && e.path === "/plaid_items" && (e.query ?? "").includes(`id=eq.${j.item}`), { kind: "respond", status: 404, body: "[]" });
  const userLookup = await call("update-link-token, own Item lookup answered 404 + []", "POST", "/api/plaid/update-link-token", { jar: a.jar, json: { plaid_item_uuid: j.item } });
  const si = await state(i); const sj = await state(j);
  step("final", { i: si, j: sj });
  check("webhook lookup/revoke 404 -> 503 retry (not 200 ignored)", () => {
    expect(lookup).toMatchObject({ status: 503, body: { retry: true } }); expect(revoke).toMatchObject({ status: 503, body: { retry: true } });
  });
  check("commit 404 -> 503 SYNC_OUTCOME_UNCONFIRMED (never success, never a confirmed rollback); nothing committed; lease released", () => {
    expect(commit).toMatchObject({ status: 503, body: { error: "Failed to sync transactions", code: "SYNC_OUTCOME_UNCONFIRMED", action: "retry",
      outcome: "partial", accountRefreshStatus: "succeeded", transactionOutcome: "unknown" } });
    expect(si).toMatchObject({ item: { cursor: "c0", lock_token_set: false }, transactions: [] });
  });
  check("user-session read 404 is not success (no link token issued)", () => {
    expect(userLookup.status).toBe(404); expect(userLookup.body).toEqual({ error: "Plaid Item not found" });
    expect(active!.provider.filter((p) => p.path === "/link/token/create")).toEqual([]);
  });
  check("revoke 404 changed nothing", () => { expect(sj).toMatchObject({ item: { status: "active" } }); });
});

// React's streamed switch to client rendering carries the server error digest: $RX("<boundary>","<digest>",...).
const STREAMED_ERROR = /\$RX\("[^"]*","(\d+)"/;
// The dashboard's empty state as rendered markup (not as source text inside a script).
const EMPTY_STATE_RENDERED = /<p[^>]*>You don(?:&#x27;|&#39;|')t have your bank connected<\/p>/;
it("H13 UI read paths: dashboard, connect-bank, accounts; DB errors never render as empty data", async () => {
  begin("H13", "pages read only the session user's data; a DB failure is an error, never an empty state", [users.a.id, users.e.id, users.b.id]);
  const a = await signIn(users.a); const e = await signIn(users.e);
  const i = await makeItem(users.a, "h13", { institution: `F17 UI Bank ${RUN}`, txs: [{ id: "h13-t1", amount: -42, date: new Date().toISOString().slice(0, 10), merchant: `F17UIMerchant${RUN}` }] });
  const accountId = await sql(`select id from public.accounts where plaid_item_id='${i.item}' limit 1`);
  const bItem = await makeItem(users.b, "h13b", { institution: `F17 Other Bank ${RUN}` });
  const bAccount = await sql(`select id from public.accounts where plaid_item_id='${bItem.item}' limit 1`);
  const fresh = await makeUser("h13-empty"); own(fresh.id); const freshSession = await signIn(fresh);
  const dash = await call("A dashboard", "GET", "/dashboard", { jar: a.jar, keepText: true });
  const accounts = await call("A accounts", "GET", "/accounts", { jar: a.jar, keepText: true });
  const detail = await call("A account detail", "GET", `/accounts/${accountId}`, { jar: a.jar, keepText: true });
  const foreign = await call("A requests B's account detail", "GET", `/accounts/${bAccount}`, { jar: a.jar, keepText: true });
  const connected = await call("A connect-bank (has Items)", "GET", "/connect-bank", { jar: a.jar });
  const none = await call("new user connect-bank (no Items)", "GET", "/connect-bank", { jar: freshSession.jar });
  check("normal reads work and show only A's data", () => {
    expect(dash.status).toBe(200); expect(dash.text).toContain(`F17UIMerchant${RUN}`);
    expect(accounts.status).toBe(200); expect(accounts.text).toContain(`F17 UI Bank ${RUN}`); expect(accounts.text).not.toContain(`F17 Other Bank ${RUN}`);
    expect(detail.status).toBe(200); expect(detail.text).toContain(`Synthetic acc-1 h13`);
    expect(foreign.text).not.toContain(`F17 Other Bank ${RUN}`); expect(foreign.text).toContain("Failed to fetch account detail information");
    expect(connected.status).toBe(307); expect(connected.location).toContain("/dashboard");
    expect(none.status).toBe(200);
  });
  fault((g) => g.service === "rest" && g.method === "GET" && g.path === "/transactions", { kind: "respond", status: 500, body: JSON.stringify({ code: "XX000", message: "synthetic failure", details: null, hint: null }) }, 10);
  const dashErr = await call("A dashboard while transactions read fails", "GET", "/dashboard", { jar: a.jar, keepText: true });
  rules = [];
  fault((g) => g.service === "rest" && g.method === "GET" && g.path === "/accounts", { kind: "respond", status: 500, body: JSON.stringify({ code: "XX000", message: "synthetic failure", details: null, hint: null }) }, 10);
  const accErr = await call("A accounts while accounts read fails", "GET", "/accounts", { jar: a.jar, keepText: true });
  rules = [];
  fault((g) => g.service === "rest" && g.method === "GET" && g.path === "/plaid_items", { kind: "respond", status: 500, body: JSON.stringify({ code: "XX000", message: "synthetic failure", details: null, hint: null }) }, 10);
  const connErr = await call("new user connect-bank while plaid_items read fails", "GET", "/connect-bank", { jar: e.jar, keepText: true });
  rules = [];
  step("error renderings", { dashboard: { status: dashErr.status, showsMerchant: dashErr.text?.includes(`F17UIMerchant${RUN}`),
      errorDigest: STREAMED_ERROR.exec(dashErr.text ?? "")?.[1] ?? null, emptyStateRendered: EMPTY_STATE_RENDERED.test(dashErr.text ?? "") },
    accounts: { status: accErr.status, showsError: accErr.text?.includes("synthetic failure") || accErr.text?.includes("Failed to fetch account data") },
    connectBank: { status: connErr.status } });
  // /dashboard has loading.tsx: the response is streamed, so HTTP 200 is committed before the page throws. The
  // invariant is the content: the streamed boundary carries the server error digest instead of dashboard data or the
  // "no bank connected" empty state.
  // next dev streams the error message; next start redacts it (digest only) and logs the error with that digest server-side.
  const digest = STREAMED_ERROR.exec(dashErr.text ?? "")?.[1];
  await sleep(300);
  const serverLog = PRODUCTION ? readFileSync(`${EVIDENCE}/next-start.log`, "utf8") : "";
  check("dashboard DB error -> streamed error (digest), not an empty dashboard and not A's data", () => {
    expect(dashErr.status).toBe(200);
    expect(dashErr.text).toMatch(STREAMED_ERROR);
    if (PRODUCTION) {
      expect(dashErr.text).not.toContain("Failed to fetch recent transactions");
      expect(serverLog).toMatch(new RegExp(`Error: Failed to fetch recent transactions[\\s\\S]{0,800}digest: '${digest}'`));
    } else {
      expect(dashErr.text).toContain("Failed to fetch recent transactions");
    }
    expect(dashErr.text).not.toMatch(EMPTY_STATE_RENDERED);
    expect(dashErr.text).not.toContain(`F17UIMerchant${RUN}`);
    expect(dash.text).not.toMatch(STREAMED_ERROR);
  });
  check("accounts DB error -> explicit error text, not an empty account list", () => {
    expect(accErr.status).toBe(200); expect(accErr.text).toContain("synthetic failure"); expect(accErr.text).not.toContain(`F17 UI Bank ${RUN}`);
  });
  check("connect-bank DB error -> error response (500), not the 'no bank yet' page", () => { expect(connErr.status).toBe(500); });
  check("auth-dependent reads: GoTrue consulted for each page session", () => { expect(active!.gateway.filter((g) => g.service === "auth").length).toBeGreaterThan(0); });
});

it("H04 Auth faults through the fault-injection boundary", async () => {
  // Sessions signed in during setup are past the SDK's refresh margin now (JWT exp 240 s, margin 90 s).
  await waitUntilMs(Math.max(...["h04a", "h04b", "h04c", "h04d", "h04e"].map((k) => early[k].signedAtMs)) + 155_000);
  begin("H04", "Auth failures never invent sessions or force logout on uncertainty; a rotated session that the SDK accepted always reaches the browser",
    ["h04a", "h04b", "h04c", "h04d", "h04e"].map((k) => users[k].id));
  const route = "/api/plaid/link-token";
  // (d) setup first, while its access token is still valid: revoke the session in GoTrue (global sign-out).
  const sd = early.h04d;
  const logout = await fetch(`${GATEWAY}/auth/v1/logout?scope=global`, { method: "POST", headers: { apikey: anonKey, authorization: `Bearer ${sd.accessToken}`, ...TEST_CLIENT } });
  step("(d) GoTrue global sign-out before the request", { status: logout.status });
  // (a) refresh succeeds, then the user lookup hangs past the proxy's preparation bound.
  const sa = early.h04a; const fpA = [...sa.jar.values()].map(fingerprint).join();
  fault(isUserLookup, { kind: "hang" });
  const a1 = await call("(a) refresh ok, user lookup hangs", "POST", route, { jar: sa.jar });
  const fpA1 = [...sa.jar.values()].map(fingerprint).join();
  const rowsA = await refreshRows(users.h04a.id);
  rules = [];
  const a2 = await call("(a) next request with the rotated session", "POST", route, { jar: sa.jar });
  check("(a) 503 with the rotated session cookie; GoTrue rotated the refresh token; the next request succeeds", () => {
    expect(a1).toMatchObject({ status: 503, body: { error: "Bank authentication temporarily unavailable", ...AUTH_UNAVAILABLE } });
    expect(authCookies(a1).some((c) => !c.cleared && c.valueChanged)).toBe(true);
    expect(fpA1).not.toBe(fpA);
    expect(rowsA.filter((r) => r.revoked)).toHaveLength(1); expect(rowsA.filter((r) => !r.revoked && r.parent)).toHaveLength(1);
    expect(a2.status).toBe(200);
  });
  timing("proxy preparation bound (user lookup hang)", a1.elapsedMs, 4_000, 1_500);
  // (b) refresh committed by GoTrue, response lost on the wire.
  const sb = early.h04b; const fpB = [...sb.jar.values()].map(fingerprint).join();
  fault(isRefresh, { kind: "drop" });
  const b1 = await call("(b) refresh response lost", "POST", route, { jar: sb.jar });
  const rowsB = await refreshRows(users.h04b.id);
  const b2 = await call("(b) immediate retry with whatever the browser holds", "POST", route, { jar: sb.jar });
  check("(b) no forced logout on a lost refresh response; the browser recovers within the reuse interval", () => {
    expect(authCookies(b1).some((c) => c.cleared)).toBe(false);
    expect(b2.status).toBe(200);
  });
  step("(b) observations", { first: { status: b1.status, cookies: authCookies(b1) }, rotatedRows: rowsB, browserCookieChanged: [...sb.jar.values()].map(fingerprint).join() !== fpB,
    refreshAttempts: active!.gateway.filter(isRefresh).map((g) => ({ status: g.status, delivered: g.delivered, fault: g.fault ?? null })) });
  // (c) retryable Auth failure: every refresh answered 503.
  const sc = early.h04c;
  fault(isRefresh, { kind: "respond", status: 503, body: JSON.stringify({ code: 503, error_code: "unexpected_failure", msg: "synthetic unavailable" }) }, 100);
  const c1 = await call("(c) refresh answered 503 (retryable)", "POST", route, { jar: sc.jar });
  // The SDK keeps retrying a retryable refresh in the background for up to 30 s after the proxy
  // answered; keep Auth unavailable for that window so no background rotation is hidden from the browser.
  await sleep(31_000);
  step("(c) refresh attempts while Auth unavailable (incl. background retries after the 503)", active!.gateway.filter(isRefresh).map((g) => ({ atMs: g.arrivedAtMs, status: g.status, fault: g.fault ?? null })));
  rules = [];
  check("(c) retryable failure: rejected, no cookie cleared, no provider call", () => {
    expect(c1.status).toBeGreaterThanOrEqual(500); expect(authCookies(c1).some((cookie) => cookie.cleared)).toBe(false);
    expect(active!.provider.filter((p) => p.clientUserId === users.h04c.id)).toEqual([]);
  });
  const c2 = await call("(c) after Auth recovers", "POST", route, { jar: sc.jar });
  check("(c) after recovery the same browser session works", () => { expect(c2.status).toBe(200); });
  // (d) confirmed rejection: the refresh token was revoked in GoTrue.
  const d1 = await call("(d) refresh with a revoked refresh token", "POST", route, { jar: sd.jar });
  check("(d) confirmed rejection clears the session cookie and the request is rejected", () => {
    expect(active!.gateway.filter(isRefresh).some((g) => g.status === 400)).toBe(true);
    expect(authCookies(d1).some((c) => c.cleared)).toBe(true);
    expect(d1.status).toBe(401); expect(d1.body).toEqual({ error: { message: "Failed to create link token" }, success: false, ...UNAUTHENTICATED });
  });
  // (e) late continuation: user lookup answered after the proxy already responded.
  const se = early.h04e;
  fault(isUserLookup, { kind: "delayResponse", ms: 6_000 });
  const e1 = await call("(e) user lookup answered late", "POST", route, { jar: se.jar });
  await sleep(6_500);
  const lateLookup = active!.gateway.filter(isUserLookup).find((g) => g.fault === "delayResponse");
  rules = [];
  const e2 = await call("(e) next request with the session the browser received", "POST", route, { jar: se.jar });
  step("(e) late user lookup", { arrivedAtMs: lateLookup?.arrivedAtMs, clientClosedAtMs: lateLookup?.clientClosedAtMs, upstreamMs: lateLookup?.upstreamMs,
    delivered: lateLookup?.delivered, proxyRespondedAtMs: e1.startedAtMs + e1.elapsedMs });
  check("(e) 503 at the bound; the app aborted the lookup then, so the late answer found no client; the browser session works", () => {
    expect(e1).toMatchObject({ status: 503, body: { error: "Bank authentication temporarily unavailable", ...AUTH_UNAVAILABLE } });
    expect(authCookies(e1).some((c) => !c.cleared && c.valueChanged)).toBe(true);
    expect(lateLookup?.delivered).toBe("client-gone-before-response");
    expect(lateLookup!.clientClosedAtMs!).toBeLessThanOrEqual(e1.startedAtMs + e1.elapsedMs + 50);
    expect(e2.status).toBe(200);
  });
  timing("proxy preparation bound (late user lookup)", e1.elapsedMs, 4_000, 1_500);
  active!.auth.push({ refreshAttempts: active!.gateway.filter(isRefresh).map((g) => ({ status: g.status, delivered: g.delivered, fault: g.fault ?? null })),
    userLookups: active!.gateway.filter(isUserLookup).map((g) => ({ status: g.status, delivered: g.delivered, fault: g.fault ?? null })) });
});

it("H16 F1.8 A1: no late refresh dispatch after the proxy's 503 while Auth is restored; a new request rotates once", async () => {
  // The H16 session was signed in during setup and is past the SDK refresh margin by now (exp 240 s, margin 90 s).
  await waitUntilMs(early.h16.signedAtMs + 155_000);
  begin("H16", "after the proxy answers 503, no refresh is dispatched to the gateway and none is executed by GoTrue (even with Auth restored); rotation happens only for a new browser request and reaches the browser", [users.h16.id]);
  const s = early.h16; const fp0 = [...s.jar.values()].map(fingerprint).join();
  const rows0 = await refreshRows(users.h16.id);
  fault(isRefresh, { kind: "respond", status: 503, body: JSON.stringify({ code: 503, error_code: "unexpected_failure", msg: "synthetic unavailable" }) }, 100);
  const r1 = await call("(1) refresh answered 503 until the proxy responds", "POST", "/api/plaid/link-token", { jar: s.jar });
  rules = []; // Auth available again immediately after the proxy's response; no browser request is sent yet.
  const respondedAtMs = r1.startedAtMs + r1.elapsedMs;
  const restoredAtMs = now();
  // Observe the SDK's retry horizon (30 s from the first refresh attempt; late attempts expected at ~6.2, 12.6, 25.4 s).
  await waitUntilMs(r1.startedAtMs + 32_000);
  const refreshes = active!.gateway.filter(isRefresh);
  const late = refreshes.filter((g) => g.arrivedAtMs >= respondedAtMs);
  const rows1 = await refreshRows(users.h16.id);
  const fp1 = [...s.jar.values()].map(fingerprint).join();
  step("timeline", { requestStartedAtMs: r1.startedAtMs, proxyRespondedAtMs: respondedAtMs, authRestoredAtMs: restoredAtMs, observedUntilMs: now(),
    refreshesOnTheWire: refreshes.map((g) => ({ atMs: g.arrivedAtMs, relMs: g.arrivedAtMs - r1.startedAtMs, status: g.status, fault: g.fault ?? null })) });
  step("refresh-token rows (no values): before, after the horizon", { rows0, rows1 });
  check("(1) 503 at the preparation bound; no cookie cleared or set", () => {
    expect(r1).toMatchObject({ status: 503, body: { error: "Bank authentication temporarily unavailable", ...AUTH_UNAVAILABLE } });
    expect(authCookies(r1)).toEqual([]);
  });
  timing("proxy preparation bound (refresh 503 until response)", r1.elapsedMs, 4_000, 1_500);
  // Levels (F1.8.1 A1): (1) SDK retry scheduling, (2) custom fetch invocation, (3) gateway arrival,
  // (4) actual GoTrue execution, (5) DB token rotation, (6) cookie callback, (7) browser cookie delivery.
  check("(2) level 3 only: every refresh attempt arrived at the fault-injection gateway before the proxy responded and got the gateway's synthetic 503; none was forwarded, so GoTrue executed none (level 4)", () => {
    expect(refreshes.length).toBeGreaterThan(0);
    expect(refreshes.every((g) => g.arrivedAtMs < respondedAtMs && g.status === 503 && g.fault === "respond" && g.delivered !== "delivered")).toBe(true);
  });
  check("(3) no new late dispatch: zero refresh requests arrived at the gateway (level 3) after the response, through the whole SDK retry horizon, with Auth healthy", () => {
    expect(late).toEqual([]);
  });
  check("(4) levels 5 and 7: GoTrue's refresh-token rows are unchanged (no rotation); the browser jar is unchanged", () => {
    expect(rows1).toEqual(rows0); expect(rows1.some((r) => r.revoked)).toBe(false); expect(fp1).toBe(fp0);
  });
  const r2 = await call("(5) new browser request with the unchanged session", "POST", "/api/plaid/link-token", { jar: s.jar });
  const rows2 = await refreshRows(users.h16.id);
  const after = active!.gateway.filter(isRefresh).filter((g) => g.arrivedAtMs >= r2.startedAtMs);
  check("(5) levels 3-7 for a new request: exactly one refresh is forwarded and executed by GoTrue, rotates once in the DB, and the rotated session reaches the browser", () => {
    expect(r2.status).toBe(200);
    expect(after.map((g) => g.status)).toEqual([200]);
    expect(authCookies(r2).some((c) => !c.cleared && c.valueChanged)).toBe(true);
    expect([...s.jar.values()].map(fingerprint).join()).not.toBe(fp0);
    expect(rows2.filter((r) => r.revoked)).toHaveLength(1); expect(rows2.filter((r) => !r.revoked && r.parent)).toHaveLength(1);
  });
  active!.auth.push({ refreshAttempts: active!.gateway.filter(isRefresh).map((g) => ({ atMs: g.arrivedAtMs, status: g.status, delivered: g.delivered, fault: g.fault ?? null })) });
}, 120_000);

it("H17 F1.8.1 A3/D11: webhook path variants have explicit routing outcomes; no webhook-handler path is behind the buffering proxy", async () => {
  begin("H17", "each variant is exactly one of: the bounded webhook handler, a redirect (not followed), or not-found without reaching the handler", []);
  // Expected outcomes come from the installed Next.js 16.4.6 behavior (router-server/resolve-routes):
  //  - dot segments are removed by URL parsing before the proxy matcher and the router see the path (handler);
  //  - repeated slashes anywhere in the raw target -> 308 to the normalized target (resolve-routes, before the proxy),
  //    which includes an absolute-form target ("http://host/..." contains "//"); a trailing slash -> 308 (trailingSlash: false);
  //  - an RSC request (RSC: 1) whose `_rsc` cache-busting value does not match -> 307 to the expected value
  //    (base-server validateRSCRequestHeaders; with no router headers the expected value is empty: `?_rsc`);
  //  - percent-encoded, case-changed, ';'-suffixed or extended paths do not equal the excluded webhook path, so the proxy
  //    matches them (body cloned before routing), and no route matches them (404).
  type Expect = { kind: "handler" } | { kind: "redirect"; status: number; location: string } | { kind: "not-found" };
  const H: Expect = { kind: "handler" }; const NF: Expect = { kind: "not-found" };
  const R = (location: string, status = 308): Expect => ({ kind: "redirect", status, location });
  const variants: Array<{ target: string; headers?: string; expect: Expect }> = [
    { target: "/api/plaid/webhook", expect: H },
    { target: "/api/plaid/webhook?x=1", expect: H },
    { target: "/api/plaid/./webhook", expect: H },
    { target: "/api/plaid/webhook/../webhook", expect: H },
    { target: "/./api/plaid/webhook", expect: H },
    { target: `http://127.0.0.1:${APP_PORT}/api/plaid/webhook`, expect: R(`http://127.0.0.1:${APP_PORT}/api/plaid/webhook`) },
    { target: "/api/plaid/webhook", headers: "RSC: 1\r\n", expect: R("/api/plaid/webhook?_rsc", 307) },
    { target: "/api/plaid/webhook?_rsc", headers: "RSC: 1\r\n", expect: H },
    { target: "/api/plaid/webhook", headers: "x-middleware-subrequest: src/proxy:src/proxy:src/proxy:src/proxy:src/proxy\r\n", expect: H },
    { target: "/api/plaid/webhook/", expect: R("/api/plaid/webhook") },
    { target: "/api//plaid/webhook", expect: R("/api/plaid/webhook") },
    { target: "/api/plaid/webhook/.", expect: R("/api/plaid/webhook") },
    { target: "/api/plaid/%77ebhook", expect: NF },
    { target: "/api/plaid/webhook%2F", expect: NF },
    { target: "/API/plaid/webhook", expect: NF },
    { target: "/api/plaid/WEBHOOK", expect: NF },
    { target: "/api/plaid/webhook;x", expect: NF },
    { target: "/api/plaid/webhook%00", expect: NF },
    { target: "/api/plaid/webhook%20", expect: NF },
    { target: "/api/plaid/webhook/index", expect: NF },
    { target: "/api/plaid/webhook.rsc", expect: NF },
  ];
  const label = (v: (typeof variants)[number]) => v.target + (v.headers ? ` + ${v.headers.split(":")[0]}` : "");
  const head = (v: (typeof variants)[number], extra: string) => `POST ${v.target} HTTP/1.1\r\nHost: 127.0.0.1:${APP_PORT}\r\nContent-Type: application/json\r\n${v.headers ?? ""}${extra}\r\n`;
  const rows: Array<Record<string, unknown>> = [];
  for (const v of variants) {
    // (1) complete, validly signed webhook for an unknown Item; Connection: close; read to the message boundary; no redirect following.
    const w = await signedWebhook({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: `h17-unknown-${randomUUID()}` });
    const lookupsBefore = active!.provider.length;
    const complete = await rawRequest(`complete signed body: ${label(v)}`, head(v, `plaid-verification: ${w.header}\r\nContent-Length: ${Buffer.byteLength(w.raw)}\r\nConnection: close\r\n`), [{ data: w.raw }], 8_000);
    await sleep(200);
    // Positive handler evidence independent of the response body: the handler looks up this probe's fresh key id.
    const keyLookups = active!.provider.slice(lookupsBefore).filter((e) => e.path === "/webhook_verification_key/get" && e.keyId === w.kid).length;
    // (2) the same target with a stalled body: 10 of 100 declared bytes, then silence.
    const stalled = await rawRequest(`stalled body: ${label(v)}`, head(v, `plaid-verification: x\r\nContent-Length: 100\r\n`), [{ data: "{\"item_id\"" }], 6_000);
    rows.push({ variant: label(v), expect: v.expect, keyLookups,
      complete: { status: complete.status, complete: complete.complete, framing: complete.framing, location: complete.location, contentType: complete.contentType, body: complete.body, responseAtMs: complete.responseAtMs },
      stalled: { status: stalled.status, complete: stalled.complete, responseAtMs: stalled.responseAtMs, completeAtMs: stalled.completeAtMs, serverClosedSocketAtMs: stalled.serverClosedSocketAtMs, body: stalled.body } });
  }
  step("variants (complete and stalled probes)", rows);
  type Row = { variant: string; expect: Expect; keyLookups: number; complete: { status: number; complete: boolean; location: string | null; contentType: string; body: unknown };
    stalled: { status: number; complete: boolean; responseAtMs: number | null; body: unknown } };
  const typed = rows as unknown as Row[];
  for (const r of typed) {
    check(`${r.variant}: complete request -> ${r.expect.kind}`, () => {
      expect(r.complete.complete).toBe(true); // a valid message boundary; never a timeout or a partial message
      if (r.expect.kind === "handler") {
        expect(r.complete).toMatchObject({ status: 200, body: { ok: true, ignored: true } });
        expect(r.complete.contentType).toContain("application/json");
        expect(r.keyLookups).toBe(1);
      } else if (r.expect.kind === "redirect") {
        expect(r.complete.status).toBe(r.expect.status);
        expect(r.complete.location).toBe(r.expect.location);
        expect(r.keyLookups).toBe(0);
      } else {
        expect(r.complete.status).toBe(404);
        expect(r.keyLookups).toBe(0);
      }
    });
    check(`${r.variant}: stalled body -> ${r.expect.kind === "handler" ? "503 within the webhook preparation bound" : r.expect.kind === "redirect" ? "the redirect, before the body" : "never the handler"}`, () => {
      if (r.expect.kind === "handler") {
        expect(r.stalled).toMatchObject({ status: 503, complete: true, body: { retry: true } });
        expect(r.stalled.responseAtMs!).toBeLessThanOrEqual(3_500);
      } else if (r.expect.kind === "redirect") {
        expect(r.stalled).toMatchObject({ status: r.expect.status, complete: true });
        expect(r.stalled.responseAtMs!).toBeLessThanOrEqual(3_500);
      } else {
        // Proxy-matched non-handler path: the body is received before routing (R1). Either no response yet, or the 404.
        expect([0, 404]).toContain(r.stalled.status);
      }
    });
  }
  check("invariant: every target that reached the webhook handler answers a stalled body within the bound (none behind the buffering proxy)", () => {
    const behind = typed.filter((r) => r.keyLookups > 0 && !(r.stalled.status === 503 && (r.stalled.responseAtMs ?? 99_999) <= 3_500));
    expect(behind.map((r) => r.variant)).toEqual([]);
  });
  check("no provider call other than this case's verification-key lookups and no DB write for any variant", () => {
    expect(active!.provider.filter((e) => e.path !== "/webhook_verification_key/get")).toEqual([]);
    expect(active!.gateway.filter((g) => g.service === "rest" && g.method !== "GET")).toEqual([]);
  });
}, 300_000);

const H18_INJECTED: string[] = [];
it("H18 F1.8.1 A2: attribution separates current-case access to an earlier Item from a delayed earlier-case request of the same user", async () => {
  // H18a, the earlier case: Item I is named by one of its application requests; Item J is never named by any request.
  begin("H18a", "earlier case of user u18: one application request names Item I; Item J is created but never named", [users.u18.id]);
  const s1 = await signIn(users.u18);
  const I = await makeItem(users.u18, "h18i"); const J = await makeItem(users.u18, "h18j");
  const named = await call("sync-transactions naming Item I", "POST", "/api/plaid/sync-transactions", { jar: s1.jar, json: { plaid_item_uuid: I.item } });
  check("H18a: the request naming Item I succeeded", () => { expect(named.status).toBe(200); });
  const earlier = active!;
  close();
  await sleep(500);
  begin("H18b", "same user u18 as H18a: attribution must not rest on user ownership alone", [users.u18.id]);
  const s2 = await signIn(users.u18);
  const secretsFor = (c: Case, item: string, select: string) => c.gateway.filter((g) => g.path === "/plaid_item_secrets" && (g.query ?? "").includes(`select=${select}`) && (g.query ?? "").includes(item));
  // The F1.8 rule (Item -> owning user, then arrival case first), kept only to show what it would have decided.
  const legacy = (arrival: Case, raw: string) => {
    const owners = [...itemOwner].filter(([item]) => raw.includes(item)).map(([, user]) => user);
    return arrival.keys.some((k) => `${raw} ${owners.join(" ")}`.includes(k)) ? arrival.id : "an earlier case";
  };
  // (A) legitimate current-case access: sync-all of u18 (in flight) reads the secrets of I and J.
  const all = await call("sync-all over all of u18's Items", "POST", "/api/plaid/sync-all", { jar: s2.jar });
  check("(A) sync-all succeeded", () => { expect(all.status).toBe(200); });
  check("(A) J (never named by an earlier request): owned by H18b, unambiguous, not late", () => {
    const ev = secretsFor(active!, J.item, "access_token");
    expect(ev.length).toBe(1);
    expect(ev[0]).toMatchObject({ attribution: "in-flight request of the arrival case (Item)", lateAfterClose: false });
    expect(ev[0].ambiguousWith).toBeUndefined();
  });
  check("(A) I (named by H18a's request): owned by H18b and flagged ambiguous with H18a, not late", () => {
    const ev = secretsFor(active!, I.item, "access_token");
    expect(ev.length).toBe(1);
    expect(ev[0]).toMatchObject({ lateAfterClose: false, ambiguousWith: ["H18a"] });
  });
  // (B) a genuinely delayed earlier-case request: an application-origin service-role request (no test-client marker)
  // naming I, then J, while no request of H18b is in flight. Injected by the harness; identifiable by select=plaid_item_id.
  const inject = (item: string) => fetch(`${GATEWAY}/rest/v1/plaid_item_secrets?select=plaid_item_id&plaid_item_id=eq.${item}`,
    { headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` } }).then((r) => r.status);
  H18_INJECTED.push(`select=plaid_item_id&plaid_item_id=eq.${I.item}`, `select=plaid_item_id&plaid_item_id=eq.${J.item}`);
  const injectedB = [await inject(I.item), await inject(J.item)];
  step("(B) injected delayed requests", { statuses: injectedB, legacyRuleWouldAttributeTo: [legacy(active!, `?select=plaid_item_id&plaid_item_id=eq.${I.item}`), legacy(active!, `?select=plaid_item_id&plaid_item_id=eq.${J.item}`)] });
  check("(B) the delayed requests are attributed to H18a as late; none is absorbed by H18b", () => {
    for (const item of [I.item, J.item]) {
      expect(secretsFor(active!, item, "plaid_item_id")).toEqual([]);
      const ev = secretsFor(earlier, item, "plaid_item_id");
      expect(ev.length).toBe(1);
      expect(ev[0]).toMatchObject({ lateAfterClose: true, arrivedDuring: "H18b" });
    }
    // The F1.8 rule would have absorbed both into the active case of the same user.
    expect(legacy(active!, `?select=plaid_item_id&plaid_item_id=eq.${I.item}`)).toBe("H18b");
  });
  // (C) a delayed earlier-case request naming I while H18b's own sync-all (which could also act on I) is in flight.
  fault((e) => e.service === "rest" && e.path === "/plaid_items" && (e.query ?? "").includes(`user_id=eq.${users.u18.id}`) && (e.query ?? "").includes("select=id"), { kind: "delay", ms: 1_500 });
  const pending = call("sync-all (Item listing delayed 1.5 s by the gateway)", "POST", "/api/plaid/sync-all", { jar: s2.jar });
  await sleep(600);
  H18_INJECTED.push(`select=plaid_item_id&plaid_item_id=eq.${I.item}`);
  const injectedC = await inject(I.item);
  const all2 = await pending;
  step("(C) injected during in-flight sync-all", { status: injectedC, syncAll: all2.status });
  check("(C) not silently absorbed: owned by H18b but flagged ambiguous with H18a", () => {
    const ev = secretsFor(active!, I.item, "plaid_item_id");
    expect(ev.length).toBe(1);
    expect(ev[0]).toMatchObject({ lateAfterClose: false, ambiguousWith: ["H18a"] });
  });
  check("no event of either case is unattributed", () => { expect(orphans.gateway).toEqual([]); expect(orphans.provider).toEqual([]); });
}, 120_000);

it("H19 F1.8.1 D12/R1: pre-route body receipt on proxy-matched paths (production observation)", async () => {
  begin("H19", "observation for R1: the body of a proxy-matched request is received before any proxy or route code; no work happens meanwhile", [users.u19.id]);
  const s = await signIn(users.u19);
  const cookie = [...s.jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
  const route = "/api/plaid/sync-transactions";
  const head = (o: { len?: number; cookie?: boolean; chunked?: boolean }) => `POST ${route} HTTP/1.1\r\nHost: 127.0.0.1:${APP_PORT}\r\nContent-Type: application/json\r\n` +
    `${o.cookie ? `Cookie: ${cookie}\r\n` : ""}${o.chunked ? "Transfer-Encoding: chunked\r\n" : `Content-Length: ${o.len}\r\n`}\r\n`;
  // Controls: complete small bodies are answered immediately (no session -> 401, the contract H01 records for this
  // route; session + non-object body -> 400).
  const ctlAnon = await rawRequest("control: unauthenticated complete body", head({ len: 2 }), [{ data: "{}" }], 10_000);
  const ctlAuth = await rawRequest("control: authenticated complete non-object body", head({ len: 2, cookie: true }), [{ data: "[]" }], 10_000);
  check("controls answer immediately", () => {
    expect(ctlAnon).toMatchObject({ status: 401, complete: true }); expect(ctlAuth).toMatchObject({ status: 400, complete: true });
  });
  // Short window: stalled bodies, with and without a session.
  const [anon20, auth20] = await Promise.all([
    rawRequest("unauthenticated stalled body (20 s window)", head({ len: 100 }), [{ data: "{\"plaid_it" }], 20_000),
    rawRequest("authenticated stalled body (20 s window)", head({ len: 100, cookie: true }), [{ data: "{\"plaid_it" }], 20_000),
  ]);
  // Long window: a stalled body and a trickled body (1 byte / 10 s), until the server closes or 345 s.
  const [stallLong, trickleLong] = await Promise.all([
    rawRequest("unauthenticated stalled body (until the server acts, max 345 s)", head({ len: 1_000 }), [{ data: "{" }], 345_000),
    rawRequest("unauthenticated trickled body, 1 byte / 10 s (max 345 s)", head({ len: 1_000 }), Array.from({ length: 35 }, () => ({ data: " ", pauseMs: 10_000 })), 5_000),
  ]);
  // Above the 10 MiB proxy clone limit, complete and fast: truncation vs rejection.
  const big = 11 * 1024 * 1024; const piece = Buffer.alloc(1024 * 1024, 0x20);
  const oversize = await rawRequest("authenticated complete 11 MiB body (above the 10 MiB proxy clone limit)", head({ len: big, cookie: true }),
    [{ data: Buffer.from("{\"x\":\"") }, ...Array.from({ length: 10 }, () => ({ data: piece })), { data: Buffer.alloc(1024 * 1024 - 8, 0x61) }, { data: Buffer.from("\"}") }], 60_000);
  const summary = (r: Awaited<ReturnType<typeof rawRequest>>) => ({ status: r.status, complete: r.complete, responseAtMs: r.responseAtMs, serverClosedSocketAtMs: r.serverClosedSocketAtMs,
    socketStillOpenAfterResponse: r.socketStillOpenAfterResponse, writeErrors: r.writeErrors, elapsedMs: r.elapsedMs, connection: r.connectionHeader, body: r.body });
  step("observations", { anonStalled20s: summary(anon20), authStalled20s: summary(auth20), stalledLong: summary(stallLong), trickledLong: summary(trickleLong), oversized11MiB: summary(oversize) });
  check("no provider call and no DB write while bodies are incomplete or oversized", () => {
    expect(active!.provider).toEqual([]);
    expect(active!.gateway.filter((g) => g.service === "rest" && g.method !== "GET")).toEqual([]);
  });
  const after = await call("server healthy afterwards", "POST", route, { jar: s.jar, raw: "[]" });
  check("the server keeps serving", () => { expect(after.status).toBe(400); });
}, 480_000);

it("H03 expired session refreshed by the actual proxy; Set-Cookie and downstream propagation; cookie jar reuse", async () => {
  await waitUntilMs(Math.max(early.h03api.signedAtMs, early.h03page.signedAtMs) + 245_000);
  begin("H03", "an expired access token is refreshed once by the proxy; the rotated session is used downstream in the same request and returned to the browser", [users.h03api.id, users.h03page.id]);
  for (const k of ["h03api", "h03page"] as const) {
    const s = early[k];
    const direct = await fetch(`${GATEWAY}/auth/v1/user`, { headers: { apikey: anonKey, authorization: `Bearer ${s.accessToken}`, ...TEST_CLIENT } });
    step(`${k}: GoTrue rejects the original access token`, { status: direct.status, expired: decodeJwt(s.accessToken).exp! * 1000 < Date.now() });
    expect([401, 403]).toContain(direct.status);
  }
  const api = early.h03api; const fp0 = [...api.jar.values()].map(fingerprint).join();
  const r1 = await call("API request with expired session", "POST", "/api/plaid/link-token", { jar: api.jar });
  const rows1 = await refreshRows(users.h03api.id);
  const r2 = await call("next API request with the cookie jar", "POST", "/api/plaid/link-token", { jar: api.jar });
  const rows2 = await refreshRows(users.h03api.id);
  check("API path: 200 in the same request (downstream used the rotated session); Set-Cookie rotated; exactly one refresh", () => {
    expect(r1.status).toBe(200);
    expect(authCookies(r1).some((c) => !c.cleared && c.valueChanged)).toBe(true);
    expect([...api.jar.values()].map(fingerprint).join()).not.toBe(fp0);
    expect(active!.provider.filter((p) => p.clientUserId === users.h03api.id)).toHaveLength(2);
    expect(rows1.filter((r) => r.revoked)).toHaveLength(1);
  });
  check("cookie jar reuse: the next request needs no refresh and no Set-Cookie", () => {
    expect(r2.status).toBe(200); expect(authCookies(r2)).toEqual([]); expect(rows2).toEqual(rows1);
  });
  const pg = early.h03page; const pfp0 = [...pg.jar.values()].map(fingerprint).join();
  const p1 = await call("page request with expired session", "GET", "/dashboard", { jar: pg.jar });
  const p2 = await call("next page request with the cookie jar", "GET", "/dashboard", { jar: pg.jar });
  check("page path: 200 (not redirected to /login); Set-Cookie rotated; reuse without refresh", () => {
    expect(p1.status).toBe(200); expect(authCookies(p1).some((c) => !c.cleared && c.valueChanged)).toBe(true);
    expect([...pg.jar.values()].map(fingerprint).join()).not.toBe(pfp0);
    expect(p2.status).toBe(200); expect(authCookies(p2)).toEqual([]);
  });
  active!.auth.push({ refreshes: active!.gateway.filter(isRefresh).map((g) => ({ status: g.status, atMs: g.arrivedAtMs })),
    cookieAttributes: [...authCookies(r1), ...authCookies(p1)].map((c) => ({ name: c.name, httpOnly: c.httpOnly, sameSite: c.sameSite, path: c.path, maxAge: c.maxAge })) });
});

it("H14 deadline timings observed through HTTP", async () => {
  begin("H14", "every measured HTTP response respects its F1 bound (plus dev-server tolerance)");
  step("timings", timings);
  check("all bounds observed", () => {
    expect(timings.length).toBeGreaterThanOrEqual(10);
    expect(timings.filter((t) => !t.within)).toEqual([]);
  });
});

it("H15 final state, authorization and integrity", async () => {
  begin("H15", "no user can act on another user's Item through any route; the database is consistent at the end", [users.a.id, users.b.id]);
  const b = await signIn(users.b);
  const a = await signIn(users.a);
  const target = await makeItem(users.a, "h15");
  const before = await state(target);
  const attempts = await Promise.all([
    call("B add-account on A's Item", "POST", "/api/plaid/add-account", { jar: b.jar, json: { plaidItemUuid: target.item } }),
    call("B update-link-token on A's Item", "POST", "/api/plaid/update-link-token", { jar: b.jar, json: { plaid_item_uuid: target.item } }),
    call("B refresh-accounts on A's Item", "POST", "/api/plaid/refresh-accounts", { jar: b.jar, json: { plaidItemUuid: target.item } }),
    call("B sync-transactions on A's Item", "POST", "/api/plaid/sync-transactions", { jar: b.jar, json: { plaid_item_uuid: target.item } }),
  ]);
  const afterAttempts = await state(target);
  check("cross-user route attempts are rejected with no provider call and no DB change", () => {
    expect(attempts.map((r) => r.status)).toEqual([500, 404, 400, 500]);
    expect(active!.provider.filter((p) => p.item === target.key)).toEqual([]);
    expect(afterAttempts).toEqual(before);
  });
  const control = await call("A refresh-accounts on its own Item (control)", "POST", "/api/plaid/refresh-accounts", { jar: a.jar, json: { plaidItemUuid: target.item } });
  check("control: the owner succeeds on the same Item", () => { expect(control.status).toBe(200); });
  const integrity = await sqlJson<Record<string, unknown>>(`select json_build_object(
    'items_without_secret', (select count(*) from public.plaid_items i where not exists (select 1 from public.plaid_item_secrets s where s.plaid_item_id=i.id)),
    'secrets_without_item', (select count(*) from public.plaid_item_secrets s where not exists (select 1 from public.plaid_items i where i.id=s.plaid_item_id)),
    'accounts_user_mismatch', (select count(*) from public.accounts a join public.plaid_items i on i.id=a.plaid_item_id where a.user_id<>i.user_id),
    'transactions_user_mismatch', (select count(*) from public.transactions t join public.plaid_items i on i.id=t.plaid_item_id where t.user_id<>i.user_id),
    'items_without_auth_user', (select count(*) from public.plaid_items i where not exists (select 1 from auth.users u where u.id=i.user_id)),
    'live_leases', (select coalesce(json_agg(plaid_item_id), '[]') from public.plaid_items where sync_lock_token is not null and sync_lock_expires_at > now()),
    'duplicate_provider_items', (select count(*) from (select plaid_item_id from public.plaid_items group by 1 having count(*) > 1) d),
    'revoked_with_lease', (select count(*) from public.plaid_items where status='revoked' and sync_lock_token is not null),
    'auth_users', (select count(*) from auth.users), 'refresh_tokens_active', (select count(*) from auth.refresh_tokens where not revoked))`);
  step("integrity", integrity);
  check("integrity: secrets, ownership and lease invariants hold; only the deliberately held H11 lease is live", () => {
    expect(integrity).toMatchObject({ items_without_secret: 0, secrets_without_item: 0, accounts_user_mismatch: 0, transactions_user_mismatch: 0,
      items_without_auth_user: 0, duplicate_provider_items: 0, revoked_with_lease: 0 });
    const live = integrity.live_leases as string[];
    expect(live.every((p) => p.startsWith("f17-h11-busy-") || p.startsWith("f17-h09"))).toBe(true);
  });
  check("no event was left unattributed", () => { expect(orphans.gateway).toEqual([]); expect(orphans.provider).toEqual([]); });
  step("response scan (all application responses so far)", { responses: responseScan.responses, bytes: responseScan.bytes, leaks: responseScan.leaks.length });
  check("no server-only credential, provider access token, session cookie value or unexpected JWT in any application response", () => {
    expect(responseScan.responses).toBeGreaterThan(100);
    expect(responseScan.leaks).toEqual([]);
  });
});
