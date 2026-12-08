import "server-only";
import {
  verificationRequest,
  WebhookVerificationUnavailable,
} from "@/features/plaid/server/deadline";

import { logPlaidError } from "@/features/plaid/server/errors";
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from "jose";
import { createHash, timingSafeEqual } from "node:crypto";
import { createPlaidClient } from "../lib/plaid.helper";

/**
 * BankOS verification-key policy (BankOS defaults, not Plaid requirements):
 * - A cached key is trusted for at most `freshMs` of MONOTONIC time, even when
 *   the provider reported expired_at=null; afterwards it is revalidated through
 *   the bounded key request. A failed revalidation never falls back to it.
 * - Fail-closed expiry: any non-null expired_at means the key is retired and is
 *   never used (Plaid's published verification example rejects such keys).
 * - Provider Unix timestamps (seconds) are compared with WALL-CLOCK time.
 * - At most `maxEntries` keys are cached (least recently used evicted first).
 */
export const KEY_POLICY = {
  freshMs: 5 * 60_000,
  maxEntries: 128,
  createdSkewSeconds: 300,
} as const;

type CachedKey = { jwk: JWK; fetchedAt: number };
const keyCache = new Map<string, CachedKey>();
const monotonicMs = () => performance.now();
const wallSeconds = () => Date.now() / 1000;
/** Upper bound for a Unix time in SECONDS (year 5138); millisecond values exceed it. */
const MAX_UNIX_SECONDS = 1e11;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The provider confirmed that this key cannot verify webhooks. -> 401 */
class WebhookKeyRejected extends Error {
  constructor(reason: string) {
    super(`Webhook verification key rejected: ${reason}`);
    this.name = "WebhookKeyRejected";
  }
}
/** Local configuration/client construction failed. Never an invalid signature. */
export class WebhookVerificationConfigurationError extends Error {
  constructor(cause: unknown) {
    super("Webhook verification is not configured", { cause });
    this.name = "WebhookVerificationConfigurationError";
  }
}

export function verificationKeyCacheSize() {
  return keyCache.size;
}

function sha256Hex(input: string | Uint8Array) {
  const hash = createHash("sha256");
  if (typeof input === "string") hash.update(input, "utf8");
  else hash.update(input);
  return hash.digest("hex");
}

function constantTimeEqual(a: string, b: string) {
  const aBuffer = Buffer.from(a, "hex");
  const bBuffer = Buffer.from(b, "hex");

  if (aBuffer.length !== bBuffer.length) return false;

  return timingSafeEqual(aBuffer, bBuffer);
}

function unixSeconds(value: unknown) {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value < MAX_UNIX_SECONDS
  );
}

/** Plaid's documented unknown-key rejection (INFERRED code name; anything else
 * stays a retryable availability failure). */
function confirmedUnknownKey(error: unknown) {
  try {
    const response = (
      error as {
        response?: { status?: unknown; data?: { error_code?: unknown } };
      }
    )?.response;
    return (
      typeof response?.status === "number" &&
      response.status >= 400 &&
      response.status < 500 &&
      response.data?.error_code === "INVALID_WEBHOOK_VERIFICATION_KEY_ID"
    );
  } catch {
    return false;
  }
}

/** Validates the provider's key against the requested kid and BankOS policy. */
function trustedKey(kid: string, response: unknown): JWK {
  const envelope = response as
    | { status?: unknown; data?: { key?: unknown } }
    | undefined;
  if (envelope?.status !== 200)
    throw new WebhookVerificationUnavailable(
      new Error("Unexpected verification key status"),
    );
  const key = envelope.data?.key as Record<string, unknown> | undefined;
  if (typeof key !== "object" || key === null || Array.isArray(key)) {
    throw new WebhookVerificationUnavailable(
      new Error("Invalid verification key response"),
    );
  }
  const malformed =
    key.kid !== kid ||
    key.kty !== "EC" ||
    key.crv !== "P-256" ||
    key.alg !== "ES256" ||
    key.use !== "sig" ||
    typeof key.x !== "string" ||
    !BASE64URL.test(key.x) ||
    typeof key.y !== "string" ||
    !BASE64URL.test(key.y) ||
    !unixSeconds(key.created_at) ||
    (key.created_at as number) >
      wallSeconds() + KEY_POLICY.createdSkewSeconds ||
    !(
      key.expired_at === null ||
      (unixSeconds(key.expired_at) &&
        (key.expired_at as number) >= (key.created_at as number))
    );
  if (malformed)
    throw new WebhookVerificationUnavailable(
      new Error("Invalid verification key response"),
    );
  if (key.expired_at !== null) throw new WebhookKeyRejected("expired");
  return {
    kty: "EC",
    crv: "P-256",
    x: key.x as string,
    y: key.y as string,
    alg: "ES256",
    use: "sig",
    kid,
  };
}

function remember(kid: string, jwk: JWK) {
  keyCache.delete(kid);
  while (keyCache.size >= KEY_POLICY.maxEntries)
    keyCache.delete(keyCache.keys().next().value!);
  keyCache.set(kid, { jwk, fetchedAt: monotonicMs() });
}

async function getVerificationKey(kid: string) {
  const cached = keyCache.get(kid);
  if (cached && monotonicMs() - cached.fetchedAt < KEY_POLICY.freshMs) {
    keyCache.delete(kid);
    keyCache.set(kid, cached); // recency
    return cached.jwk;
  }
  // Missing or stale: never reuse the stale entry, whatever happens next.
  keyCache.delete(kid);

  let plaidClient: ReturnType<typeof createPlaidClient>;
  try {
    plaidClient = createPlaidClient();
  } catch (cause) {
    throw new WebhookVerificationConfigurationError(cause);
  }

  let response: unknown;
  try {
    // Each request uses its own bounded signal; concurrent misses are not coalesced.
    response = await verificationRequest((options) =>
      plaidClient.webhookVerificationKeyGet({ key_id: kid }, options),
    );
  } catch (cause) {
    if (confirmedUnknownKey(cause)) throw new WebhookKeyRejected("unknown");
    throw new WebhookVerificationUnavailable(cause);
  }

  const jwk = trustedKey(kid, response);
  try {
    await importJWK(jwk, "ES256");
  } catch (cause) {
    throw new WebhookVerificationUnavailable(cause);
  }
  remember(kid, jwk);

  return jwk;
}

/**
 * true: verified. false: confirmed invalid signature/key (401).
 * Throws WebhookVerificationUnavailable (503) for transient or untrustworthy
 * provider key responses and WebhookVerificationConfigurationError (500) for
 * local configuration failures.
 */
export async function verifyPlaidWebhook(input: {
  rawBody: string | Uint8Array;
  plaidVerificationHeader: string | null;
}) {
  const { rawBody, plaidVerificationHeader } = input;

  if (!plaidVerificationHeader) {
    return false;
  }

  try {
    const protectedHeader = decodeProtectedHeader(plaidVerificationHeader);

    if (protectedHeader.alg !== "ES256") {
      return false;
    }

    if (typeof protectedHeader.kid !== "string" || protectedHeader.kid === "") {
      return false;
    }

    const jwk = await getVerificationKey(protectedHeader.kid);
    const key = await importJWK(jwk, "ES256");

    const { payload } = await jwtVerify(plaidVerificationHeader, key, {
      algorithms: ["ES256"],
      maxTokenAge: "5 min",
    });

    if (typeof payload.request_body_sha256 !== "string") {
      return false;
    }

    // Hash the exact received bytes; the body is never normalized first.
    const actualBodyHash = sha256Hex(rawBody);

    return constantTimeEqual(actualBodyHash, payload.request_body_sha256);
  } catch (error) {
    if (
      error instanceof WebhookVerificationUnavailable ||
      error instanceof WebhookVerificationConfigurationError
    )
      throw error;
    logPlaidError("verify_webhook", error);
    return false;
  }
}
