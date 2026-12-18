import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import { BossService } from '../db/boss.service';
import { PG_POOL } from '../db/database.module';
import { AuditLogService } from '../security/audit-log.service';
import type { AppRole } from './access-policy';
import type { AccountStatus } from './auth.repository';
import type { AdminAccountState } from './auth.service';

export const TRASH_RETENTION_MS = 30 * 24 * 3600 * 1000;
export const TRASH_PURGE_QUEUE = 'account-trash-purge';
export const TRASH_SWEEP_QUEUE = 'account-trash-sweep';

const REQUIRED_TRASH_COLUMNS = [
  'trashed_at',
  'trash_purge_after',
  'trash_previous_status',
  'trashed_by',
  'trash_cycle_id',
] as const;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value) && value === value.toLowerCase();
}

export interface TrashedUserDto {
  id: string;
  username: string;
  name: string;
  email: string;
  role: AppRole;
  trash_previous_status: AccountStatus | null;
  previous_account_state: AdminAccountState;
  trashed_at: string;
  trash_purge_after: string;
  remaining_ms: number;
  is_expired: boolean;
  trash_cycle_id: string;
  conversation_count: number;
}

export interface MoveToTrashResult {
  user: TrashedUserDto;
  revoked_sessions: number;
  revoked_tokens: number;
  revoked_invitations: number;
  scheduled_purge: boolean;
}

export interface RestoreFromTrashResult {
  user: {
    id: string;
    username: string;
    name: string;
    email: string;
    role: AppRole;
    status: AccountStatus;
    has_password: boolean;
  };
  requires_new_activation_token: boolean;
}

export interface PurgeAccountParams {
  mode: 'manual' | 'auto';
  actorAdminId?: string;
  targetUserId: string;
  expectedCycleId: string;
  confirmUsername?: string;
  expectedConversationCount?: number;
}

export interface PurgeAccountResult {
  purged: boolean;
  reason?: 'already_deleted' | 'not_in_trash' | 'cycle_mismatch' | 'not_due_yet';
  deleted_conversations?: number;
  deleted_history_rows?: number;
}

export interface SweepDueTrashResult {
  skipped: boolean;
  processed: number;
  purged: number;
  failed: number;
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.trim()) return new Date(value).toISOString();
  return new Date(0).toISOString();
}

function toIsoOrNull(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.trim()) return new Date(value).toISOString();
  return null;
}

function maskEmailForLog(_email: string): string {
  return '[redacted]';
}

@Injectable()
export class AccountTrashService {
  private readonly logger = new Logger(AccountTrashService.name);

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly auditLog: AuditLogService,
    @Optional() private readonly bossService?: BossService,
  ) {}

  private async now(db: Pick<PoolClient, 'query'>): Promise<Date> {
    const result = await db.query('SELECT clock_timestamp() AS instant');
    return new Date(result.rows[0].instant);
  }

  async isTrashSchemaReady(): Promise<boolean> {
    try {
      const res = await this.pool.query<{ column_name: string }>(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'users'
           AND column_name = ANY($1::text[])`,
        [Array.from(REQUIRED_TRASH_COLUMNS)],
      );
      const present = new Set(res.rows.map((r) => String(r.column_name)));
      return REQUIRED_TRASH_COLUMNS.every((col) => present.has(col));
    } catch {
      return false;
    }
  }

  private async assertTrashSchemaReady(): Promise<void> {
    const ready = await this.isTrashSchemaReady();
    if (!ready) {
      throw new ServiceUnavailableException(
        'Fitur Trash belum tersedia karena migrasi basis data 0014_account_trash.sql belum diterapkan. Jalankan migrasi secara manual terlebih dahulu.',
      );
    }
  }

  private async countUserConversations(
    queryable: Pick<PoolClient, 'query'>,
    userId: string,
  ): Promise<number> {
    const roomIds = new Set<string>();

    const histRes = await queryable.query<{ sessions_json: unknown }>(
      `SELECT sessions_json FROM account_history_state WHERE account_id = $1 LIMIT 1`,
      [userId],
    );
    const rawSessions = histRes.rows[0]?.sessions_json;
    const parsedSessions =
      typeof rawSessions === 'string'
        ? (() => {
            try {
              return JSON.parse(rawSessions);
            } catch {
              throw new ConflictException('History tidak valid.');
            }
          })()
        : rawSessions;
    if (histRes.rows.length && !Array.isArray(parsedSessions)) throw new ConflictException('History tidak valid.');
    if (Array.isArray(parsedSessions)) {
      parsedSessions.forEach((item, idx) => {
        const id =
          item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
            ? String((item as { id: string }).id).trim()
            : `idx:${idx}`;
        if (id) roomIds.add(id);
      });
    }

    const convRes = await queryable.query<{ id: string }>(
      `SELECT id::text AS id FROM conversations WHERE account_id = $1`,
      [userId],
    );
    for (const row of convRes.rows) {
      if (row.id) roomIds.add(String(row.id));
    }

    return roomIds.size;
  }

  private classifyPreviousState(
    previousStatus: AccountStatus | null,
    hasPassword: boolean,
    hasActivationEvidence: boolean,
  ): AdminAccountState {
    if ((previousStatus === 'pending' || previousStatus === 'active') && !hasPassword) {
      return hasActivationEvidence ? 'awaiting_activation' : 'ambiguous';
    }
    if (previousStatus === 'pending' && hasPassword) return 'awaiting_approval';
    if (previousStatus === 'disabled') return 'disabled';
    if (previousStatus === 'rejected') return 'rejected';
    return 'ambiguous';
  }

  async listTrashedUsers(): Promise<{ items: TrashedUserDto[]; count: number }> {
    await this.assertTrashSchemaReady();
    const nowMs = (await this.now(this.pool)).getTime();

    const [usersRes, activationRes] = await Promise.all([
      this.pool.query<Record<string, unknown>>(
        `SELECT * FROM users WHERE trashed_at IS NOT NULL ORDER BY trashed_at DESC`,
      ),
      this.pool.query<{ user_id: string }>(
        `SELECT DISTINCT user_id FROM account_action_tokens WHERE purpose = 'admin_created_activation'`,
      ),
    ]);
    const activationIds = new Set(activationRes.rows.map((r) => String(r.user_id)));

    const items: TrashedUserDto[] = [];
    for (const row of usersRes.rows) {
      const id = String(row.id);
      const trashedAt = toIso(row.trashed_at);
      const purgeAfter = toIso(row.trash_purge_after);
      const purgeMs = Date.parse(purgeAfter);
      const remainingMs = Math.max(0, purgeMs - nowMs);
      const prevStatus =
        row.trash_previous_status != null ? (String(row.trash_previous_status) as AccountStatus) : null;
      const hasPassword = Boolean(row.password_hash);
      const convCount = await this.countUserConversations(this.pool, id);

      items.push({
        id,
        username: String(row.username || String(row.email || '').split('@')[0]),
        name: String(row.name || ''),
        email: String(row.email || ''),
        role: String(row.role || 'user').toLowerCase() === 'admin' ? 'admin' : 'user',
        trash_previous_status: prevStatus,
        previous_account_state: this.classifyPreviousState(
          prevStatus,
          hasPassword,
          activationIds.has(id),
        ),
        trashed_at: trashedAt,
        trash_purge_after: purgeAfter,
        remaining_ms: remainingMs,
        is_expired: nowMs >= purgeMs,
        trash_cycle_id: String(row.trash_cycle_id || ''),
        conversation_count: convCount,
      });
    }

    return { items, count: items.length };
  }

  // Preserve admin-first lock ordering for admin targets only. If a user
  // becomes an admin before the target lock, the empty set fails closed.
  private lockAdminsForAdminTarget(client: PoolClient, targetId: string) {
    return client.query<{ id: string }>(
      `SELECT id FROM users WHERE role = 'admin' AND status = 'active'
         AND password_hash IS NOT NULL AND trashed_at IS NULL
         AND EXISTS (SELECT 1 FROM users AS target WHERE target.id = $1 AND target.role = 'admin')
       ORDER BY id FOR UPDATE`,
      [targetId],
    );
  }

  async moveToTrash(actorAdminId: string, targetUserId: string): Promise<MoveToTrashResult> {
    await this.assertTrashSchemaReady();
    if (!isValidUuid(actorAdminId) || !isValidUuid(targetUserId)) {
      throw new BadRequestException('Identitas akun tidak valid.');
    }
    if (actorAdminId === targetUserId) {
      throw new ForbiddenException('Admin tidak dapat memindahkan akunnya sendiri ke Trash.');
    }

    const cycleId = crypto.randomUUID();

    const client = await this.pool.connect();
    let trashedDto: TrashedUserDto;
    let revokedSessions = 0;
    let revokedTokens = 0;
    let revokedInvitations = 0;

    try {
      await client.query('BEGIN');
      const activeAdminsRes = await this.lockAdminsForAdminTarget(client, targetUserId);

      const actorRes = await client.query<Record<string, unknown>>(
        `SELECT id, role, status, trashed_at FROM users WHERE id = $1 FOR UPDATE`,
        [actorAdminId],
      );
      const actor = actorRes.rows[0];
      if (!actor || String(actor.role) !== 'admin' || String(actor.status) !== 'active' || actor.trashed_at) {
        throw new ForbiddenException('Hanya Admin aktif yang dapat memindahkan akun ke Trash.');
      }

      const targetRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM users WHERE id = $1 FOR UPDATE`,
        [targetUserId],
      );
      const target = targetRes.rows[0];
      if (!target) {
        throw new NotFoundException('Pengguna tidak ditemukan.');
      }
      if (target.trashed_at) {
        throw new ConflictException('Akun sudah berada di Trash.');
      }

      const targetStatus = String(target.status || 'locked_legacy') as AccountStatus;
      const targetRole: AppRole = String(target.role || 'user').toLowerCase() === 'admin' ? 'admin' : 'user';
      const hasPassword = Boolean(target.password_hash);

      const evRes = await client.query(
        `SELECT 1 FROM account_action_tokens WHERE user_id = $1 AND purpose = 'admin_created_activation' LIMIT 1`,
        [targetUserId],
      );
      const hasActivationEvidence = evRes.rows.length > 0;

      if (targetStatus === 'active' && hasPassword) {
        throw new BadRequestException(
          'Akun aktif wajib dinonaktifkan terlebih dahulu sebelum dipindahkan ke Trash.',
        );
      }

      if (
        !['pending', 'active', 'disabled', 'rejected'].includes(targetStatus) ||
        !['admin', 'user'].includes(String(target.role)) ||
        !target.username || !target.email_normalized ||
        (targetStatus === 'pending' && hasPassword && hasActivationEvidence) ||
        ((targetStatus === 'pending' || targetStatus === 'active') && !hasPassword && !hasActivationEvidence)
      ) {
        throw new BadRequestException(
          'Status akun tidak konsisten atau ambigu sehingga tidak dapat dipindahkan ke Trash secara otomatis.',
        );
      }

      if (targetRole === 'admin' && activeAdminsRes.rows.length === 0) {
        throw new ForbiddenException('Admin aktif terakhir tidak dapat dipindahkan ke Trash.');
      }

      const nowDate = await this.now(client);
      const nowIso = nowDate.toISOString();
      const purgeAfterDate = new Date(nowDate.getTime() + TRASH_RETENTION_MS);
      const purgeAfterIso = purgeAfterDate.toISOString();
      // Normalize legacy active-without-password accounts to 'pending' so restore never auto-activates
      const safePreviousStatus: AccountStatus =
        targetStatus === 'active' && !hasPassword ? 'pending' : targetStatus;

      await client.query(
        `UPDATE users
         SET status = $2,
             trashed_at = $3::timestamptz,
             trash_purge_after = $4::timestamptz,
             trash_previous_status = $5,
             trashed_by = $6,
             trash_cycle_id = $7,
             updated_at = $3::timestamptz
         WHERE id = $1`,
        [targetUserId, safePreviousStatus, nowIso, purgeAfterIso, safePreviousStatus, actorAdminId, cycleId],
      );

      const sessRes = await client.query(
        `UPDATE sessions SET revoked_at = $2::timestamptz WHERE user_id = $1 AND revoked_at IS NULL`,
        [targetUserId, nowIso],
      );
      revokedSessions = sessRes.rowCount ?? 0;

      const tokRes = await client.query(
        `UPDATE account_action_tokens
         SET revoked_at = $2::timestamptz
         WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
        [targetUserId, nowIso],
      );
      revokedTokens = tokRes.rowCount ?? 0;

      const emailNorm = String(target.email_normalized || String(target.email || '').trim().toLowerCase());
      const invRes = await client.query(
        `UPDATE account_invitations
         SET revoked_at = $2::timestamptz
         WHERE email_normalized = $1 AND used_at IS NULL AND revoked_at IS NULL`,
        [emailNorm, nowIso],
      );
      revokedInvitations = invRes.rowCount ?? 0;

      const convCount = await this.countUserConversations(client, targetUserId);
      await client.query('COMMIT');

      trashedDto = {
        id: targetUserId,
        username: String(target.username || String(target.email || '').split('@')[0]),
        name: String(target.name || ''),
        email: String(target.email || ''),
        role: targetRole,
        trash_previous_status: safePreviousStatus,
        previous_account_state: this.classifyPreviousState(
          safePreviousStatus,
          hasPassword,
          hasActivationEvidence,
        ),
        trashed_at: nowIso,
        trash_purge_after: purgeAfterIso,
        remaining_ms: TRASH_RETENTION_MS,
        is_expired: false,
        trash_cycle_id: cycleId,
        conversation_count: convCount,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    let scheduledPurge = false;
    if (this.bossService?.isReady()) {
      try {
        await this.bossService.getClient().send(
          TRASH_PURGE_QUEUE,
          { userId: targetUserId, trashCycleId: cycleId },
          {
            startAfter: new Date(trashedDto.trash_purge_after),
            retryLimit: 3,
            retryDelay: 60,
          },
        );
        scheduledPurge = true;
      } catch (err) {
        this.logger.warn(
          `Gagal menjadwalkan job purge Trash (sweep berkala akan menangani): operasi gagal`,
        );
      }
    }

    this.auditLog.record({
      category: 'auth',
      action: 'admin_trash_account',
      method: 'POST',
      status: 200,
      duration_ms: 0,
      component: 'account_trash',
    });

    return {
      user: trashedDto,
      revoked_sessions: revokedSessions,
      revoked_tokens: revokedTokens,
      revoked_invitations: revokedInvitations,
      scheduled_purge: scheduledPurge,
    };
  }

  async restoreFromTrash(actorAdminId: string, targetUserId: string, cycle: string): Promise<RestoreFromTrashResult> {
    await this.assertTrashSchemaReady();
    if (!isValidUuid(actorAdminId) || !isValidUuid(targetUserId)) {
      throw new BadRequestException('Identitas akun tidak valid.');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const actorRes = await client.query<Record<string, unknown>>(
        `SELECT id, role, status, trashed_at FROM users WHERE id = $1 FOR UPDATE`,
        [actorAdminId],
      );
      const actor = actorRes.rows[0];
      if (!actor || String(actor.role) !== 'admin' || String(actor.status) !== 'active' || actor.trashed_at) {
        throw new ForbiddenException('Hanya Admin aktif yang dapat memulihkan akun dari Trash.');
      }

      const targetRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM users WHERE id = $1 FOR UPDATE`,
        [targetUserId],
      );
      const target = targetRes.rows[0];
      if (!target) {
        throw new NotFoundException('Pengguna tidak ditemukan.');
      }

      const trashedAt = toIsoOrNull(target.trashed_at);
      const purgeAfter = toIsoOrNull(target.trash_purge_after);
      if (!trashedAt || !purgeAfter) {
        throw new BadRequestException('Akun tidak berada di Trash.');
      }

      if (!isValidUuid(cycle) || cycle !== target.trash_cycle_id) throw new ConflictException('Siklus Trash berubah.');
      const nowDate = await this.now(client);
      const nowMs = nowDate.getTime();
      const nowIso = nowDate.toISOString();
      // Strictly reject restore at or after the exact 30-day deadline
      if (nowMs >= Date.parse(purgeAfter)) {
        throw new ConflictException(
          'Batas waktu pemulihan 30 hari telah berakhir. Akun tidak dapat dipulihkan lagi.',
        );
      }

      const prevRaw = target.trash_previous_status ? String(target.trash_previous_status) : '';
      if (!['pending', 'disabled', 'rejected'].includes(prevRaw) || target.status !== prevRaw) {
        throw new ConflictException('Status asal tidak konsisten.');
      }
      // Never auto-activate on restore: disabled stays disabled; only pending/disabled/rejected allowed
      const restoredStatus: AccountStatus =
        prevRaw === 'pending' || prevRaw === 'disabled' || prevRaw === 'rejected'
          ? prevRaw
          : 'disabled';

      const updRes = await client.query<Record<string, unknown>>(
        `UPDATE users
         SET status = $2,
             trashed_at = NULL,
             trash_purge_after = NULL,
             trash_previous_status = NULL,
             trashed_by = NULL,
             trash_cycle_id = NULL,
             updated_at = $3::timestamptz
         WHERE id = $1
         RETURNING *`,
        [targetUserId, restoredStatus, nowIso],
      );
      const updated = updRes.rows[0];
      await client.query('COMMIT');

      const hasPassword = Boolean(updated.password_hash);
      this.auditLog.record({
        category: 'auth',
        action: 'admin_restore_account',
        method: 'POST',
        status: 200,
        duration_ms: 0,
        component: 'account_trash',
      });

      return {
        user: {
          id: String(updated.id),
          username: String(updated.username || String(updated.email || '').split('@')[0]),
          name: String(updated.name || ''),
          email: String(updated.email || ''),
          role: String(updated.role || 'user').toLowerCase() === 'admin' ? 'admin' : 'user',
          status: restoredStatus,
          has_password: hasPassword,
        },
        requires_new_activation_token: restoredStatus === 'pending' && !hasPassword,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Shared transactional permanent purge used by BOTH manual Admin purge and automated pg-boss worker.
   * Locks target row, verifies Trash status and trash_cycle_id, validates ownership, and deletes all
   * account-owned data atomically without touching other accounts, knowledge base, or backups.
   */
  async purgeAccountPermanently(params: PurgeAccountParams): Promise<PurgeAccountResult> {
    await this.assertTrashSchemaReady();

    if (!isValidUuid(params.targetUserId) || !isValidUuid(params.expectedCycleId)) {
      throw new BadRequestException('Identitas akun atau siklus Trash tidak valid.');
    }

    if (params.mode === 'manual') {
      if (!isValidUuid(params.actorAdminId)) {
        throw new ForbiddenException('Hanya Admin aktif yang dapat menghapus permanen akun.');
      }
      if (params.actorAdminId === params.targetUserId) {
        throw new ForbiddenException('Admin tidak dapat menghapus permanen akunnya sendiri.');
      }
      if (typeof params.confirmUsername !== 'string' || !params.confirmUsername.trim()) {
        throw new BadRequestException('Konfirmasi username wajib diisi.');
      }
      if (
        typeof params.expectedConversationCount !== 'number' ||
        !Number.isInteger(params.expectedConversationCount) ||
        params.expectedConversationCount < 0
      ) {
        throw new BadRequestException('Jumlah percakapan konfirmasi tidak valid.');
      }
    }

    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');
      const activeAdminsRes = await this.lockAdminsForAdminTarget(client, params.targetUserId);

      if (params.mode === 'manual' && params.actorAdminId) {
        const actorRes = await client.query<Record<string, unknown>>(
          `SELECT id, role, status, trashed_at FROM users WHERE id = $1 FOR UPDATE`,
          [params.actorAdminId],
        );
        const actor = actorRes.rows[0];
        if (!actor || String(actor.role) !== 'admin' || String(actor.status) !== 'active' || actor.trashed_at) {
          throw new ForbiddenException('Hanya Admin aktif yang dapat menghapus permanen akun.');
        }
      }

      const targetRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM users WHERE id = $1 FOR UPDATE`,
        [params.targetUserId],
      );
      const target = targetRes.rows[0];

      if (!target) {
        await client.query('ROLLBACK');
        if (params.mode === 'auto') {
          return { purged: false, reason: 'already_deleted' };
        }
        throw new NotFoundException('Pengguna tidak ditemukan atau sudah dihapus permanen.');
      }

      const trashedAt = toIsoOrNull(target.trashed_at);
      const purgeAfter = toIsoOrNull(target.trash_purge_after);
      const currentCycleId = target.trash_cycle_id ? String(target.trash_cycle_id) : null;

      if (!trashedAt || !currentCycleId) {
        await client.query('ROLLBACK');
        if (params.mode === 'auto') {
          return { purged: false, reason: 'not_in_trash' };
        }
        throw new ConflictException(
          'Akun tidak berada di Trash. Penghapusan permanen hanya dapat dilakukan dari Trash.',
        );
      }

      if (currentCycleId !== params.expectedCycleId) {
        await client.query('ROLLBACK');
        if (params.mode === 'auto') {
          return { purged: false, reason: 'cycle_mismatch' };
        }
        throw new ConflictException(
          'Siklus Trash akun telah berubah. Muat ulang daftar Trash lalu coba lagi.',
        );
      }

      const targetRole: AppRole = String(target.role || 'user').toLowerCase() === 'admin' ? 'admin' : 'user';
      if (targetRole === 'admin' && activeAdminsRes.rows.length === 0) {
        throw new ForbiddenException('Admin aktif terakhir tidak dapat dihapus permanen.');
      }

      if (params.mode === 'auto') {
        if (!purgeAfter || (await this.now(client)).getTime() < Date.parse(purgeAfter)) {
          await client.query('ROLLBACK');
          return { purged: false, reason: 'not_due_yet' };
        }
      } else {
        const expectedUsername = String(target.username || '').trim();
        if (!expectedUsername || params.confirmUsername !== expectedUsername) {
          throw new BadRequestException('Konfirmasi username tidak cocok dengan akun tujuan.');
        }
        const actualConvCount = await this.countUserConversations(client, params.targetUserId);
        if (actualConvCount !== params.expectedConversationCount) {
          throw new ConflictException({
            code: 'trash_conversation_count_changed',
            message: `Jumlah percakapan akun berubah (${actualConvCount}). Muat ulang dialog konfirmasi sebelum menghapus permanen.`,
            actual_conversation_count: actualConvCount,
          });
        }
      }

      if (!target.email_normalized || !target.username || !purgeAfter ||
          Date.parse(purgeAfter) - Date.parse(trashedAt) !== TRASH_RETENTION_MS ||
          !['disabled', 'rejected', 'pending'].includes(String(target.status)) ||
          target.status !== target.trash_previous_status || target.id !== params.targetUserId) {
        throw new ConflictException('Metadata Trash tidak konsisten.');
      }
      const conflict = await client.query(
        `SELECT 1 FROM room_memories m JOIN conversations c ON c.id = m.conversation_id
         WHERE (c.account_id = $1 AND m.facts_json->>'account_id' <> $1)
            OR (c.account_id <> $1 AND m.facts_json->>'account_id' = $1) LIMIT 1`,
        [params.targetUserId],
      );
      if (conflict.rows.length) throw new ConflictException('Pemilik memori tidak konsisten.');
      // Deterministic cleanup scoped strictly to verified target UUID
      const delHistRes = await client.query(
        `DELETE FROM account_history_state WHERE account_id = $1`,
        [params.targetUserId],
      );
      // Scope share removal through the owning conversation, including older
      // installations where the conversation FK may lack ON DELETE CASCADE.
      await client.query(
        `DELETE FROM shared_conversations AS link USING conversations AS c
         WHERE link.conversation_id = c.id AND c.account_id = $1`,
        [params.targetUserId],
      );
      const delConvRes = await client.query(
        `DELETE FROM conversations WHERE account_id = $1`,
        [params.targetUserId],
      );

      const emailNorm = String(target.email_normalized || String(target.email || '').trim().toLowerCase());
      await client.query(
        `DELETE FROM account_invitations
         WHERE used_by = $1 OR (email_normalized = $2 AND used_at IS NULL)`,
        [params.targetUserId, emailNorm],
      );

      // ChatService.streamChat sends { accountId, roomId, ... }. Active jobs
      // finish through the locked owner check in ConversationsService.updateRoomMemory.
      await client.query('SAVEPOINT sp_pgboss_cleanup');
      try {
        await client.query(
          `DELETE FROM pgboss.job
           WHERE name = 'room-memory-summarize'
             AND state IN ('created', 'retry')
             AND data->>'accountId' = $1`,
          [params.targetUserId],
        );
        await client.query('RELEASE SAVEPOINT sp_pgboss_cleanup');
      } catch (error) {
        if ((error as { code?: string }).code !== '42P01') throw error;
        await client.query('ROLLBACK TO SAVEPOINT sp_pgboss_cleanup');
      }

      // Delete user row last (cascades sessions, user_preferences, user_consent_history, account_action_tokens)
      const delUserRes = await client.query(
        `DELETE FROM users
         WHERE id = $1 AND trashed_at IS NOT NULL AND trash_cycle_id = $2`,
        [params.targetUserId, params.expectedCycleId],
      );
      if ((delUserRes.rowCount ?? 0) !== 1) {
        throw new Error('Gagal memverifikasi penghapusan baris pengguna secara atomik.');
      }

      await client.query('COMMIT');

      this.auditLog.record({
        category: 'auth',
        action: params.mode === 'manual' ? 'admin_purge_account_manual' : 'worker_purge_account_auto',
        method: params.mode === 'manual' ? 'POST' : 'JOB',
        status: 200,
        duration_ms: 0,
        component: 'account_trash',
      });

      this.logger.log(
        `Penghapusan permanen selesai (${params.mode}) untuk akun ${maskEmailForLog(emailNorm)}: ` +
          `conversations=${delConvRes.rowCount ?? 0}, history_rows=${delHistRes.rowCount ?? 0}`,
      );

      return {
        purged: true,
        deleted_conversations: delConvRes.rowCount ?? 0,
        deleted_history_rows: delHistRes.rowCount ?? 0,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async sweepDueTrashedAccounts(): Promise<SweepDueTrashResult> {
    const ready = await this.isTrashSchemaReady();
    if (!ready) {
      return { skipped: true, processed: 0, purged: 0, failed: 0 };
    }

    const dueRes = await this.pool.query<{ id: string; trash_cycle_id: string }>(
      `SELECT id, trash_cycle_id
       FROM users
       WHERE trashed_at IS NOT NULL
         AND trash_purge_after IS NOT NULL
         AND trash_cycle_id IS NOT NULL
         AND trash_purge_after <= clock_timestamp()
       ORDER BY trash_purge_after ASC`,
    );

    let processed = 0;
    let purged = 0;
    let failed = 0;

    for (const row of dueRes.rows) {
      processed += 1;
      try {
        const res = await this.purgeAccountPermanently({
          mode: 'auto',
          targetUserId: String(row.id),
          expectedCycleId: String(row.trash_cycle_id),
        });
        if (res.purged) purged += 1;
      } catch (err) {
        failed += 1;
        this.logger.error(
          `Gagal memproses purge otomatis akun jatuh tempo: operasi gagal`,
        );
        this.auditLog.record({
          category: 'auth',
          action: 'worker_purge_account_failed',
          method: 'JOB',
          status: 500,
          duration_ms: 0,
          error_code: 'trash_purge_failed',
          component: 'account_trash',
        });
      }
    }

    return { skipped: false, processed, purged, failed };
  }
}
