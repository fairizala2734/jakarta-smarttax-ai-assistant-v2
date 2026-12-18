import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '../db/database.module';
import { BossService } from '../db/boss.service';

export interface HistorySessionDto {
  id: string;
  title: string;
  theme?: string;
  pinned?: boolean;
  saved?: boolean;
  updatedAt?: number;
  messageCount?: number;
  preview?: string;
  messagesLoaded?: boolean;
  messages?: unknown[];
  [key: string]: unknown;
}

export interface HistoryPayloadDto {
  revision?: number;
  activeSessionId?: string | null;
  sessions: HistorySessionDto[];
}

@Injectable()
export class ConversationsService implements OnModuleInit {
  private readonly logger = new Logger(ConversationsService.name);

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly bossService: BossService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS account_history_state (
        account_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 0,
        active_session_id TEXT,
        sessions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    if (this.bossService.isReady()) {
      await this.bossService
        .getClient()
        .work('room-memory-summarize', async (jobs) => {
          for (const job of jobs) {
            const data = job.data as {
              accountId?: string;
              roomId?: string;
              userMessage?: string;
              assistantMessage?: string;
            };
            if (!data?.roomId) continue;
            await this.updateRoomMemory(
              data.roomId,
              data.userMessage || '',
              data.assistantMessage || '',
              data.accountId,
            );
          }
        });
      this.logger.log('pg-boss worker registered for room-memory-summarize');
    }
  }

  private async ensureAccount(accountId: string) {
    await this.pool.query(
      `INSERT INTO account_history_state (account_id, revision, active_session_id, sessions_json)
       SELECT $1, 0, NULL, '[]'::jsonb FROM users
       WHERE id = $1::text::uuid AND status = 'active' AND to_jsonb(users)->>'trashed_at' IS NULL FOR SHARE
       ON CONFLICT (account_id) DO NOTHING`,
      [accountId],
    );
  }

  async getHistory(accountId: string, includeMessages: boolean) {
    await this.ensureAccount(accountId);
    const res = await this.pool.query<{
      revision: number;
      active_session_id: string | null;
      sessions_json: HistorySessionDto[];
    }>(
      `SELECT revision, active_session_id, sessions_json
       FROM account_history_state WHERE account_id = $1
         AND EXISTS (SELECT 1 FROM users WHERE id = $1::text::uuid AND status = 'active'
           AND to_jsonb(users)->>'trashed_at' IS NULL FOR SHARE)`,
      [accountId],
    );
    const row = res.rows[0];
    const sessions = Array.isArray(row?.sessions_json) ? row.sessions_json : [];

    const mapped = includeMessages
      ? sessions.map((s) => ({
          ...s,
          messagesLoaded: true,
          messages: Array.isArray(s.messages) ? s.messages : [],
        }))
      : sessions.map((s) => {
          const msgs = Array.isArray(s.messages) ? s.messages : [];
          const lastText =
            msgs.length > 0
              ? String((msgs[msgs.length - 1] as { content?: string })?.content || '').slice(
                  0,
                  120,
                )
              : '';
          return {
            ...s,
            messageCount: msgs.length,
            preview: s.preview || lastText,
            messagesLoaded: false,
            messages: [],
          };
        });

    return {
      revision: row?.revision ?? 0,
      activeSessionId: row?.active_session_id ?? null,
      sessions: mapped,
    };
  }

  async getRoom(accountId: string, roomId: string) {
    const full = await this.getHistory(accountId, true);
    const room = full.sessions.find((s) => s.id === roomId) ?? {
      id: roomId,
      title: 'Percakapan Baru',
      messages: [],
      messagesLoaded: true,
    };
    return {
      revision: full.revision,
      session: {
        ...room,
        messages: Array.isArray(room.messages) ? room.messages : [],
        messagesLoaded: true,
      },
    };
  }

  async patchHistory(accountId: string, payload: HistoryPayloadDto) {
    await this.ensureAccount(accountId);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const owner = await client.query(
        `SELECT id FROM users WHERE id = $1 AND status = 'active'
          AND to_jsonb(users)->>'trashed_at' IS NULL FOR SHARE`, [accountId]);
      if (!owner.rows.length) throw new ConflictException('Akun tidak aktif.');
      const curRes = await client.query<{
        revision: number;
        sessions_json: HistorySessionDto[];
      }>(
        `SELECT revision, sessions_json FROM account_history_state WHERE account_id = $1 FOR UPDATE`,
        [accountId],
      );
      const current = curRes.rows[0];
      const expectedRev = Number(payload.revision ?? 0);

      if (current.revision !== expectedRev) {
        await client.query('ROLLBACK');
        throw new ConflictException({
          code: 'history_revision_conflict',
          message: 'Riwayat telah berubah di sesi lain.',
          current_revision: current.revision,
        });
      }

      const existingMap = new Map(
        (Array.isArray(current.sessions_json) ? current.sessions_json : []).map((s) => [
          s.id,
          s,
        ]),
      );

      const mergedSessions = (Array.isArray(payload.sessions) ? payload.sessions : []).map(
        (incoming) => {
          const prev = existingMap.get(incoming.id);
          // Never overwrite stored messages when incoming omits `messages` (unloaded room in historyTransport)
          // or explicitly marks messagesLoaded === false.
          if ((incoming.messages === undefined || incoming.messagesLoaded === false) && prev?.messages) {
            return { ...incoming, messages: prev.messages, messagesLoaded: true };
          }
          return incoming;
        },
      );

      const nextRev = current.revision + 1;
      await client.query(
        `UPDATE account_history_state
         SET revision = $1, active_session_id = $2, sessions_json = $3::jsonb, updated_at = NOW()
         WHERE account_id = $4`,
        [
          nextRev,
          payload.activeSessionId ?? null,
          JSON.stringify(mergedSessions),
          accountId,
        ],
      );

      await client.query('COMMIT');
      return { revision: nextRev };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteRoom(accountId: string, roomId: string) {
    await this.ensureAccount(accountId);
    const full = await this.getHistory(accountId, true);
    const filtered = full.sessions.filter((s) => s.id !== roomId);
    return this.patchHistory(accountId, {
      revision: full.revision,
      activeSessionId:
        full.activeSessionId === roomId ? filtered[0]?.id ?? null : full.activeSessionId,
      sessions: filtered,
    });
  }

  private isValidUuid(id: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
  }

  /**
   * Implements `POST /api/history/rooms/:id/continuation`:
   * - `continue_room: false`: lightweight checkpoint without switching rooms.
   * - `continue_room: true`: creates a new room with a concise handoff message when context is full.
   */
  async continueRoom(accountId: string, parentRoomId: string, continueRoomFlag: boolean) {
    await this.ensureAccount(accountId);
    const full = await this.getHistory(accountId, true);
    const parent = full.sessions.find((s) => s.id === parentRoomId);
    if (!parent || !continueRoomFlag) {
      return { ok: true, room_id: parentRoomId };
    }

    const newRoomId = `session-${Date.now()}`;
    const content = `Melanjutkan percakapan dari **"${parent.title || 'Percakapan Sebelumnya'}"**. Silakan tuliskan pertanyaan lanjutan Anda.`;
    const handoffMessage = {
      id: `handoff-${Date.now()}`,
      role: 'assistant',
      content,
      followUps: [],
      timestamp: Date.now(),
    };
    const newSession: HistorySessionDto = {
      id: newRoomId,
      title: parent.title || 'Lanjutan Percakapan',
      theme: parent.theme || 'PBB-P2',
      pinned: false,
      saved: false,
      updatedAt: Date.now(),
      messageCount: 1,
      preview: content.slice(0, 120),
      messagesLoaded: true,
      messages: [handoffMessage],
    };

    const nextSessions = [newSession, ...full.sessions];
    const patched = await this.patchHistory(accountId, {
      revision: full.revision,
      activeSessionId: newRoomId,
      sessions: nextSessions,
    });

    return {
      room_id: newRoomId,
      history: {
        revision: patched.revision,
        activeSessionId: newRoomId,
        sessions: nextSessions,
      },
    };
  }

  private async updateRoomMemory(
    roomId: string,
    userMessage: string,
    assistantMessage: string,
    accountId?: string,
  ): Promise<void> {
    // Only persist to room_memories if roomId is a valid UUID and an explicit non-legacy owner is present
    if (!this.isValidUuid(roomId)) return;
    const ownerId = (accountId || '').trim();
    if (!ownerId || ownerId === 'local-developer' || ownerId === 'local-default') {
      this.logger.warn(
        `Melewati room-memory-summarize untuk room ${roomId}: pemilik job tidak valid atau kosong.`,
      );
      return;
    }

    const summary = `Tanya: ${userMessage.slice(0, 180)} | Jawab: ${assistantMessage.slice(0, 260)}`;
    if (!this.isValidUuid(ownerId)) return;
    // A single statement holds the owner lock through both writes. A collision
    // with another owner's UUID returns no row and cannot modify their memory.
    await this.pool.query(
      `WITH owned AS (
         INSERT INTO conversations AS c (id, account_id, title)
         SELECT $1, $2, $3 FROM users
         WHERE id = $2::text::uuid AND status = 'active'
           AND to_jsonb(users)->>'trashed_at' IS NULL FOR SHARE
         ON CONFLICT (id) DO UPDATE SET title = c.title WHERE c.account_id = EXCLUDED.account_id
         RETURNING id
       )
       INSERT INTO room_memories (conversation_id, summary_text, facts_json, updated_at)
       SELECT id, $4, $5::jsonb, NOW() FROM owned
       ON CONFLICT (conversation_id) DO UPDATE SET
         summary_text = EXCLUDED.summary_text,
         facts_json = COALESCE(room_memories.facts_json, '{}'::jsonb) || EXCLUDED.facts_json,
         updated_at = NOW()`,
      [roomId, ownerId, userMessage.slice(0, 80) || 'Percakapan', summary,
        JSON.stringify({ updated_at: new Date().toISOString(), account_id: ownerId })],
    );
  }
}
