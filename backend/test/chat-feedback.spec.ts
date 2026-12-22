import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { requiresCsrfProtection, resolveRoutePolicy } from '../src/auth/access-policy';
import {
  ChatFeedbackService,
  FEEDBACK_NEGATIVE_CATEGORIES,
  FEEDBACK_NOTICE_VERSION,
  computeMessageFingerprint,
  detectSensitiveFeedbackText,
  redactSensitiveFeedbackText,
} from '../src/quality/chat-feedback.service';

interface MockUser {
  id: string;
  role: 'user' | 'admin';
  status: string;
  trashed_at: string | null;
}

interface MockFeedbackItem {
  id: string;
  vote: 'up' | 'down';
  category: string | null;
  comment: string | null;
  question_text: string | null;
  answer_text: string | null;
  text_excluded: boolean;
  text_exclusion_reason: string | null;
  theme: string;
  origin: 'user' | 'internal_admin';
  answer_version: string;
  answer_version_source: string;
  submit_app_version: string;
  build_id: string;
  corpus_version: string;
  notice_version: string;
  revision: number;
  clicked_at: Date;
  created_at: Date;
  updated_at: Date;
}

interface MockFeedbackLink {
  feedback_id: string;
  owner_user_id: string;
  room_id: string;
  message_id: string;
  message_content_hash: string;
  created_at: Date;
}

function createMockFeedbackDb(opts?: { schemaReady?: boolean }) {
  let schemaReady = opts?.schemaReady ?? true;
  const users = new Map<string, MockUser>();
  const histories = new Map<string, unknown[]>();
  const items = new Map<string, MockFeedbackItem>();
  const links = new Map<string, MockFeedbackLink>();

  const runQuery = async (sql: string, params: unknown[] = []) => {
    const norm = sql.replace(/\s+/g, ' ').trim();

    if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes("to_regclass('public.chat_feedback_items')")) {
      return {
        rows: [
          {
            items_tbl: schemaReady ? 'chat_feedback_items' : null,
            links_tbl: schemaReady ? 'chat_feedback_links' : null,
          },
        ],
        rowCount: 1,
      };
    }

    if (norm.startsWith('SELECT role, status,')) {
      const uid = String(params[0]);
      const u = users.get(uid);
      return { rows: u ? [u] : [], rowCount: u ? 1 : 0 };
    }

    if (norm.startsWith('DELETE FROM chat_feedback_items WHERE clicked_at <=')) {
      const cutoff = new Date(String(params[0])).getTime();
      let removed = 0;
      for (const [id, item] of Array.from(items.entries())) {
        if (item.clicked_at.getTime() <= cutoff) {
          items.delete(id);
          links.delete(id);
          removed += 1;
        }
      }
      return { rows: [], rowCount: removed };
    }

    if (norm.startsWith('SELECT sessions_json FROM account_history_state')) {
      const uid = String(params[0]);
      const sessions = histories.get(uid);
      return { rows: sessions ? [{ sessions_json: sessions }] : [], rowCount: sessions ? 1 : 0 };
    }

    // Lookup existing feedback by (owner_user_id, room_id, message_id)
    if (norm.includes('WHERE l.owner_user_id = $1::text::uuid AND l.room_id = $2 AND l.message_id = $3')) {
      const [ownerId, roomId, messageId, cutoffIso] = params as [string, string, string, string];
      const cutoff = new Date(cutoffIso).getTime();
      for (const link of links.values()) {
        if (
          link.owner_user_id === ownerId &&
          link.room_id === roomId &&
          link.message_id === messageId
        ) {
          const item = items.get(link.feedback_id);
          if (item && item.clicked_at.getTime() > cutoff) {
            return { rows: [{ ...item, ...link }], rowCount: 1 };
          }
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // Lookup existing feedback by (id, owner_user_id)
    if (norm.includes('WHERE i.id = $1::uuid AND l.owner_user_id = $2::text::uuid')) {
      const [id, ownerId, cutoffIso] = params as [string, string, string];
      const cutoff = new Date(cutoffIso).getTime();
      const link = links.get(id);
      const item = items.get(id);
      if (link && item && link.owner_user_id === ownerId && item.clicked_at.getTime() > cutoff) {
        return { rows: [{ ...item, ...link }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // INSERT chat_feedback_items
    if (norm.startsWith('INSERT INTO chat_feedback_items')) {
      const [
        id,
        vote,
        question_text,
        answer_text,
        text_excluded,
        text_exclusion_reason,
        theme,
        origin,
        answer_version,
        answer_version_source,
        submit_app_version,
        notice_version,
        clickedIso,
      ] = params as [
        string,
        'up' | 'down',
        string | null,
        string | null,
        boolean,
        string | null,
        string,
        'user' | 'internal_admin',
        string,
        string,
        string,
        string,
        string,
      ];
      const ts = new Date(clickedIso);
      items.set(id, {
        id,
        vote,
        category: null,
        comment: null,
        question_text,
        answer_text,
        text_excluded,
        text_exclusion_reason,
        theme,
        origin,
        answer_version,
        answer_version_source,
        submit_app_version,
        build_id: 'unknown',
        corpus_version: 'unknown',
        notice_version,
        revision: 1,
        clicked_at: ts,
        created_at: ts,
        updated_at: ts,
      });
      return { rows: [], rowCount: 1 };
    }

    // INSERT chat_feedback_links
    if (norm.startsWith('INSERT INTO chat_feedback_links')) {
      const [feedback_id, owner_user_id, room_id, message_id, message_content_hash, createdIso] =
        params as [string, string, string, string, string, string];
      links.set(feedback_id, {
        feedback_id,
        owner_user_id,
        room_id,
        message_id,
        message_content_hash,
        created_at: new Date(createdIso),
      });
      return { rows: [], rowCount: 1 };
    }

    // UPDATE vote only (opposite vote via submitFeedback)
    if (norm.startsWith('UPDATE chat_feedback_items SET vote = $1, category = NULL, comment = NULL')) {
      const [vote, updatedIso, id] = params as ['up' | 'down', string, string];
      const item = items.get(id);
      if (!item) return { rows: [], rowCount: 0 };
      item.vote = vote;
      item.category = null;
      item.comment = null;
      item.revision += 1;
      item.updated_at = new Date(updatedIso);
      return { rows: [{ revision: item.revision, updated_at: item.updated_at }], rowCount: 1 };
    }

    // UPDATE vote/category/comment (updateFeedback)
    if (norm.startsWith('UPDATE chat_feedback_items SET vote = $1, category = $2, comment = $3')) {
      const [vote, category, comment, updatedIso, id] = params as [
        'up' | 'down',
        string | null,
        string | null,
        string,
        string,
      ];
      const item = items.get(id);
      if (!item) return { rows: [], rowCount: 0 };
      item.vote = vote;
      item.category = category;
      item.comment = comment;
      item.revision += 1;
      item.updated_at = new Date(updatedIso);
      return { rows: [{ revision: item.revision, updated_at: item.updated_at }], rowCount: 1 };
    }

    // listMyFeedback
    if (norm.includes('WHERE l.owner_user_id = $1::text::uuid AND i.clicked_at > $2')) {
      const [ownerId, cutoffIso] = params as [string, string];
      const cutoff = new Date(cutoffIso).getTime();
      const rows = Array.from(links.values())
        .filter((l) => l.owner_user_id === ownerId)
        .map((l) => {
          const item = items.get(l.feedback_id);
          return item && item.clicked_at.getTime() > cutoff ? { ...item, ...l } : null;
        })
        .filter((r): r is MockFeedbackItem & MockFeedbackLink => Boolean(r))
        .sort((a, b) => b.clicked_at.getTime() - a.clicked_at.getTime());
      return { rows, rowCount: rows.length };
    }

    // withdrawFeedback
    if (norm.startsWith('DELETE FROM chat_feedback_items i USING chat_feedback_links l')) {
      const [id, ownerId] = params as [string, string];
      const link = links.get(id);
      if (!link || link.owner_user_id !== ownerId) {
        return { rows: [], rowCount: 0 };
      }
      links.delete(id);
      items.delete(id);
      return { rows: [{ id }], rowCount: 1 };
    }

    // Helper for admin filter matching
    const filterItems = (whereSql: string, qParams: unknown[]) => {
      const cutoff = new Date(String(qParams[0])).getTime();
      let list = Array.from(items.values()).filter((i) => i.clicked_at.getTime() > cutoff);
      const clauses = whereSql.split(' AND ').slice(1);
      clauses.forEach((clause, idx) => {
        const val = qParams[idx + 1];
        if (clause.startsWith('answer_version =')) {
          list = list.filter((i) => i.answer_version === val);
        } else if (clause.startsWith('theme =')) {
          list = list.filter((i) => i.theme === val);
        } else if (clause.startsWith('vote =')) {
          list = list.filter((i) => i.vote === val);
        } else if (clause.startsWith('origin =')) {
          list = list.filter((i) => i.origin === val);
        }
      });
      return list;
    };

    // Admin summary GROUP BY
    if (norm.startsWith('SELECT vote, origin, category, COUNT(*)::text AS cnt FROM chat_feedback_items')) {
      const m = norm.match(/WHERE (.+) GROUP BY/);
      const matched = filterItems(m ? m[1] : 'clicked_at > $1', params);
      const grouped = new Map<string, { vote: string; origin: string; category: string | null; cnt: number }>();
      for (const row of matched) {
        const k = `${row.vote}|${row.origin}|${row.category ?? '__NULL__'}`;
        const cur = grouped.get(k);
        if (cur) cur.cnt += 1;
        else grouped.set(k, { vote: row.vote, origin: row.origin, category: row.category, cnt: 1 });
      }
      const rows = Array.from(grouped.values()).map((g) => ({ ...g, cnt: String(g.cnt) }));
      return { rows, rowCount: rows.length };
    }

    // Admin paginated list
    if (norm.startsWith('SELECT id, clicked_at, updated_at, theme, answer_version, answer_version_source, submit_app_version, origin, vote, category, comment,')) {
      const m = norm.match(/WHERE (.+) ORDER BY/);
      const limit = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);
      const matched = filterItems(m ? m[1] : 'clicked_at > $1', params.slice(0, -2)).sort(
        (a, b) => b.clicked_at.getTime() - a.clicked_at.getTime() || b.id.localeCompare(a.id),
      );
      const sliced = matched.slice(offset, offset + limit);
      return { rows: sliced, rowCount: sliced.length };
    }

    // Admin facets
    if (norm.startsWith('SELECT DISTINCT answer_version, theme FROM chat_feedback_items')) {
      const cutoff = new Date(String(params[0])).getTime();
      const rows = Array.from(items.values())
        .filter((i) => i.clicked_at.getTime() > cutoff)
        .map((i) => ({ answer_version: i.answer_version, theme: i.theme }));
      return { rows, rowCount: rows.length };
    }

    // Admin detail
    if (norm.startsWith('SELECT id, clicked_at, updated_at, theme, answer_version, answer_version_source, submit_app_version, build_id, corpus_version')) {
      const [id, cutoffIso] = params as [string, string];
      const cutoff = new Date(cutoffIso).getTime();
      const item = items.get(id);
      if (item && item.clicked_at.getTime() > cutoff) {
        return { rows: [item], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    throw new Error(`Unexpected mock SQL: ${norm}`);
  };

  const client = {
    query: vi.fn(runQuery),
    release: vi.fn(),
  };

  const pool = {
    query: vi.fn(runQuery),
    connect: vi.fn(async () => client),
  };

  return {
    pool,
    users,
    histories,
    items,
    links,
    setSchemaReady: (ready: boolean) => {
      schemaReady = ready;
    },
    purgeUserCascade: (userId: string) => {
      users.delete(userId);
      for (const [fid, link] of Array.from(links.entries())) {
        if (link.owner_user_id === userId) {
          links.delete(fid);
          items.delete(fid); // models trg_chat_feedback_links_cleanup_item
        }
      }
    },
  };
}

describe('Tahap 2 (JST-20261222-005) — Roomchat Feedback, Privacy v1.2 & Admin Feedback Inbox', () => {
  const user1Id = '11111111-1111-4111-8111-111111111111';
  const user2Id = '22222222-2222-4222-8222-222222222222';
  const admin1Id = '33333333-3333-4333-8333-333333333333';
  const admin2Id = '44444444-4444-4444-8444-444444444444';
  const trashedId = '55555555-5555-4555-8555-555555555555';

  it('AC3: migration 0016_chat_feedback.sql is additive, transactional, idempotent, independent of 0015, and cascades on purge', () => {
    const sqlPath = path.join(__dirname, '../src/db/migrations/0016_chat_feedback.sql');
    const sql = fs.readFileSync(sqlPath, 'utf8');
    const sqlBody = sql.replace(/--[^\n]*/g, '');
    expect(sqlBody).toContain('BEGIN;');
    expect(sqlBody).toContain('COMMIT;');
    expect(sqlBody).toContain('CREATE TABLE IF NOT EXISTS chat_feedback_items');
    expect(sqlBody).toContain('CREATE TABLE IF NOT EXISTS chat_feedback_links');
    expect(sqlBody).toContain('UNIQUE (owner_user_id, room_id, message_id)');
    expect(sqlBody).toContain('REFERENCES users(id) ON DELETE CASCADE');
    expect(sqlBody).toContain('REFERENCES chat_feedback_items(id) ON DELETE CASCADE');
    expect(sqlBody).toContain('trg_chat_feedback_links_cleanup_item');
    expect(sqlBody).not.toContain('quality_cases');
    expect(sqlBody).not.toContain('document_chunks');
  });

  it('AC2: access-policy enforces authenticated + CSRF for /api/feedback* and admin-only for /api/admin/feedback*', () => {
    expect(resolveRoutePolicy('POST', '/api/feedback')).toBe('authenticated');
    expect(resolveRoutePolicy('GET', '/api/feedback/mine')).toBe('authenticated');
    expect(resolveRoutePolicy('PATCH', '/api/feedback/abc')).toBe('authenticated');
    expect(resolveRoutePolicy('DELETE', '/api/feedback/abc')).toBe('authenticated');
    expect(resolveRoutePolicy('GET', '/api/admin/feedback')).toBe('admin');
    expect(resolveRoutePolicy('GET', '/api/admin/feedback/abc')).toBe('admin');

    expect(requiresCsrfProtection('POST', '/api/feedback')).toBe(true);
    expect(requiresCsrfProtection('PATCH', '/api/feedback/abc')).toBe(true);
    expect(requiresCsrfProtection('DELETE', '/api/feedback/abc')).toBe(true);
    expect(requiresCsrfProtection('GET', '/api/feedback/mine')).toBe(false);
    expect(requiresCsrfProtection('GET', '/api/admin/feedback')).toBe(false);
  });

  it('AC1 & AC3: supports 1-click 👍/👎 without category/comment, idempotent retries, vote switch, 7 categories, revision conflict, withdrawal, and 503 pre-migration', async () => {
    const db = createMockFeedbackDb();
    db.users.set(user1Id, { id: user1Id, role: 'user', status: 'active', trashed_at: null });
    db.users.set(user2Id, { id: user2Id, role: 'user', status: 'active', trashed_at: null });
    db.users.set(admin1Id, { id: admin1Id, role: 'admin', status: 'active', trashed_at: null });
    db.users.set(admin2Id, { id: admin2Id, role: 'admin', status: 'active', trashed_at: null });

    const ansUp = 'Tarif PBB-P2 rumah tinggal mengikuti ketentuan Perda Nomor 1 Tahun 2024.';
    const ansDown = 'Simulasi sintetis S11: NJOP 2 miliar dengan denda 2 bulan.';
    db.histories.set(user1Id, [
      {
        id: 'room_1',
        theme: 'PBB-P2',
        messages: [
          { id: 'u1', role: 'user', content: 'Berapa tarif PBB-P2 rumah tinggal?' },
          { id: 'a1', role: 'assistant', content: ansUp, appVersion: '2.0.0' },
          { id: 'u2', role: 'user', content: 'Hitung PBB NJOP 2 miliar tanpa keterlambatan' },
          { id: 'a2', role: 'assistant', content: ansDown }, // legacy/no appVersion -> unknown
          { id: 'u3', role: 'user', content: 'Sedang streaming?' },
          { id: 'a3', role: 'assistant', content: 'parsial...', isStreaming: true },
          { id: 'u4', role: 'user', content: 'Pertanyaan sinkron?' },
          { id: 'a4', role: 'assistant', content: 'Jawaban asli tersimpan.' },
        ],
      },
    ]);

    const svc = new ChatFeedbackService(db.pool as never);
    const t0 = new Date('2026-12-22T05:00:00.000Z');

    // 1. 1-click 👍 without category/comment
    const fbUp = await svc.submitFeedback(
      user1Id,
      {
        room_id: 'room_1',
        message_id: 'a1',
        vote: 'up',
        notice_version: FEEDBACK_NOTICE_VERSION,
        message_fingerprint: computeMessageFingerprint(ansUp),
      },
      t0,
    );
    expect(fbUp.vote).toBe('up');
    expect(fbUp.category).toBeNull();
    expect(fbUp.comment).toBeNull();
    expect(fbUp.answer_version).toBe('2.0.0');
    expect(fbUp.answer_version_source).toBe('client_metadata');
    expect(fbUp.revision).toBe(1);

    // Idempotent retry does NOT duplicate
    const fbUpRetry = await svc.submitFeedback(
      user1Id,
      {
        room_id: 'room_1',
        message_id: 'a1',
        vote: 'up',
        notice_version: FEEDBACK_NOTICE_VERSION,
        message_fingerprint: computeMessageFingerprint(ansUp),
      },
      t0,
    );
    expect(fbUpRetry.id).toBe(fbUp.id);
    expect(db.items.size).toBe(1);

    // 2. 1-click 👎 without category/comment -> stays NULL (NEVER auto-filled as 'Lainnya')
    //    and legacy message without appVersion stays 'unknown'
    const fbDown = await svc.submitFeedback(
      user1Id,
      {
        room_id: 'room_1',
        message_id: 'a2',
        vote: 'down',
        notice_version: FEEDBACK_NOTICE_VERSION,
        message_fingerprint: computeMessageFingerprint(ansDown),
      },
      t0,
    );
    expect(fbDown.vote).toBe('down');
    expect(fbDown.category).toBeNull();
    expect(fbDown.comment).toBeNull();
    expect(fbDown.answer_version).toBe('unknown');
    expect(fbDown.answer_version_source).toBe('unknown');

    // 3. Test all 7 negative categories + stale revision conflict
    let rev = fbDown.revision;
    for (const cat of FEEDBACK_NEGATIVE_CATEGORIES) {
      const updated = await svc.updateFeedback(
        user1Id,
        fbDown.id,
        { expected_revision: rev, category: cat, comment: `Catatan uji ${cat}` },
        t0,
      );
      expect(updated.category).toBe(cat);
      rev = updated.revision;
    }
    await expect(
      svc.updateFeedback(user1Id, fbDown.id, { expected_revision: 1, comment: 'stale' }, t0),
    ).rejects.toThrow(ConflictException);

    // 4. Switch vote (down -> up) clears old category/comment on same row (no duplicate)
    const switched = await svc.updateFeedback(
      user1Id,
      fbDown.id,
      { expected_revision: rev, vote: 'up' },
      t0,
    );
    expect(switched.vote).toBe('up');
    expect(switched.category).toBeNull();
    expect(switched.comment).toBeNull();
    expect(db.items.size).toBe(2);

    // 5. Streaming message or changed fingerprint is rejected
    await expect(
      svc.submitFeedback(
        user1Id,
        {
          room_id: 'room_1',
          message_id: 'a3',
          vote: 'up',
          notice_version: FEEDBACK_NOTICE_VERSION,
          message_fingerprint: computeMessageFingerprint('parsial...'),
        },
        t0,
      ),
    ).rejects.toThrow(ConflictException);

    await expect(
      svc.submitFeedback(
        user1Id,
        {
          room_id: 'room_1',
          message_id: 'a4',
          vote: 'up',
          notice_version: FEEDBACK_NOTICE_VERSION,
          message_fingerprint: computeMessageFingerprint('jawaban berbeda'),
        },
        t0,
      ),
    ).rejects.toThrow(ConflictException);

    // 6. Owner sees feedback in /mine even after deleting room from history; other user cannot withdraw
    db.histories.set(user1Id, []);
    const mine = await svc.listMyFeedback(user1Id, t0);
    expect(mine.items.length).toBe(2);

    await expect(svc.withdrawFeedback(user2Id, fbDown.id, t0)).rejects.toThrow(NotFoundException);
    const withdrawn = await svc.withdrawFeedback(user1Id, fbDown.id, t0);
    expect(withdrawn).toEqual({ withdrawn: true, id: fbDown.id });
    expect(db.items.has(fbDown.id)).toBe(false);
    expect(db.links.has(fbDown.id)).toBe(false);

    // Late PATCH after withdrawal MUST NOT revive item
    await expect(
      svc.updateFeedback(user1Id, fbDown.id, { expected_revision: switched.revision, comment: 'late' }, t0),
    ).rejects.toThrow(NotFoundException);

    // 7. Pre-migration 0016 -> clear 503 ServiceUnavailableException
    db.setSchemaReady(false);
    await expect(svc.listMyFeedback(user1Id, t0)).rejects.toThrow(ServiceUnavailableException);
    await expect(svc.listAdminFeedback(admin1Id, {}, t0)).rejects.toThrow(ServiceUnavailableException);
  });

  it('AC2: blocks spoofing, extra keys, sensitive comments (preserving vote), excludes both Q&A texts when either side is risky/oversized, and hides private IDs from admins', async () => {
    const db = createMockFeedbackDb();
    db.users.set(user1Id, { id: user1Id, role: 'user', status: 'active', trashed_at: null });
    db.users.set(admin1Id, { id: admin1Id, role: 'admin', status: 'active', trashed_at: null });
    db.users.set(trashedId, {
      id: trashedId,
      role: 'user',
      status: 'active',
      trashed_at: '2026-12-20T00:00:00.000Z',
    });

    const ansSens = 'Untuk cek SPPT silakan akses Pajak Online resmi.';
    const ansAddr = 'Silakan datang ke kantor pelayanan pajak daerah setempat.';
    const ansLong = 'A'.repeat(16050);
    db.histories.set(user1Id, [
      {
        id: 'room_priv',
        theme: 'PBB-P2',
        messages: [
          { id: 'u_nop', role: 'user', content: 'Cek NOP saya 31.71.010.001.001-0001.0 dong' },
          { id: 'a_nop', role: 'assistant', content: ansSens },
          { id: 'u_addr', role: 'user', content: 'Rumah saya di Jl. Merdeka No. 12 RT 01/RW 02 bagaimana PBB-nya?' },
          { id: 'a_addr', role: 'assistant', content: ansAddr },
          { id: 'u_long', role: 'user', content: 'Jelaskan panjang' },
          { id: 'a_long', role: 'assistant', content: ansLong },
        ],
      },
    ]);

    const svc = new ChatFeedbackService(db.pool as never);
    const t0 = new Date('2026-12-22T05:00:00.000Z');

    // Sensitive detectors
    expect(detectSensitiveFeedbackText('NIK 3171010101900001')).toBeTruthy();
    expect(detectSensitiveFeedbackText('NOP 31-71-010-001-001-0001-0')).toBeTruthy();
    expect(detectSensitiveFeedbackText('NPWP 01.234.567.8-901.000')).toBeTruthy();
    expect(detectSensitiveFeedbackText('hubungi saya di user@example.com')).toBeTruthy();
    expect(detectSensitiveFeedbackText('WA 0812-3456-7890')).toBeTruthy();
    expect(detectSensitiveFeedbackText('Jl. Merdeka No. 12 RT 01/RW 02')).toBeTruthy();
    expect(detectSensitiveFeedbackText('<script>alert(1)</script>')).toBeTruthy();

    // Spoofing origin/role or extra keys rejected
    await expect(
      svc.submitFeedback(
        user1Id,
        {
          room_id: 'room_priv',
          message_id: 'a_nop',
          vote: 'up',
          notice_version: FEEDBACK_NOTICE_VERSION,
          message_fingerprint: computeMessageFingerprint(ansSens),
          origin: 'internal_admin',
        },
        t0,
      ),
    ).rejects.toThrow(BadRequestException);

    // Wrong notice version rejected
    await expect(
      svc.submitFeedback(
        user1Id,
        {
          room_id: 'room_priv',
          message_id: 'a_nop',
          vote: 'up',
          notice_version: '1.1',
          message_fingerprint: computeMessageFingerprint(ansSens),
        },
        t0,
      ),
    ).rejects.toThrow(BadRequestException);

    // Trashed account rejected
    await expect(svc.listMyFeedback(trashedId, t0)).rejects.toThrow(ForbiddenException);
    // Regular user cannot read admin inbox
    await expect(svc.listAdminFeedback(user1Id, {}, t0)).rejects.toThrow(ForbiddenException);

    // Clear-boundary NOP in question is redacted while preserving safe context and hiding raw NOP from DB/admin
    const fbNop = await svc.submitFeedback(
      user1Id,
      {
        room_id: 'room_priv',
        message_id: 'a_nop',
        vote: 'down',
        notice_version: FEEDBACK_NOTICE_VERSION,
        message_fingerprint: computeMessageFingerprint(ansSens),
      },
      t0,
    );
    expect(fbNop.text_excluded).toBe(false);
    const detailNop = await svc.getAdminFeedbackDetail(admin1Id, fbNop.id, t0);
    expect(detailNop.question_text).toBe('Cek NOP saya [NOP disamarkan] dong');
    expect(detailNop.answer_text).toBe(ansSens);
    expect(JSON.stringify(detailNop)).not.toContain('31.71.010.001.001-0001.0');
    expect(JSON.stringify(detailNop)).not.toContain('room_priv');
    expect(JSON.stringify(detailNop)).not.toContain(user1Id);
    expect(JSON.stringify(detailNop)).not.toContain('a_nop');

    // Unredactable street address in question still excludes BOTH question and answer while preserving vote
    const fbSens = await svc.submitFeedback(
      user1Id,
      {
        room_id: 'room_priv',
        message_id: 'a_addr',
        vote: 'down',
        notice_version: FEEDBACK_NOTICE_VERSION,
        message_fingerprint: computeMessageFingerprint(ansAddr),
      },
      t0,
    );
    expect(fbSens.text_excluded).toBe(true);
    const detailSens = await svc.getAdminFeedbackDetail(admin1Id, fbSens.id, t0);
    expect(detailSens.question_text).toBeNull();
    expect(detailSens.answer_text).toBeNull();
    expect(detailSens.text_excluded).toBe(true);
    expect(JSON.stringify(detailSens)).not.toContain('room_priv');
    expect(JSON.stringify(detailSens)).not.toContain(user1Id);
    expect(JSON.stringify(detailSens)).not.toContain('a_addr');

    // Oversized answer (>16000) excludes both texts instead of silently truncating
    const fbLong = await svc.submitFeedback(
      user1Id,
      {
        room_id: 'room_priv',
        message_id: 'a_long',
        vote: 'up',
        notice_version: FEEDBACK_NOTICE_VERSION,
        message_fingerprint: computeMessageFingerprint(ansLong),
      },
      t0,
    );
    expect(fbLong.text_excluded).toBe(true);
    expect(fbLong.text_exclusion_reason).toBe('too_long');

    // Sensitive or >500 comment rejected WITHOUT losing saved vote
    await expect(
      svc.updateFeedback(
        user1Id,
        fbSens.id,
        { expected_revision: fbSens.revision, comment: 'Hubungi 081234567890 untuk koreksi' },
        t0,
      ),
    ).rejects.toThrow(BadRequestException);
    await expect(
      svc.updateFeedback(
        user1Id,
        fbSens.id,
        { expected_revision: fbSens.revision, comment: 'x'.repeat(501) },
        t0,
      ),
    ).rejects.toThrow(BadRequestException);
    expect(db.items.get(fbSens.id)?.vote).toBe('down');
  });

  it('AC3 & AC4: computes cross-page summary (3 👍 + 1 👎 uncategorized = 4, 75%/25%), separates user vs internal_admin, enforces 90-day retention & account purge cascade', async () => {
    const db = createMockFeedbackDb();
    db.users.set(user1Id, { id: user1Id, role: 'user', status: 'active', trashed_at: null });
    db.users.set(admin1Id, { id: admin1Id, role: 'admin', status: 'active', trashed_at: null });
    db.users.set(admin2Id, { id: admin2Id, role: 'admin', status: 'active', trashed_at: null });

    const mkAns = (i: number) => `Jawaban sintetis ${i} sesuai Perda Nomor 1 Tahun 2024.`;
    db.histories.set(user1Id, [
      {
        id: 'room_u1',
        theme: 'PBB-P2',
        messages: [
          { id: 'uq1', role: 'user', content: 'Pertanyaan PBB 1?' },
          { id: 'ua1', role: 'assistant', content: mkAns(1), appVersion: '2.0.0' },
          { id: 'uq2', role: 'user', content: 'Pertanyaan PBB 2?' },
          { id: 'ua2', role: 'assistant', content: mkAns(2), appVersion: '2.0.0' },
          { id: 'uq3', role: 'user', content: 'Konfirmasi dokumen hilang sintetis S07?' },
          { id: 'ua3', role: 'assistant', content: mkAns(3) },
        ],
      },
    ]);
    db.histories.set(admin1Id, [
      {
        id: 'room_a1',
        theme: 'BPHTB',
        messages: [
          { id: 'aq1', role: 'user', content: 'Uji internal BPHTB?' },
          { id: 'aa1', role: 'assistant', content: mkAns(4), appVersion: '2.0.0' },
        ],
      },
    ]);

    const svc = new ChatFeedbackService(db.pool as never);
    const t0 = new Date('2026-12-22T05:00:00.000Z');

    // Empty state -> 0% / 0%
    const emptyRes = await svc.listAdminFeedback(admin1Id, {}, t0);
    expect(emptyRes.summary.total_count).toBe(0);
    expect(emptyRes.summary.up_percent).toBe(0);
    expect(emptyRes.summary.down_percent).toBe(0);

    // 3 👍 (2 user + 1 internal_admin) + 1 👎 (user, no category)
    await svc.submitFeedback(user1Id, { room_id: 'room_u1', message_id: 'ua1', vote: 'up', notice_version: FEEDBACK_NOTICE_VERSION, message_fingerprint: computeMessageFingerprint(mkAns(1)) }, t0);
    await svc.submitFeedback(user1Id, { room_id: 'room_u1', message_id: 'ua2', vote: 'up', notice_version: FEEDBACK_NOTICE_VERSION, message_fingerprint: computeMessageFingerprint(mkAns(2)) }, t0);
    await svc.submitFeedback(user1Id, { room_id: 'room_u1', message_id: 'ua3', vote: 'down', notice_version: FEEDBACK_NOTICE_VERSION, message_fingerprint: computeMessageFingerprint(mkAns(3)) }, t0);
    await svc.submitFeedback(admin1Id, { room_id: 'room_a1', message_id: 'aa1', vote: 'up', notice_version: FEEDBACK_NOTICE_VERSION, message_fingerprint: computeMessageFingerprint(mkAns(4)) }, t0);

    // Two active admins see identical summary across pages (pageSize=2)
    const resAdmin1 = await svc.listAdminFeedback(admin1Id, { page: 1, pageSize: 2 }, t0);
    const resAdmin2 = await svc.listAdminFeedback(admin2Id, { page: 1, pageSize: 2 }, t0);
    expect(resAdmin1.items.length).toBe(2);
    expect(resAdmin1.total_pages).toBe(2);
    expect(resAdmin1.summary).toEqual(resAdmin2.summary);
    expect(resAdmin1.summary.total_count).toBe(4);
    expect(resAdmin1.summary.up_count).toBe(3);
    expect(resAdmin1.summary.up_percent).toBe(75);
    expect(resAdmin1.summary.down_count).toBe(1);
    expect(resAdmin1.summary.down_percent).toBe(25);
    expect(resAdmin1.summary.uncategorized_negative_count).toBe(1);
    expect(resAdmin1.summary.negative_categories.find((c) => c.category === 'Lainnya')?.count).toBe(0);
    expect(resAdmin1.summary.origin_counts).toEqual({ user: 3, internal_admin: 1 });

    // Combined filter: version=unknown + theme=PBB-P2 + vote=down
    const filtered = await svc.listAdminFeedback(
      admin1Id,
      { answerVersion: 'unknown', theme: 'PBB-P2', vote: 'down' },
      t0,
    );
    expect(filtered.summary.total_count).toBe(1);
    expect(filtered.items[0].answer_version).toBe('unknown');

    // Account purge cascades all items owned by user1Id while keeping admin1Id item
    db.purgeUserCascade(user1Id);
    const afterPurge = await svc.listAdminFeedback(admin1Id, {}, t0);
    expect(afterPurge.summary.total_count).toBe(1);
    expect(afterPurge.items[0].origin).toBe('internal_admin');

    // 90-day retention: at t0 + 90 days, remaining item is excluded and physically purged
    const t90 = new Date(t0.getTime() + 90 * 24 * 60 * 60 * 1000);
    const after90 = await svc.listAdminFeedback(admin1Id, {}, t90);
    expect(after90.summary.total_count).toBe(0);
    expect(db.items.size).toBe(0);
  });

  it('Revisi Tahap 2 AC3 & AC4: redacts clear-boundary identifiers in Q&A pairs, preserves tax amounts/years/articles/citations, excludes mixed/unredactable risks, and enforces notice_version 1.3', async () => {
    expect(FEEDBACK_NOTICE_VERSION).toBe('1.3');

    const db = createMockFeedbackDb();
    db.users.set(user1Id, { id: user1Id, role: 'user', status: 'active', trashed_at: null });
    db.users.set(admin1Id, { id: admin1Id, role: 'admin', status: 'active', trashed_at: null });

    // Record INSERT params to verify raw identifiers never reach DB text columns
    const insertParamsLog: unknown[][] = [];
    const origConnect = db.pool.connect.bind(db.pool);
    const wrappedPool = {
      ...db.pool,
      connect: async () => {
        const client = await origConnect();
        const origQ = client.query.bind(client);
        return {
          ...client,
          query: async (sql: string, params?: unknown[]) => {
            if (sql.replace(/\s+/g, ' ').trim().startsWith('INSERT INTO chat_feedback_items')) {
              insertParamsLog.push([...(params || [])]);
            }
            return origQ(sql, params);
          },
        };
      },
    };

    const qEmail = 'Email saya pengujian@example.invalid, bagaimana cara mengajukan keberatan PBB-P2?';
    const aEmail =
      'Untuk keberatan PBB-P2 sesuai Perda Nomor 1 Tahun 2024 Pasal 15 dengan NJOP Rp 1.500.000.000 [1], jangan kirim melalui PENGUJIAN@EXAMPLE.INVALID atau pengujian@example.invalid.';
    const qMulti =
      'Hubungi +62 812-3456-7890, NIK 3171-0101-0190-0001, NPWP 01.234.567.8-901.000 untuk tarif 0,5% tahun 2024 [2].';
    const aMulti =
      'Tarif PBB-P2 tetap 0,5% sesuai Perda 1 Tahun 2024 Pasal 34 [2]; kontak 081234567890 tidak diperlukan.';
    const qAnswerOnly = 'Bagaimana prosedur mutasi SPPT PBB-P2?';
    const aAnswerOnly = 'Jangan mencantumkan NOP 31-71-010-001-001-0001-0 atau email cs.pajak@example.invalid.';
    const qMixedToken = 'Email saya pengujian@example.invalid dengan token Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456';
    const aMixedToken = 'Jangan bagikan token autentikasi Anda.';
    const qMixedAddr = 'Email saya pengujian@example.invalid, alamat Jl. Sudirman No. 12 RT 01/RW 02.';
    const aMixedAddr = 'Silakan ajukan melalui kanal resmi.';
    const qOnlyEmail = 'pengujian@example.invalid';
    const aOnlyEmail = 'Silakan tuliskan pertanyaan pajak Anda.';

    const originalHistory = [
      {
        id: 'room_redact',
        theme: 'PBB-P2',
        messages: [
          { id: 'q1', role: 'user', content: qEmail },
          { id: 'a1', role: 'assistant', content: aEmail, appVersion: '2.0.0' },
          { id: 'q2', role: 'user', content: qMulti },
          { id: 'a2', role: 'assistant', content: aMulti, appVersion: '2.0.0' },
          { id: 'q3', role: 'user', content: qAnswerOnly },
          { id: 'a3', role: 'assistant', content: aAnswerOnly, appVersion: '2.0.0' },
          { id: 'q4', role: 'user', content: qMixedToken },
          { id: 'a4', role: 'assistant', content: aMixedToken, appVersion: '2.0.0' },
          { id: 'q5', role: 'user', content: qMixedAddr },
          { id: 'a5', role: 'assistant', content: aMixedAddr, appVersion: '2.0.0' },
          { id: 'q6', role: 'user', content: qOnlyEmail },
          { id: 'a6', role: 'assistant', content: aOnlyEmail, appVersion: '2.0.0' },
        ],
      },
    ];
    const historySnapshot = JSON.stringify(originalHistory);
    db.histories.set(user1Id, originalHistory);

    const svc = new ChatFeedbackService(wrappedPool as never);
    const t0 = new Date('2026-12-22T07:00:00.000Z');

    // Old notice_version 1.2 is rejected for new submissions
    await expect(
      svc.submitFeedback(
        user1Id,
        {
          room_id: 'room_redact',
          message_id: 'a1',
          vote: 'up',
          notice_version: '1.2',
          message_fingerprint: computeMessageFingerprint(aEmail),
        },
        t0,
      ),
    ).rejects.toThrow(BadRequestException);

    // 1. AC3 exact example + repeated/uppercase email in answer + safe tax context preserved
    const fb1 = await svc.submitFeedback(
      user1Id,
      {
        room_id: 'room_redact',
        message_id: 'a1',
        vote: 'up',
        notice_version: '1.3',
        message_fingerprint: computeMessageFingerprint(aEmail),
      },
      t0,
    );
    expect(fb1.text_excluded).toBe(false);
    const d1 = await svc.getAdminFeedbackDetail(admin1Id, fb1.id, t0);
    expect(d1.question_text).toBe(
      'Email saya [email disamarkan], bagaimana cara mengajukan keberatan PBB-P2?',
    );
    expect(d1.answer_text).toBe(
      'Untuk keberatan PBB-P2 sesuai Perda Nomor 1 Tahun 2024 Pasal 15 dengan NJOP Rp 1.500.000.000 [1], jangan kirim melalui [email disamarkan] atau [email disamarkan].',
    );
    const list1 = await svc.listAdminFeedback(admin1Id, {}, t0);
    expect(list1.items[0].question_snippet).toBe(
      'Email saya [email disamarkan], bagaimana cara mengajukan keberatan PBB-P2?',
    );
    // INSERT params must NEVER contain raw email
    expect(JSON.stringify(insertParamsLog[0])).not.toMatch(/pengujian@example\.invalid/i);

    // 2. Multiple identifiers + varied separators + safe numbers/articles/citations preserved
    const fb2 = await svc.submitFeedback(
      user1Id,
      {
        room_id: 'room_redact',
        message_id: 'a2',
        vote: 'down',
        notice_version: '1.3',
        message_fingerprint: computeMessageFingerprint(aMulti),
      },
      t0,
    );
    expect(fb2.text_excluded).toBe(false);
    const d2 = await svc.getAdminFeedbackDetail(admin1Id, fb2.id, t0);
    expect(d2.question_text).toBe(
      'Hubungi [telepon disamarkan], NIK [NIK disamarkan], NPWP [NPWP disamarkan] untuk tarif 0,5% tahun 2024 [2].',
    );
    expect(d2.answer_text).toBe(
      'Tarif PBB-P2 tetap 0,5% sesuai Perda 1 Tahun 2024 Pasal 34 [2]; kontak [telepon disamarkan] tidak diperlukan.',
    );
    expect(JSON.stringify(insertParamsLog[1])).not.toContain('812-3456-7890');
    expect(JSON.stringify(insertParamsLog[1])).not.toContain('3171-0101-0190-0001');
    expect(JSON.stringify(insertParamsLog[1])).not.toContain('01.234.567.8-901.000');

    // 3. Answer-only sensitive identifier is redacted too
    const fb3 = await svc.submitFeedback(
      user1Id,
      {
        room_id: 'room_redact',
        message_id: 'a3',
        vote: 'up',
        notice_version: '1.3',
        message_fingerprint: computeMessageFingerprint(aAnswerOnly),
      },
      t0,
    );
    const d3 = await svc.getAdminFeedbackDetail(admin1Id, fb3.id, t0);
    expect(d3.question_text).toBe(qAnswerOnly);
    expect(d3.answer_text).toBe(
      'Jangan mencantumkan NOP [NOP disamarkan] atau email [email disamarkan].',
    );

    // 4. AC4 mixed risky cases (email + token, email + address) still exclude BOTH texts
    const fb4 = await svc.submitFeedback(
      user1Id,
      {
        room_id: 'room_redact',
        message_id: 'a4',
        vote: 'down',
        notice_version: '1.3',
        message_fingerprint: computeMessageFingerprint(aMixedToken),
      },
      t0,
    );
    expect(fb4.text_excluded).toBe(true);
    expect(db.items.get(fb4.id)?.question_text).toBeNull();
    expect(db.items.get(fb4.id)?.answer_text).toBeNull();

    const fb5 = await svc.submitFeedback(
      user1Id,
      {
        room_id: 'room_redact',
        message_id: 'a5',
        vote: 'down',
        notice_version: '1.3',
        message_fingerprint: computeMessageFingerprint(aMixedAddr),
      },
      t0,
    );
    expect(fb5.text_excluded).toBe(true);
    expect(db.items.get(fb5.id)?.question_text).toBeNull();
    expect(db.items.get(fb5.id)?.answer_text).toBeNull();

    // 5. Text with no meaningful context left after redaction excludes BOTH texts
    const fb6 = await svc.submitFeedback(
      user1Id,
      {
        room_id: 'room_redact',
        message_id: 'a6',
        vote: 'up',
        notice_version: '1.3',
        message_fingerprint: computeMessageFingerprint(aOnlyEmail),
      },
      t0,
    );
    expect(fb6.text_excluded).toBe(true);

    // 6. Sensitive comment is STILL rejected without losing saved vote
    await expect(
      svc.updateFeedback(
        user1Id,
        fb1.id,
        { expected_revision: fb1.revision, comment: 'Kirim ke pengujian@example.invalid' },
        t0,
      ),
    ).rejects.toThrow(BadRequestException);
    expect(db.items.get(fb1.id)?.vote).toBe('up');

    // 7. Original chat history is never modified
    expect(JSON.stringify(db.histories.get(user1Id))).toBe(historySnapshot);

    // 8. Pure redactor control: ordinary tax figures, regulation years, articles & citations untouched
    const safeTaxText =
      'NJOP Rp 2.500.000.000, NJOPTKP Rp 60.000.000, tarif 0,5% berdasarkan Perda Nomor 1 Tahun 2024 Pasal 34 ayat (2) [1][2].';
    expect(redactSensitiveFeedbackText(safeTaxText)).toEqual({
      text: safeTaxText,
      redacted: false,
    });
  });
});
