import "server-only";
import { providerRequest, DeadlineError, LIMITS, withDefaultDeadline } from "./deadline";

import { PlaidApi, Transaction, RemovedTransaction } from "plaid";

export function syncTransactions(
  accessToken: string, cursor: string | null, client: PlaidApi,
) {
  return withDefaultDeadline(() => fetchPages(accessToken, cursor, client));
}

async function fetchPages(
  accessToken: string,
  cursor: string | null,
  client: PlaidApi,
) {
  // getting all the transaction data that matches with the access token =

  let added: Transaction[] = []; // this is a mixed transaction, checking, saving etc with 1 bank
  let modified: Transaction[] = [];
  let removed: RemovedTransaction[] = [];
  let hasMore = true;
  let pages = 0;
  const cursors = new Set<string>();
  if (cursor) cursors.add(cursor);
  while (hasMore) {
    if (pages >= LIMITS.pages) throw new DeadlineError("SYNC_PAGINATION_LIMIT");
    pages += 1;
    // get transaction data
    const request = cursor
      ? { access_token: accessToken, cursor: cursor }
      : { access_token: accessToken };
    const response = await providerRequest((options) => client.transactionsSync(request, options));
    const data = response.data;
    if (typeof data.has_more !== "boolean" || typeof data.next_cursor !== "string" || !data.next_cursor ||
        !Array.isArray(data.added) || !Array.isArray(data.modified) || !Array.isArray(data.removed) ||
        (data.has_more && cursors.has(data.next_cursor))) {
      throw new DeadlineError("SYNC_PAGINATION_LIMIT");
    }
    cursors.add(data.next_cursor);
    cursor = data.next_cursor;

    added = added.concat(data.added);
    modified = modified.concat(data.modified);
    removed = removed.concat(data.removed);
    hasMore = data.has_more;
  }

  // return necessary data:
  return { added, modified, removed, cursor };
}
