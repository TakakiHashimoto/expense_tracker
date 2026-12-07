import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { AuthSessionMissingError } from "@supabase/supabase-js";
import { sensitiveError, sentinels } from "./fixtures";
import { SyncFailureError } from "@/features/plaid/server/syncFailureError";
import { SyncCommitUnconfirmedError } from "@/features/plaid/server/db";
import { AccountCommitUnconfirmedError } from "@/features/plaid/server/rpcCommitOutcome";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  createServerRoleClient: vi.fn(),
  grabUser: vi.fn(),
  linkTokenCreate: vi.fn(),
  itemPublicTokenExchange: vi.fn(),
  accountsGet: vi.fn(),
  syncPlaidItem: vi.fn(),
  persistPlaidAccounts: vi.fn(),
  recordSyncFailure: vi.fn(),
  recordItemError: vi.fn(),
  verifyPlaidWebhook: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.createClient }));
vi.mock("@/lib/supabase/server-role", () => ({
  createServerRoleClient: mocks.createServerRoleClient,
}));
vi.mock("@/lib/getUser", () => ({ grabUser: mocks.grabUser }));
vi.mock("plaid", () => ({
  Configuration: class {},
  PlaidApi: class {
    linkTokenCreate = mocks.linkTokenCreate;
    itemPublicTokenExchange = mocks.itemPublicTokenExchange;
    accountsGet = mocks.accountsGet;
  },
  CountryCode: { Ca: "CA" },
  Products: { Transactions: "transactions" },
  PlaidEnvironments: { sandbox: "https://plaid.invalid" },
}));
vi.mock("@/features/plaid/server/syncPlaidItem", () => ({
  syncPlaidItem: mocks.syncPlaidItem,
}));
vi.mock("@/features/plaid/server/persitstPlaidAccounts", () => ({
  persistPlaidAccounts: mocks.persistPlaidAccounts,
}));
vi.mock("@/features/plaid/server/recordSyncFailure", () => ({
  recordSyncFailure: mocks.recordSyncFailure,
}));
vi.mock("@/features/plaid/server/recordItemError", () => ({
  recordItemError: mocks.recordItemError,
}));
vi.mock("@/app/api/plaid/webhook/verifyWebhooks", () => ({
  verifyPlaidWebhook: mocks.verifyPlaidWebhook,
}));

import { POST as link } from "@/app/api/plaid/link-token/route";
import { POST as exchange } from "@/app/api/plaid/exchange/route";
import { POST as add } from "@/app/api/plaid/add-account/route";
import { POST as refresh } from "@/app/api/plaid/refresh-accounts/route";
import { POST as sync } from "@/app/api/plaid/sync-transactions/route";
import { POST as syncAll } from "@/app/api/plaid/sync-all/route";
import { POST as repair } from "@/app/api/plaid/update-link-token/route";
import { POST as webhook } from "@/app/api/plaid/webhook/route";

// F2.4.6: every user-facing route authenticates through requireApiUser, which
// requires a UUID user id. The shared fixture user is a valid synthetic UUID.
const item = {
  id: "00000000-0000-4000-8000-0000000000a1",
  user_id: "00000000-0000-4000-8000-0000000000b1",
  plaid_item_id: "provider-item",
  transactions_cursor: null,
  status: "active",
};

function database(owned = true, items = [item]) {
  return {
    rpc: vi
      .fn()
      .mockReturnValue({
        retry: vi
          .fn()
          .mockResolvedValue({
            data: {
              status: "created",
              item_id: "00000000-0000-4000-8000-000000000001",
            },
            error: null,
            status: 200,
          }),
      }),

    auth: {
      getUser: vi
        .fn()
        .mockResolvedValue({
          data: { user: { id: item.user_id } },
          error: null,
        }),
    },
    from: vi.fn((table: string) => {
      const data =
        table === "plaid_item_secrets"
          ? { access_token: sentinels[0] }
          : owned
            ? item
            : null;
      const chain = {
        retry: vi.fn(() => chain),
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        neq: vi.fn(() => chain),
        insert: vi.fn(() => chain),
        update: vi.fn(() => chain),
        delete: vi.fn(() => chain),
        single: vi.fn().mockResolvedValue({ data, error: null, status: 200 }),
        maybeSingle: vi.fn().mockResolvedValue({ data, error: null, status: 200 }),
        // PostgREST array representation (GET or mutation with select()).
        response: { data: owned ? items : [], error: null, status: 200 } as unknown,
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve(chain.response).then(resolve),
      };
      return chain;
    }),
  };
}
function request(body: object = {}) {
  return new NextRequest("https://bankos.example/api/plaid/fixture", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}
const itemRequest = () =>
  request({ plaid_item_uuid: item.id, plaidItemUuid: item.id });
// F2.4.3/F2.4.4: sync-transactions and refresh-accounts authenticate through
// requireApiUser. Since F2.4.6 the shared fixture user is already this UUID;
// the helpers are kept so each call site states its authenticated user.
const syncUserId = item.user_id;
function withSyncUser(db = database()) {
  db.auth.getUser.mockResolvedValue({ data: { user: { id: syncUserId } }, error: null });
  return db;
}
const syncTx = () => {
  mocks.createClient.mockResolvedValueOnce(withSyncUser());
  return sync(itemRequest());
};
const refreshTx = () => {
  mocks.createClient.mockResolvedValueOnce(withSyncUser());
  return refresh(itemRequest());
};
// F2.4.5: sync-all also uses requireApiUser. Keep the client (and Items) the
// test configured, and authenticate it with the valid synthetic UUID.
const syncAllTx = () => {
  const configured = mocks.createClient.getMockImplementation()!;
  mocks.createClient.mockImplementationOnce(async () => withSyncUser(await configured()));
  return syncAll();
};
const webhookRequest = () =>
  request({
    item_id: item.plaid_item_id,
    webhook_type: "TRANSACTIONS",
    webhook_code: "SYNC_UPDATES_AVAILABLE",
  });
const cases = [
  {
    name: "link-token",
    run: () => {
      const db = database();
      db.auth.getUser.mockResolvedValue({ data: { user: { id: "00000000-0000-4000-8000-000000000001" } }, error: null });
      mocks.createClient.mockResolvedValueOnce(db);
      return link();
    },
    failure: mocks.linkTokenCreate,
  },
  {
    name: "exchange",
    run: () => exchange(request({ public_token: "fixture-public-token" })),
    failure: mocks.itemPublicTokenExchange,
  },
  {
    name: "add-account",
    run: () => add(itemRequest()),
    failure: mocks.linkTokenCreate,
  },
  {
    name: "refresh-accounts",
    run: () => refreshTx(),
    failure: mocks.syncPlaidItem,
  },

  {
    name: "sync-transactions",
    run: () => syncTx(),
    failure: mocks.syncPlaidItem,
  },
  { name: "sync-all", run: () => syncAllTx(), failure: mocks.syncPlaidItem },
  {
    name: "update-link-token",
    run: () => repair(itemRequest()),
    failure: mocks.linkTokenCreate,
  },
  {
    name: "webhook",
    run: () => webhook(webhookRequest()),
    failure: mocks.syncPlaidItem,
  },
];

beforeEach(() => {
  vi.clearAllMocks();

  mocks.createClient.mockResolvedValue(database());
  mocks.createServerRoleClient.mockReturnValue(database());
  mocks.grabUser.mockResolvedValue({ id: item.user_id });
  mocks.linkTokenCreate.mockResolvedValue({
    data: { link_token: "fixture-link-token" },
  });
  mocks.itemPublicTokenExchange.mockResolvedValue({
    data: { access_token: sentinels[0], item_id: "provider-item" },
  });
  mocks.accountsGet.mockResolvedValue({
    data: {
      accounts: [
        {
          account_id: "fixture-account",
          name: "Checking",
          official_name: null,
          mask: "1234",
          type: "depository",
          subtype: "checking",
          balances: {
            current: 1500,
            available: 1200,
            limit: null,
            iso_currency_code: "CAD",
            unofficial_currency_code: null,
          },
        },
      ],
    },
  });
  mocks.syncPlaidItem.mockResolvedValue({
    status: "synced",
    addedCount: 2,
    modifiedCount: 1,
    removedCount: 0,
  });
  mocks.persistPlaidAccounts.mockResolvedValue(undefined);
  mocks.recordSyncFailure.mockResolvedValue(item);
  mocks.recordItemError.mockResolvedValue(true);
  mocks.verifyPlaidWebhook.mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.mocked(console.error).mockRestore();
});

describe.each(cases)("$name route", ({ name, run, failure }) => {
  it("preserves a successful response with fixtures", async () => {
    const response = await run();
    expect(response.status).toBe(200);
    const output = await response.text();
    expect(output.length).toBeGreaterThan(2);
    for (const secret of sentinels) expect(output).not.toContain(secret);
  });
  it("contains sensitive provider failures in logs and responses", async () => {
    failure.mockRejectedValue(sensitiveError());
    const response = await run();
    expect(response.status).toBe(name === "exchange" ? 503 : 500);
    expect(console.error).toHaveBeenCalled();
    const output =
      JSON.stringify(vi.mocked(console.error).mock.calls) +
      (await response.text());
    for (const secret of sentinels) expect(output).not.toContain(secret);
    for (const call of vi.mocked(console.error).mock.calls) {
      expect(call).toHaveLength(1);
      expect(call[0]).toMatchObject({ event: "plaid_operation_failed" });
    }
  });
});

it.each([add, refresh, sync, repair])(
  "checks ownership before privileged secret access",
  async (route) => {
    mocks.createClient.mockResolvedValue(withSyncUser(database(false)));
    const response = await route(itemRequest());
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(mocks.createServerRoleClient).not.toHaveBeenCalled();
  },
);

it("rejects unauthenticated sync-all before privileged access", async () => {
  const db = database();
  // F2.4.5: a missing session is AuthSessionMissingError -> 401 (was 404 for SDK
  // errors). {user:null, error:null} is a malformed answer -> 500 (F2.4.1).
  db.auth.getUser.mockResolvedValue({ data: { user: null }, error: new AuthSessionMissingError() });
  mocks.createClient.mockResolvedValue(db);
  expect((await syncAll()).status).toBe(401);
  expect(mocks.createServerRoleClient).not.toHaveBeenCalled();
});

it("preserves login-required recovery without exposing the original error", async () => {
  mocks.syncPlaidItem.mockRejectedValue(
    new SyncFailureError(sensitiveError("ITEM_LOGIN_REQUIRED"), "recorded"),
  );

  const response = await syncTx();

  expect(response.status).toBe(409);

  expect(await response.json()).toMatchObject({
    error: "ITEM_LOGIN_REQUIRED",
    plaidItemId: item.id,
  });

  expect(mocks.recordSyncFailure).not.toHaveBeenCalled();
});

it("preserves the busy-sync contract", async () => {
  mocks.syncPlaidItem.mockResolvedValue({ status: "busy" });
  expect((await syncTx()).status).toBe(409);
  const response = await webhook(webhookRequest());
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("30");
});

it("rejects unverified webhooks before database access", async () => {
  mocks.verifyPlaidWebhook.mockResolvedValue(false);
  expect((await webhook(webhookRequest())).status).toBe(401);
  expect(mocks.createServerRoleClient).not.toHaveBeenCalled();
});

it("contains unexpected failures outside the webhook sync catch", async () => {
  mocks.createServerRoleClient.mockImplementation(() => {
    throw sensitiveError();
  });
  const response = await webhook(webhookRequest());
  expect(response.status).toBe(500);
  for (const secret of sentinels)
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
      secret,
    );
});

it.each([
  { name: "sync-transactions", run: () => syncTx() },
  { name: "sync-all", run: () => syncAllTx() },
  { name: "refresh-accounts", run: () => refreshTx() },
  { name: "verified webhook", run: () => webhook(webhookRequest()) },
])("$name uses Service Role Client for synchronization", async ({ run }) => {
  // Create a distinct Service Role mock.
  const adminClient = database();

  mocks.createServerRoleClient.mockReturnValue(adminClient);

  const response = await run();

  expect(response.status).toBe(200);

  // Synchronization must receive the privileged client.
  expect(mocks.syncPlaidItem).toHaveBeenCalledWith(
    expect.objectContaining({ supabase: adminClient }),
  );
});

it("exchange initializes all records through one privileged RPC", async () => {
  const adminClient = database();

  mocks.createServerRoleClient.mockReturnValue(adminClient);

  const response = await exchange(
    request({ public_token: "fixture-public-token" }),
  );

  expect(response.status).toBe(200);

  expect(await response.json()).toEqual({
    plaid_item_uuid: "00000000-0000-4000-8000-000000000001",
  });

  expect(adminClient.rpc).toHaveBeenCalledExactlyOnceWith(
    "initialize_plaid_item",
    {
      p_user_id: item.user_id,
      p_plaid_item_id: "provider-item",
      p_access_token: sentinels[0],
      p_institution_id: null,
      p_institution_name: null,
      p_snapshot_time: expect.any(String),
      p_accounts: [
        {
          plaid_account_id: "fixture-account",
          name: "Checking",
          official_name: null,
          mask: "1234",
          type: "depository",
          subtype: "checking",
          currency: "CAD",
          current_balance: 1500,
          available_balance: 1200,
        },
      ],
    },
  );

  const builder = adminClient.rpc.mock.results[0].value;

  expect(builder.retry).toHaveBeenCalledExactlyOnceWith(false);

  expect(adminClient.from).not.toHaveBeenCalled();
  expect(mocks.persistPlaidAccounts).not.toHaveBeenCalled();

  expect(mocks.accountsGet.mock.invocationCallOrder[0]).toBeLessThan(
    adminClient.rpc.mock.invocationCallOrder[0],
  );
});

it("exchange preserves the duplicate connection response", async () => {
  const adminClient = database();

  adminClient.rpc.mockReturnValue({
    retry: vi
      .fn()
      .mockResolvedValue({
        data: { status: "already_connected" },
        error: null,
        status: 200,
      }),
  });

  mocks.createServerRoleClient.mockReturnValue(adminClient);

  const response = await exchange(
    request({ public_token: "fixture-public-token" }),
  );

  expect(response.status).toBe(409);

  expect(await response.json()).toMatchObject({
    error: "This bank connection is already connected.",
    code: "ALREADY_CONNECTED",
  });

  expect(adminClient.from).not.toHaveBeenCalled();
});

it("exchange does not delete records after confirmed rollback", async () => {
  const adminClient = database();

  adminClient.rpc.mockReturnValue({
    retry: vi
      .fn()
      .mockResolvedValue({
        data: null,
        error: {
          code: "P0001",
          message: "Initialization failed",
          details: null,
          hint: null,
        },
        status: 400,
      }),
  });

  mocks.createServerRoleClient.mockReturnValue(adminClient);

  const response = await exchange(
    request({ public_token: "fixture-public-token" }),
  );

  expect(response.status).toBe(500);
  expect(adminClient.rpc).toHaveBeenCalledOnce();
  expect(adminClient.from).not.toHaveBeenCalled();
});

it("exchange preserves an unconfirmed initialization after transport failure", async () => {
  const adminClient = database();

  adminClient.rpc.mockReturnValue({
    retry: vi.fn().mockRejectedValue(sensitiveError()),
  });

  mocks.createServerRoleClient.mockReturnValue(adminClient);

  const response = await exchange(
    request({ public_token: "fixture-public-token" }),
  );

  expect(response.status).toBe(503);

  const body = await response.json();

  expect(body.code).toBe("CONNECTION_OUTCOME_UNCONFIRMED");

  expect(adminClient.rpc).toHaveBeenCalledOnce();
  expect(adminClient.from).not.toHaveBeenCalled();

  for (const secret of sentinels) {
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
      secret,
    );
  }
});

it.each([
  { data: null, error: null, status: 200 },
  { data: { status: "created" }, error: null, status: 200 },
  {
    data: { status: "created", item_id: "invalid-uuid" },
    error: null,
    status: 200,
  },
  {
    data: null,
    error: {
      code: "PGRST000",
      message: "Connection unavailable",
      details: null,
      hint: null,
    },
    status: 503,
  },
])("exchange rejects unconfirmed RPC responses %#", async (rpcResponse) => {
  const adminClient = database();

  adminClient.rpc.mockReturnValue({
    retry: vi.fn().mockResolvedValue(rpcResponse),
  });

  mocks.createServerRoleClient.mockReturnValue(adminClient);

  const response = await exchange(
    request({ public_token: "fixture-public-token" }),
  );

  expect(response.status).toBe(503);

  expect(await response.json()).toMatchObject({
    code: "CONNECTION_OUTCOME_UNCONFIRMED",
  });

  expect(adminClient.rpc).toHaveBeenCalledOnce();
  expect(adminClient.from).not.toHaveBeenCalled();
});

it("exchange does not initialize records when account fetch fails", async () => {
  mocks.accountsGet.mockRejectedValue(sensitiveError());

  const response = await exchange(
    request({ public_token: "fixture-public-token" }),
  );

  expect(response.status).toBe(503);
  expect(mocks.createServerRoleClient).not.toHaveBeenCalled();
});

it.each([
  { name: "sync-transactions", run: () => syncTx() },
  { name: "sync-all", run: () => syncAllTx() },
  { name: "refresh-accounts", run: () => refreshTx() },
])("$name leaves failure recording to the worker", async ({ run }) => {
  // User Clientとは異なるオブジェクト
  const adminClient = database();

  mocks.createServerRoleClient.mockReturnValue(adminClient);

  // Plaid同期処理の失敗を再現
  mocks.syncPlaidItem.mockRejectedValue(new Error("Simulated sync failure"));

  const response = await run();

  expect(response.status).toBe(500);

  expect(mocks.recordSyncFailure).not.toHaveBeenCalled();
  expect(mocks.recordItemError).not.toHaveBeenCalled();
});

const syncRoutes = [
  { name: "sync", run: () => syncTx() },
  { name: "refresh", run: () => refreshTx() },
  { name: "all", run: () => syncAllTx() },
];

describe.each(syncRoutes)("$name fenced failure responses", ({ name, run }) => {
  it.each([
    {
      code: "ITEM_LOGIN_REQUIRED",
      recording: "recorded",
      status: 409,
      error: "ITEM_LOGIN_REQUIRED",
    },
    {
      code: "INSTITUTION_DOWN",
      recording: "recorded",
      status: 500,
      error: "Failed to sync transactions",
    },
    {
      code: "ITEM_LOGIN_REQUIRED",
      recording: "skipped",
      status: 409,
      error: "SYNC_SUPERSEDED",
    },
    {
      code: "INSTITUTION_DOWN",
      recording: "skipped",
      status: 409,
      error: "SYNC_SUPERSEDED",
    },
    {
      code: "ITEM_LOGIN_REQUIRED",
      recording: "failed",
      status: 500,
      error: "Failed to sync transactions",
    },
    {
      code: "INSTITUTION_DOWN",
      recording: "failed",
      status: 500,
      error: "Failed to sync transactions",
    },
  ] as const)(
    "$code / $recording",
    async ({ code, recording, status, error }) => {
      mocks.syncPlaidItem.mockRejectedValue(
        new SyncFailureError(
          sensitiveError(code),
          recording,
          name === "refresh" ? "succeeded" : "not_requested",
        ),
      );

      const response = await run();

      expect(response.status).toBe(status);

      const body = await response.json();

      expect(body.error).toBe(error);

      if (name === "refresh") {
        expect(body).toMatchObject({
          accountRefreshSucceeded: true,
          accountRefreshStatus: "succeeded",
        });
      }

      if (error !== "ITEM_LOGIN_REQUIRED") {
        expect(body.plaidItemId).toBeUndefined();
      }

      expect(mocks.recordSyncFailure).not.toHaveBeenCalled();
      expect(mocks.recordItemError).not.toHaveBeenCalled();

      expect(console.error).toHaveBeenCalledWith(
        expect.objectContaining({ code }),
      );

      for (const secret of sentinels) {
        expect(
          JSON.stringify(body) +
            JSON.stringify(vi.mocked(console.error).mock.calls),
        ).not.toContain(secret);
      }
    },
  );

  it("does not prompt repair for unwrapped pre-acquisition errors", async () => {
    mocks.syncPlaidItem.mockRejectedValue(
      sensitiveError("ITEM_LOGIN_REQUIRED"),
    );

    expect((await run()).status).toBe(500);
    expect(mocks.recordSyncFailure).not.toHaveBeenCalled();
  });
});
it.each(["skipped", "recorded", "failed"] as const)(
  "sync-all continues other Items after %s",
  async (recording) => {
    mocks.createClient.mockResolvedValue(
      database(true, [
        item,
        { ...item, id: "second" },
        { ...item, id: "third" },
      ]),
    );
    mocks.syncPlaidItem
      .mockRejectedValueOnce(
        new SyncFailureError(sensitiveError("ITEM_LOGIN_REQUIRED"), recording),
      )
      .mockResolvedValueOnce({ status: "busy" });
    const response = await syncAllTx();
    expect(response.status).toBe(recording === "failed" ? 500 : 409);
    expect(await response.json()).toMatchObject({
      success: false,
      syncedItemCount: 1,
      busyItemCount: 1,
      addedCount: 2,
      failedItems: [
        {
          plaidItemId: item.id,
          error:
            recording === "skipped"
              ? "SYNC_SUPERSEDED"
              : recording === "failed"
                ? "SYNC_FAILED"
                : "ITEM_LOGIN_REQUIRED",
        },
      ],
    });
    expect(mocks.syncPlaidItem).toHaveBeenCalledTimes(3);
  },
);
it("aggregates multiple failures and prioritizes unconfirmed failures over repair prompts", async () => {
  mocks.createClient.mockResolvedValue(
    database(true, [item, { ...item, id: "second" }]),
  );
  mocks.syncPlaidItem
    .mockRejectedValueOnce(
      new SyncFailureError(sensitiveError("ITEM_LOGIN_REQUIRED"), "recorded"),
    )
    .mockRejectedValueOnce(new SyncFailureError(sensitiveError(), "failed"));
  const response = await syncAllTx();
  expect(response.status).toBe(500);
  const body = await response.json();
  expect(body.failedItems).toHaveLength(2);
  expect(body.plaidItemId).toBeUndefined();
});
it("reports refresh busy without claiming account success", async () => {
  mocks.syncPlaidItem.mockResolvedValue({ status: "busy" });

  const response = await refreshTx();

  expect(response.status).toBe(409);

  expect(await response.json()).toMatchObject({
    success: false,
    error: "SYNC_BUSY",
    accountRefreshSucceeded: false,
    accountRefreshStatus: "not_completed",
    transactionSyncStatus: "busy",
  });

  expect(mocks.accountsGet).not.toHaveBeenCalled();
  expect(mocks.persistPlaidAccounts).not.toHaveBeenCalled();
});

it("retains the aggregate busy contract", async () => {
  mocks.syncPlaidItem.mockResolvedValue({ status: "busy" });

  const response = await syncAllTx();

  expect(await response.json()).toMatchObject({
    success: true,
    busyItemCount: 1,
    syncedItemCount: 0,
  });
});
it.each([
  { code: "ITEM_LOGIN_REQUIRED", recording: "recorded", status: 200 },
  { code: "INSTITUTION_DOWN", recording: "recorded", status: 500 },
  { code: "ITEM_LOGIN_REQUIRED", recording: "skipped", status: 429 },
  { code: "INSTITUTION_DOWN", recording: "skipped", status: 429 },
  { code: "ITEM_LOGIN_REQUIRED", recording: "failed", status: 500 },
  { code: "INSTITUTION_DOWN", recording: "failed", status: 500 },
] as const)(
  "webhook $code / $recording",
  async ({ code, recording, status }) => {
    mocks.syncPlaidItem.mockRejectedValue(
      new SyncFailureError(sensitiveError(code), recording),
    );
    const response = await webhook(webhookRequest());
    expect(response.status).toBe(status);
    const body = await response.json();
    if (recording === "skipped") {
      expect(body).toEqual({
        ok: false,
        retry: true,
        reason: "SYNC_SUPERSEDED",
      });
      expect(response.headers.get("retry-after")).toBe("30");
    }
    expect(mocks.recordItemError).not.toHaveBeenCalled();
    expect(mocks.recordSyncFailure).not.toHaveBeenCalled();
    for (const secret of sentinels)
      expect(JSON.stringify(body)).not.toContain(secret);
  },
);
it("does not acknowledge an unrecorded unwrapped webhook login failure", async () => {
  mocks.syncPlaidItem.mockRejectedValue(sensitiveError("ITEM_LOGIN_REQUIRED"));
  expect((await webhook(webhookRequest())).status).toBe(500);
  expect(mocks.recordItemError).not.toHaveBeenCalled();
});
const itemErrorRequest = () =>
  request({
    item_id: item.plaid_item_id,
    webhook_type: "ITEM",
    webhook_code: "ERROR",
    error: { error_code: "ITEM_LOGIN_REQUIRED" },
  });
it.each([true, false])(
  "uses only the verified ITEM ERROR path for Item writes (%s)",
  async (recorded) => {
    mocks.recordItemError.mockResolvedValue(recorded);
    const response = await webhook(itemErrorRequest());
    expect(response.status).toBe(200);
    if (!recorded)
      expect(await response.json()).toEqual({ ok: true, ignored: true });
    expect(mocks.recordItemError).toHaveBeenCalledExactlyOnceWith({
      supabase: mocks.createServerRoleClient.mock.results[0].value,
      userId: item.user_id,
      plaidItemUuid: item.id,
    });
    expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
  },
);
it("returns a retryable error when an Item event write is unconfirmed", async () => {
  mocks.recordItemError.mockRejectedValue(sensitiveError());
  expect((await webhook(itemErrorRequest())).status).toBe(500);
});
it("verifies the raw body before handling an Item error", async () => {
  mocks.verifyPlaidWebhook.mockResolvedValue(false);
  const req = itemErrorRequest();
  // The exact received bytes are verified (no decoding/normalization first).
  const rawBody = new Uint8Array(await req.clone().arrayBuffer());
  expect((await webhook(req)).status).toBe(401);
  expect(mocks.verifyPlaidWebhook).toHaveBeenCalledWith({
    rawBody,
    plaidVerificationHeader: null,
  });
  expect(mocks.recordItemError).not.toHaveBeenCalled();
});
it.each([sync, refresh])(
  "does not use privileged access when user lookup fails",
  async (route) => {
    mocks.grabUser.mockRejectedValue(new Error("Unauthenticated"));
    const db = database();
    db.auth.getUser.mockResolvedValue({ data: { user: null }, error: new Error("Unauthenticated") });
    mocks.createClient.mockResolvedValue(db);
    expect((await route(itemRequest())).status).toBeGreaterThanOrEqual(400);
    expect(mocks.createServerRoleClient).not.toHaveBeenCalled();
  },
);

it("delegates account refresh to the shared worker", async () => {
  const response = await refreshTx();

  expect(response.status).toBe(200);

  expect(mocks.syncPlaidItem).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      refreshAccount: true,
      refreshAccountsFirst: true,
    }),
  );

  expect(mocks.accountsGet).not.toHaveBeenCalled();
  expect(mocks.persistPlaidAccounts).not.toHaveBeenCalled();

  expect(await response.json()).toMatchObject({
    success: true,
    accountRefreshSucceeded: true,
    accountRefreshStatus: "succeeded",
    transactionSyncStatus: "synced",
  });
});

it.each([
  {
    recording: "skipped",
    accountStatus: "not_completed",
    httpStatus: 409,
    error: "SYNC_SUPERSEDED",
  },
  {
    recording: "failed",
    accountStatus: "unconfirmed",
    httpStatus: 500,
    error: "Account refresh outcome is unconfirmed",
  },
  {
    recording: "recorded",
    accountStatus: "succeeded",
    httpStatus: 500,
    error: "Failed to sync transactions",
  },
  {
    recording: "recorded",
    accountStatus: "not_completed",
    httpStatus: 500,
    error: "Failed to refresh accounts",
  },
] as const)(
  "reports refresh outcome $accountStatus / $recording",
  async ({ recording, accountStatus, httpStatus, error }) => {
    mocks.syncPlaidItem.mockRejectedValue(
      new SyncFailureError(
        new Error("Simulated refresh failure"),
        recording,
        accountStatus,
      ),
    );

    const response = await refreshTx();

    expect(response.status).toBe(httpStatus);

    expect(await response.json()).toMatchObject({
      error,
      accountRefreshSucceeded: accountStatus === "succeeded",
      accountRefreshStatus: accountStatus,
    });

    expect(mocks.recordSyncFailure).not.toHaveBeenCalled();
    expect(mocks.recordItemError).not.toHaveBeenCalled();
  },
);

it("preserves transaction commit uncertainty after accounts succeeded", async () => {
  mocks.syncPlaidItem.mockRejectedValue(
    new SyncFailureError(
      new SyncCommitUnconfirmedError(new TypeError("Response lost")),
      "failed",
      "succeeded",
    ),
  );
  const response = await refreshTx();
  // F2.4.4: unknown commit outcomes are 503 SYNC_OUTCOME_UNCONFIRMED (was 500).
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    error: "TRANSACTION_SYNC_OUTCOME_UNCONFIRMED",
    accountRefreshSucceeded: true,
    accountRefreshStatus: "succeeded",
    transactionSyncStatus: "unconfirmed",
    code: "SYNC_OUTCOME_UNCONFIRMED",
    message: "The sync outcome could not be confirmed. Some changes may already have been saved.",
    action: "retry",
    outcome: "partial",
    transactionOutcome: "unknown",
  });
  expect(mocks.recordSyncFailure).not.toHaveBeenCalled();
  expect(mocks.recordItemError).not.toHaveBeenCalled();
});

it("keeps account commit uncertainty distinct from transaction uncertainty", async () => {
  mocks.syncPlaidItem.mockRejectedValue(
    new SyncFailureError(
      new AccountCommitUnconfirmedError(new TypeError("Response lost")),
      "failed",
      "unconfirmed",
    ),
  );
  const response = await refreshTx();
  // F2.4.4: unknown commit outcomes are 503 SYNC_OUTCOME_UNCONFIRMED (was 500).
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    error: "Account refresh outcome is unconfirmed",
    accountRefreshSucceeded: false,
    accountRefreshStatus: "unconfirmed",
    code: "SYNC_OUTCOME_UNCONFIRMED",
    message: "The sync outcome could not be confirmed. Some changes may already have been saved.",
    action: "retry",
    outcome: "unknown",
    transactionOutcome: "not_applied",
  });
  expect(mocks.recordSyncFailure).not.toHaveBeenCalled();
});

it.each([
  {
    // PostgREST answers PGRST000 (no database connection) with HTTP 503:
    // an unconfirmed lookup is retryable and never acknowledged.
    name: "database lookup failure",
    data: null,
    error: { code: "PGRST000", message: "synthetic", details: null, hint: null },
    status: 503,
    expectedStatus: 503,
  },
  { name: "unknown Item", data: [], error: null, status: 200, expectedStatus: 200 },
  {
    name: "revoked Item",
    data: [{ ...item, status: "revoked" }],
    error: null,
    status: 200,
    expectedStatus: 200,
  },
])(
  "webhook handles $name without starting synchronization",
  async ({ data, error, status, expectedStatus }) => {
    const db = database();
    const originalFrom = db.from.getMockImplementation()!;

    db.from.mockImplementationOnce((table: string) => {
      const chain = originalFrom(table);

      chain.response = { data, error, status };

      return chain;
    });

    mocks.createServerRoleClient.mockReturnValue(db);

    const response = await webhook(webhookRequest());

    expect(response.status).toBe(expectedStatus);

    if (expectedStatus === 200) {
      expect(await response.json()).toEqual({ ok: true, ignored: true });
    }

    expect(db.from.mock.calls).toEqual([["plaid_items"]]);

    expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
    expect(mocks.recordItemError).not.toHaveBeenCalled();
    expect(mocks.recordSyncFailure).not.toHaveBeenCalled();
  },
);

it("acknowledges a successful webhook only after synchronization", async () => {
  const response = await webhook(webhookRequest());

  expect(response.status).toBe(200);

  expect(await response.json()).toEqual({
    ok: true,
    added: 2,
    modified: 1,
    removed: 0,
  });

  expect(mocks.syncPlaidItem).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      userId: item.user_id,
      plaidItemUuid: item.id,
      refreshAccount: true,
    }),
  );
});

it.each([true, false])(
  "revocation atomically invalidates the lease; affected row: %s",
  async (affected) => {
    const db = database();
    const originalFrom = db.from.getMockImplementation()!;

    // First database call: Item lookup.
    db.from.mockImplementationOnce((table: string) => originalFrom(table));

    // Second database call: conditional UPDATE.
    db.from.mockImplementationOnce((table: string) => {
      const chain = originalFrom(table);

      chain.response = {
        data: affected ? [{ id: item.id }] : [],
        error: null,
        status: 200,
      };

      return chain;
    });

    mocks.createServerRoleClient.mockReturnValue(db);

    const response = await webhook(
      request({
        item_id: item.plaid_item_id,
        webhook_type: "ITEM",
        webhook_code: "USER_PERMISSION_REVOKED",
      }),
    );

    expect(response.status).toBe(200);

    const update = db.from.mock.results[1].value;

    expect(update.update).toHaveBeenCalledExactlyOnceWith({
      status: "revoked",
      updated_at: expect.any(String),
      sync_lock_token: null,
      sync_lock_expires_at: null,
    });

    expect(update.eq.mock.calls).toEqual([
      ["id", item.id],
      ["user_id", item.user_id],
    ]);

    expect(update.neq).toHaveBeenCalledExactlyOnceWith("status", "revoked");

    expect(update.select).toHaveBeenCalledWith("id");

    expect(await response.json()).toEqual(
      affected
        ? { ok: true, message: "This item has become revoked" }
        : { ok: true, ignored: true },
    );

    expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
  },
);

it.each([true, false])(
  "login repair performs a guarded state transition; affected row: %s",
  async (affected) => {
    const db = database();
    const originalFrom = db.from.getMockImplementation()!;

    db.from.mockImplementationOnce((table: string) => {
      const chain = originalFrom(table);

      chain.response = {
        data: [{ ...item, status: "error" }],
        error: null,
        status: 200,
      };

      return chain;
    });

    db.from.mockImplementationOnce((table: string) => {
      const chain = originalFrom(table);

      chain.response = {
        data: affected ? [{ id: item.id }] : [],
        error: null,
        status: 200,
      };

      return chain;
    });

    mocks.createServerRoleClient.mockReturnValue(db);

    const response = await webhook(
      request({
        item_id: item.plaid_item_id,
        webhook_type: "ITEM",
        webhook_code: "LOGIN_REPAIRED",
      }),
    );

    expect(response.status).toBe(200);

    const update = db.from.mock.results[1].value;

    expect(update.update).toHaveBeenCalledExactlyOnceWith({
      status: "active",
      last_sync_error: null,
      updated_at: expect.any(String),
      sync_lock_token: null,
      sync_lock_expires_at: null,
    });

    expect(update.eq.mock.calls).toEqual([
      ["id", item.id],
      ["user_id", item.user_id],
      ["status", "error"],
      ["last_sync_error", "ITEM_LOGIN_REQUIRED"],
    ]);

    expect(update.select).toHaveBeenCalledWith("id");

    expect(await response.json()).toEqual(
      affected ? { ok: true } : { ok: true, ignored: true },
    );

    expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
  },
);

// Recovery responses are separate from successful financial synchronization.
it.each([
  { name: "sync-transactions", run: () => syncTx(), status: 409,
    extra: { code: "ITEM_LOGIN_REQUIRED", action: "reconnect", outcome: "not_applied" } },
  { name: "refresh-accounts", run: () => refreshTx(), status: 409,
    extra: { accountRefreshSucceeded: false, accountRefreshStatus: "not_completed",
      code: "ITEM_LOGIN_REQUIRED", action: "reconnect", outcome: "not_applied" } },
  { name: "webhook", run: () => webhook(webhookRequest()), status: 200, extra: { ok: true } },
])("R01/R02/R04 $name preserves the login-required response", async ({ run, status, extra }) => {
  mocks.syncPlaidItem.mockResolvedValue({ status: "login_required", rawProviderData: sentinels });
  const response = await run();
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body).toEqual({
    ...extra, error: "ITEM_LOGIN_REQUIRED", message: "Your bank connection needs to be updated.", plaidItemId: item.id,
  });
  expect(mocks.syncPlaidItem).toHaveBeenCalledOnce();
  expect(mocks.recordSyncFailure).not.toHaveBeenCalled();
  expect(mocks.recordItemError).not.toHaveBeenCalled();
  for (const secret of sentinels) {
    expect(JSON.stringify(body) + JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(secret);
  }
});

it("R03 sync-all continues after login_required and counts only successful Items", async () => {
  mocks.createClient.mockResolvedValue(database(true, [item, { ...item, id: "second" }]));
  mocks.syncPlaidItem.mockResolvedValueOnce({ status: "login_required" })
    .mockResolvedValueOnce({ status: "synced", addedCount: 7, modifiedCount: 3, removedCount: 2 });
  const response = await syncAllTx();
  expect(response.status).toBe(409);
  // F2.4.5: legacy fields unchanged; code/action/outcome and itemResults are additive.
  expect(await response.json()).toEqual({
    success: false, error: "ITEM_LOGIN_REQUIRED", message: "Your bank connection needs to be updated.", plaidItemId: item.id,
    code: "ITEM_LOGIN_REQUIRED", action: "reconnect", outcome: "partial",
    addedCount: 7, modifiedCount: 3, removedCount: 2, busyItemCount: 0, syncedItemCount: 1,
    failedItems: [{ plaidItemId: item.id, error: "ITEM_LOGIN_REQUIRED" }],
    notAttemptedItems: [], unconfirmedItems: [], skippedItems: [],
    itemResults: expect.any(Array),
  });
  expect(mocks.syncPlaidItem.mock.calls.map(([arg]) => arg.plaidItemUuid)).toEqual([item.id, "second"]);
  expect(mocks.recordSyncFailure).not.toHaveBeenCalled();
});

it.each(["failed", "skipped"] as const)("R03 recovery keeps sync-all priority versus %s", async (recordingStatus) => {
  mocks.createClient.mockResolvedValue(database(true, [item, { ...item, id: "second" }, { ...item, id: "third" }]));
  mocks.syncPlaidItem.mockResolvedValueOnce({ status: "login_required" })
    .mockRejectedValueOnce(new SyncFailureError(sensitiveError(), recordingStatus))
    .mockResolvedValueOnce({ status: "synced", addedCount: 2, modifiedCount: 1, removedCount: 0 });
  const response = await syncAllTx();
  // F2.4.5: login-required plus a different failure is heterogeneous: 500
  // SYNC_BATCH_INCOMPLETE/check_status (was 409 for "skipped"). The legacy
  // representative error and plaidItemId selection is unchanged.
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({
    success: false,
    error: recordingStatus === "failed" ? "Failed to sync transactions" : "ITEM_LOGIN_REQUIRED",
    message: "Some bank connections could not be synchronized.",
    code: "SYNC_BATCH_INCOMPLETE", action: "check_status", outcome: "partial",
    itemResults: expect.any(Array),
    ...(recordingStatus === "failed" ? {} : { plaidItemId: item.id }),
    addedCount: 2, modifiedCount: 1, removedCount: 0, busyItemCount: 0, syncedItemCount: 1,
    notAttemptedItems: [], unconfirmedItems: [], skippedItems: recordingStatus === "skipped" ? ["second"] : [],
    failedItems: [
      { plaidItemId: item.id, error: "ITEM_LOGIN_REQUIRED" },
      { plaidItemId: "second", error: recordingStatus === "failed" ? "SYNC_FAILED" : "SYNC_SUPERSEDED" },
    ],
  });
  expect(mocks.syncPlaidItem).toHaveBeenCalledTimes(3);
});

it("R05 refuses update-link for an owned revoked Item before privileged secret access", async () => {
  const db = database();
  const from = db.from.getMockImplementation()!;
  db.from.mockImplementationOnce((table: string) => {
    const chain = from(table);
    chain.single.mockResolvedValue({ data: { ...item, status: "revoked" }, error: null });
    return chain;
  });
  mocks.createClient.mockResolvedValue(db);
  const response = await repair(itemRequest());
  expect(response.status).toBe(409);
  // F2.4.6: legacy error and message unchanged; code/action/outcome are additive.
  expect(await response.json()).toEqual({
    error: "ITEM_REVOKED", message: "This bank connection has been disconnected.",
    code: "ITEM_REVOKED", action: "check_status", outcome: "not_applied",
  });
  const lookup = db.from.mock.results[0].value;
  expect(lookup.select).toHaveBeenCalledExactlyOnceWith("id, status");
  expect(lookup.eq.mock.calls).toEqual([["user_id", item.user_id], ["id", item.id]]);
  expect(db.from.mock.calls).toEqual([["plaid_items"]]);
  expect(mocks.createServerRoleClient).not.toHaveBeenCalled();
  expect(mocks.linkTokenCreate).not.toHaveBeenCalled();
});

it.each(["active", "error"])("R06 update-link still works for an owned %s Item", async (status) => {
  const db = database();
  const from = db.from.getMockImplementation()!;
  db.from.mockImplementationOnce((table: string) => {
    const chain = from(table);
    chain.single.mockResolvedValue({ data: { ...item, status, last_sync_error: status === "error" ? "ITEM_LOGIN_REQUIRED" : null }, error: null });
    return chain;
  });
  const admin = database();
  mocks.createClient.mockResolvedValue(db);
  mocks.createServerRoleClient.mockReturnValue(admin);
  const response = await repair(itemRequest());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ link_token: "fixture-link-token" });
  expect(mocks.linkTokenCreate).toHaveBeenCalledExactlyOnceWith({
    user: { client_user_id: item.user_id }, client_name: "Takaki's Expense Tracker",
    country_codes: ["CA"], language: "en", access_token: sentinels[0],
  }, { signal: expect.any(AbortSignal), timeout: expect.any(Number) });
  expect(admin.from.mock.calls).toEqual([["plaid_item_secrets"]]);
  expect(admin.from.mock.results[0].value.eq).toHaveBeenCalledExactlyOnceWith("plaid_item_id", item.id);
  expect(db.from.mock.results[0].value.eq.mock.calls).toEqual([["user_id", item.user_id], ["id", item.id]]);
  expect(db.from.mock.results[0].value.single.mock.invocationCallOrder[0]).toBeLessThan(mocks.createServerRoleClient.mock.invocationCallOrder[0]);
});

it.each(["ERROR", "USER_PERMISSION_REVOKED", "LOGIN_REPAIRED"])("R07 webhook %s does not acknowledge a failed database write", async (code) => {
  const db = database();
  const from = db.from.getMockImplementation()!;
  db.from.mockImplementationOnce((table: string) => from(table));
  db.from.mockImplementationOnce((table: string) => {
    const chain = from(table);
    // A complete PostgREST rejection (42501 -> 403): confirmed failure, 500.
    chain.response = { data: null, error: { code: "42501", message: sentinels.join(" "), details: null, hint: null }, status: 403 };
    return chain;
  });
  // Exercise the actual Item error writer as well as the route for ERROR.
  const actual = await vi.importActual<typeof import("@/features/plaid/server/recordItemError")>("@/features/plaid/server/recordItemError");
  if (code === "ERROR") mocks.recordItemError.mockImplementationOnce(actual.recordItemError);
  mocks.createServerRoleClient.mockReturnValue(db);
  const response = await webhook(request({ item_id: item.plaid_item_id, webhook_type: "ITEM", webhook_code: code,
    ...(code === "ERROR" ? { error: { error_code: "ITEM_LOGIN_REQUIRED" } } : {}),
  }));
  expect(response.status).toBe(500);
  const body = await response.json();
  expect(body).toEqual({ error: "Bank connection request failed" });
  expect(db.from.mock.results[1].value.update).toHaveBeenCalledOnce();
  expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
  expect(mocks.recordSyncFailure).not.toHaveBeenCalled();
  for (const secret of sentinels) {
    expect(JSON.stringify(body) + JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(secret);
  }
});

it.each([
  { code: "LOGIN_REPAIRED", revoked: true }, { code: "LOGIN_REPAIRED", revoked: false },
  { code: "ERROR", revoked: true }, { code: "ERROR", revoked: false },
  { code: "USER_PERMISSION_REVOKED", revoked: true }, { code: "USER_PERMISSION_REVOKED", revoked: false },
])("R08 ignores $code for revoked=$revoked or unknown Items", async ({ code, revoked }) => {
  const db = database();
  const from = db.from.getMockImplementation()!;
  db.from.mockImplementationOnce((table: string) => {
    const chain = from(table);
    chain.response = { data: revoked ? [{ ...item, status: "revoked" }] : [], error: null, status: 200 };
    return chain;
  });
  mocks.createServerRoleClient.mockReturnValue(db);
  const response = await webhook(request({ item_id: item.plaid_item_id, webhook_type: "ITEM", webhook_code: code, error: { error_code: "ITEM_LOGIN_REQUIRED" } }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, ignored: true });
  expect(db.from.mock.calls).toEqual([["plaid_items"]]);
  expect(db.from.mock.results[0].value.update).not.toHaveBeenCalled();
  expect(mocks.recordItemError).not.toHaveBeenCalled();
  expect(mocks.recordSyncFailure).not.toHaveBeenCalled();
  expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
});

it("D33/D34 sync-all reports unattempted Items when route reserves no longer fit", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    mocks.createClient.mockResolvedValue(database(true, [item, { ...item, id: "second" }, { ...item, id: "third" }]));
    mocks.syncPlaidItem.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(42_000);
      return { status: "synced", addedCount: 2, modifiedCount: 0, removedCount: 0 };
    });
    const response = await syncAllTx();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ success: false, addedCount: 2, syncedItemCount: 1, notAttemptedItems: ["second", "third"] });
    expect(mocks.syncPlaidItem).toHaveBeenCalledOnce();
    expect(mocks.createServerRoleClient.mock.results[0].value.from).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});
it("D32 sync-all can continue after an Item timeout while the parent has capacity", async () => {
  const { DeadlineError } = await import("@/features/plaid/server/deadline");
  mocks.createClient.mockResolvedValue(database(true, [item, { ...item, id: "second" }]));
  mocks.syncPlaidItem.mockRejectedValueOnce(new SyncFailureError(new DeadlineError("PROVIDER_TIMEOUT"), "recorded"))
    .mockResolvedValueOnce({ status: "synced", addedCount: 3, modifiedCount: 0, removedCount: 0 });
  const response = await syncAllTx();
  expect(await response.json()).toMatchObject({ syncedItemCount: 1, addedCount: 3, notAttemptedItems: [], failedItems: [{ plaidItemId: item.id, error: "SYNC_FAILED" }] });
  expect(mocks.syncPlaidItem).toHaveBeenCalledTimes(2);
});
it("D20 sync-all lists ambiguous commits separately from unattempted Items", async () => {
  mocks.syncPlaidItem.mockRejectedValueOnce(new SyncFailureError(new SyncCommitUnconfirmedError(new Error("synthetic")), "failed"));
  const response = await syncAllTx();
  expect(await response.json()).toMatchObject({ syncedItemCount: 0, unconfirmedItems: [item.id], notAttemptedItems: [] });
});
it.each(["PROVIDER_TIMEOUT", "SYNC_DEADLINE_EXCEEDED"] as const)("D37/D40 webhook %s requests redelivery instead of acknowledging", async (code) => {
  const { DeadlineError } = await import("@/features/plaid/server/deadline");
  mocks.syncPlaidItem.mockRejectedValueOnce(new SyncFailureError(new DeadlineError(code), "recorded"));
  const response = await webhook(webhookRequest());
  expect(response.status).toBe(503); expect(response.headers.get("retry-after")).toBe("30");
  expect(await response.json()).toMatchObject({ ok: false, retry: true, reason: code });
});
it("D36/D40 verification-key unavailability is retryable and never processes an unverified event", async () => {
  const { WebhookVerificationUnavailable, DeadlineError } = await import("@/features/plaid/server/deadline");
  mocks.verifyPlaidWebhook.mockRejectedValueOnce(new WebhookVerificationUnavailable(new DeadlineError("PROVIDER_TIMEOUT")));
  const response = await webhook(webhookRequest());
  expect(response.status).toBe(503); expect(response.headers.get("retry-after")).toBe("30");
  expect(mocks.createServerRoleClient).not.toHaveBeenCalled(); expect(mocks.syncPlaidItem).not.toHaveBeenCalled();
});
it("D41 exchange preparation expiry rejects before dispatch and is not an unknown provider outcome", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    // F2.4.6: exchange authenticates through requireApiUser; an expired Auth
    // preparation is AUTH_UNAVAILABLE/not_applied (was a generic 500).
    const db = database();
    db.auth.getUser.mockImplementationOnce(async () => { vi.advanceTimersByTime(4500); return { data: { user: { id: item.user_id } }, error: null }; });
    mocks.createClient.mockResolvedValueOnce(db);
    const response = await exchange(request({ public_token: "synthetic" }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "AUTH_UNAVAILABLE", action: "retry", outcome: "not_applied" });
    expect(mocks.itemPublicTokenExchange).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
it("D42 complete Plaid validation rejection stays a confirmed exchange failure", async () => {
  const error = sensitiveError("INVALID_PUBLIC_TOKEN"); error.response.status = 400;
  mocks.itemPublicTokenExchange.mockRejectedValueOnce(error);
  const response = await exchange(request({ public_token: "synthetic" }));
  expect(response.status).toBe(500); expect(await response.json()).not.toHaveProperty("code", "CONNECTION_OUTCOME_UNCONFIRMED");
  expect(mocks.accountsGet).not.toHaveBeenCalled(); expect(mocks.itemPublicTokenExchange).toHaveBeenCalledOnce();
});
it.each(["exchange", "accounts"])("D43/D44/D45 %s timeout returns unconfirmed without replay", async (stage) => {
  const { DeadlineError } = await import("@/features/plaid/server/deadline");
  (stage === "exchange" ? mocks.itemPublicTokenExchange : mocks.accountsGet).mockRejectedValueOnce(new DeadlineError("PROVIDER_TIMEOUT"));
  const response = await exchange(request({ public_token: "synthetic" }));
  expect(response.status).toBe(503); expect(await response.json()).toHaveProperty("code", "CONNECTION_OUTCOME_UNCONFIRMED");
  expect(mocks.itemPublicTokenExchange).toHaveBeenCalledOnce(); expect(mocks.createServerRoleClient).not.toHaveBeenCalled();
});
