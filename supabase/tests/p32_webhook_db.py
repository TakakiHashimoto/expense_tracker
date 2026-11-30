#!/usr/bin/env python3
"""Real P32-WEBHOOK PostgreSQL verification, dedicated migration DB ONLY.

Run after applying the reviewed migration to the isolated test DB:
  python3 supabase/tests/p32_webhook_db.py
No DSN/env-file inputs, no normal application DB SQL, no HTTP or provider calls.
DB01 upgrade evidence is produced separately; this harness covers DB02–DB16.
Stdlib + Docker/psql only. SQL, snapshots, return values and lock observations
are written to /tmp/p32-webhook-db-trace.jsonl. Synthetic fixtures are cleaned
in finally; an unexpected SQL error fails the run rather than being swallowed.
"""
import copy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import queue
import subprocess
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

CONTAINER = 'supabase_db_bankos_migration_test'
TRACE = Path('/tmp/p32-webhook-db-trace.jsonl')
RESULTS = Path('/tmp/p32-webhook-db-results.json')
trace_lock = threading.Lock()


def emit(kind, **values):
    with trace_lock:
        with TRACE.open('a') as stream:
            stream.write(json.dumps(dict(kind=kind, **values), sort_keys=True) + '\n')


def check(ok, message):
    if not ok:
        raise AssertionError(message)


def isolated():
    # Explicitly select harmless fields; never capture Docker environment data.
    fmt = '{"id":{{json .Id}},"name":{{json .Name}},"labels":{{json .Config.Labels}},"ports":{{json .NetworkSettings.Ports}},"networks":{{json .NetworkSettings.Networks}},"mounts":{{json .Mounts}}}'
    def inspect(name):
        return json.loads(subprocess.check_output(['docker', 'inspect', '--format', fmt, name], text=True))
    target, normal = inspect(CONTAINER), inspect('supabase_db_expense_tracker')
    check(target['name'] == '/' + CONTAINER, 'Unexpected container')
    check(target['labels'].get('com.supabase.cli.project') == 'bankos_migration_test', 'Not a dedicated test project')
    check(target['labels'].get('com.supabase.cli.workdir', '').startswith('/tmp/bankos-migration-test.'), 'Unexpected project workdir')
    check(any(p['HostPort'] == '55322' for p in target['ports']['5432/tcp']), 'Unexpected test port')
    check(not set(target['networks']).intersection(normal['networks']), 'Shared application network')
    check(not {p['Source'] for p in target['mounts']}.intersection(p['Source'] for p in normal['mounts']), 'Shared application storage')
    peers = json.loads(subprocess.check_output(['docker', 'network', 'inspect', '--format', '{{json .Containers}}', 'supabase_network_bankos_migration_test'], text=True))
    check(set(peers) == {target['id']}, 'Other containers attached to test network')
    emit('isolation', container=CONTAINER, id=target['id'], port=55322, database='postgres', transport='docker exec + Unix socket', independent_storage=True)


class Session:
    def __init__(self, label):
        isolated()  # Verify target before each connection can perform writes.
        self.label, self.pid = label, None
        self.process = subprocess.Popen(['docker', 'exec', '-i', CONTAINER, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
        self.lines = queue.Queue()
        def read():
            for line in self.process.stdout:
                self.lines.put(line.rstrip('\n'))
            self.lines.put(None)
        threading.Thread(target=read, daemon=True).start()
        self.query("SET statement_timeout='12s'; SET lock_timeout='10s'; SET idle_in_transaction_session_timeout='30s'; SET default_transaction_isolation='read committed';")
        self.pid = int(self.query('SELECT pg_backend_pid();'))
        check(self.query('SELECT current_database();') == 'postgres', 'Wrong database')
        emit('connection', label=label, pid=self.pid, version=self.query('SHOW server_version;'), isolation=self.query('SHOW transaction_isolation;'))

    def query(self, sql, timeout=15):
        marker = 'done_' + uuid.uuid4().hex
        emit('query_start', session=self.label, pid=self.pid, sql=sql)
        self.process.stdin.write(sql + "\nSELECT '" + marker + "';\n")
        self.process.stdin.flush()
        output, deadline = [], time.monotonic() + timeout
        while True:
            line = self.lines.get(timeout=max(.01, deadline - time.monotonic()))
            if line is None:
                emit('query_error', session=self.label, output=output, process_exit=self.process.poll())
                raise RuntimeError('psql exited in ' + self.label + ': ' + '\n'.join(output))
            if line == marker:
                value = '\n'.join(output)
                emit('query_end', session=self.label, pid=self.pid, result=value)
                return value
            output.append(line)

    def close(self):
        if self.process.poll() is None:
            try:
                self.process.stdin.write('ROLLBACK;\n\\q\n')
                self.process.stdin.flush()
                self.process.wait(timeout=3)
            except (BrokenPipeError, subprocess.TimeoutExpired):
                self.process.terminate()
                self.process.wait(timeout=3)
        emit('connection_closed', session=self.label, pid=self.pid, process_exit=self.process.returncode)
        self.process.stdin.close()
        self.process.stdout.close()


def quote(value):
    if value is None:
        return 'NULL'
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, (list, dict)):
        value = json.dumps(value)
    return "'" + str(value).replace("'", "''") + "'"


def expected_error(sql, message, code='P0001'):
    # Only the specified SQLSTATE AND message are accepted. A missing failure
    # has a different SQLSTATE so it cannot satisfy its own exception handler.
    sql = sql.rstrip().rstrip(';')
    if sql.startswith('SELECT '):
        sql = 'PERFORM ' + sql[len('SELECT '):]
    return ("DO $$ BEGIN BEGIN " + sql +
            "; RAISE EXCEPTION USING ERRCODE='P3202',MESSAGE='Unexpected acceptance'; "
            "EXCEPTION WHEN SQLSTATE " + quote(code) + " THEN IF SQLERRM<>" + quote(message) +
            " THEN RAISE; END IF; END; END $$; SELECT 'rejected:" + code + "';")


class Fixture:
    def __init__(self, control, suffix):
        self.c = control
        self.run = 'p32-webhook-db-' + uuid.uuid4().hex + suffix
        self.user, self.item, self.account, self.token, self.other_token, self.txid, self.category = [str(uuid.uuid4()) for _ in range(7)]
        self.cursor = 'cursor-' + suffix

    def create(self):
        # All setup commits together; the real initialize RPC is also exercised.
        self.c.query(f"BEGIN; INSERT INTO auth.users(id,email) VALUES ('{self.user}','{self.run}@example.invalid');")
        result = json.loads(self.c.query(f"SELECT public.initialize_plaid_item('{self.user}','{self.run}','SYNTHETIC_NOT_A_PROVIDER_TOKEN',NULL,'Synthetic Institution',{quote(self.account_payload(100))},'2026-11-01Z');"))
        check(result['status'] == 'created', 'Initialization failed')
        self.item = result['item_id']
        self.account = self.c.query(f"SELECT id FROM public.accounts WHERE plaid_item_id='{self.item}';")
        self.c.query('COMMIT;')
        self.reset()

    def reset(self, status='error', error='ITEM_LOGIN_REQUIRED', cursor='default', token=None, expiry="clock_timestamp()+interval '10 minutes'"):
        if cursor == 'default':
            cursor = self.cursor
        self.c.query(f"""BEGIN;
        DELETE FROM public.transactions WHERE user_id='{self.user}';
        DELETE FROM public.categories WHERE user_id='{self.user}';
        INSERT INTO public.categories(id,user_id,kind,name) VALUES ('{self.category}','{self.user}','expense','Synthetic manual');
        UPDATE public.plaid_items SET status={quote(status)},last_sync_status='never_synced',last_sync_error={quote(error)},
          transactions_cursor={quote(cursor)},sync_lock_token='{token or self.token}',sync_lock_expires_at={expiry},
          last_sync_at='2026-11-01Z',updated_at='2026-11-01Z' WHERE id='{self.item}';
        UPDATE public.accounts SET current_balance=100,available_balance=90,balance_as_of='2026-11-01Z',name='Synthetic account',is_active=true WHERE id='{self.account}';
        INSERT INTO public.transactions(id,user_id,account_id,category_id,category_source,amount,merchant,note,plaid_item_id,plaid_transaction_id,pending,posted_date)
        VALUES ('{self.txid}','{self.user}','{self.account}','{self.category}','manual',-10,'Synthetic original','Synthetic note','{self.item}','{self.run}-old',false,'2026-11-01');
        COMMIT;""")

    def account_payload(self, balance=999):
        return [dict(plaid_account_id='synthetic-account', name='Synthetic updated', type='depository', currency='CAD', current_balance=balance, available_balance=balance-1)]

    def payload(self):
        return [dict(transaction_id=self.run+'-new',account_id='synthetic-account',amount=-52,pending=False,posted_date='2026-11-02',merchant='Synthetic new',category_kind='expense',category_name='Synthetic auto')]

    def rpc(self, kind, user=None, item=None, token=None, cursor='default', code='SYNC_FAILED', requires=False):
        args = [user or self.user,item or self.item,token or self.token,self.cursor if cursor == 'default' else cursor]
        if kind == 'failure':
            name='record_plaid_sync_failure'; args += [code,requires]
        elif kind == 'accounts':
            name='commit_plaid_accounts'; args += [self.account_payload(),'2026-11-02T00:00:00Z']
        else:
            name='commit_plaid_sync'; args += ['next-cursor',self.payload(),[],[]]
        return 'SELECT public.' + name + '(' + ','.join(quote(a) for a in args) + ');'

    def transition(self, kind, user=None, item=None):
        guard = "status='error' AND last_sync_error='ITEM_LOGIN_REQUIRED'" if kind == 'repair' else "status<>'revoked'"
        if kind == 'error':
            fields = "status='error',last_sync_status='failed',last_sync_error='ITEM_LOGIN_REQUIRED'"
        elif kind == 'repair':
            fields = "status='active',last_sync_error=NULL"
        else:
            fields = "status='revoked'"
        timestamp = quote(datetime.now(timezone.utc).isoformat())
        return f"UPDATE public.plaid_items SET {fields},updated_at={timestamp},sync_lock_token=NULL,sync_lock_expires_at=NULL WHERE id='{item or self.item}' AND user_id='{user or self.user}' AND {guard} RETURNING id;"

    def acquire(self, token=None, user=None, item=None):
        now = datetime.now(timezone.utc)
        expires = quote((now + timedelta(minutes=5)).isoformat())
        return f"UPDATE public.plaid_items SET sync_lock_token='{token or self.other_token}',sync_lock_expires_at={expires} WHERE id='{item or self.item}' AND user_id='{user or self.user}' AND status<>'revoked' AND (sync_lock_expires_at IS NULL OR sync_lock_expires_at<{quote(now.isoformat())}) RETURNING transactions_cursor,status,last_sync_error,plaid_item_id;"

    def unlock(self, user=None, item=None):
        return f"UPDATE public.plaid_items SET sync_lock_token=NULL,sync_lock_expires_at=NULL WHERE id='{item or self.item}' AND user_id='{user or self.user}' AND sync_lock_token='{self.token}' RETURNING id;"


def main():
    TRACE.write_text('')
    matrix = {f'DB{i:02}': dict(status='BLOCKED',reason='Not reached') for i in range(2,17)}
    sessions, fixtures = [], []
    pool = ThreadPoolExecutor(max_workers=1)
    try:
        for label in ('observer','holder','contender'):
            sessions.append(Session(label))
        control, holder, contender = sessions
        check(len({s.pid for s in sessions})==3,'Independent sessions required')
        check(control.query("SELECT count(*) FROM auth.users;")=='0','Dedicated DB contains users; refusing fixture writes')
        check(control.query("SELECT position('THEN i.last_sync_error' IN prosrc)>0 FROM pg_proc WHERE oid='public.record_plaid_sync_failure(uuid,uuid,uuid,text,text,boolean)'::regprocedure;")=='t','Reviewed upgrade not installed')
        for suffix in ('A','B'):
            f=Fixture(control,suffix); fixtures.append(f); f.create()
        f,g=fixtures
        holder.query('SET ROLE service_role;'); contender.query('SET ROLE service_role;')
        ids=','.join(quote(x.user) for x in fixtures)

        def snapshot(session=control, label='state'):
            data=json.loads(session.query(f"""SELECT jsonb_build_object(
            'items',(SELECT jsonb_agg(to_jsonb(i) ORDER BY id) FROM public.plaid_items i WHERE user_id IN ({ids})),
            'accounts',(SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM public.accounts a WHERE user_id IN ({ids})),
            'transactions',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM public.transactions t WHERE user_id IN ({ids})),
            'categories',(SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM public.categories c WHERE user_id IN ({ids})));"""))
            emit('snapshot',label=label,session=session.label,rows=data)
            return data

        def item(state): return next(i for i in state['items'] if i['id']==f.item)

        def exact_item_change(before,after,changes,timestamps=('updated_at',)):
            expected=copy.deepcopy(before); target=item(expected)
            target.update(changes)
            for field in timestamps:
                check(item(after)[field] is not None and item(after)[field]!=target[field],field+' was not updated')
                target[field]=item(after)[field]
            check(after==expected,'Unexpected row/financial/cross-user mutation')

        def transition_expected(before,after,kind):
            changes=dict(sync_lock_token=None,sync_lock_expires_at=None)
            if kind=='error': changes.update(status='error',last_sync_status='failed',last_sync_error='ITEM_LOGIN_REQUIRED')
            elif kind=='repair': changes.update(status='active',last_sync_error=None)
            else: changes.update(status='revoked')
            exact_item_change(before,after,changes)

        def blocked(label):
            deadline=time.monotonic()+5
            while time.monotonic()<deadline:
                row=json.loads(control.query(f"SELECT jsonb_build_object('pid',pid,'state',state,'wait_event_type',wait_event_type,'wait_event',wait_event,'blockers',pg_blocking_pids(pid)) FROM pg_stat_activity WHERE pid={contender.pid};"))
                if holder.pid in row['blockers'] and row['wait_event_type']=='Lock' and row['state']=='active':
                    emit('lock_wait',label=label,holder=holder.pid,waiter=contender.pid,evidence=row)
                    return
                time.sleep(.02)
            raise AssertionError('No real blocking observed: '+label)

        def case(number,body):
            name=f'DB{number:02}'; emit('case_start',case=name)
            try: body()
            except Exception as error:
                matrix[name]=dict(status='FAIL',reason=str(error)); emit('case_failed',case=name,error=str(error)); raise
            matrix[name]=dict(status='PASS'); emit('case_pass',case=name); print('PASS '+name,flush=True)

        def db02():
            for code in ('SYNC_FAILED','INSTITUTION_DOWN'):
                f.reset(); before=snapshot(label=code+' before')
                check(holder.query(f.rpc('failure',code=code))=='t','Sticky failure rejected')
                exact_item_change(before,snapshot(label=code+' after'),dict(status='error',last_sync_status='failed',last_sync_error='ITEM_LOGIN_REQUIRED'))
        case(2,db02)

        def db03():
            for status,error,code,requires in [('active',None,'SYNC_FAILED',False),('error','INSTITUTION_DOWN','SYNC_FAILED',False),('active',None,'ITEM_LOGIN_REQUIRED',True)]:
                f.reset(status=status,error=error); before=snapshot()
                check(holder.query(f.rpc('failure',code=code,requires=requires))=='t','Normal failure rejected')
                exact_item_change(before,snapshot(),dict(status='error' if requires else status,last_sync_status='failed',last_sync_error=code))
        case(3,db03)

        def recovered(before,after):
            check(item(after)['status']=='active' and item(after)['last_sync_status']=='succeeded' and item(after)['last_sync_error'] is None and item(after)['transactions_cursor']=='next-cursor','Recovery Item state')
            check(item(after)['sync_lock_token']==f.token and item(after)['sync_lock_expires_at']==item(before)['sync_lock_expires_at'],'Commit changed lease')
            check(after['accounts']==before['accounts'],'Transaction commit changed accounts')
            for t in before['transactions']:
                check(t in after['transactions'],'Existing transaction changed')
            new=[t for t in after['transactions'] if t['id'] not in {x['id'] for x in before['transactions']}]
            check(len(new)==1 and new[0]['user_id']==f.user and new[0]['amount']==-52 and new[0]['merchant']=='Synthetic new','Posted financial write')
            check(next(i for i in after['items'] if i['id']==g.item)==next(i for i in before['items'] if i['id']==g.item),'Other Item changed')
            categories=[c for c in after['categories'] if c['id'] not in {x['id'] for x in before['categories']}]
            check(len(categories)==1 and categories[0]['user_id']==f.user and categories[0]['name']=='Synthetic auto' and categories[0]['kind']=='expense','Automatic category ownership')
            tx=new[0]
            check(tx['account_id']==f.account and tx['plaid_item_id']==f.item and tx['plaid_transaction_id']==f.run+'-new' and tx['category_id']==categories[0]['id'] and tx['category_source']=='auto' and tx['posted_date']=='2026-11-02' and tx['pending'] is False and tx['is_removed'] is False,'Committed transaction fields')
            expected=copy.deepcopy(before)
            expected['categories']=sorted(expected['categories']+categories,key=lambda x:x['id'])
            expected['transactions']=sorted(expected['transactions']+new,key=lambda x:x['id'])
            exact_item_change(expected,after,dict(status='active',last_sync_status='succeeded',last_sync_error=None,transactions_cursor='next-cursor'),timestamps=('updated_at','last_sync_at'))

        def db04():
            f.reset(); before=snapshot()
            check(holder.query(f.rpc('sync'))=='','Void commit return mismatch')
            recovered(before,snapshot())
        case(4,db04)

        def db05():
            f.reset(status='active',error=None); before=snapshot()
            check(holder.query(f.transition('error'))==f.item,'Error transition missing')
            transition_expected(before,snapshot(),'error')
        case(5,db05)

        def db06():
            f.reset(); before=snapshot(); check(holder.query(f.transition('repair'))==f.item,'Repair missing'); transition_expected(before,snapshot(),'repair')
            for status,error,user,target in [('active',None,f.user,f.item),('revoked','ITEM_LOGIN_REQUIRED',f.user,f.item),('error','SYNC_FAILED',f.user,f.item),('error','ITEM_LOGIN_REQUIRED',g.user,f.item),('error','ITEM_LOGIN_REQUIRED',f.user,str(uuid.uuid4()))]:
                f.reset(status=status,error=error); before=snapshot()
                check(holder.query(f.transition('repair',user=user,item=target))=='','Invalid repair affected row')
                check(snapshot()==before,'Invalid repair changed state')
        case(6,db06)

        def db07():
            f.reset(); before=snapshot(); check(holder.query(f.transition('revoke'))==f.item,'Revoke missing'); transition_expected(before,snapshot(),'revoke')
        case(7,db07)

        def db08():
            f.reset(status='revoked'); before=snapshot()
            for command in [f.transition('repair'),f.transition('error'),f.acquire()]:
                check(holder.query(command)=='','Revoked UPDATE accepted')
            for kind in ('failure','accounts'):
                check(holder.query(f.rpc(kind))=='f','Revoked RPC accepted')
            check(holder.query(expected_error(f.rpc('sync'),'Cannot sync a revoked Plaid Item'))=='rejected:P0001','Revoked sync accepted')
            check(snapshot()==before,'Revoked state/financial/cursor changed')
        case(8,db08)

        def stale(kind,label):
            for transition in ('error','repair','revoke'):
                f.reset(); before=snapshot()
                holder.query('BEGIN;'+f.transition(transition)); expected=snapshot(holder)
                transition_expected(before,expected,transition)
                sql=expected_error(f.rpc(kind),'Sync lease is no longer valid') if kind=='sync' else f.rpc(kind,code='ITEM_LOGIN_REQUIRED',requires=True)
                pending=pool.submit(contender.query,sql)
                blocked(label+' '+transition); holder.query('COMMIT;')
                check(pending.result(5)==('rejected:P0001' if kind=='sync' else 'f'),'Stale RPC accepted')
                check(snapshot()==expected,'Stale worker changed committed snapshot')
        case(9,lambda:stale('sync','DB09'))
        case(10,lambda:stale('accounts','DB10'))
        case(11,lambda:stale('failure','DB11'))

        def db12():
            for transition in ('error','repair'):
                f.reset(); holder.query('BEGIN;'+f.transition(transition))
                check(bool(holder.query(f.acquire())),'Replacement lease not acquired')
                expected=snapshot(holder)
                pending=pool.submit(contender.query,f.unlock()); blocked('DB12 '+transition)
                holder.query('COMMIT;'); check(pending.result(5)=='','Stale unlock affected row')
                check(snapshot()==expected and item(expected)['sync_lock_token']==f.other_token,'Replacement lease lost')
        case(12,db12)

        def db13():
            f.reset(expiry="clock_timestamp()+interval '3 seconds'"); before=snapshot()
            holder.query(f"BEGIN; SELECT id FROM public.plaid_items WHERE id='{f.item}' FOR UPDATE;")
            pending=pool.submit(contender.query,f.rpc('failure')); blocked('DB13 expiry')
            check(control.query(f"SELECT sync_lock_expires_at>clock_timestamp() FROM public.plaid_items WHERE id='{f.item}';")=='t','Expired before observed wait')
            control.query(f"SELECT pg_sleep(GREATEST(0,EXTRACT(EPOCH FROM(sync_lock_expires_at-clock_timestamp())))+.05) FROM public.plaid_items WHERE id='{f.item}';")
            check(control.query(f"SELECT sync_lock_expires_at<=clock_timestamp() FROM public.plaid_items WHERE id='{f.item}';")=='t','DB expiry not reached')
            holder.query('COMMIT;'); check(pending.result(5)=='f','Expired waiter accepted')
            check(snapshot()==before,'Expired waiter changed rows')
        case(13,db13)

        def db14():
            stale('sync','DB14A webhook first')
            # B: successful financial commit remains; repair predicate is
            # rechecked after wait and does not overwrite an already-active Item.
            for transition in ('error','repair','revoke'):
                f.reset(); before=snapshot(); holder.query('BEGIN;'+f.rpc('sync')); committed=snapshot(holder); recovered(before,committed)
                pending=pool.submit(contender.query,f.transition(transition)); blocked('DB14B '+transition)
                holder.query('COMMIT;'); result=pending.result(5); after=snapshot()
                if transition=='repair': check(result=='' and after==committed,'Repair overwrote active commit')
                else: check(result==f.item,'Webhook lost'); transition_expected(committed,after,transition)
            # C: rollback of invalidation restores the original usable lease.
            for transition in ('error','repair','revoke'):
                f.reset(); before=snapshot(); holder.query('BEGIN;'+f.transition(transition))
                pending=pool.submit(contender.query,f.rpc('sync')); blocked('DB14C '+transition)
                holder.query('ROLLBACK;'); check(pending.result(5)=='','Valid worker rejected after rollback')
                recovered(before,snapshot())
            # D: both account and transaction writes occurred inside worker's
            # transaction, then roll back while a legitimate webhook is waiting.
            f.reset(); before=snapshot()
            holder.query('BEGIN;'); check(holder.query(f.rpc('accounts'))=='t','Account commit failed')
            holder.query(f.rpc('sync')); uncommitted=snapshot(holder)
            check(uncommitted['accounts']!=before['accounts'] and uncommitted['transactions']!=before['transactions'] and uncommitted['categories']!=before['categories'],'Rollback did not exercise prior financial writes')
            pending=pool.submit(contender.query,f.transition('error')); blocked('DB14D worker rollback')
            holder.query('ROLLBACK;'); check(pending.result(5)==f.item,'Waiting webhook lost')
            transition_expected(before,snapshot(),'error')
            # E: revocation wins in BOTH real lock acquisition orders.
            for first,second in [('revoke','repair'),('repair','revoke')]:
                f.reset(); before=snapshot(); holder.query('BEGIN;'+f.transition(first)); held=snapshot(holder)
                pending=pool.submit(contender.query,f.transition(second)); blocked('DB14E '+first+' then '+second)
                holder.query('COMMIT;'); result=pending.result(5); after=snapshot()
                if second=='repair': check(result=='' and after==held,'Repair resurrected revoked Item')
                else: check(result==f.item,'Revocation lost'); transition_expected(held,after,'revoke')
                check(item(after)['status']=='revoked','Final Item not revoked')
        case(14,db14)

        def db15():
            scenarios=['wrong-user','unknown-item','wrong-token','expired','wrong-cursor','null-mismatch','revoked']
            for name in scenarios:
                for kind in ('failure','accounts','sync'):
                    f.reset(status='revoked' if name=='revoked' else 'error',expiry="clock_timestamp()-interval '1 second'" if name=='expired' else "clock_timestamp()+interval '10 minutes'")
                    args={}
                    if name=='wrong-user':args['user']=g.user
                    if name=='unknown-item':args['item']=str(uuid.uuid4())
                    if name=='wrong-token':args['token']=f.other_token
                    if name=='wrong-cursor':args['cursor']='different-cursor'
                    if name=='null-mismatch':args['cursor']=None
                    before=snapshot(); sql=f.rpc(kind,**args)
                    if kind=='sync':
                        msg='Plaid Item not found' if name in ('wrong-user','unknown-item') else 'Sync lease is no longer valid' if name in ('wrong-token','expired') else 'Cannot sync a revoked Plaid Item' if name=='revoked' else 'Sync cursor changed'
                        check(holder.query(expected_error(sql,msg))=='rejected:P0001','Invalid sync accepted')
                    else:check(holder.query(sql)=='f','Invalid RPC accepted')
                    check(snapshot()==before,'Rejected '+name+' '+kind+' changed state')
            for kind in ('failure','accounts','sync'):
                f.reset(cursor=None); before=snapshot()
                check(holder.query(f.rpc(kind,cursor=None))==('' if kind=='sync' else 't'),'Valid NULL cursor rejected')
                after=snapshot(); check(next(i for i in after['items'] if i['id']==g.item)==next(i for i in before['items'] if i['id']==g.item),'Cross-user write')
                if kind=='failure':exact_item_change(before,after,dict(last_sync_status='failed'))
                if kind=='sync':recovered(before,after)
                if kind=='accounts':
                    expected=copy.deepcopy(before)
                    account=next(a for a in expected['accounts'] if a['id']==f.account)
                    account.update(name='Synthetic updated',current_balance=999,available_balance=998,balance_as_of='2026-11-02T00:00:00+00:00')
                    check(after==expected,'Account commit changed unexpected fields or other user data')
            for user,target in [(g.user,f.item),(f.user,str(uuid.uuid4()))]:
                f.reset(); before=snapshot()
                for transition in ('error','repair','revoke'):
                    check(holder.query(f.transition(transition,user=user,item=target))=='','Cross-owner transition')
                check(holder.query(f.acquire(user=user,item=target))=='','Cross-owner lease')
                check(holder.query(f.unlock(user=user,item=target))=='','Cross-owner unlock')
                check(snapshot()==before,'Cross-owner conditional UPDATE changed state')
        case(15,db15)

        def db16():
            f.reset(); before=snapshot()
            signatures=['record_plaid_sync_failure(uuid,uuid,uuid,text,text,boolean)','commit_plaid_sync(uuid,uuid,uuid,text,text,jsonb,jsonb,jsonb)','commit_plaid_accounts(uuid,uuid,uuid,text,jsonb,timestamptz)','initialize_plaid_item(uuid,text,text,text,text,jsonb,timestamptz)']
            for sig in signatures:
                check(control.query(f"SELECT NOT has_function_privilege('anon','public.{sig}','EXECUTE') AND NOT has_function_privilege('authenticated','public.{sig}','EXECUTE') AND has_function_privilege('service_role','public.{sig}','EXECUTE');")=='t','RPC effective ACL')
                check(control.query(f"SELECT NOT prosecdef AND provolatile='v' AND proconfig=ARRAY['search_path=\"\"'] AND NOT EXISTS(SELECT FROM aclexplode(proacl) WHERE grantee=0 AND privilege_type='EXECUTE') FROM pg_proc WHERE oid='public.{sig}'::regprocedure;")=='t','RPC security properties')
            for role in ('anon','authenticated'):
                holder.query('RESET ROLE; SET ROLE '+role+';')
                check(holder.query('SELECT current_user;')==role,'Role not switched')
                holder.query(f"SELECT set_config('request.jwt.claim.sub','{f.user}',false);")
                check(holder.query(expected_error(f.rpc('failure'),'permission denied for function record_plaid_sync_failure','42501'))=='rejected:42501','Unprivileged RPC accepted')
                for table,column in [('plaid_items','status'),('accounts','current_balance'),('transactions','amount')]:
                    for statement in [f'UPDATE public.{table} SET {column}={column};',f'DELETE FROM public.{table};',f"INSERT INTO public.{table}(id) VALUES (gen_random_uuid());"]:
                        check(holder.query(expected_error(statement,'permission denied for table '+table,'42501'))=='rejected:42501','Protected write accepted')
                    check(control.query(f"SELECT NOT has_table_privilege('{role}','public.{table}','INSERT') AND NOT has_table_privilege('{role}','public.{table}','UPDATE') AND NOT has_table_privilege('{role}','public.{table}','DELETE');")=='t','Table ACL changed')
                if role=='anon':
                    check(holder.query(expected_error('SELECT * FROM public.transactions;','permission denied for table transactions','42501'))=='rejected:42501','Anon financial read accepted')
                else:
                    for table in ('plaid_items','accounts','transactions'):
                        check(holder.query(f"SELECT count(*)=1 AND bool_and(user_id='{f.user}') FROM public.{table};")=='t','Owner SELECT isolation failed: '+table)
                    check(holder.query(f"UPDATE public.transactions SET category_source='manual' WHERE user_id='{g.user}' RETURNING id;")=='','Cross-user category update accepted')
                    check(holder.query(f"UPDATE public.transactions SET category_id=NULL,category_source='manual' WHERE id='{f.txid}' RETURNING id;")==f.txid,'Owned permitted category edit rejected')
                    for column in ('amount','plaid_pending_transaction_id','plaid_pending_reconciled_at','is_removed','user_id'):
                        check(control.query(f"SELECT NOT has_column_privilege('authenticated','public.transactions','{column}','UPDATE');")=='t','Protected column writable')
                    check(control.query("SELECT has_column_privilege('authenticated','public.transactions','category_id','UPDATE') AND has_column_privilege('authenticated','public.transactions','category_source','UPDATE');")=='t','Category grants lost')
                after=snapshot(); expected=copy.deepcopy(before)
                if role=='authenticated': next(t for t in expected['transactions'] if t['id']==f.txid)['category_id']=None
                check(after==expected,'Unauthorized writes changed state')
                holder.query('RESET ROLE; SET ROLE service_role;')
            check(holder.query(f.rpc('failure'))=='t','Valid service_role failure RPC denied')
            check(control.query("SELECT bool_and(relrowsecurity) FROM pg_class WHERE oid IN ('public.transactions'::regclass,'public.plaid_items'::regclass,'public.accounts'::regclass);")=='t','RLS disabled')
        case(16,db16)
    finally:
        # Closing both workers releases locks/rolls back even on failed assertions.
        for s in reversed(sessions): s.close()
        pool.shutdown(wait=True,cancel_futures=True)
        if fixtures:
            cleanup=Session('cleanup')
            try:
                ids=','.join(quote(f.user) for f in fixtures)
                cleanup.query(f"""BEGIN; DELETE FROM public.transactions WHERE user_id IN ({ids});
                DELETE FROM public.accounts WHERE user_id IN ({ids}); DELETE FROM public.categories WHERE user_id IN ({ids});
                DELETE FROM public.plaid_item_secrets WHERE plaid_item_id IN (SELECT id FROM public.plaid_items WHERE user_id IN ({ids}));
                DELETE FROM public.plaid_items WHERE user_id IN ({ids}); DELETE FROM auth.users WHERE id IN ({ids}); COMMIT;""")
                remaining=cleanup.query("SELECT (SELECT count(*) FROM auth.users)+(SELECT count(*) FROM public.plaid_items)+(SELECT count(*) FROM public.accounts)+(SELECT count(*) FROM public.transactions)+(SELECT count(*) FROM public.categories)+(SELECT count(*) FROM public.plaid_item_secrets);")
                check(remaining=='0','Fixture cleanup incomplete')
                emit('cleanup',status='PASS',remaining_rows=0); print('PASS fixture cleanup',flush=True)
            finally:cleanup.close()
        RESULTS.write_text(json.dumps(matrix,indent=2))
    check(all(x['status']=='PASS' for x in matrix.values()),'Incomplete matrix')


if __name__=='__main__': main()
