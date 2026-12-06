import "server-only";
import { preparation } from "@/features/plaid/server/deadline";
import { NextResponse } from "next/server";

/**
 * Incoming body ceilings (bytes), counted on the received stream, never only
 * from Content-Length.
 * - id: add-account, refresh-accounts, sync-transactions and update-link-token
 *   send one UUID field (about 60-100 bytes). 4 KiB leaves room for clients
 *   adding fields without accepting arbitrary uploads.
 * - exchange: { public_token, metadata } where metadata is Plaid Link's
 *   onSuccess metadata, which grows with the number of selected accounts
 *   (about 200 bytes per account). No documented maximum: 64 KiB.
 * - webhook: Plaid-defined JSON (SYNC_UPDATES_AVAILABLE and ITEM events are
 *   well under 2 KiB). No documented maximum: 64 KiB, enforced BEFORE
 *   signature/hash verification and JSON parsing.
 */
export const BODY_LIMITS = { id: 4 * 1024, exchange: 64 * 1024, webhook: 64 * 1024 } as const;

export class RequestBodyError extends Error {
  constructor(public readonly status: 400 | 413, public readonly code: "REQUEST_BODY_TOO_LARGE" | "INVALID_JSON_BODY" | "REQUEST_BODY_ABORTED") {
    super(code);
    this.name = "RequestBodyError";
  }
}

/**
 * Reads the raw body inside the caller's preparation phase: it inherits the
 * route deadline, the cumulative preparation meter and its abort signal.
 * Application-level stream cancellation only: reader.cancel() is requested
 * and NOT awaited; whether the platform closes the physical socket is outside
 * BankOS' control (Next.js may buffer or tee the incoming body itself).
 */
export function readRequestBytes(request: Request, limit: number): Promise<Uint8Array> {
  return preparation((signal) => consume(request, limit, signal));
}

async function consume(request: Request, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) {
    throw new RequestBodyError(413, "REQUEST_BODY_TOO_LARGE");
  }
  const body = request.body;
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const stop = (reason: unknown) => { reader.cancel(reason).catch(() => {}); };
  const signals = [signal, request.signal].filter((value): value is AbortSignal => value instanceof AbortSignal);
  const onAbort = () => stop(new RequestBodyError(400, "REQUEST_BODY_ABORTED"));
  for (const source of signals) source.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      if (signal.aborted) throw signal.reason;
      if (request.signal?.aborted) throw new RequestBodyError(400, "REQUEST_BODY_ABORTED");
      const { done, value } = await reader.read();
      // A cancelled reader resolves pending reads as done: never treat that as
      // a complete body, and never let a late continuation start new work.
      if (signal.aborted) throw signal.reason;
      if (request.signal?.aborted) throw new RequestBodyError(400, "REQUEST_BODY_ABORTED");
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        const error = new RequestBodyError(413, "REQUEST_BODY_TOO_LARGE");
        stop(error);
        throw error;
      }
      chunks.push(value);
    }
  } catch (error) {
    stop(error);
    throw error;
  } finally {
    for (const source of signals) source.removeEventListener("abort", onAbort);
    try { reader.releaseLock(); } catch { /* a pending read may still hold the lock */ }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/** Same decoding as Body.json() (UTF-8, BOM stripped), but bounded. */
export async function readJsonObject(request: Request, limit: number): Promise<Record<string, unknown>> {
  return parseJsonObject(await readRequestBytes(request, limit));
}
export function parseJsonObject(bytes: Uint8Array): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new RequestBodyError(400, "INVALID_JSON_BODY"); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RequestBodyError(400, "INVALID_JSON_BODY");
  return value as Record<string, unknown>;
}

export function requestBodyFailure(error: unknown): Response | undefined {
  if (!(error instanceof RequestBodyError)) return undefined;
  return NextResponse.json(
    { error: error.status === 413 ? "Request body too large" : "Invalid request body" },
    { status: error.status },
  );
}
