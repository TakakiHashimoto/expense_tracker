import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateKeyPair, exportJWK, SignJWT, type CryptoKey } from "jose";
import { createHash, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { sensitiveError, sentinels } from "./fixtures";

const mocks = vi.hoisted(() => ({
  webhookVerificationKeyGet: vi.fn(),
  createPlaidClient: vi.fn(),
  createServerRoleClient: vi.fn(),
  syncPlaidItem: vi.fn(),
}));
vi.mock("@/app/api/plaid/lib/plaid.helper", () => ({ createPlaidClient: mocks.createPlaidClient, getPlaidError: () => null }));
vi.mock("@/lib/supabase/server-role", () => ({ createServerRoleClient: mocks.createServerRoleClient }));
vi.mock("@/features/plaid/server/syncPlaidItem", () => ({ syncPlaidItem: mocks.syncPlaidItem }));
import { verifyPlaidWebhook, verificationKeyCacheSize, KEY_POLICY } from "@/app/api/plaid/webhook/verifyWebhooks";
import { POST as webhook } from "@/app/api/plaid/webhook/route";

beforeEach(() => {
  mocks.webhookVerificationKeyGet.mockReset();
  mocks.createPlaidClient.mockReset().mockImplementation(() => ({ webhookVerificationKeyGet: mocks.webhookVerificationKeyGet }));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const nowSeconds = () => Math.floor(Date.now() / 1000);
/** A realistic synthetic Plaid JWKPublicKey (installed plaid/dist/api.d.ts JWKPublicKey). */
async function providerKey(overrides: Record<string, unknown> = {}) {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const { x, y } = await exportJWK(publicKey);
  const kid = randomUUID();
  const key = { alg: "ES256", crv: "P-256", kid, kty: "EC", use: "sig", x, y, created_at: nowSeconds() - 86_400, expired_at: null, ...overrides };
  return { kid, key, privateKey };
}
const envelope = (key: unknown, status = 200) => ({ status, data: { key, request_id: "synthetic-request" } });
async function sign(privateKey: CryptoKey, kid: string, rawBody: string | Uint8Array, ageSeconds = 0) {
  const digest = createHash("sha256").update(rawBody).digest("hex");
  return new SignJWT({ request_body_sha256: digest })
    .setProtectedHeader({ alg: "ES256", kid })
    .setIssuedAt(nowSeconds() - ageSeconds)
    .sign(privateKey);
}
async function signedFixture(ageSeconds = 0, overrides: Record<string, unknown> = {}) {
  const { kid, key, privateKey } = await providerKey(overrides);
  mocks.webhookVerificationKeyGet.mockResolvedValue(envelope(key));
  const rawBody = JSON.stringify({ item_id: "fixture-item", webhook_code: "SYNC_UPDATES_AVAILABLE" });
  return { rawBody, plaidVerificationHeader: await sign(privateKey, kid, rawBody, ageSeconds), kid, key, privateKey };
}
const input = (f: { rawBody: string | Uint8Array; plaidVerificationHeader: string }) => ({ rawBody: f.rawBody, plaidVerificationHeader: f.plaidVerificationHeader });

// ---- Retained baseline behaviour -------------------------------------------
it("accepts a cryptographically valid fixture without calling Plaid", async () => {
  expect(await verifyPlaidWebhook(input(await signedFixture()))).toBe(true);
});
it("rejects a tampered body", async () => {
  const fixture = await signedFixture();
  expect(await verifyPlaidWebhook({ ...input(fixture), rawBody: fixture.rawBody + " " })).toBe(false);
});
it("rejects expired signatures without logging JWT contents", async () => {
  const fixture = await signedFixture(600);
  expect(await verifyPlaidWebhook(input(fixture))).toBe(false);
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(fixture.plaidVerificationHeader);
});
it("rejects a missing verification header", async () => {
  expect(await verifyPlaidWebhook({ rawBody: "{}", plaidVerificationHeader: null })).toBe(false);
  expect(mocks.webhookVerificationKeyGet).not.toHaveBeenCalled();
});
it("does not expose failed verification-key request configuration", async () => {
  const fixture = await signedFixture();
  mocks.webhookVerificationKeyGet.mockRejectedValue(sensitiveError());
  await expect(verifyPlaidWebhook(input(fixture))).rejects.toThrow("Webhook verification temporarily unavailable");
  for (const secret of sentinels) expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(secret);
});
it("D38/D39 successful cache-miss and cache-hit verify the same signature without a second key request", async () => {
  const fixture = await signedFixture();
  expect(await verifyPlaidWebhook(input(fixture))).toBe(true);
  expect(await verifyPlaidWebhook(input(fixture))).toBe(true);
  expect(mocks.webhookVerificationKeyGet).toHaveBeenCalledOnce();
  expect(mocks.webhookVerificationKeyGet).toHaveBeenCalledWith({ key_id: fixture.kid }, { signal: expect.any(AbortSignal), timeout: expect.any(Number) });
});
it("D36 a hung verification-key request has a bounded wait and retains transient classification", async () => {
  const fixture = await signedFixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  mocks.webhookVerificationKeyGet.mockImplementationOnce(() => new Promise(() => {}));
  const caught = verifyPlaidWebhook(input(fixture)).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(2000);
  expect(await caught).toMatchObject({ message: "Webhook verification temporarily unavailable", cause: { code: "PROVIDER_TIMEOUT" } });
  expect(vi.getTimerCount()).toBe(0);
});
it("a malformed provider key is a verification availability failure, never a cached invalid signature", async () => {
  const fixture = await signedFixture();
  mocks.webhookVerificationKeyGet.mockResolvedValueOnce(envelope({ kty: "EC", crv: "P-256" }));
  await expect(verifyPlaidWebhook(input(fixture))).rejects.toThrow("Webhook verification temporarily unavailable");
  // The prior valid-key default is restored; a failed key must not poison cache.
  expect(await verifyPlaidWebhook(input(fixture))).toBe(true);
  expect(mocks.webhookVerificationKeyGet).toHaveBeenCalledTimes(2);
});

// ---- H2 key lifecycle ------------------------------------------------------
it("H2 a key the provider reports as expired is rejected (401) and never cached", async () => {
  const fixture = await signedFixture(0, { expired_at: nowSeconds() - 60 });
  expect(await verifyPlaidWebhook(input(fixture))).toBe(false);
  expect(await verifyPlaidWebhook(input(fixture))).toBe(false);
  expect(mocks.webhookVerificationKeyGet).toHaveBeenCalledTimes(2);
});
it("H2 fail-closed policy: any non-null expired_at retires the key, even a future one", async () => {
  const fixture = await signedFixture(0, { expired_at: nowSeconds() + 3600 });
  expect(await verifyPlaidWebhook(input(fixture))).toBe(false);
});
it("H2 a fresh JWT signed by a key that expired after caching is rejected after the local refresh interval", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  const fixture = await signedFixture();
  expect(await verifyPlaidWebhook(input(fixture))).toBe(true);
  // Provider rotates the key: the refreshed metadata now carries expired_at.
  mocks.webhookVerificationKeyGet.mockResolvedValue(envelope({ ...fixture.key, expired_at: nowSeconds() }));
  vi.advanceTimersByTime(KEY_POLICY.freshMs - 1);
  // Within the freshness interval the key is still trusted without a request.
  expect(await verifyPlaidWebhook({ ...input(fixture), plaidVerificationHeader: await sign(fixture.privateKey, fixture.kid, fixture.rawBody) })).toBe(true);
  expect(mocks.webhookVerificationKeyGet).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1);
  const fresh = await sign(fixture.privateKey, fixture.kid, fixture.rawBody);
  expect(await verifyPlaidWebhook({ ...input(fixture), plaidVerificationHeader: fresh })).toBe(false);
  expect(mocks.webhookVerificationKeyGet).toHaveBeenCalledTimes(2);
});
it("H2 a stale entry is revalidated even when the provider reported expired_at=null", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  const fixture = await signedFixture();
  expect(await verifyPlaidWebhook(input(fixture))).toBe(true);
  vi.advanceTimersByTime(KEY_POLICY.freshMs);
  const fresh = await sign(fixture.privateKey, fixture.kid, fixture.rawBody);
  expect(await verifyPlaidWebhook({ ...input(fixture), plaidVerificationHeader: fresh })).toBe(true);
  expect(mocks.webhookVerificationKeyGet).toHaveBeenCalledTimes(2);
});
it.each([
  { name: "rejection", fail: () => mocks.webhookVerificationKeyGet.mockRejectedValueOnce(Object.assign(new Error("synthetic"), { response: { status: 500 } })) },
  { name: "malformed", fail: () => mocks.webhookVerificationKeyGet.mockResolvedValueOnce(envelope(null)) },
])("H2 no stale-key fallback after a failed refresh ($name)", async ({ fail }) => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  const fixture = await signedFixture();
  expect(await verifyPlaidWebhook(input(fixture))).toBe(true);
  vi.advanceTimersByTime(KEY_POLICY.freshMs);
  fail();
  const fresh = await sign(fixture.privateKey, fixture.kid, fixture.rawBody);
  await expect(verifyPlaidWebhook({ ...input(fixture), plaidVerificationHeader: fresh })).rejects.toBeInstanceOf(Error);
  // The stale key was dropped: the next request must revalidate again.
  expect(await verifyPlaidWebhook({ ...input(fixture), plaidVerificationHeader: fresh })).toBe(true);
  expect(mocks.webhookVerificationKeyGet).toHaveBeenCalledTimes(3);
});
it("H2 a refresh that times out is retryable and never falls back to the stale key", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  const fixture = await signedFixture();
  expect(await verifyPlaidWebhook(input(fixture))).toBe(true);
  vi.advanceTimersByTime(KEY_POLICY.freshMs);
  mocks.webhookVerificationKeyGet.mockImplementationOnce(() => new Promise(() => {}));
  const fresh = await sign(fixture.privateKey, fixture.kid, fixture.rawBody);
  const caught = verifyPlaidWebhook({ ...input(fixture), plaidVerificationHeader: fresh }).catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(2000);
  expect(await caught).toMatchObject({ message: "Webhook verification temporarily unavailable", cause: { code: "PROVIDER_TIMEOUT" } });
  expect(vi.getTimerCount()).toBe(0);
});
it.each([
  { name: "returned kid mismatch", key: { kid: "other-kid" } },
  { name: "missing kid", key: { kid: undefined } },
  { name: "alg RS256", key: { alg: "RS256" } },
  { name: "missing alg", key: { alg: undefined } },
  { name: "use enc", key: { use: "enc" } },
  { name: "curve P-384", key: { crv: "P-384" } },
  { name: "kty RSA", key: { kty: "RSA" } },
  { name: "non-base64url x", key: { x: "not base64url!" } },
  { name: "created_at in milliseconds", key: { created_at: Date.now() } },
  { name: "created_at string", key: { created_at: String(nowSeconds()) } },
  { name: "created_at fractional", key: { created_at: nowSeconds() + 0.5 } },
  { name: "created_at missing", key: { created_at: undefined } },
  { name: "created_at in the future", key: { created_at: nowSeconds() + 3600 } },
  { name: "expired_at in milliseconds", key: { expired_at: Date.now() } },
  { name: "expired_at string", key: { expired_at: "1700000000" } },
  { name: "expired_at missing", key: { expired_at: undefined } },
  { name: "expired_at before created_at", key: { created_at: nowSeconds() - 10, expired_at: nowSeconds() - 100 } },
])("H2 an untrustworthy provider key is a retryable availability failure, not an invalid signature: $name", async ({ key }) => {
  const fixture = await signedFixture();
  mocks.webhookVerificationKeyGet.mockResolvedValue(envelope({ ...fixture.key, ...key }));
  await expect(verifyPlaidWebhook(input(fixture))).rejects.toThrow("Webhook verification temporarily unavailable");
  expect(verificationKeyCacheSize()).toBeLessThanOrEqual(KEY_POLICY.maxEntries);
  // Not cached: a corrected provider response is fetched and accepted.
  mocks.webhookVerificationKeyGet.mockResolvedValue(envelope(fixture.key));
  expect(await verifyPlaidWebhook(input(fixture))).toBe(true);
});
it.each([{ status: 201 }, { status: 204 }, { status: undefined }])("H2 an unexpected key response status is not trusted: $status", async ({ status }) => {
  const fixture = await signedFixture();
  mocks.webhookVerificationKeyGet.mockResolvedValue({ status, data: { key: fixture.key } });
  await expect(verifyPlaidWebhook(input(fixture))).rejects.toThrow("Webhook verification temporarily unavailable");
});
it("H2 a provider-confirmed unknown key id is an invalid signature; other provider 4xx errors are not", async () => {
  const fixture = await signedFixture();
  const plaidError = (code: string) => Object.assign(new Error("synthetic"), { isAxiosError: true, response: { status: 400, data: { error_code: code } } });
  mocks.webhookVerificationKeyGet.mockRejectedValueOnce(plaidError("INVALID_WEBHOOK_VERIFICATION_KEY_ID"));
  expect(await verifyPlaidWebhook(input(fixture))).toBe(false);
  mocks.webhookVerificationKeyGet.mockRejectedValueOnce(plaidError("INVALID_API_KEYS"));
  await expect(verifyPlaidWebhook(input(fixture))).rejects.toThrow("Webhook verification temporarily unavailable");
});
it("H2 the key cache is bounded (least recently used evicted first)", async () => {
  const fixtures = [];
  for (let i = 0; i < KEY_POLICY.maxEntries + 2; i++) {
    const fixture = await signedFixture();
    expect(await verifyPlaidWebhook(input(fixture))).toBe(true);
    fixtures.push(fixture);
  }
  expect(verificationKeyCacheSize()).toBe(KEY_POLICY.maxEntries);
  const calls = mocks.webhookVerificationKeyGet.mock.calls.length;
  // The newest entry is still cached; the oldest was evicted and is refetched.
  mocks.webhookVerificationKeyGet.mockResolvedValue(envelope(fixtures.at(-1)!.key));
  expect(await verifyPlaidWebhook(input(fixtures.at(-1)!))).toBe(true);
  expect(mocks.webhookVerificationKeyGet.mock.calls.length).toBe(calls);
  mocks.webhookVerificationKeyGet.mockResolvedValue(envelope(fixtures[0].key));
  expect(await verifyPlaidWebhook(input(fixtures[0]))).toBe(true);
  expect(mocks.webhookVerificationKeyGet.mock.calls.length).toBe(calls + 1);
});
it("H2/M1 the exact received bytes are hashed (a UTF-8 BOM is not stripped first)", async () => {
  const { kid, key, privateKey } = await providerKey();
  mocks.webhookVerificationKeyGet.mockResolvedValue(envelope(key));
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"item_id":"x"}')]);
  const header = await sign(privateKey, kid, bytes);
  expect(await verifyPlaidWebhook({ rawBody: bytes, plaidVerificationHeader: header })).toBe(true);
  expect(await verifyPlaidWebhook({ rawBody: '{"item_id":"x"}', plaidVerificationHeader: header })).toBe(false);
});

// ---- Route classification and no database access on failed verification ---
function webhookRequest(rawBody: string, header: string | null) {
  return new NextRequest("https://bankos.example/api/plaid/webhook", {
    method: "POST", body: rawBody, headers: { "content-type": "application/json", ...(header ? { "plaid-verification": header } : {}) },
  });
}
it.each([
  { name: "expired key", status: 401, setup: (f: Awaited<ReturnType<typeof signedFixture>>) => mocks.webhookVerificationKeyGet.mockResolvedValue(envelope({ ...f.key, expired_at: nowSeconds() - 1 })) },
  { name: "provider key failure", status: 503, setup: () => mocks.webhookVerificationKeyGet.mockRejectedValue(sensitiveError()) },
  { name: "malformed provider key", status: 503, setup: (f: Awaited<ReturnType<typeof signedFixture>>) => mocks.webhookVerificationKeyGet.mockResolvedValue(envelope({ ...f.key, kid: "other" })) },
  { name: "local client configuration", status: 500, setup: () => mocks.createPlaidClient.mockImplementation(() => { throw new Error("Missing Plaid env vars"); }) },
])("H2 webhook route: $name -> $status, with no database access", async ({ status, setup }) => {
  const fixture = await signedFixture();
  setup(fixture);
  const response = await webhook(webhookRequest(fixture.rawBody, fixture.plaidVerificationHeader));
  expect(response.status).toBe(status);
  if (status === 503) expect(response.headers.get("retry-after")).toBe("30");
  const body = await response.json();
  // Only a confirmed key/signature failure is reported as an invalid signature.
  if (status === 401) expect(body).toEqual({ error: "Invalid Plaid webhook signature" });
  else expect(body).toEqual({ error: "Bank connection request failed", ...(status === 503 ? { retry: true } : {}) });
  expect(mocks.createServerRoleClient).not.toHaveBeenCalled();
  expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
  for (const secret of sentinels) expect(JSON.stringify(body) + JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(secret);
});
