#!/usr/bin/env python3
"""F3 real PostgreSQL regression; NEVER targets a normal/hosted database.

Safe explicit invocation (stdlib + local Docker/psql; no env files):
  python3 supabase/tests/p32_secret_table_security.py \
    --container supabase_db_bankos_migration_test \
    --expected-system-id 7707260855292461093 --evidence-dir /tmp/<new-run>

The default verifies an already applied F3. To apply the reviewed migration,
add --apply supabase/migrations/<CLI-generated>_restrict_plaid_item_secrets_privileges.sql.
Application is transactional: runtime fixtures use a savepoint, are rolled back,
then catalog/count preservation is checked before committing only the REVOKE.
An independent session verifies durability and idempotent reapplication.
All fixtures remain uncommitted, including on failure. Disconnect/crash rolls
back their transactions; idle timeout bounds orphaned connections. No broad
cleanup DELETE, no original test scripts nested inside the migration transaction.
Evidence includes catalogs, counts, booleans and SQLSTATEs, never token values.
"""
import argparse
import copy
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import subprocess
import threading
import time
import uuid

TARGET = 'supabase_db_bankos_migration_test'
NORMAL = 'supabase_db_expense_tracker'
TARGET_ID = 'b6707e4723a153cb3be2407436bcb2db1a4da6b0555f864a94fe004c6758e897'
NORMAL_ID = '9478288501fe2847d5451fcf49a26144a93e56952641e6f39ec4c2705412db19'
SYSTEM_ID = '7707260855292461093'
NORMAL_SYSTEM_ID = '7681114940334559274'
DOCKER = ['docker', '--host', 'unix:///var/run/docker.sock']
HERE = Path(__file__).resolve().parent
META = HERE / 'p32_secret_table_metadata.sql'
SQL = ('-- Restrict direct access to Plaid credentials to trusted roles.\n'
       '-- Remove unnecessary grants from untrusted Data API roles.\n'
       'REVOKE ALL PRIVILEGES\nON TABLE public.plaid_item_secrets\n'
       'FROM PUBLIC, anon, authenticated;\n')
RPCS = {'initialize_plaid_item', 'commit_plaid_accounts', 'commit_plaid_sync', 'record_plaid_sync_failure'}


def require(ok, label):
    if not ok:
        raise AssertionError(label)


def quote(value):
    return "'" + str(value).replace("'", "''") + "'"


class Evidence:
    def __init__(self, path):
        self.path = path
        path.mkdir(mode=0o700, parents=False, exist_ok=False)
        self.checks = []

    def save(self, name, data):
        with (self.path / name).open('x') as f:
            json.dump(data, f, sort_keys=True, indent=2)
            f.write('\n')

    def check(self, ok, label, **details):
        self.checks.append(dict(label=label, status='PASS' if ok else 'FAIL', **details))
        self.event('assertion', **self.checks[-1])
        require(ok, label)

    def event(self, event, **details):
        with (self.path / 'events.jsonl').open('a') as f:
            f.write(json.dumps(dict(event=event, monotonic=time.monotonic(), **details)) + '\n')


def inspect(name):
    # Explicit allowlist: Docker environment may contain credentials.
    fmt = '{"id":{{json .Id}},"name":{{json .Name}},"labels":{{json .Config.Labels}},"ports":{{json .NetworkSettings.Ports}},"networks":{{json .NetworkSettings.Networks}},"mounts":{{json .Mounts}}}'
    return json.loads(subprocess.check_output(DOCKER + ['inspect', '--format', fmt, name], text=True, timeout=10))


def guard(e):
    t, n = inspect(TARGET), inspect(NORMAL)
    require(t['id'] == TARGET_ID and n['id'] == NORMAL_ID, 'Container identity changed; re-review required')
    require(t['name'] == '/' + TARGET and n['name'] == '/' + NORMAL, 'Container names')
    require(t['labels'].get('com.supabase.cli.project') == 'bankos_migration_test', 'Dedicated project label')
    require(t['labels'].get('com.supabase.cli.workdir', '').startswith('/tmp/bankos-migration-test.'), 'Dedicated workdir')
    require(set(t['networks']) == {'supabase_network_bankos_migration_test'}, 'Dedicated network')
    require(not set(t['networks']) & set(n['networks']), 'Network separation')
    require(t['ports']['5432/tcp'] and all(p['HostPort'] == '55322' for p in t['ports']['5432/tcp']), 'Dedicated port')
    require(n['ports']['5432/tcp'] and all(p['HostPort'] == '54322' for p in n['ports']['5432/tcp']), 'Normal port')
    require(len(t['mounts']) == 1 and t['mounts'][0]['Type'] == 'volume' and t['mounts'][0]['Name'] == TARGET
            and t['mounts'][0]['Destination'] == '/var/lib/postgresql/data', 'Dedicated volume')
    require(not {m['Source'] for m in t['mounts']} & {m['Source'] for m in n['mounts']}, 'Storage separation')
    peers = json.loads(subprocess.check_output(DOCKER + ['network', 'inspect', '--format', '{{json .Containers}}', 'supabase_network_bankos_migration_test'], text=True, timeout=10))
    require(set(peers) == {TARGET_ID}, 'Unexpected dedicated network peer')
    e.event('docker_guard', target=t, protected=n, peers=peers)


class Session:
    def __init__(self, e, label, normal=False):
        guard(e)
        self.e, self.label, self.normal = e, label, normal
        cid = NORMAL_ID if normal else TARGET_ID
        self.p = subprocess.Popen(DOCKER + ['exec', '-i', cid, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-h', '/var/run/postgresql', '-p', '5432', '-U', 'postgres', '-d', 'postgres'],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
        self.lines = queue.Queue()
        def reader():
            for line in self.p.stdout:
                self.lines.put(line.rstrip('\n'))
            self.lines.put(None)
        threading.Thread(target=reader, daemon=True).start()
        try:
            if normal:
                self.query('SET default_transaction_read_only=on;')
            self.query("SET statement_timeout='12s'; SET lock_timeout='2s'; SET idle_in_transaction_session_timeout='30s'; SET application_name=" + quote('bankos-f3-' + label) + ";")
            self.query('BEGIN READ ONLY;')
            d = json.loads(self.query("SELECT jsonb_build_object('db',current_database(),'version',current_setting('server_version'),'system_id',system_identifier::text,'ro',current_setting('transaction_read_only'),'unix_socket',inet_server_addr() IS NULL) FROM pg_control_system();"))
            require(d == dict(db='postgres', version='17.6' if normal else '17.11', system_id=NORMAL_SYSTEM_ID if normal else SYSTEM_ID, ro='on', unix_socket=True), 'Database identity/readonly gate')
            self.query('ROLLBACK;')
            self.e.event('database_identity', label=label, container=cid, **d)
        except BaseException:
            self.close()
            raise

    def query(self, sql):
        # This API is private to this reviewed harness: no arbitrary CLI SQL/DSN.
        marker = 'f3_done_' + uuid.uuid4().hex
        self.p.stdin.write(sql + '\nSELECT ' + quote(marker) + ';\n')
        self.p.stdin.flush()
        lines = []
        deadline = time.monotonic() + 20
        while True:
            line = self.lines.get(timeout=max(.01, deadline - time.monotonic()))
            if line is None:
                # Never echo a database error that could contain a row value.
                self.e.event('session_failed', label=self.label, sqlstate_candidates=re.findall(r'\b[0-9A-Z]{5}\b', '\n'.join(lines)))
                raise RuntimeError('psql exited: ' + self.label + '; statement/error text suppressed')
            if line == marker:
                return '\n'.join(lines)
            lines.append(line)

    def snapshot(self):
        return json.loads(self.query(META.read_text()))

    def close(self):
        if self.p.poll() is None:
            try:
                self.p.stdin.write('ROLLBACK;\n\\q\n')
                self.p.stdin.flush()
                self.p.wait(timeout=4)
            except (BrokenPipeError, subprocess.TimeoutExpired):
                self.p.terminate()
                self.p.wait(timeout=4)
        self.p.stdin.close()
        self.p.stdout.close()
        self.e.event('session_closed', label=self.label, exit=self.p.returncode)


def counts(s):
    names = json.loads(s.query("SELECT jsonb_agg(format('%I.%I',schemaname,tablename) ORDER BY schemaname,tablename) FROM pg_tables WHERE schemaname IN ('public','auth');"))
    return {n: int(s.query('SELECT count(*) FROM ' + n + ';')) for n in names}


def idle(s):
    return json.loads(s.query("SELECT coalesce(jsonb_agg(jsonb_build_object('pid',pid,'type',backend_type,'state',state,'wait',wait_event_type,'open_transaction',xact_start IS NOT NULL)), '[]') FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND (backend_type='client backend' OR xact_start IS NOT NULL OR wait_event_type='Lock');"))


def common(e, d):
    rel = next(r for r in d['relations'] if r['name'] == 'plaid_item_secrets')
    e.check(rel['owner'] == 'postgres' and rel['rls'] and not rel['force_rls'] and not [p for p in d['policies'] if p['tablename'] == 'plaid_item_secrets'], 'S06 owner and RLS')
    cols = [c for c in d['columns'] if c['table'] == 'plaid_item_secrets']
    e.check([c['name'] for c in cols] == ['plaid_item_id','access_token','created_at'] and all(c['acl'] is None for c in cols), 'S03 direct column ACL')
    roles = {r['name']: r for r in d['roles']}
    e.check(all(not roles[r]['bypass_rls'] and not roles[r]['superuser'] and not roles[r]['create_role'] for r in ('anon','authenticated')) and all(roles[r]['bypass_rls'] for r in ('service_role','postgres')), 'S05 role attributes; BYPASSRLS correction')
    e.check(not [p for p in d['role_paths'] if p['from'] in ('anon','authenticated') and (p['member'] or p['usage'] or p['set'])], 'S05 all other role MEMBER/USAGE/SET paths absent')
    functions = [f for f in d['functions'] if f['signature'].split('(')[0] in RPCS]
    e.check(len(functions) == 4 and all(not f['security_definer'] and f['config'] == ['search_path=""'] and f['volatility'] == 'v' and f['owner'] == 'postgres' for f in functions), 'S16 privileged RPC definitions')
    e.check(len(d['rpc_privileges']) == 16 and all(x['execute'] == (x['role'] in ('service_role','postgres')) for x in d['rpc_privileges']) and all(x['grantee'] in ('postgres','service_role') for x in d['rpc_acl']), 'S16 RPC effective and PUBLIC EXECUTE ACL')


def hardened(e, d, baseline=None):
    common(e, d)
    entries = d['secret_acl']
    expected = [a for a in (baseline or d)['secret_acl'] if a['grantee'] in ('postgres','service_role')]
    e.check(entries == expected and len(entries) == 16 and all(a['grantor'] == 'postgres' and not a['grantable'] for a in entries), 'S01 exact decoded table ACL; no PUBLIC')
    for key, label in [('table_privileges','S02/S11 effective table privileges including grant options'), ('column_privileges','S04 effective column privileges including access_token')]:
        e.check(all(not x['allowed'] and not x['grant_option'] for x in d[key] if x['role'] in ('anon','authenticated')), label)
        e.check(all(x['allowed'] for x in d[key] if x['role'] in ('service_role','postgres')), label + ' trusted access')
        if baseline:
            e.check([x for x in d[key] if x['role'] in ('service_role','postgres')] == [x for x in baseline[key] if x['role'] in ('service_role','postgres')], label + ' trusted baseline equality')


def preserved(e, before, after):
    a, b = copy.deepcopy(before), copy.deepcopy(after)
    for d in (a,b):
        for key in ('secret_acl','table_privileges','column_privileges'):
            d.pop(key)
        d['identity'].pop('read_only')
        for r in d['relations']:
            if r['name'] == 'plaid_item_secrets':
                r.pop('acl')
    e.check(a == b, 'S18/S19/S24 exact schema, other ACLs, filenodes, roles, defaults, RPCs and history preserved')


def expect_error(s, e, label, statement, code, message):
    # PL/pgSQL EXCEPTION is a real subtransaction/savepoint. The artificial
    # success error has another SQLSTATE so it cannot satisfy the expectation.
    statement = re.sub(r'^SELECT ', 'PERFORM ', statement).rstrip(';')
    result = s.query('DO $f3$ BEGIN BEGIN ' + statement + "; RAISE EXCEPTION USING ERRCODE='P3203',MESSAGE='Unexpected acceptance'; EXCEPTION WHEN SQLSTATE " + quote(code) + ' THEN IF SQLERRM <> ' + quote(message) + " THEN RAISE; END IF; END; END $f3$; SELECT current_user;")
    e.check(result in ('anon','authenticated','service_role'), label, sqlstate=code, error=message, role=result, mechanism='exception subtransaction; usable transaction verified', operation=re.sub(r"'[^']*'", "'<synthetic>'", statement))


def runtime(s, e):
    s.query('SAVEPOINT f3_fixtures;')
    user, bare, cascade = [str(uuid.uuid4()) for _ in range(3)]
    provider = 'p32-f3-' + uuid.uuid4().hex
    e.event('fixture_registry', user=user, provider=provider, bare_item=bare, cascade_item=cascade, committed=False)
    s.query(f"INSERT INTO auth.users(id,email) VALUES ('{user}','{provider}@example.invalid'); INSERT INTO public.plaid_items(id,user_id,plaid_item_id) VALUES ('{bare}','{user}','{provider}-bare'),('{cascade}','{user}','{provider}-cascade');")
    payload = '[{"plaid_account_id":"f3-account","name":"Synthetic","type":"depository","currency":"CAD","current_balance":1500}]'
    def init(prov=provider, value='F3_NONFUNCTIONAL_SENTINEL', body=payload):
        return f"SELECT public.initialize_plaid_item('{user}',{quote(prov)},{quote(value)},NULL,'Synthetic Bank',{quote(body)},'2026-11-01Z');"
    s.query('SET LOCAL ROLE service_role;')
    e.check(s.query('SELECT current_user;') == 'service_role', 'S12 service execution context')
    result = json.loads(s.query(init()))
    e.check(result['status'] == 'created', 'S13 atomic initialization response')
    item = str(uuid.UUID(result['item_id']))
    e.event('fixture_item', item=item)
    e.check(s.query(f"SELECT count(*)=1 AND bool_and(user_id='{user}' AND plaid_item_id='{provider}' AND status='active' AND last_sync_status='never_synced' AND last_sync_error IS NULL AND transactions_cursor IS NULL AND sync_lock_token IS NULL AND sync_lock_expires_at IS NULL) FROM public.plaid_items WHERE id='{item}';") == 't', 'S13 item ownership and initial sync/lease state')
    e.check(s.query(f"SELECT count(*)=1 AND bool_and(user_id='{user}' AND plaid_account_id='f3-account' AND current_balance=1500 AND is_active) FROM public.accounts WHERE plaid_item_id='{item}';") == 't', 'S13 account ownership, cardinality and relationship')
    def secret_ok():
        return s.query(f"SELECT count(*)=1 AND bool_and(access_token='F3_NONFUNCTIONAL_SENTINEL') FROM public.plaid_item_secrets WHERE plaid_item_id='{item}';") == 't'
    e.check(secret_ok(), 'S12 exact one secret; internal sentinel match', row_count=1, match=True)
    snapshot = s.query(f"SELECT jsonb_build_object('item',(SELECT to_jsonb(i) FROM public.plaid_items i WHERE id='{item}'),'accounts',(SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM public.accounts a WHERE plaid_item_id='{item}')); ")
    result = json.loads(s.query(init(value='F3_NONFUNCTIONAL_REPLACEMENT',body=payload.replace('1500','9999'))))
    e.check(result == {'status':'already_connected'} and secret_ok() and snapshot == s.query(f"SELECT jsonb_build_object('item',(SELECT to_jsonb(i) FROM public.plaid_items i WHERE id='{item}'),'accounts',(SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM public.accounts a WHERE plaid_item_id='{item}')); "), 'S14 duplicate preserves exact synthetic item/accounts and secret')
    for label, mutation in [('revoked',f"UPDATE public.plaid_items SET status='revoked' WHERE id='{item}';"),('missing secret',f"DELETE FROM public.plaid_item_secrets WHERE plaid_item_id='{item}';"),('missing accounts',f"DELETE FROM public.accounts WHERE plaid_item_id='{item}';")]:
        s.query('SAVEPOINT duplicate_case;')
        s.query(mutation)
        expect_error(s,e,'S14 ' + label,init(),'P0001','Plaid connection cannot be initialized')
        s.query('ROLLBACK TO SAVEPOINT duplicate_case; RELEASE SAVEPOINT duplicate_case;')
    expect_error(s,e,'S15 failure during account numeric conversion',init(prov=provider+'-failure',body=payload.replace('1500','"not-a-number"')),'22P02','invalid input syntax for type numeric: "not-a-number"')
    e.check(s.query(f"SELECT NOT EXISTS(SELECT FROM public.plaid_items WHERE plaid_item_id='{provider}-failure') AND (SELECT count(*)=1 FROM public.plaid_item_secrets s JOIN public.plaid_items i ON i.id=s.plaid_item_id WHERE i.user_id='{user}') AND (SELECT count(*)=1 FROM public.accounts WHERE user_id='{user}');") == 't', 'S15 no partial item/secret/accounts before outer rollback')
    e.check(secret_ok() and snapshot == s.query(f"SELECT jsonb_build_object('item',(SELECT to_jsonb(i) FROM public.plaid_items i WHERE id='{item}'),'accounts',(SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM public.accounts a WHERE plaid_item_id='{item}')); "), 'S15 sibling fixture unchanged by failure')
    s.query('RESET ROLE;')
    # All four operations are valid for postgres; INSERT has an existing parent
    # and no existing secret, so a permission error cannot hide a PK/FK failure.
    ops = {'SELECT': f"SELECT access_token FROM public.plaid_item_secrets WHERE plaid_item_id='{item}';",
           'INSERT': f"INSERT INTO public.plaid_item_secrets(plaid_item_id,access_token) VALUES ('{bare}','F3_NONFUNCTIONAL_INSERT');",
           'UPDATE': f"UPDATE public.plaid_item_secrets SET access_token='F3_NONFUNCTIONAL_REPLACEMENT' WHERE plaid_item_id='{item}';",
           'DELETE': f"DELETE FROM public.plaid_item_secrets WHERE plaid_item_id='{item}';"}
    for role in ('anon','authenticated'):
        s.query('SET LOCAL ROLE ' + role + ';')
        e.check(s.query('SELECT current_user;') == role, 'S07-S10 execution role ' + role)
        for op, sql in ops.items():
            expect_error(s,e,{'SELECT':'S07','INSERT':'S08','UPDATE':'S09','DELETE':'S10'}[op] + ' ' + role + ' ' + op, sql,'42501','permission denied for table plaid_item_secrets')
        rpc = {'initialize_plaid_item':init(),
               'commit_plaid_accounts':f"SELECT public.commit_plaid_accounts('{user}','{item}','{bare}',NULL,{quote(payload)},'2026-11-01Z');",
               'commit_plaid_sync':f"SELECT public.commit_plaid_sync('{user}','{item}','{bare}',NULL,'next','[]','[]','[]');",
               'record_plaid_sync_failure':f"SELECT public.record_plaid_sync_failure('{user}','{item}','{bare}',NULL,'SYNC_FAILED',false);"}
        for name, sql in rpc.items():
            expect_error(s,e,'S16 ' + role + ' ' + name,sql,'42501','permission denied for function ' + name)
        s.query('RESET ROLE;')
        e.check(secret_ok() and s.query(f"SELECT count(*) FROM public.plaid_item_secrets WHERE plaid_item_id='{bare}';") == '0', 'S07-S10 fixtures unchanged after ' + role)
    s.query('SET LOCAL ROLE service_role;')
    s.query(f"INSERT INTO public.plaid_item_secrets(plaid_item_id,access_token) VALUES ('{cascade}','F3_NONFUNCTIONAL_CASCADE'); DELETE FROM public.plaid_items WHERE id='{cascade}' AND user_id='{user}';")
    e.check(s.query(f"SELECT NOT EXISTS(SELECT FROM public.plaid_items WHERE id='{cascade}') AND NOT EXISTS(SELECT FROM public.plaid_item_secrets WHERE plaid_item_id='{cascade}') AND NOT EXISTS(SELECT FROM public.accounts WHERE plaid_item_id='{cascade}');") == 't', 'S17 secret cascade; parent intentionally has no account FK blockers')
    s.query('RESET ROLE; ROLLBACK TO SAVEPOINT f3_fixtures; RELEASE SAVEPOINT f3_fixtures;')
    e.check(s.query(f"SELECT NOT EXISTS(SELECT FROM auth.users WHERE id='{user}') AND NOT EXISTS(SELECT FROM public.plaid_items WHERE user_id='{user}') AND NOT EXISTS(SELECT FROM public.accounts WHERE user_id='{user}') AND NOT EXISTS(SELECT FROM public.transactions WHERE user_id='{user}') AND NOT EXISTS(SELECT FROM public.plaid_item_secrets WHERE plaid_item_id IN ('{item}','{bare}','{cascade}'));") == 't', 'S20 all transactional fixtures removed before migration commit')


def main():
    os.umask(0o077)
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--container', required=True, choices=[TARGET])
    ap.add_argument('--expected-system-id', required=True, choices=[SYSTEM_ID])
    ap.add_argument('--evidence-dir', required=True, type=Path)
    ap.add_argument('--apply', type=Path)
    args = ap.parse_args()
    require(args.evidence_dir.is_absolute() and args.evidence_dir.parent.resolve().is_relative_to('/tmp'), 'Evidence must be a new directory under /tmp')
    e = Evidence(args.evidence_dir)
    sessions = []
    committed = False
    commit_attempted = False
    try:
        normal = Session(e,'normal-before',normal=True); sessions.append(normal)
        normal.query('BEGIN READ ONLY;')
        nb = normal.snapshot(); e.save('normal-before.json',nb)
        normal.query('ROLLBACK;'); normal.close(); sessions.remove(normal)
        s = Session(e,'migration'); sessions.append(s)
        s.query('BEGIN READ ONLY;')
        before = s.snapshot(); c = counts(s)
        e.save('before.json',before); e.save('counts-before.json',c)
        common(e,before)
        e.check(all(v == 0 for k,v in c.items() if k != 'auth.schema_migrations'), 'S20 baseline empty application/auth data; migration metadata excepted')
        e.check(idle(s) == [], 'S23 no unrelated client sessions/transactions/lock waits')
        for table in ('cron.job','net.http_request_queue'):
            if s.query('SELECT to_regclass(' + quote(table) + ') IS NOT NULL;') == 't':
                e.check(s.query('SELECT count(*) FROM ' + table + ';') == '0','No pending background work: ' + table)
        e.check(len(before['history']) == 2 and len(nb['history']) == 10, 'S24 actual dedicated/normal history counts')
        s.query('ROLLBACK;')
        if args.apply:
            migration = args.apply.resolve()
            require(migration.parent == HERE.parent / 'migrations' and re.fullmatch(r'\d{14}_restrict_plaid_item_secrets_privileges.sql',migration.name), 'Migration location/name')
            require(migration.name[:14] > '20261128201742' and migration.read_text() == SQL, 'Exact reviewed migration SQL/order')
            require(len(list(migration.parent.glob('*.sql'))) == 11, 'Expected migration inventory')
            e.save('migration.json',dict(path=str(migration),sha256=hashlib.sha256(migration.read_bytes()).hexdigest(),sql=SQL))
            e.check(len(before['secret_acl']) == 32 and {a['grantee'] for a in before['secret_acl']} == {'postgres','service_role','anon','authenticated'} and all(a['grantor']=='postgres' and not a['grantable'] for a in before['secret_acl']), 'Audited excessive ACL present; postgres sole grantor')
            e.check(all(x['allowed'] for x in before['table_privileges']) and all(x['allowed'] for x in before['column_privileges']), 'Audited effective privileges present before REVOKE')
            guard(e)
            s.query('BEGIN;')
            require(s.query('SELECT system_identifier::text FROM pg_control_system();') == SYSTEM_ID,'Pre-write system identifier')
            require(s.snapshot() == {**before,'identity':{**before['identity'],'read_only':'off'}},'Pre-write metadata unchanged')
            require(counts(s) == c and idle(s) == [],'Pre-write inventory and sessions unchanged')
            s.query(migration.read_text())
            e.event('migration_executed_in_transaction')
        else:
            s.query('BEGIN;')
        after = s.snapshot(); e.save('transaction-after.json',after)
        hardened(e,after,before); preserved(e,before,after)
        locks = json.loads(s.query("SELECT coalesce(jsonb_agg(jsonb_build_object('type',locktype,'relation',relation::regclass::text,'mode',mode,'granted',granted) ORDER BY locktype,relation,mode),'[]') FROM pg_locks WHERE pid=pg_backend_pid();"))
        e.save('locks.json',locks)
        e.check(all(l['granted'] for l in locks),'S23 observed locks granted; no lock wait')
        runtime(s,e)
        e.check(counts(s) == c,'S20 inventory equality before commit')
        final_tx = s.snapshot(); hardened(e,final_tx,before); preserved(e,before,final_tx)
        if args.apply:
            commit_attempted = True
            s.query('COMMIT;'); committed=True; e.event('migration_commit_confirmed')
        else:
            s.query('ROLLBACK;')
        s.close(); sessions.remove(s)
        s = Session(e,'independent'); sessions.append(s)
        s.query('BEGIN READ ONLY;')
        durable = s.snapshot(); e.save('durable.json',durable)
        hardened(e,durable,before); preserved(e,before,durable)
        e.check(counts(s)==c and idle(s)==[], 'S20/S22 durable ACL and zero fixture/session leftovers')
        s.query('ROLLBACK; BEGIN;'); s.query(SQL)
        again=s.snapshot(); hardened(e,again,before); preserved(e,durable,again)
        e.check(counts(s)==c,'S21 idempotent exact SQL preserves data counts')
        s.query('COMMIT;'); s.close(); sessions.remove(s)
        s=Session(e,'final');sessions.append(s)
        s.query('BEGIN READ ONLY;'); last=s.snapshot(); e.save('final.json',last)
        hardened(e,last,before); preserved(e,before,last)
        e.check(counts(s)==c and idle(s)==[], 'S20 final empty data, leases, sessions and transactions')
        s.query('ROLLBACK;');s.close();sessions.remove(s)
        normal=Session(e,'normal-after',normal=True);sessions.append(normal)
        normal.query('BEGIN READ ONLY;');na=normal.snapshot();e.save('normal-after.json',na)
        e.check(nb==na,'S24 normal metadata/history/ACL unchanged; no data-content equality claim')
        normal.query('ROLLBACK;'); normal.close(); sessions.remove(normal)
        e.save('result.json',dict(status='PASS',checks=len(e.checks),migration='CONFIRMED_APPLIED' if committed else 'VERIFY_ONLY',fixtures='all rolled back'))
        print(f'F3 PostgreSQL: {len(e.checks)} assertions PASS; migration=' + ('CONFIRMED_APPLIED' if committed else 'VERIFY_ONLY'))
    except BaseException as exc:
        e.save('failure.json',dict(type=type(exc).__name__,message=str(exc),migration='CONFIRMED_APPLIED' if committed else ('COMMIT_OUTCOME_UNKNOWN' if commit_attempted else 'NOT_COMMITTED'),checks=e.checks))
        raise
    finally:
        for s in reversed(sessions):
            s.close()


if __name__ == '__main__':
    main()
