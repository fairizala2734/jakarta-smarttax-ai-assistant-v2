import { describe, expect, it, vi } from 'vitest';
import { AccountTrashService, TRASH_RETENTION_MS } from '../src/auth/account-trash.service';
import { AccountTrashWorker } from '../src/auth/account-trash.worker';
import { PgAuthRepository } from '../src/auth/auth.repository';
import { ConversationsService } from '../src/conversations/conversations.service';

const admin = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherAdmin = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const cycle = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const room = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const start = Date.UTC(2026, 0, 1);
const end = start + 720 * 3600000;
const auto = { mode: 'auto' as const, targetUserId: id, expectedCycleId: cycle };
const manual = { ...auto, mode: 'manual' as const, actorAdminId: admin, confirmUsername: 'demo', expectedConversationCount: 2 };

function fixture(now = end - 1) {
  const state = {
    revoked: [] as string[],
    conversations: new Map([[room, id], [cycle, admin]]),
    shares: new Map([['a', room], ['b', room], ['c', cycle]]),
    jobs: [
      ...['created', 'retry', 'active'].map(status => ({
        name: 'room-memory-summarize', status, data: { accountId: id, roomId: room },
      })),
      { name: 'room-memory-summarize', status: 'retry', data: { accountId: admin, roomId: room } },
      { name: 'unrelated', status: 'created', data: { accountId: id, roomId: room } },
    ],
    actor: 'admin', admins: 1, failure: '', conflict: false, missing: false,
    target: { id, email_normalized: 'demo@example.invalid', username: 'demo', role: 'user', status: 'disabled', password_hash: 'fixture',
      trash_previous_status: 'disabled', trashed_at: new Date(start) as Date | null,
      trash_purge_after: new Date(end), trash_cycle_id: cycle },
    history: new Map([[id, ['text-room', room]], [admin, [room]]]), removed: false,
  };

  const activeAdmins = () => [admin, otherAdmin].slice(0, state.admins);
  const adminSet = (sql: string, args: unknown[]) => {
    if (!sql.includes('target.role')) return activeAdmins();
    expect(args).toEqual([id]);
    return state.target.role === 'admin' && !state.removed ? activeAdmins() : [];
  };
  const query = vi.fn(async (sql: string, args: any[] = []) => {
    const rows = (...values: unknown[]) => ({ rows: values, rowCount: values.length });
    const normalized = sql.replace(/\s+/g, ' ').trim();
    if (state.failure && sql.includes(state.failure)) throw Error('simulation');
    if (sql.includes('information_schema')) return rows(...(state.missing ? [] : args[0].map((column_name: string) => ({ column_name }))));
    if (sql.startsWith('SELECT clock_timestamp')) return rows({ instant: new Date(now) });
    if (sql.includes('SELECT id, trash_cycle_id')) {
      expect(normalized).toContain('trash_purge_after <= clock_timestamp()');
      return !state.removed && state.target.trashed_at && state.target.trash_cycle_id &&
        +state.target.trash_purge_after <= now ? rows(state.target) : rows();
    }
    if (sql.includes('SELECT id FROM users')) return rows(...adminSet(sql, args).map(id => ({ id })));
    if (sql.includes('SELECT id, role')) return rows({ role: state.actor, status: 'active' });
    if (sql.includes('SELECT * FROM users')) return state.removed ? rows() : rows(state.target);
    if (sql.includes('SELECT sessions_json')) return rows({ sessions_json: state.history.get(args[0])?.map(id => ({ id })) });
    if (sql.includes('SELECT id::text')) return rows({ id: room });
    if (sql.includes('FROM room_memories') && state.conflict) return rows({});
    if (sql.includes('UPDATE users')) {
      state.target.trashed_at = args.length === 3 ? null : new Date(args[2]);
      if (args[3]) state.target.trash_purge_after = new Date(args[3]);
      state.target.trash_cycle_id = args[6];
      return rows(state.target);
    }
    if (sql.includes('DELETE FROM account_history_state')) state.history.delete(args[0]);
    if (/^UPDATE (sessions|account_action_tokens|account_invitations) /.test(normalized))
      state.revoked.push(normalized.split(' ')[1]);
    if (sql.includes('DELETE FROM shared_conversations')) {
      expect(normalized).toBe('DELETE FROM shared_conversations AS link USING conversations AS c WHERE link.conversation_id = c.id AND c.account_id = $1');
      for (const [key, cid] of state.shares)
        if (state.conversations.get(cid) === args[0]) state.shares.delete(key);
    }
    if (sql.includes('DELETE FROM conversations')) {
      expect(normalized).toBe('DELETE FROM conversations WHERE account_id = $1');
      for (const [cid, owner] of state.conversations)
        if (owner === args[0]) state.conversations.delete(cid);
    }
    if (sql.includes('DELETE FROM pgboss.job')) {
      expect(normalized).toBe("DELETE FROM pgboss.job WHERE name = 'room-memory-summarize' AND state IN ('created', 'retry') AND data->>'accountId' = $1");
      state.jobs = state.jobs.filter(job => job.name !== 'room-memory-summarize' ||
        job.data.accountId !== args[0] || !['created', 'retry'].includes(job.status));
    }
    if (sql.includes('DELETE FROM users')) state.removed = true;
    return { rows: [], rowCount: 1 };
  });
  // Separate connections, transaction-scoped locks. Only the target row is
  // mutated, so snapshot it after the lock wait, never at BEGIN.
  const locks = new Map<string, Promise<void>>();
  const traces: string[][] = [];
  const onWait = vi.fn();
  let beforeCommit: (() => Promise<void>) | undefined;
  let hold: (() => Promise<void>) | undefined;
  const db = { query, connect: async () => {
    const trace: string[] = [];
    traces.push(trace);
    const releases = new Map<string, () => void>();
    let snapshot: typeof state | undefined;
    return {
      query: async (sql: string, args: unknown[] = []) => {
        trace.push(sql.replace(/\s+/g, ' ').trim());
        if (sql.endsWith('FOR UPDATE')) {
          const keys = sql.startsWith('SELECT id FROM users') ? adminSet(sql, args) : [String(args[0])];
          for (const key of keys) {
            if (releases.has(key)) continue;
            while (locks.has(key)) {
              onWait(key);
              await locks.get(key);
            }
            locks.set(key, new Promise<void>(resolve => releases.set(key, resolve)));
            if (key === id) {
              snapshot = structuredClone(state);
              const pause = hold;
              hold = undefined;
              await pause?.();
            }
          }
        }
        if (/^(UPDATE|DELETE)/.test(sql)) expect(releases.has(id)).toBe(true);
        if (sql === 'COMMIT' && beforeCommit) {
          const pause = beforeCommit;
          beforeCommit = undefined;
          await pause();
        }
        if (sql === 'ROLLBACK' && snapshot) Object.assign(state, snapshot);
        if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          for (const [key, release] of releases) {
            locks.delete(key);
            release();
          }
          releases.clear();
          snapshot = undefined;
        }
        return query(sql, args);
      },
      release: () => expect(releases.size).toBe(0),
    };
  } };
  function pauseTarget(atCommit = false) {
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    if (atCommit) beforeCommit = () => gate;
    else hold = () => gate;
    return resume;
  }
  const boss = { createQueue: vi.fn(), work: vi.fn(), schedule: vi.fn(), send: vi.fn() };
  const queue = { isReady: () => true, getClient: () => boss };
  const service = new AccountTrashService(db as never, { record: vi.fn() } as never, queue as never);
  return { setTime: (ms: number) => { now = ms; }, state, query, service, boss, locks, traces, onWait, pauseTarget, worker: new AccountTrashWorker(service, queue as never) };
}

describe('AC5–6 Trash', () => {
  it('blocks incomplete schema, self, User, active, ambiguous and last admin', async () => {
    const { state, service } = fixture();
    state.target.trashed_at = null;
    state.missing = true;
    await expect(service.listTrashedUsers()).rejects.toThrow(/0014/);
    state.missing = false;
    await expect(service.moveToTrash(admin, admin)).rejects.toThrow(/sendiri/);
    state.actor = 'user';
    await expect(service.moveToTrash(admin, id)).rejects.toThrow(/Admin/);
    state.actor = 'admin';
    state.target.status = 'active';
    await expect(service.moveToTrash(admin, id)).rejects.toThrow(/dinonaktifkan/);
    state.target.password_hash = '';
    await expect(service.moveToTrash(admin, id)).rejects.toThrow(/ambigu/);
    state.target.status = 'disabled';
    state.target.role = 'admin';
    state.admins = 0;
    await expect(service.moveToTrash(admin, id)).rejects.toThrow(/terakhir/);
  });

  it('revokes sessions, tokens, invitations and schedules limited retries for a new cycle', async () => {
    const { state, service, boss, query } = fixture(start);
    state.target.trashed_at = null;
    const moved = await service.moveToTrash(admin, id);
    expect(TRASH_RETENTION_MS).toBe(end - start);
    expect(moved.user.conversation_count).toBe(2);
    expect(moved.user.trash_cycle_id).not.toBe(cycle);
    expect(boss.send).toHaveBeenCalledWith('account-trash-purge', expect.objectContaining({ userId: id }),
      expect.objectContaining({ retryLimit: 3, startAfter: new Date(end) }));
    for (const table of ['sessions', 'account_action_tokens', 'account_invitations'])
      expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE ' + table) && sql.includes('revoked_at'))).toBe(true);
    expect(await service.purgeAccountPermanently(auto)).toMatchObject({ reason: 'cycle_mismatch' });
  });

  it('restore wins before deadline, preserves text and UUID rooms without reviving sessions', async () => {
    const { service, state, query } = fixture();
    expect(await service.purgeAccountPermanently(auto)).toMatchObject({ reason: 'not_due_yet' });
    await expect(service.restoreFromTrash(admin, id, room)).rejects.toThrow(/Siklus/);
    expect((await service.restoreFromTrash(admin, id, cycle)).user.status).toBe('disabled');
    expect(await service.purgeAccountPermanently(auto)).toMatchObject({ reason: 'not_in_trash' });
    expect(state.history.get(id)).toEqual(['text-room', room]);
    expect(query.mock.calls.some(([sql]) => /UPDATE (sessions|account_action_tokens)/.test(sql))).toBe(false);
  });

  it.each([end, end + 1])('restart catches overdue rows at %i and duplicate jobs are safe', async now => {
    const { service, worker, state, boss } = fixture(now);
    await expect(service.restoreFromTrash(admin, id, cycle)).rejects.toThrow(/berakhir/);
    await worker.onApplicationBootstrap();
    expect(boss.work).toHaveBeenCalledTimes(2);
    expect(boss.schedule).toHaveBeenCalledOnce();
    expect(state.removed).toBe(true);
    await worker.handlePurgeJob({ userId: id, trashCycleId: cycle });
    await expect(service.restoreFromTrash(admin, id, cycle)).rejects.toThrow();
    expect(state.history.get(admin)).toEqual([room]);
  });

  it('requires exact confirmation and count, rolls back on failure then retries only target', async () => {
    const { state, service, query } = fixture();
    for (const mismatch of [{ confirmUsername: 'other' }, { expectedConversationCount: 1 }, { expectedCycleId: room }, { actorAdminId: id }])
      await expect(service.purgeAccountPermanently({ ...manual, ...mismatch })).rejects.toThrow();
    state.conflict = true;
    await expect(service.purgeAccountPermanently(manual)).rejects.toThrow(/memori/);
    state.conflict = false;
    state.failure = 'DELETE FROM users';
    await expect(service.purgeAccountPermanently(manual)).rejects.toThrow(/simulation/);
    expect(state.history.has(id)).toBe(true);
    state.failure = '';
    expect((await service.purgeAccountPermanently(manual)).purged).toBe(true);
    expect([...state.history.keys()]).toEqual([admin]);
    for (const [sql, args] of query.mock.calls) if (sql.includes('DELETE FROM')) {
      expect(sql).toContain('WHERE');
      expect(args?.[0]).toBe(id);
    }
  });

  it('late memory writes require a locked active owner and same room ownership', async () => {
    const query = vi.fn();
    const conversations = new ConversationsService({ query } as never, {} as never);
    await conversations['updateRoomMemory']('text-room', '', '', id);
    expect(query).not.toHaveBeenCalled();
    await conversations['updateRoomMemory'](room, '', '', id);
    const [sql, args] = query.mock.calls[0];
    expect(sql).toContain("status = 'active'");
    expect(sql).toContain('FOR SHARE');
    expect(sql).toContain('c.account_id = EXCLUDED.account_id');
    expect(args.slice(0, 2)).toEqual([room, id]);
  });
});

describe('AC5–6 transaction interleaving', () => {
  it('locks each active admin for admin targets in ID order', async () => {
    const { state, service, locks, pauseTarget } = fixture();
    state.target.role = 'admin';
    state.admins = 2;
    const resume = pauseTarget();
    const pending = service.purgeAccountPermanently(manual);
    try {
      await vi.waitFor(() => expect([...locks.keys()]).toEqual([admin, otherAdmin, id]));
    } finally { resume(); }
    expect((await pending).purged).toBe(true);
  });

  it.each(['move/move', 'purge/purge', 'restore/purge', 'purge/restore',
    'auto/purge', 'purge/auto', 'auto/auto', 'restore/auto', 'auto/restore'])('%s waits on target and rechecks after commit', async pair => {
    const [first, second] = pair.split('/');
    const crossingDeadline = pair === 'restore/auto';
    const { service, state, traces, pauseTarget, locks, onWait, boss, setTime, worker } =
      fixture(pair.includes('auto') && !crossingDeadline ? end : end - 1);
    state.admins = 2;
    if (pair === 'move/move') state.target.trashed_at = null;
    const run = (op: string, actor: string): Promise<unknown> => {
      if (op === 'move') return service.moveToTrash(actor, id);
      if (op === 'restore') return service.restoreFromTrash(actor, id, cycle);
      if (op === 'auto') return worker.handlePurgeJob({ userId: id, trashCycleId: cycle });
      return service.purgeAccountPermanently({ ...manual, actorAdminId: actor });
    };
    const resume = pauseTarget(crossingDeadline);
    const winner = run(first, admin);
    await vi.waitFor(() => {
      expect(locks.has(id)).toBe(true);
      if (crossingDeadline) expect(traces[0].at(-1)).toBe('COMMIT');
    });
    if (crossingDeadline) setTime(end);
    const loser = run(second, otherAdmin);
    const results = Promise.allSettled([winner, loser]);
    try {
      await vi.waitFor(() => expect(onWait.mock.calls).toEqual([[id]]));
      expect(traces).toHaveLength(2);
      expect(traces[1].at(-1)).toBe('SELECT * FROM users WHERE id = $1 FOR UPDATE');
      if (second !== 'auto') expect(locks.has(otherAdmin)).toBe(true);
      expect(traces[1].some(sql => /^(UPDATE|DELETE)/.test(sql))).toBe(false);
    } finally {
      resume();
    }
    expect((await results).map(r => r.status)).toEqual(['fulfilled', second === 'auto' ? 'fulfilled' : 'rejected']);
    expect(locks.size).toBe(0);
    expect(traces[1].at(-1)).toBe('ROLLBACK');
    expect(traces[1].some(sql => /^(UPDATE|DELETE)/.test(sql))).toBe(false);
    const trace = traces[0];
    expect(trace[0]).toBe('BEGIN');
    expect(trace.at(-1)).toBe('COMMIT');
    const targetLock = 'SELECT * FROM users WHERE id = $1 FOR UPDATE';
    expect(trace).toContain(targetLock);
    expect(trace.indexOf(targetLock)).toBeLessThan(trace.findIndex(sql => /^(UPDATE|DELETE)/.test(sql)));
    if (first === 'move') {
      expect(trace.map(sql => sql.split(' ').slice(0, 2).join(' '))).toEqual([
        'BEGIN', 'SELECT id', 'SELECT id,', 'SELECT *', 'SELECT 1', 'SELECT clock_timestamp()',
        'UPDATE users', 'UPDATE sessions', 'UPDATE account_action_tokens', 'UPDATE account_invitations',
        'SELECT sessions_json', 'SELECT id::text', 'COMMIT',
      ]);
      expect(boss.send).toHaveBeenCalledOnce();
    } else if (first === 'restore') {
      expect(trace).toEqual(['BEGIN', 'SELECT id, role, status, trashed_at FROM users WHERE id = $1 FOR UPDATE',
        targetLock, 'SELECT clock_timestamp() AS instant', expect.stringMatching(/^UPDATE users SET status = .*trashed_at = NULL/), 'COMMIT']);
      expect(state.target.trashed_at).toBeNull();
      expect(state.history.has(id)).toBe(true);
    } else {
      expect(state.removed).toBe(true);
      expect(state.history.has(id)).toBe(false);
    }
  });

  it('rolls back move after session and token revocation without scheduling a job', async () => {
    const { state, service, boss, traces } = fixture();
    state.target.trashed_at = null;
    state.failure = 'UPDATE account_invitations';
    const original = structuredClone(state);
    await expect(service.moveToTrash(admin, id)).rejects.toThrow('simulation');
    expect(traces[0].at(-1)).toBe('ROLLBACK');
    expect(traces[0].some(sql => sql.startsWith('UPDATE account_action_tokens'))).toBe(true);
    expect(state).toEqual(original);
    expect(boss.send).not.toHaveBeenCalled();
  });

  it.each([false, true])('delivers scheduled job and catches up after retry exhaustion=%s', async exhaust => {
    const { state, service, worker, boss, setTime, traces } = fixture(start);
    state.target.trashed_at = null;
    await worker.onApplicationBootstrap();
    await service.moveToTrash(admin, id);
    const [queue, payload, options] = boss.send.mock.calls[0];
    const deliver = boss.work.mock.calls.find(([name]) => name === queue)![1];
    const before = structuredClone(state);
    expect(options).toMatchObject({ startAfter: new Date(end), retryDelay: 60, retryLimit: 3 });
    let next = +options.startAfter;
    const attempts: number[] = [];
    const advance = async (instant: number) => {
      setTime(instant);
      if (instant < next) return;
      attempts.push(instant);
      try {
        await deliver([{ data: payload }]);
        next = Infinity;
      } catch (error) {
        expect((error as Error).message).toBe('simulation');
        expect(traces.at(-1)?.at(-1)).toBe('ROLLBACK');
        expect(state.shares).toEqual(before.shares);
        expect(state.jobs).toEqual(before.jobs);
        expect(state.history).toEqual(before.history);
        next = attempts.length > options.retryLimit ? Infinity : instant + options.retryDelay * 1000;
      }
    };
    await advance(end - 1);
    expect(attempts).toHaveLength(0);
    expect((await service.sweepDueTrashedAccounts()).processed).toBe(0);
    state.failure = 'DELETE FROM users';
    await advance(end);
    if (!exhaust) state.failure = '';
    await advance(end + 59999);
    expect(attempts).toEqual([end]);
    for (const seconds of [60, 120, 180, 240]) await advance(end + seconds * 1000);
    expect(attempts).toEqual(exhaust ? [end, end + 60000, end + 120000, end + 180000] : [end, end + 60000]);
    expect(state.removed).toBe(!exhaust);
    state.failure = '';
    setTime(end + 3600000);
    expect(await service.sweepDueTrashedAccounts()).toMatchObject({
      processed: exhaust ? 1 : 0, purged: exhaust ? 1 : 0, failed: 0,
    });
    expect(state.removed).toBe(true);
    expect((await service.sweepDueTrashedAccounts()).processed).toBe(0);
    expect(state.history.get(admin)).toEqual([room]);
  });

  it('purge removes only target shares and pending memory jobs, active writes wait for the owner lock', async () => {
    const { service, state, locks, pauseTarget } = fixture();
    const resume = pauseTarget();
    const purge = service.purgeAccountPermanently(manual);
    await vi.waitFor(() => expect(locks.has(id)).toBe(true));
    const active = state.jobs.find(job => job.status === 'active')!;
    const writes: string[] = [];
    const waiting: string[] = [];
    const query = async (text: string, params: unknown[]) => {
      const sql = text.replace(/\s+/g, ' ').trim();
      if (sql.startsWith('SELECT * FROM user_preferences')) return { rows: [] };
      if (sql.startsWith('SELECT revision,')) return { rows: [] };
      const memory = sql.startsWith('WITH owned AS');
      const owner = String(params[memory ? 1 : 0]);
      const prefs = sql.startsWith('INSERT INTO user_preferences');
      const history = sql.startsWith('INSERT INTO account_history_state');
      expect(prefs || history || memory).toBe(true);
      expect(sql).toMatch(/INSERT INTO .* SELECT .* FROM users WHERE id = \$[12].*to_jsonb\(users\)->>'trashed_at' IS NULL FOR SHARE ON CONFLICT/);
      if (memory) {
        expect(params[0]).toBe(owner === admin ? cycle : room);
        expect(sql).toContain("WHERE id = $2::text::uuid AND status = 'active'");
        expect(sql).toContain('WHERE c.account_id = EXCLUDED.account_id RETURNING id ) INSERT INTO room_memories');
        expect(sql).toContain('FROM owned ON CONFLICT (conversation_id)');
      }
      if (history) expect(sql).toContain("WHERE id = $1::text::uuid AND status = 'active'");
      if (prefs) expect(sql).toContain('WHERE id = $1 AND');
      const key = memory ? 'memory' : prefs ? 'preferences' : 'history';
      if (locks.has(owner)) {
        waiting.push(key);
        await locks.get(owner);
      }
      if (owner === id && (state.removed || state.target.trashed_at || state.target.status !== 'active')) return { rows: [] };
      writes.push(key);
      return { rows: [{ user_id: owner, theme: params[1], updated_at: new Date(start) }] };
    };
    const conversations = new ConversationsService({ query } as never, {} as never);
    const auth = new PgAuthRepository({ query } as never);
    const write = (owner: string) => Promise.allSettled([
      conversations['updateRoomMemory'](owner === admin ? cycle : active.data.roomId, '', '', owner),
      conversations.getHistory(owner, true),
      auth.upsertPreferences(owner, { theme: 'dark' }),
    ]);
    const pending = write(active.data.accountId);
    try {
      await vi.waitFor(() => expect(waiting.sort()).toEqual(['history', 'memory', 'preferences']));
      expect(writes).toEqual([]);
    } finally {
      resume();
    }
    expect((await purge).purged).toBe(true);
    const late = await pending;
    expect(late.map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
    expect((late[2] as PromiseRejectedResult).reason.message).toBe('Akun tidak tersedia.');
    expect(writes).toEqual([]);
    expect([...state.shares]).toEqual([['c', cycle]]);
    expect([...state.conversations]).toEqual([[cycle, admin]]);
    expect(state.jobs.map(j => [j.name, j.status, j.data.accountId])).toEqual([
      ['room-memory-summarize', 'active', id], ['room-memory-summarize', 'retry', admin], ['unrelated', 'created', id],
    ]);
    expect((await write(admin)).every(r => r.status === 'fulfilled')).toBe(true);
    expect(writes.sort()).toEqual(['history', 'memory', 'preferences']);
  });

  it('13E / AC2: 0015_quality_lab.sql user attribution FKs use ON DELETE SET NULL so permanent account purge never fails or deletes team cases', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sql = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'db', 'migrations', '0015_quality_lab.sql'),
      'utf8',
    );
    const userFkMatches = sql.match(/REFERENCES\s+users\(id\)[^,\n)]*/gi) || [];
    expect(userFkMatches.length).toBeGreaterThanOrEqual(8);
    for (const fk of userFkMatches) {
      expect(fk.toUpperCase()).toContain('ON DELETE SET NULL');
      expect(fk.toUpperCase()).not.toContain('ON DELETE CASCADE');
      expect(fk.toUpperCase()).not.toContain('ON DELETE RESTRICT');
    }
  });
});
