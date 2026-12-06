import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { Deadline, deadlineFetch, runBounded } from "@/features/plaid/server/deadline";
import { syncPlaidItem } from "@/features/plaid/server/syncPlaidItem";
import type { PlaidApi } from "plaid";
import { classifyRows } from "@/features/plaid/server/rowResponse";

if (process.env.BANKOS_LOOPBACK_TESTS !== "1" || readFileSync("/proc/net/route", "utf8").trim().split("\n").length !== 1)
  throw new Error("Isolated loopback network required");
const rows = [
  [404, "[]", 200, "rows"], [404, "", 204, "unconfirmed"],
  [404, "null", 404, "unconfirmed"], [404, '[{"id":1}]', 200, "rows"],
  [404, '{"code":"PGRST205","message":"missing","details":null,"hint":null}', 404, "unconfirmed"],
  [200, "[]", 200, "rows"], [200, "", 200, "unconfirmed"], [200, "null", 200, "unconfirmed"],
  [204, "", 204, "unconfirmed"], [200, "true", 200, "unconfirmed"],
  [502, "gateway", 502, "unconfirmed"], [400, "{", 400, "unconfirmed"],
  [403, '{"code":"UNREVIEWED","message":"denied","details":null,"hint":null}', 403, "unconfirmed"],
  [409, '{"code":"23505","message":"duplicate","details":null,"hint":null}', 409, "rejected"],
] as const;
const counts = new Map<number,number>();
const metrics: object[] = [];
const attempted: { token?: string; releaseMatched?: boolean; calls: number } = { calls: 0 };
const server = createServer(async (req,res) => {
  if (req.method === "PATCH") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    attempted.calls++;
    if (body.sync_lock_token !== null) {
      attempted.token = body.sync_lock_token;
      res.writeHead(404); res.end("[]");
    } else {
      const query = new URL(req.url!, "http://127.0.0.1").searchParams;
      attempted.releaseMatched = !!attempted.token && query.get("sync_lock_token") === "eq." + attempted.token && query.get("user_id") === "eq.fixture-user";
      res.writeHead(200); res.end("[]");
    }
    return;
  }
  if (req.url?.startsWith("/rest/v1/rpc/commit_plaid_sync")) {
    res.writeHead(404); res.end(); return;
  }
  const id = Number(new URL(req.url!, "http://127.0.0.1").searchParams.get("id")?.replace("eq.", ""));
  counts.set(id, (counts.get(id) ?? 0) + 1);
  res.writeHead(rows[id][0], { "Content-Type": "application/json" }); res.end(rows[id][1]);
});
let origin: string;
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0,"127.0.0.1",resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("Missing port");
  origin = 'http://127.0.0.1:' + address.port;
});
afterAll(async () => {
  server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
  const output = process.env.BANKOS_TRANSPORT_EVIDENCE;
  if (output) writeFileSync(output + ".m4.json",JSON.stringify(metrics,null,2),{mode:0o600});
});
function select(id:number, scoped:boolean) {
  const client = createClient(origin,"fixture",{ auth:{persistSession:false,autoRefreshToken:false},global:{fetch:scoped ? deadlineFetch : fetch} });
  return runBounded(Deadline.after(3000),2000,"DATABASE_TIMEOUT",() => client.from("plaid_items").select("id").eq("id",id).retry(false));
}
it.each(rows.map(([wire, body, sdkStatus, kind],id)=>({wire,body,sdkStatus,kind,id})))("M4 wire $id, HTTP $wire", async ({wire,body,sdkStatus,kind,id}) => {
  const previous=counts.get(id) ?? 0;
  const [raw,safe]=await Promise.all([select(id,false),select(id,true)]);
  expect(raw.status).toBe(sdkStatus); expect(classifyRows(raw).kind).toBe(kind);
  expect(safe.status).toBe(wire); expect(classifyRows(safe).kind).toBe(wire===404 ? "unconfirmed" : kind);
  expect(counts.get(id)!-previous).toBe(2);
  metrics.push({id,wire,fixtureBody:body,rawSdk:raw,bankosSdk:safe,outcome:classifyRows(safe).kind,requestsPerClient:1});
});
it("M4 parallel row outcomes are independent",async()=>{
  const [missing,empty]=await Promise.all([select(0,true),select(5,true)]);
  expect(classifyRows(missing).kind).toBe("unconfirmed"); expect(classifyRows(empty)).toEqual({kind:"rows",rows:[]});
});

it("M4 empty wire 404 cannot acknowledge the void RPC",async () => {
  for (const scoped of [false,true]) {
    const client=createClient(origin,"fixture",{global:{fetch:scoped ? deadlineFetch : fetch}});
    const response=await runBounded(Deadline.after(3000),2000,"DATABASE_TIMEOUT",()=>client.rpc("commit_plaid_sync",{}).retry(false));
    expect(response.status).toBe(scoped ? 404 : 204);
    expect(response.error === null).toBe(!scoped);
  }
});
it("M4 an ambiguous acquisition performs only attempted-token cleanup",async()=>{
  const supabase=createClient(origin,"fixture",{global:{fetch:deadlineFetch}});
  await expect(syncPlaidItem({supabase,plaidClient:{} as PlaidApi, userId:"fixture-user",plaidItemUuid:"fixture-item",accessToken:"synthetic",refreshAccount:true}))
    .rejects.toMatchObject({name:"LeaseAcquisitionUnconfirmedError"});
  expect(attempted.calls).toBe(2);
  expect(attempted.releaseMatched).toBe(true);
});
