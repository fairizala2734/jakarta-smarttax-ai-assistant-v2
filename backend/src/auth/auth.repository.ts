import { ConflictException, Inject, Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { Pool } from 'pg';
import { PG_POOL } from '../db/database.module';
import type { AppRole } from './access-policy';

export type AccountStatus = 'pending' | 'active' | 'disabled' | 'rejected' | 'locked_legacy';
export type ThemePreference = 'light' | 'dark' | 'system';
export type FontSizePreference = 'small' | 'normal' | 'large';
export type PrivacyContributionChoice = 'full' | 'selective' | 'none';
export type ActionTokenPurpose = 'admin_created_activation' | 'password_reset';

export interface UserRecord {
  id: string;
  email: string;
  email_normalized: string;
  username: string | null;
  username_normalized: string | null;
  name: string;
  unit_kerja: string | null;
  password_hash: string | null;
  role: AppRole;
  status: AccountStatus;
  email_verified: boolean;
  approved_by: string | null;
  approved_at: string | null;
  disabled_at: string | null;
  trashed_at?: string | null;
  trash_purge_after?: string | null;
  trash_previous_status?: AccountStatus | null;
  trashed_by?: string | null;
  trash_cycle_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface SessionRecord {
  id: string;
  user_id: string;
  token_hash: string;
  csrf_token_hash: string;
  expires_at: string;
  idle_expires_at: string;
  revoked_at: string | null;
  user_agent: string | null;
  ip_hint: string | null;
  last_seen_at: string;
  created_at: string;
}

export interface UserPreferencesRecord {
  user_id: string;
  theme: ThemePreference;
  font_size: FontSizePreference;
  privacy_contribution: PrivacyContributionChoice;
  privacy_version: string;
  terms_accepted_at: string | null;
  updated_at: string;
}

export type ConsentType = 'terms' | 'privacy_contribution' | 'development_program';

export interface ConsentHistoryRecord {
  id: string;
  user_id: string;
  consent_type: ConsentType;
  choice: string;
  policy_version: string;
  actor_user_id: string | null;
  changed_at: string;
}

export interface InvitationRecord {
  id: string;
  email: string;
  email_normalized: string;
  role: AppRole;
  token_hash: string;
  created_by: string | null;
  expires_at: string;
  used_at: string | null;
  used_by: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface ActionTokenRecord {
  id: string;
  user_id: string;
  purpose: ActionTokenPurpose;
  token_hash: string;
  created_by: string | null;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface CreateUserInput {
  email: string;
  email_normalized: string;
  username: string;
  username_normalized: string;
  name: string;
  unit_kerja?: string | null;
  password_hash: string | null;
  role: AppRole;
  status: AccountStatus;
  approved_by?: string | null;
  approved_at?: string | null;
}

export interface AuthRepositoryPort {
  findUserById(id: string): Promise<UserRecord | null>;
  findUserByEmailNormalized(emailNorm: string): Promise<UserRecord | null>;
  findUserByUsernameNormalized(usernameNorm: string): Promise<UserRecord | null>;
  listUsers(): Promise<UserRecord[]>;
  countActiveAdmins(): Promise<number>;
  createUser(input: CreateUserInput): Promise<UserRecord>;
  /**
   * Atomically redeems a single-use recipient-bound invitation and creates the active user
   * in one transaction. Returns null (without creating any user row) if the invitation is
   * invalid, expired, already used, revoked, or bound to a different email.
   */
  createUserWithInvitationAtomically(params: {
    user: Omit<CreateUserInput, 'role' | 'status' | 'approved_by' | 'approved_at'>;
    inviteTokenHash: string;
    nowIso: string;
  }): Promise<{ user: UserRecord; invitation: InvitationRecord } | null>;
  updateUserProfile(
    userId: string,
    patch: { name: string; username: string; username_normalized: string; unit_kerja: string | null },
  ): Promise<UserRecord>;
  updateUserPassword(userId: string, passwordHash: string): Promise<void>;
  updateUserStatus(
    userId: string,
    status: AccountStatus,
    meta?: { approved_by?: string | null; approved_at?: string | null; disabled_at?: string | null },
  ): Promise<UserRecord>;
  /**
   * Atomically updates user status while guarding against disabling the last active Admin.
   * Returns `{ ok: false, reason: 'last_admin' }` if the operation would leave 0 active Admins.
   */
  updateUserStatusGuardingLastAdmin(
    userId: string,
    status: AccountStatus,
    meta?: { approved_by?: string | null; approved_at?: string | null; disabled_at?: string | null },
  ): Promise<{ ok: true; user: UserRecord } | { ok: false; reason: 'not_found' | 'last_admin' }>;
  updateUserRole(userId: string, role: AppRole): Promise<UserRecord>;
  /**
   * Atomically updates user role while guarding against demoting the last active Admin.
   */
  updateUserRoleGuardingLastAdmin(
    userId: string,
    role: AppRole,
  ): Promise<{ ok: true; user: UserRecord } | { ok: false; reason: 'not_found' | 'last_admin' }>;

  createSession(input: {
    user_id: string;
    token_hash: string;
    csrf_token_hash: string;
    expires_at: string;
    idle_expires_at: string;
    user_agent: string | null;
    ip_hint: string | null;
  }): Promise<SessionRecord>;
  findSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null>;
  touchSession(sessionId: string, nextIdleExpiresAt: string): Promise<void>;
  listActiveSessions(userId: string): Promise<SessionRecord[]>;
  revokeSession(sessionId: string, userId?: string): Promise<boolean>;
  revokeSessionByTokenHash(tokenHash: string): Promise<boolean>;
  revokeAllUserSessions(userId: string, exceptSessionId?: string): Promise<number>;

  getPreferences(userId: string): Promise<UserPreferencesRecord>;
  upsertPreferences(
    userId: string,
    patch: Partial<{
      theme: ThemePreference;
      font_size: FontSizePreference;
      privacy_contribution: PrivacyContributionChoice;
      privacy_version: string;
      terms_accepted_at: string | null;
    }>,
  ): Promise<UserPreferencesRecord>;
  recordConsent(input: {
    user_id: string;
    consent_type: ConsentType;
    choice: string;
    policy_version: string;
    actor_user_id: string | null;
  }): Promise<ConsentHistoryRecord>;
  listConsentHistory(userId: string): Promise<ConsentHistoryRecord[]>;

  createInvitation(input: {
    email: string;
    email_normalized: string;
    role: AppRole;
    token_hash: string;
    created_by: string | null;
    expires_at: string;
  }): Promise<InvitationRecord>;
  listInvitations(): Promise<InvitationRecord[]>;
  consumeInvitationAtomically(
    tokenHash: string,
    emailNormalized: string,
    usedByUserId: string,
    nowIso: string,
  ): Promise<InvitationRecord | null>;

  createActionToken(input: {
    user_id: string;
    purpose: ActionTokenPurpose;
    token_hash: string;
    created_by: string | null;
    expires_at: string;
  }): Promise<ActionTokenRecord>;
  consumeActionTokenAtomically(
    tokenHash: string,
    purpose: ActionTokenPurpose,
    nowIso: string,
  ): Promise<ActionTokenRecord | null>;
  revokeUserActionTokens(userId: string, purpose: ActionTokenPurpose): Promise<void>;
  hasActivationTokenEvidence(userId: string): Promise<boolean>;
  listUserIdsWithActivationEvidence(): Promise<Set<string>>;
  createUserWithActivationTokenAtomically(params: {
    user: CreateUserInput;
    tokenHash: string;
    createdBy: string | null;
    expiresAt: string;
  }): Promise<{ user: UserRecord; token: ActionTokenRecord }>;
  reissueActivationTokenAtomically(params: {
    userId: string;
    adminId: string | null;
    tokenHash: string;
    expiresAt: string;
    nowIso: string;
  }): Promise<
    | { ok: true; user: UserRecord; token: ActionTokenRecord }
    | { ok: false; reason: 'not_found' | 'trashed' | 'not_eligible' }
  >;
  completeActivationAtomically(params: {
    tokenHash: string;
    nowIso: string;
    passwordHash: string;
    policyVersion: string;
  }): Promise<
    | { ok: true; user: UserRecord }
    | { ok: false; reason: 'invalid_token' | 'account_not_eligible' }
  >;
  completePasswordResetAtomically(params: {
    tokenHash: string;
    nowIso: string;
    passwordHash: string;
  }): Promise<
    | { ok: true; user: UserRecord }
    | { ok: false; reason: 'invalid_token' | 'account_not_eligible' }
  >;
}

export const AUTH_REPOSITORY = Symbol('AUTH_REPOSITORY');

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  return typeof val === 'string' ? val : new Date().toISOString();
}

function toIsoOrNull(val: unknown): string | null {
  if (val == null) return null;
  return toIso(val);
}

function mapUserRow(row: Record<string, unknown>): UserRecord {
  const email = String(row.email || '');
  const username = row.username != null ? String(row.username) : null;
  return {
    id: String(row.id),
    email,
    email_normalized: String(row.email_normalized || email.trim().toLowerCase()),
    username,
    username_normalized: row.username_normalized
      ? String(row.username_normalized)
      : username
        ? username.trim().toLowerCase()
        : null,
    name: String(row.name || ''),
    unit_kerja: row.unit_kerja != null ? String(row.unit_kerja) : null,
    password_hash: row.password_hash != null ? String(row.password_hash) : null,
    role: String(row.role || 'user').toLowerCase() === 'admin' ? 'admin' : 'user',
    status: (String(row.status || 'locked_legacy') as AccountStatus),
    email_verified: Boolean(row.email_verified),
    approved_by: row.approved_by != null ? String(row.approved_by) : null,
    approved_at: toIsoOrNull(row.approved_at),
    disabled_at: toIsoOrNull(row.disabled_at),
    trashed_at: toIsoOrNull(row.trashed_at),
    trash_purge_after: toIsoOrNull(row.trash_purge_after),
    trash_previous_status:
      row.trash_previous_status != null ? (String(row.trash_previous_status) as AccountStatus) : null,
    trashed_by: row.trashed_by != null ? String(row.trashed_by) : null,
    trash_cycle_id: row.trash_cycle_id != null ? String(row.trash_cycle_id) : null,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at || row.created_at),
  };
}

function mapSessionRow(row: Record<string, unknown>): SessionRecord {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    token_hash: String(row.token_hash),
    csrf_token_hash: String(row.csrf_token_hash || ''),
    expires_at: toIso(row.expires_at),
    idle_expires_at: toIso(row.idle_expires_at || row.expires_at),
    revoked_at: toIsoOrNull(row.revoked_at),
    user_agent: row.user_agent != null ? String(row.user_agent) : null,
    ip_hint: row.ip_hint != null ? String(row.ip_hint) : null,
    last_seen_at: toIso(row.last_seen_at || row.created_at),
    created_at: toIso(row.created_at),
  };
}

@Injectable()
export class PgAuthRepository implements AuthRepositoryPort {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async findUserById(id: string): Promise<UserRecord | null> {
    const res = await this.pool.query(`SELECT * FROM users WHERE id = $1 LIMIT 1`, [id]);
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  async findUserByEmailNormalized(emailNorm: string): Promise<UserRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM users WHERE COALESCE(email_normalized, lower(btrim(email))) = $1 LIMIT 1`,
      [emailNorm],
    );
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  async findUserByUsernameNormalized(usernameNorm: string): Promise<UserRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM users WHERE username_normalized = $1 LIMIT 1`,
      [usernameNorm],
    );
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  async listUsers(): Promise<UserRecord[]> {
    const res = await this.pool.query(`SELECT * FROM users ORDER BY created_at DESC`);
    return res.rows.map(mapUserRow);
  }

  async countActiveAdmins(): Promise<number> {
    const res = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM users WHERE role = 'admin' AND status = 'active'`,
    );
    return Number(res.rows[0]?.cnt || 0);
  }

  async createUser(input: CreateUserInput): Promise<UserRecord> {
    const res = await this.pool.query(
      `INSERT INTO users (
         email, email_normalized, username, username_normalized, name, unit_kerja,
         password_hash, role, status, email_verified, approved_by, approved_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, FALSE, $10, $11, NOW())
       RETURNING *`,
      [
        input.email,
        input.email_normalized,
        input.username,
        input.username_normalized,
        input.name,
        input.unit_kerja ?? null,
        input.password_hash,
        input.role,
        input.status,
        input.approved_by ?? null,
        input.approved_at ?? null,
      ],
    );
    if (!res.rows.length) throw new ConflictException('Akun telah berubah. Muat ulang daftar.');
    return mapUserRow(res.rows[0]);
  }

  async createUserWithInvitationAtomically(params: {
    user: Omit<CreateUserInput, 'role' | 'status' | 'approved_by' | 'approved_at'>;
    inviteTokenHash: string;
    nowIso: string;
  }): Promise<{ user: UserRecord; invitation: InvitationRecord } | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Lock matching invitation row first; if invalid/used/expired/wrong email, rollback with 0 user rows created
      const invRes = await client.query(
        `SELECT * FROM account_invitations
         WHERE token_hash = $1
           AND email_normalized = $2
           AND used_at IS NULL
           AND revoked_at IS NULL
           AND expires_at > $3
         FOR UPDATE`,
        [params.inviteTokenHash, params.user.email_normalized, params.nowIso],
      );
      if (!invRes.rows[0]) {
        await client.query('ROLLBACK');
        return null;
      }
      const invRow = invRes.rows[0];
      const assignedRole: AppRole = String(invRow.role) === 'admin' ? 'admin' : 'user';
      const createdBy = invRow.created_by ? String(invRow.created_by) : null;

      const userRes = await client.query(
        `INSERT INTO users (
           email, email_normalized, username, username_normalized, name, unit_kerja,
           password_hash, role, status, email_verified, approved_by, approved_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', FALSE, $9, $10, NOW())
         RETURNING *`,
        [
          params.user.email,
          params.user.email_normalized,
          params.user.username,
          params.user.username_normalized,
          params.user.name,
          params.user.unit_kerja ?? null,
          params.user.password_hash,
          assignedRole,
          createdBy,
          params.nowIso,
        ],
      );
      const createdUser = mapUserRow(userRes.rows[0]);

      const updatedInv = await client.query(
        `UPDATE account_invitations SET used_at = $2, used_by = $3 WHERE id = $1 RETURNING *`,
        [invRow.id, params.nowIso, createdUser.id],
      );
      await client.query('COMMIT');
      const r = updatedInv.rows[0];
      return {
        user: createdUser,
        invitation: {
          id: String(r.id),
          email: String(r.email),
          email_normalized: String(r.email_normalized),
          role: assignedRole,
          token_hash: String(r.token_hash),
          created_by: createdBy,
          expires_at: toIso(r.expires_at),
          used_at: toIsoOrNull(r.used_at),
          used_by: r.used_by ? String(r.used_by) : null,
          revoked_at: toIsoOrNull(r.revoked_at),
          created_at: toIso(r.created_at),
        },
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async updateUserProfile(
    userId: string,
    patch: { name: string; username: string; username_normalized: string; unit_kerja: string | null },
  ): Promise<UserRecord> {
    const res = await this.pool.query(
      `UPDATE users
       SET name = $2, username = $3, username_normalized = $4, unit_kerja = $5, updated_at = NOW()
       WHERE id = $1 AND status = 'active' AND to_jsonb(users)->>'trashed_at' IS NULL
       RETURNING *`,
      [userId, patch.name, patch.username, patch.username_normalized, patch.unit_kerja],
    );
    if (!res.rows.length) throw new ConflictException('Akun telah berubah. Muat ulang daftar.');
    return mapUserRow(res.rows[0]);
  }

  async updateUserPassword(userId: string, passwordHash: string): Promise<void> {
    await this.pool.query(
      `UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1
       AND status = 'active' AND to_jsonb(users)->>'trashed_at' IS NULL`,
      [userId, passwordHash],
    );
  }

  async updateUserStatus(
    userId: string,
    status: AccountStatus,
    meta?: { approved_by?: string | null; approved_at?: string | null; disabled_at?: string | null },
  ): Promise<UserRecord> {
    const res = await this.pool.query(
      `UPDATE users
       SET status = $2,
           approved_by = COALESCE($3, approved_by),
           approved_at = COALESCE($4, approved_at),
           disabled_at = $5,
           updated_at = NOW()
       WHERE id = $1 AND status = 'pending' AND password_hash IS NOT NULL
         AND to_jsonb(users)->>'trashed_at' IS NULL
       RETURNING *`,
      [
        userId,
        status,
        meta?.approved_by ?? null,
        meta?.approved_at ?? null,
        status === 'disabled' ? (meta?.disabled_at ?? new Date().toISOString()) : null,
      ],
    );
    if (!res.rows.length) throw new ConflictException('Akun telah berubah. Muat ulang daftar.');
    return mapUserRow(res.rows[0]);
  }

  async updateUserStatusGuardingLastAdmin(
    userId: string,
    status: AccountStatus,
    meta?: { approved_by?: string | null; approved_at?: string | null; disabled_at?: string | null },
  ): Promise<{ ok: true; user: UserRecord } | { ok: false; reason: 'not_found' | 'last_admin' }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Lock all active admin rows to serialize concurrent disable/demote requests
      const activeAdminsRes = await client.query<{ id: string }>(
        `SELECT id FROM users WHERE role = 'admin' AND status = 'active' AND password_hash IS NOT NULL AND to_jsonb(users)->>'trashed_at' IS NULL ORDER BY id FOR UPDATE`,
      );
      const targetRes = await client.query(`SELECT * FROM users WHERE id = $1 FOR UPDATE`, [userId]);
      if (!targetRes.rows[0]) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_found' };
      }
      const target = mapUserRow(targetRes.rows[0]);
      if (target.trashed_at || !target.password_hash || target.status !== (status === 'active' ? 'disabled' : 'active')) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_found' };
      }
      if (
        status !== 'active' &&
        target.role === 'admin' &&
        target.status === 'active' &&
        activeAdminsRes.rows.length <= 1
      ) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'last_admin' };
      }
      const updRes = await client.query(
        `UPDATE users
         SET status = $2,
             approved_by = COALESCE($3, approved_by),
             approved_at = COALESCE($4, approved_at),
             disabled_at = $5,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          userId,
          status,
          meta?.approved_by ?? null,
          meta?.approved_at ?? null,
          status === 'disabled' ? (meta?.disabled_at ?? new Date().toISOString()) : null,
        ],
      );
      await client.query('COMMIT');
      return { ok: true, user: mapUserRow(updRes.rows[0]) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async updateUserRole(userId: string, role: AppRole): Promise<UserRecord> {
    const res = await this.pool.query(
      `UPDATE users SET role = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [userId, role],
    );
    if (!res.rows.length) throw new ConflictException('Akun telah berubah. Muat ulang daftar.');
    return mapUserRow(res.rows[0]);
  }

  async updateUserRoleGuardingLastAdmin(
    userId: string,
    role: AppRole,
  ): Promise<{ ok: true; user: UserRecord } | { ok: false; reason: 'not_found' | 'last_admin' }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const activeAdminsRes = await client.query<{ id: string }>(
        `SELECT id FROM users WHERE role = 'admin' AND status = 'active' AND password_hash IS NOT NULL AND to_jsonb(users)->>'trashed_at' IS NULL ORDER BY id FOR UPDATE`,
      );
      const targetRes = await client.query(`SELECT * FROM users WHERE id = $1 FOR UPDATE`, [userId]);
      if (!targetRes.rows[0]) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_found' };
      }
      const target = mapUserRow(targetRes.rows[0]);
      if (target.trashed_at || !target.password_hash || target.status !== 'active') {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_found' };
      }
      if (
        target.role === 'admin' &&
        role === 'user' &&
        target.status === 'active' &&
        activeAdminsRes.rows.length <= 1
      ) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'last_admin' };
      }
      const updRes = await client.query(
        `UPDATE users SET role = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [userId, role],
      );
      await client.query('COMMIT');
      return { ok: true, user: mapUserRow(updRes.rows[0]) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async createSession(input: {
    user_id: string;
    token_hash: string;
    csrf_token_hash: string;
    expires_at: string;
    idle_expires_at: string;
    user_agent: string | null;
    ip_hint: string | null;
  }): Promise<SessionRecord> {
    const res = await this.pool.query(
      `INSERT INTO sessions (user_id, token_hash, csrf_token_hash, expires_at, idle_expires_at, user_agent, ip_hint, last_seen_at)
       SELECT id, $2, $3, $4, $5, $6, $7, NOW() FROM users
       WHERE id = $1 AND status = 'active' AND password_hash IS NOT NULL
         AND to_jsonb(users)->>'trashed_at' IS NULL FOR SHARE
       RETURNING *`,
      [
        input.user_id,
        input.token_hash,
        input.csrf_token_hash,
        input.expires_at,
        input.idle_expires_at,
        input.user_agent,
        input.ip_hint,
      ],
    );
    if (!res.rows.length) throw new ConflictException('Akun tidak aktif.');
    return mapSessionRow(res.rows[0]);
  }

  async findSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM sessions WHERE token_hash = $1 LIMIT 1`,
      [tokenHash],
    );
    return res.rows[0] ? mapSessionRow(res.rows[0]) : null;
  }

  async touchSession(sessionId: string, nextIdleExpiresAt: string): Promise<void> {
    await this.pool.query(
      `UPDATE sessions
       SET last_seen_at = NOW(),
           idle_expires_at = LEAST($2::timestamptz, expires_at)
       WHERE id = $1
         AND revoked_at IS NULL
         AND expires_at > NOW()
         AND COALESCE(idle_expires_at, expires_at) > NOW()`,
      [sessionId, nextIdleExpiresAt],
    );
  }

  async listActiveSessions(userId: string): Promise<SessionRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM sessions
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW() AND COALESCE(idle_expires_at, expires_at) > NOW()
       ORDER BY last_seen_at DESC`,
      [userId],
    );
    return res.rows.map(mapSessionRow);
  }

  async revokeSession(sessionId: string, userId?: string): Promise<boolean> {
    const res = userId
      ? await this.pool.query(
          `UPDATE sessions SET revoked_at = NOW() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
          [sessionId, userId],
        )
      : await this.pool.query(
          `UPDATE sessions SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`,
          [sessionId],
        );
    return (res.rowCount ?? 0) > 0;
  }

  async revokeSessionByTokenHash(tokenHash: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE sessions SET revoked_at = NOW() WHERE token_hash = $1 AND revoked_at IS NULL`,
      [tokenHash],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async revokeAllUserSessions(userId: string, exceptSessionId?: string): Promise<number> {
    const res = exceptSessionId
      ? await this.pool.query(
          `UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`,
          [userId, exceptSessionId],
        )
      : await this.pool.query(
          `UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
          [userId],
        );
    return res.rowCount ?? 0;
  }

  async getPreferences(userId: string): Promise<UserPreferencesRecord> {
    const res = await this.pool.query(
      `SELECT * FROM user_preferences WHERE user_id = $1 LIMIT 1`,
      [userId],
    );
    if (!res.rows[0]) {
      return {
        user_id: userId,
        theme: 'system',
        font_size: 'normal',
        privacy_contribution: 'none',
        privacy_version: '1.0',
        terms_accepted_at: null,
        updated_at: new Date().toISOString(),
      };
    }
    const r = res.rows[0];
    return {
      user_id: String(r.user_id),
      theme: (r.theme || 'system') as ThemePreference,
      font_size: (r.font_size || 'normal') as FontSizePreference,
      privacy_contribution: (r.privacy_contribution || 'none') as PrivacyContributionChoice,
      privacy_version: String(r.privacy_version || '1.0'),
      terms_accepted_at: toIsoOrNull(r.terms_accepted_at),
      updated_at: toIso(r.updated_at),
    };
  }

  async upsertPreferences(
    userId: string,
    patch: Partial<{
      theme: ThemePreference;
      font_size: FontSizePreference;
      privacy_contribution: PrivacyContributionChoice;
      privacy_version: string;
      terms_accepted_at: string | null;
    }>,
  ): Promise<UserPreferencesRecord> {
    const current = await this.getPreferences(userId);
    const next = {
      theme: patch.theme ?? current.theme,
      font_size: patch.font_size ?? current.font_size,
      privacy_contribution: patch.privacy_contribution ?? current.privacy_contribution,
      privacy_version: patch.privacy_version ?? current.privacy_version,
      terms_accepted_at:
        patch.terms_accepted_at !== undefined ? patch.terms_accepted_at : current.terms_accepted_at,
    };
    const res = await this.pool.query(
      `INSERT INTO user_preferences (user_id, theme, font_size, privacy_contribution, privacy_version, terms_accepted_at, updated_at)
       SELECT id, $2, $3, $4, $5, $6, NOW() FROM users WHERE id = $1
         AND to_jsonb(users)->>'trashed_at' IS NULL FOR SHARE
       ON CONFLICT (user_id) DO UPDATE SET
         theme = EXCLUDED.theme,
         font_size = EXCLUDED.font_size,
         privacy_contribution = EXCLUDED.privacy_contribution,
         privacy_version = EXCLUDED.privacy_version,
         terms_accepted_at = COALESCE(EXCLUDED.terms_accepted_at, user_preferences.terms_accepted_at),
         updated_at = NOW()
       RETURNING *`,
      [
        userId,
        next.theme,
        next.font_size,
        next.privacy_contribution,
        next.privacy_version,
        next.terms_accepted_at,
      ],
    );
    if (!res.rows.length) throw new ConflictException('Akun tidak tersedia.');
    const r = res.rows[0];
    return {
      user_id: String(r.user_id),
      theme: r.theme as ThemePreference,
      font_size: r.font_size as FontSizePreference,
      privacy_contribution: r.privacy_contribution as PrivacyContributionChoice,
      privacy_version: String(r.privacy_version),
      terms_accepted_at: toIsoOrNull(r.terms_accepted_at),
      updated_at: toIso(r.updated_at),
    };
  }

  async recordConsent(input: {
    user_id: string;
    consent_type: ConsentType;
    choice: string;
    policy_version: string;
    actor_user_id: string | null;
  }): Promise<ConsentHistoryRecord> {
    const res = await this.pool.query(
      `INSERT INTO user_consent_history (user_id, consent_type, choice, policy_version, actor_user_id, changed_at)
       SELECT id, $2, $3, $4, $5, NOW() FROM users WHERE id = $1
         AND to_jsonb(users)->>'trashed_at' IS NULL FOR SHARE
       RETURNING *`,
      [input.user_id, input.consent_type, input.choice, input.policy_version, input.actor_user_id],
    );
    const r = res.rows[0];
    return {
      id: String(r.id),
      user_id: String(r.user_id),
      consent_type: r.consent_type as ConsentType,
      choice: String(r.choice),
      policy_version: String(r.policy_version),
      actor_user_id: r.actor_user_id ? String(r.actor_user_id) : null,
      changed_at: toIso(r.changed_at),
    };
  }

  async listConsentHistory(userId: string): Promise<ConsentHistoryRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM user_consent_history WHERE user_id = $1 ORDER BY changed_at DESC LIMIT 50`,
      [userId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      user_id: String(r.user_id),
      consent_type: r.consent_type as ConsentType,
      choice: String(r.choice),
      policy_version: String(r.policy_version),
      actor_user_id: r.actor_user_id ? String(r.actor_user_id) : null,
      changed_at: toIso(r.changed_at),
    }));
  }

  async createInvitation(input: {
    email: string;
    email_normalized: string;
    role: AppRole;
    token_hash: string;
    created_by: string | null;
    expires_at: string;
  }): Promise<InvitationRecord> {
    const res = await this.pool.query(
      `INSERT INTO account_invitations (email, email_normalized, role, token_hash, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [input.email, input.email_normalized, input.role, input.token_hash, input.created_by, input.expires_at],
    );
    const r = res.rows[0];
    return {
      id: String(r.id),
      email: String(r.email),
      email_normalized: String(r.email_normalized),
      role: String(r.role) === 'admin' ? 'admin' : 'user',
      token_hash: String(r.token_hash),
      created_by: r.created_by ? String(r.created_by) : null,
      expires_at: toIso(r.expires_at),
      used_at: toIsoOrNull(r.used_at),
      used_by: r.used_by ? String(r.used_by) : null,
      revoked_at: toIsoOrNull(r.revoked_at),
      created_at: toIso(r.created_at),
    };
  }

  async listInvitations(): Promise<InvitationRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM account_invitations ORDER BY created_at DESC LIMIT 100`,
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      email: String(r.email),
      email_normalized: String(r.email_normalized),
      role: String(r.role) === 'admin' ? 'admin' : 'user',
      token_hash: String(r.token_hash),
      created_by: r.created_by ? String(r.created_by) : null,
      expires_at: toIso(r.expires_at),
      used_at: toIsoOrNull(r.used_at),
      used_by: r.used_by ? String(r.used_by) : null,
      revoked_at: toIsoOrNull(r.revoked_at),
      created_at: toIso(r.created_at),
    }));
  }

  async consumeInvitationAtomically(
    tokenHash: string,
    emailNormalized: string,
    usedByUserId: string,
    nowIso: string,
  ): Promise<InvitationRecord | null> {
    const res = await this.pool.query(
      `UPDATE account_invitations
       SET used_at = $4, used_by = $3
       WHERE token_hash = $1
         AND email_normalized = $2
         AND used_at IS NULL
         AND revoked_at IS NULL
         AND expires_at > $4
       RETURNING *`,
      [tokenHash, emailNormalized, usedByUserId, nowIso],
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      id: String(r.id),
      email: String(r.email),
      email_normalized: String(r.email_normalized),
      role: String(r.role) === 'admin' ? 'admin' : 'user',
      token_hash: String(r.token_hash),
      created_by: r.created_by ? String(r.created_by) : null,
      expires_at: toIso(r.expires_at),
      used_at: toIsoOrNull(r.used_at),
      used_by: r.used_by ? String(r.used_by) : null,
      revoked_at: toIsoOrNull(r.revoked_at),
      created_at: toIso(r.created_at),
    };
  }

  async createActionToken(input: {
    user_id: string;
    purpose: ActionTokenPurpose;
    token_hash: string;
    created_by: string | null;
    expires_at: string;
  }): Promise<ActionTokenRecord> {
    const res = await this.pool.query(
      `INSERT INTO account_action_tokens (user_id, purpose, token_hash, created_by, expires_at)
       SELECT id, $2, $3, $4, $5 FROM users WHERE id = $1 AND status = 'active'
         AND password_hash IS NOT NULL AND to_jsonb(users)->>'trashed_at' IS NULL FOR SHARE
       RETURNING *`,
      [input.user_id, input.purpose, input.token_hash, input.created_by, input.expires_at],
    );
    const r = res.rows[0];
    if (!r) throw new ConflictException('Status akun telah berubah.');
    return {
      id: String(r.id),
      user_id: String(r.user_id),
      purpose: r.purpose as ActionTokenPurpose,
      token_hash: String(r.token_hash),
      created_by: r.created_by ? String(r.created_by) : null,
      expires_at: toIso(r.expires_at),
      used_at: toIsoOrNull(r.used_at),
      revoked_at: toIsoOrNull(r.revoked_at),
      created_at: toIso(r.created_at),
    };
  }

  async consumeActionTokenAtomically(
    tokenHash: string,
    purpose: ActionTokenPurpose,
    nowIso: string,
  ): Promise<ActionTokenRecord | null> {
    const res = await this.pool.query(
      `UPDATE account_action_tokens
       SET used_at = $3
       WHERE token_hash = $1
         AND purpose = $2
         AND used_at IS NULL
         AND revoked_at IS NULL
         AND expires_at > $3
       RETURNING *`,
      [tokenHash, purpose, nowIso],
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    if (!r) throw new ConflictException('Status akun telah berubah.');
    return {
      id: String(r.id),
      user_id: String(r.user_id),
      purpose: r.purpose as ActionTokenPurpose,
      token_hash: String(r.token_hash),
      created_by: r.created_by ? String(r.created_by) : null,
      expires_at: toIso(r.expires_at),
      used_at: toIsoOrNull(r.used_at),
      revoked_at: toIsoOrNull(r.revoked_at),
      created_at: toIso(r.created_at),
    };
  }

  async revokeUserActionTokens(userId: string, purpose: ActionTokenPurpose): Promise<void> {
    await this.pool.query(
      `UPDATE account_action_tokens SET revoked_at = NOW() WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL AND revoked_at IS NULL`,
      [userId, purpose],
    );
  }

  async hasActivationTokenEvidence(userId: string): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT 1 FROM account_action_tokens WHERE user_id = $1 AND purpose = 'admin_created_activation' LIMIT 1`,
      [userId],
    );
    return (res.rows.length ?? 0) > 0;
  }

  async listUserIdsWithActivationEvidence(): Promise<Set<string>> {
    const res = await this.pool.query<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM account_action_tokens WHERE purpose = 'admin_created_activation'`,
    );
    return new Set(res.rows.map((r) => String(r.user_id)));
  }

  async createUserWithActivationTokenAtomically(params: {
    user: CreateUserInput;
    tokenHash: string;
    createdBy: string | null;
    expiresAt: string;
  }): Promise<{ user: UserRecord; token: ActionTokenRecord }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const userRes = await client.query(
        `INSERT INTO users (
           email, email_normalized, username, username_normalized, name, unit_kerja,
           password_hash, role, status, email_verified, approved_by, approved_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, FALSE, $10, $11, NOW())
         RETURNING *`,
        [
          params.user.email,
          params.user.email_normalized,
          params.user.username,
          params.user.username_normalized,
          params.user.name,
          params.user.unit_kerja ?? null,
          params.user.password_hash,
          params.user.role,
          params.user.status,
          params.user.approved_by ?? null,
          params.user.approved_at ?? null,
        ],
      );
      const createdUser = mapUserRow(userRes.rows[0]);
      const tokRes = await client.query(
        `INSERT INTO account_action_tokens (user_id, purpose, token_hash, created_by, expires_at)
         VALUES ($1, 'admin_created_activation', $2, $3, $4)
         RETURNING *`,
        [createdUser.id, params.tokenHash, params.createdBy, params.expiresAt],
      );
      await client.query('COMMIT');
      const r = tokRes.rows[0];
      return {
        user: createdUser,
        token: {
          id: String(r.id),
          user_id: String(r.user_id),
          purpose: r.purpose as ActionTokenPurpose,
          token_hash: String(r.token_hash),
          created_by: r.created_by ? String(r.created_by) : null,
          expires_at: toIso(r.expires_at),
          used_at: toIsoOrNull(r.used_at),
          revoked_at: toIsoOrNull(r.revoked_at),
          created_at: toIso(r.created_at),
        },
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async reissueActivationTokenAtomically(params: {
    userId: string;
    adminId: string | null;
    tokenHash: string;
    expiresAt: string;
    nowIso: string;
  }): Promise<
    | { ok: true; user: UserRecord; token: ActionTokenRecord }
    | { ok: false; reason: 'not_found' | 'trashed' | 'not_eligible' }
  > {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const actor = await client.query(
        `SELECT id FROM users WHERE id = $1 AND role = 'admin' AND status = 'active'
          AND password_hash IS NOT NULL AND to_jsonb(users)->>'trashed_at' IS NULL FOR SHARE`, [params.adminId]);
      if (!actor.rows.length) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_eligible' };
      }
      const userRes = await client.query(`SELECT * FROM users WHERE id = $1 FOR UPDATE`, [params.userId]);
      if (!userRes.rows[0]) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_found' };
      }
      const user = mapUserRow(userRes.rows[0]);
      if (user.trashed_at) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'trashed' };
      }
      if (user.password_hash || (user.status !== 'pending' && user.status !== 'active')) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_eligible' };
      }
      const evRes = await client.query(
        `SELECT 1 FROM account_action_tokens WHERE user_id = $1 AND purpose = 'admin_created_activation' LIMIT 1`,
        [params.userId],
      );
      if (evRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_eligible' };
      }
      await client.query(
        `UPDATE account_action_tokens
         SET revoked_at = $2
         WHERE user_id = $1
           AND purpose IN ('admin_created_activation', 'password_reset')
           AND used_at IS NULL
           AND revoked_at IS NULL`,
        [params.userId, params.nowIso],
      );
      const tokRes = await client.query(
        `INSERT INTO account_action_tokens (user_id, purpose, token_hash, created_by, expires_at)
         VALUES ($1, 'admin_created_activation', $2, $3, $4)
         RETURNING *`,
        [params.userId, params.tokenHash, params.adminId, params.expiresAt],
      );
      await client.query('COMMIT');
      const r = tokRes.rows[0];
      return {
        ok: true,
        user,
        token: {
          id: String(r.id),
          user_id: String(r.user_id),
          purpose: r.purpose as ActionTokenPurpose,
          token_hash: String(r.token_hash),
          created_by: r.created_by ? String(r.created_by) : null,
          expires_at: toIso(r.expires_at),
          used_at: toIsoOrNull(r.used_at),
          revoked_at: toIsoOrNull(r.revoked_at),
          created_at: toIso(r.created_at),
        },
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async completeActivationAtomically(params: {
    tokenHash: string;
    nowIso: string;
    passwordHash: string;
    policyVersion: string;
  }): Promise<
    | { ok: true; user: UserRecord }
    | { ok: false; reason: 'invalid_token' | 'account_not_eligible' }
  > {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tokRes = await client.query(
        `SELECT * FROM account_action_tokens
         WHERE token_hash = $1 AND purpose = 'admin_created_activation'
         LIMIT 1`,
        [params.tokenHash],
      );
      const tok = tokRes.rows[0];
      if (!tok || tok.used_at || tok.revoked_at || Date.parse(toIso(tok.expires_at)) <= Date.parse(params.nowIso)) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'invalid_token' };
      }

      const userId = String(tok.user_id);
      const userRes = await client.query(`SELECT * FROM users WHERE id = $1 FOR UPDATE`, [userId]);
      if (!userRes.rows[0]) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'account_not_eligible' };
      }
      const user = mapUserRow(userRes.rows[0]);
      if (user.trashed_at || user.password_hash || (user.status !== 'pending' && user.status !== 'active')) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'account_not_eligible' };
      }

      const consumeRes = await client.query(
        `UPDATE account_action_tokens
         SET used_at = $2
         WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL
           AND token_hash = $3 AND user_id = $4 AND purpose = 'admin_created_activation'
           AND expires_at > clock_timestamp()`,
        [tok.id, params.nowIso, params.tokenHash, userId],
      );
      if ((consumeRes.rowCount ?? 0) !== 1) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'invalid_token' };
      }

      await client.query(
        `UPDATE account_action_tokens
         SET revoked_at = $2
         WHERE user_id = $1 AND id <> $3 AND used_at IS NULL AND revoked_at IS NULL`,
        [userId, params.nowIso, tok.id],
      );

      const updUserRes = await client.query(
        `UPDATE users
         SET password_hash = $2, status = 'active', disabled_at = NULL, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [userId, params.passwordHash],
      );

      await client.query(
        `INSERT INTO user_preferences (user_id, theme, font_size, privacy_contribution, privacy_version, terms_accepted_at, updated_at)
         VALUES ($1, 'system', 'normal', 'none', $2, $3, NOW())
         ON CONFLICT (user_id) DO UPDATE SET
           privacy_contribution = 'none',
           privacy_version = EXCLUDED.privacy_version,
           terms_accepted_at = COALESCE(EXCLUDED.terms_accepted_at, user_preferences.terms_accepted_at),
           updated_at = NOW()`,
        [userId, params.policyVersion, params.nowIso],
      );

      await client.query(
        `INSERT INTO user_consent_history (user_id, consent_type, choice, policy_version, actor_user_id, changed_at)
         VALUES ($1, 'terms', 'accepted', $2, $1, NOW()),
                ($1, 'development_program', 'acknowledged_pilot_local', $2, $1, NOW())`,
        [userId, params.policyVersion],
      );

      await client.query('COMMIT');
      return { ok: true, user: mapUserRow(updUserRes.rows[0]) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async completePasswordResetAtomically(params: {
    tokenHash: string;
    nowIso: string;
    passwordHash: string;
  }): Promise<
    | { ok: true; user: UserRecord }
    | { ok: false; reason: 'invalid_token' | 'account_not_eligible' }
  > {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tokRes = await client.query(
        `SELECT * FROM account_action_tokens
         WHERE token_hash = $1 AND purpose = 'password_reset'
         LIMIT 1`,
        [params.tokenHash],
      );
      const tok = tokRes.rows[0];
      if (!tok || tok.used_at || tok.revoked_at || Date.parse(toIso(tok.expires_at)) <= Date.parse(params.nowIso)) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'invalid_token' };
      }

      const userId = String(tok.user_id);
      const userRes = await client.query(`SELECT * FROM users WHERE id = $1 FOR UPDATE`, [userId]);
      if (!userRes.rows[0]) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'account_not_eligible' };
      }
      const user = mapUserRow(userRes.rows[0]);
      if (user.trashed_at || user.status !== 'active' || !user.password_hash) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'account_not_eligible' };
      }

      const consumeRes = await client.query(
        `UPDATE account_action_tokens
         SET used_at = $2
         WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL
           AND token_hash = $3 AND user_id = $4 AND purpose = 'password_reset'
           AND expires_at > clock_timestamp()`,
        [tok.id, params.nowIso, params.tokenHash, userId],
      );
      if ((consumeRes.rowCount ?? 0) !== 1) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'invalid_token' };
      }

      await client.query(
        `UPDATE account_action_tokens
         SET revoked_at = $2
         WHERE user_id = $1 AND purpose = 'password_reset' AND id <> $3 AND used_at IS NULL AND revoked_at IS NULL`,
        [userId, params.nowIso, tok.id],
      );

      const updUserRes = await client.query(
        `UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [userId, params.passwordHash],
      );

      await client.query(
        `UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId],
      );

      await client.query('COMMIT');
      return { ok: true, user: mapUserRow(updUserRes.rows[0]) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}

/**
 * Deterministic in-memory repository for offline Vitest verification (no live DB required).
 */
export class InMemoryAuthRepository implements AuthRepositoryPort {
  readonly users = new Map<string, UserRecord>();
  readonly sessions = new Map<string, SessionRecord>();
  readonly preferences = new Map<string, UserPreferencesRecord>();
  readonly consents: ConsentHistoryRecord[] = [];
  readonly invitations = new Map<string, InvitationRecord>();
  readonly actionTokens = new Map<string, ActionTokenRecord>();
  /** Optional fault-injection hook for offline rollback verification tests. */
  faultInjector?: (stage: string) => void;

  async findUserById(id: string): Promise<UserRecord | null> {
    const u = this.users.get(id);
    return u ? { ...u } : null;
  }

  async findUserByEmailNormalized(emailNorm: string): Promise<UserRecord | null> {
    for (const u of this.users.values()) {
      if (u.email_normalized === emailNorm) return { ...u };
    }
    return null;
  }

  async findUserByUsernameNormalized(usernameNorm: string): Promise<UserRecord | null> {
    for (const u of this.users.values()) {
      if (u.username_normalized === usernameNorm) return { ...u };
    }
    return null;
  }

  async listUsers(): Promise<UserRecord[]> {
    return Array.from(this.users.values()).map((u) => ({ ...u }));
  }

  async countActiveAdmins(): Promise<number> {
    let count = 0;
    for (const u of this.users.values()) {
      if (u.role === 'admin' && u.status === 'active' && !u.trashed_at) count += 1;
    }
    return count;
  }

  async createUser(input: CreateUserInput): Promise<UserRecord> {
    const now = new Date().toISOString();
    const rec: UserRecord = {
      id: crypto.randomUUID(),
      email: input.email,
      email_normalized: input.email_normalized,
      username: input.username,
      username_normalized: input.username_normalized,
      name: input.name,
      unit_kerja: input.unit_kerja ?? null,
      password_hash: input.password_hash,
      role: input.role,
      status: input.status,
      email_verified: false,
      approved_by: input.approved_by ?? null,
      approved_at: input.approved_at ?? null,
      disabled_at: null,
      created_at: now,
      updated_at: now,
    };
    this.users.set(rec.id, rec);
    return { ...rec };
  }

  async createUserWithInvitationAtomically(params: {
    user: Omit<CreateUserInput, 'role' | 'status' | 'approved_by' | 'approved_at'>;
    inviteTokenHash: string;
    nowIso: string;
  }): Promise<{ user: UserRecord; invitation: InvitationRecord } | null> {
    const nowTs = Date.parse(params.nowIso);
    let matchedInv: InvitationRecord | null = null;
    for (const inv of this.invitations.values()) {
      if (
        inv.token_hash === params.inviteTokenHash &&
        inv.email_normalized === params.user.email_normalized &&
        !inv.used_at &&
        !inv.revoked_at &&
        Date.parse(inv.expires_at) > nowTs
      ) {
        matchedInv = inv;
        break;
      }
    }
    if (!matchedInv) {
      return null;
    }
    const rec: UserRecord = {
      id: crypto.randomUUID(),
      email: params.user.email,
      email_normalized: params.user.email_normalized,
      username: params.user.username,
      username_normalized: params.user.username_normalized,
      name: params.user.name,
      unit_kerja: params.user.unit_kerja ?? null,
      password_hash: params.user.password_hash,
      role: matchedInv.role,
      status: 'active',
      email_verified: false,
      approved_by: matchedInv.created_by,
      approved_at: params.nowIso,
      disabled_at: null,
      created_at: params.nowIso,
      updated_at: params.nowIso,
    };
    this.users.set(rec.id, rec);
    matchedInv.used_at = params.nowIso;
    matchedInv.used_by = rec.id;
    return { user: { ...rec }, invitation: { ...matchedInv } };
  }

  async updateUserProfile(
    userId: string,
    patch: { name: string; username: string; username_normalized: string; unit_kerja: string | null },
  ): Promise<UserRecord> {
    const u = this.users.get(userId);
    if (!u) throw new Error('User not found');
    const updated: UserRecord = {
      ...u,
      name: patch.name,
      username: patch.username,
      username_normalized: patch.username_normalized,
      unit_kerja: patch.unit_kerja,
      updated_at: new Date().toISOString(),
    };
    this.users.set(userId, updated);
    return { ...updated };
  }

  async updateUserPassword(userId: string, passwordHash: string): Promise<void> {
    const u = this.users.get(userId);
    if (!u) throw new Error('User not found');
    u.password_hash = passwordHash;
    u.updated_at = new Date().toISOString();
  }

  async updateUserStatus(
    userId: string,
    status: AccountStatus,
    meta?: { approved_by?: string | null; approved_at?: string | null; disabled_at?: string | null },
  ): Promise<UserRecord> {
    const u = this.users.get(userId);
    if (!u) throw new Error('User not found');
    const updated: UserRecord = {
      ...u,
      status,
      approved_by: meta?.approved_by !== undefined ? meta.approved_by : u.approved_by,
      approved_at: meta?.approved_at !== undefined ? meta.approved_at : u.approved_at,
      disabled_at: status === 'disabled' ? (meta?.disabled_at ?? new Date().toISOString()) : null,
      updated_at: new Date().toISOString(),
    };
    this.users.set(userId, updated);
    return { ...updated };
  }

  async updateUserStatusGuardingLastAdmin(
    userId: string,
    status: AccountStatus,
    meta?: { approved_by?: string | null; approved_at?: string | null; disabled_at?: string | null },
  ): Promise<{ ok: true; user: UserRecord } | { ok: false; reason: 'not_found' | 'last_admin' }> {
    // Synchronous check-and-update in JS event loop ensures atomicity across concurrent promises
    const u = this.users.get(userId);
    if (!u) return { ok: false, reason: 'not_found' };
    if (u.trashed_at || !u.password_hash || u.status !== (status === 'active' ? 'disabled' : 'active')) return { ok: false, reason: 'not_found' };
    if (status !== 'active' && u.role === 'admin' && u.status === 'active' && !u.trashed_at) {
      let activeAdmins = 0;
      for (const candidate of this.users.values()) {
        if (candidate.role === 'admin' && candidate.status === 'active' && candidate.password_hash && !candidate.trashed_at) activeAdmins += 1;
      }
      if (activeAdmins <= 1) return { ok: false, reason: 'last_admin' };
    }
    const updated: UserRecord = {
      ...u,
      status,
      approved_by: meta?.approved_by !== undefined ? meta.approved_by : u.approved_by,
      approved_at: meta?.approved_at !== undefined ? meta.approved_at : u.approved_at,
      disabled_at: status === 'disabled' ? (meta?.disabled_at ?? new Date().toISOString()) : null,
      updated_at: new Date().toISOString(),
    };
    this.users.set(userId, updated);
    return { ok: true, user: { ...updated } };
  }

  async updateUserRole(userId: string, role: AppRole): Promise<UserRecord> {
    const u = this.users.get(userId);
    if (!u) throw new Error('User not found');
    const updated: UserRecord = { ...u, role, updated_at: new Date().toISOString() };
    this.users.set(userId, updated);
    return { ...updated };
  }

  async updateUserRoleGuardingLastAdmin(
    userId: string,
    role: AppRole,
  ): Promise<{ ok: true; user: UserRecord } | { ok: false; reason: 'not_found' | 'last_admin' }> {
    const u = this.users.get(userId);
    if (!u) return { ok: false, reason: 'not_found' };
    if (u.role === 'admin' && role === 'user' && u.status === 'active' && !u.trashed_at) {
      let activeAdmins = 0;
      for (const candidate of this.users.values()) {
        if (candidate.role === 'admin' && candidate.status === 'active' && candidate.password_hash && !candidate.trashed_at) activeAdmins += 1;
      }
      if (activeAdmins <= 1) return { ok: false, reason: 'last_admin' };
    }
    const updated: UserRecord = { ...u, role, updated_at: new Date().toISOString() };
    this.users.set(userId, updated);
    return { ok: true, user: { ...updated } };
  }

  async createSession(input: {
    user_id: string;
    token_hash: string;
    csrf_token_hash: string;
    expires_at: string;
    idle_expires_at: string;
    user_agent: string | null;
    ip_hint: string | null;
  }): Promise<SessionRecord> {
    const now = new Date().toISOString();
    const rec: SessionRecord = {
      id: crypto.randomUUID(),
      user_id: input.user_id,
      token_hash: input.token_hash,
      csrf_token_hash: input.csrf_token_hash,
      expires_at: input.expires_at,
      idle_expires_at: input.idle_expires_at,
      revoked_at: null,
      user_agent: input.user_agent,
      ip_hint: input.ip_hint,
      last_seen_at: now,
      created_at: now,
    };
    this.sessions.set(rec.id, rec);
    return { ...rec };
  }

  async findSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    for (const s of this.sessions.values()) {
      if (s.token_hash === tokenHash) return { ...s };
    }
    return null;
  }

  async touchSession(sessionId: string, nextIdleExpiresAt: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s || s.revoked_at) return;
    const nowMs = Date.now();
    const absMs = Date.parse(s.expires_at);
    const curIdleMs = Date.parse(s.idle_expires_at);
    if (absMs <= nowMs || curIdleMs <= nowMs) return;
    const clampedMs = Math.min(Date.parse(nextIdleExpiresAt), absMs);
    s.last_seen_at = new Date(nowMs).toISOString();
    s.idle_expires_at = new Date(clampedMs).toISOString();
  }

  async listActiveSessions(userId: string): Promise<SessionRecord[]> {
    const now = Date.now();
    return Array.from(this.sessions.values())
      .filter(
        (s) =>
          s.user_id === userId &&
          !s.revoked_at &&
          Date.parse(s.expires_at) > now &&
          Date.parse(s.idle_expires_at) > now,
      )
      .map((s) => ({ ...s }));
  }

  async revokeSession(sessionId: string, userId?: string): Promise<boolean> {
    const s = this.sessions.get(sessionId);
    if (!s || s.revoked_at) return false;
    if (userId && s.user_id !== userId) return false;
    s.revoked_at = new Date().toISOString();
    return true;
  }

  async revokeSessionByTokenHash(tokenHash: string): Promise<boolean> {
    for (const s of this.sessions.values()) {
      if (s.token_hash === tokenHash && !s.revoked_at) {
        s.revoked_at = new Date().toISOString();
        return true;
      }
    }
    return false;
  }

  async revokeAllUserSessions(userId: string, exceptSessionId?: string): Promise<number> {
    let count = 0;
    const now = new Date().toISOString();
    for (const s of this.sessions.values()) {
      if (s.user_id === userId && !s.revoked_at && (!exceptSessionId || s.id !== exceptSessionId)) {
        s.revoked_at = now;
        count += 1;
      }
    }
    return count;
  }

  async getPreferences(userId: string): Promise<UserPreferencesRecord> {
    const existing = this.preferences.get(userId);
    if (existing) return { ...existing };
    return {
      user_id: userId,
      theme: 'system',
      font_size: 'normal',
      privacy_contribution: 'none',
      privacy_version: '1.0',
      terms_accepted_at: null,
      updated_at: new Date().toISOString(),
    };
  }

  async upsertPreferences(
    userId: string,
    patch: Partial<{
      theme: ThemePreference;
      font_size: FontSizePreference;
      privacy_contribution: PrivacyContributionChoice;
      privacy_version: string;
      terms_accepted_at: string | null;
    }>,
  ): Promise<UserPreferencesRecord> {
    const current = await this.getPreferences(userId);
    const updated: UserPreferencesRecord = {
      ...current,
      ...patch,
      terms_accepted_at:
        patch.terms_accepted_at !== undefined ? patch.terms_accepted_at : current.terms_accepted_at,
      updated_at: new Date().toISOString(),
    };
    this.preferences.set(userId, updated);
    return { ...updated };
  }

  async recordConsent(input: {
    user_id: string;
    consent_type: ConsentType;
    choice: string;
    policy_version: string;
    actor_user_id: string | null;
  }): Promise<ConsentHistoryRecord> {
    const rec: ConsentHistoryRecord = {
      id: crypto.randomUUID(),
      user_id: input.user_id,
      consent_type: input.consent_type,
      choice: input.choice,
      policy_version: input.policy_version,
      actor_user_id: input.actor_user_id,
      changed_at: new Date().toISOString(),
    };
    this.consents.push(rec);
    return { ...rec };
  }

  async listConsentHistory(userId: string): Promise<ConsentHistoryRecord[]> {
    return this.consents.filter((c) => c.user_id === userId).map((c) => ({ ...c }));
  }

  async createInvitation(input: {
    email: string;
    email_normalized: string;
    role: AppRole;
    token_hash: string;
    created_by: string | null;
    expires_at: string;
  }): Promise<InvitationRecord> {
    const rec: InvitationRecord = {
      id: crypto.randomUUID(),
      email: input.email,
      email_normalized: input.email_normalized,
      role: input.role,
      token_hash: input.token_hash,
      created_by: input.created_by,
      expires_at: input.expires_at,
      used_at: null,
      used_by: null,
      revoked_at: null,
      created_at: new Date().toISOString(),
    };
    this.invitations.set(rec.id, rec);
    return { ...rec };
  }

  async listInvitations(): Promise<InvitationRecord[]> {
    return Array.from(this.invitations.values()).map((i) => ({ ...i }));
  }

  async consumeInvitationAtomically(
    tokenHash: string,
    emailNormalized: string,
    usedByUserId: string,
    nowIso: string,
  ): Promise<InvitationRecord | null> {
    const nowTs = Date.parse(nowIso);
    for (const inv of this.invitations.values()) {
      if (
        inv.token_hash === tokenHash &&
        inv.email_normalized === emailNormalized &&
        !inv.used_at &&
        !inv.revoked_at &&
        Date.parse(inv.expires_at) > nowTs
      ) {
        inv.used_at = nowIso;
        inv.used_by = usedByUserId;
        return { ...inv };
      }
    }
    return null;
  }

  async createActionToken(input: {
    user_id: string;
    purpose: ActionTokenPurpose;
    token_hash: string;
    created_by: string | null;
    expires_at: string;
  }): Promise<ActionTokenRecord> {
    const rec: ActionTokenRecord = {
      id: crypto.randomUUID(),
      user_id: input.user_id,
      purpose: input.purpose,
      token_hash: input.token_hash,
      created_by: input.created_by,
      expires_at: input.expires_at,
      used_at: null,
      revoked_at: null,
      created_at: new Date().toISOString(),
    };
    this.actionTokens.set(rec.id, rec);
    return { ...rec };
  }

  async consumeActionTokenAtomically(
    tokenHash: string,
    purpose: ActionTokenPurpose,
    nowIso: string,
  ): Promise<ActionTokenRecord | null> {
    const nowTs = Date.parse(nowIso);
    for (const tok of this.actionTokens.values()) {
      if (
        tok.token_hash === tokenHash &&
        tok.purpose === purpose &&
        !tok.used_at &&
        !tok.revoked_at &&
        Date.parse(tok.expires_at) > nowTs
      ) {
        tok.used_at = nowIso;
        return { ...tok };
      }
    }
    return null;
  }

  async revokeUserActionTokens(userId: string, purpose: ActionTokenPurpose): Promise<void> {
    const now = new Date().toISOString();
    for (const tok of this.actionTokens.values()) {
      if (tok.user_id === userId && tok.purpose === purpose && !tok.used_at && !tok.revoked_at) {
        tok.revoked_at = now;
      }
    }
  }

  async hasActivationTokenEvidence(userId: string): Promise<boolean> {
    for (const tok of this.actionTokens.values()) {
      if (tok.user_id === userId && tok.purpose === 'admin_created_activation') return true;
    }
    return false;
  }

  async listUserIdsWithActivationEvidence(): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const tok of this.actionTokens.values()) {
      if (tok.purpose === 'admin_created_activation') ids.add(tok.user_id);
    }
    return ids;
  }

  // Memory adapter mutations are synchronous. Restore only the affected
  // account and its rows if a simulated statement fails.
  private withAccountRollback<T>(userId: string, mutate: () => T): T {
    const before = this.users.get(userId);
    const savedUser = before && { ...before };
    const snapshot = <R extends { user_id: string }>(table: Map<string, R>) => {
      const saved = new Map<string, R>();
      for (const [id, row] of table) if (row.user_id === userId) saved.set(id, { ...row });
      return () => {
        for (const [id, row] of table) if (row.user_id === userId) table.delete(id);
        for (const [id, row] of saved) table.set(id, row);
      };
    };
    const restoreTokens = snapshot(this.actionTokens);
    const restoreSessions = snapshot(this.sessions);
    try {
      return mutate();
    } catch (error) {
      if (savedUser) this.users.set(userId, savedUser);
      else this.users.delete(userId);
      restoreTokens();
      restoreSessions();
      throw error;
    }
  }

  async createUserWithActivationTokenAtomically(params: {
    user: CreateUserInput;
    tokenHash: string;
    createdBy: string | null;
    expiresAt: string;
  }): Promise<{ user: UserRecord; token: ActionTokenRecord }> {
    const now = new Date().toISOString();
    const user: UserRecord = {
      id: crypto.randomUUID(),
      email: params.user.email,
      email_normalized: params.user.email_normalized,
      username: params.user.username,
      username_normalized: params.user.username_normalized,
      name: params.user.name,
      unit_kerja: params.user.unit_kerja ?? null,
      password_hash: params.user.password_hash,
      role: params.user.role,
      status: params.user.status,
      email_verified: false,
      approved_by: params.user.approved_by ?? null,
      approved_at: params.user.approved_at ?? null,
      disabled_at: null,
      trashed_at: null,
      trash_purge_after: null,
      trash_previous_status: null,
      trashed_by: null,
      trash_cycle_id: null,
      created_at: now,
      updated_at: now,
    };
    const token: ActionTokenRecord = {
      id: crypto.randomUUID(),
      user_id: user.id,
      purpose: 'admin_created_activation',
      token_hash: params.tokenHash,
      created_by: params.createdBy,
      expires_at: params.expiresAt,
      used_at: null,
      revoked_at: null,
      created_at: now,
    };
    return this.withAccountRollback(user.id, () => {
      this.users.set(user.id, user);
      this.faultInjector?.('create_after_user');
      this.actionTokens.set(token.id, token);
      this.faultInjector?.('create_after_token');
      return { user: { ...user }, token: { ...token } };
    });
  }

  async reissueActivationTokenAtomically(params: {
    userId: string;
    adminId: string | null;
    tokenHash: string;
    expiresAt: string;
    nowIso: string;
  }): Promise<
    | { ok: true; user: UserRecord; token: ActionTokenRecord }
    | { ok: false; reason: 'not_found' | 'trashed' | 'not_eligible' }
  > {
    const user = this.users.get(params.userId);
    if (!user) return { ok: false, reason: 'not_found' };
    if (user.trashed_at) return { ok: false, reason: 'trashed' };
    if (user.password_hash || (user.status !== 'pending' && user.status !== 'active')) {
      return { ok: false, reason: 'not_eligible' };
    }
    const actor = params.adminId && this.users.get(params.adminId);
    if (!actor || actor.role !== 'admin' || actor.status !== 'active' || actor.trashed_at || !actor.password_hash) {
      return { ok: false, reason: 'not_eligible' };
    }
    const hasEvidence = [...this.actionTokens.values()].some(t =>
      t.user_id === user.id && t.purpose === 'admin_created_activation');
    if (!hasEvidence) return { ok: false, reason: 'not_eligible' };

    const token: ActionTokenRecord = {
      id: crypto.randomUUID(),
      user_id: user.id,
      purpose: 'admin_created_activation',
      token_hash: params.tokenHash,
      created_by: params.adminId,
      expires_at: params.expiresAt,
      used_at: null,
      revoked_at: null,
      created_at: params.nowIso,
    };
    return this.withAccountRollback(user.id, () => {
      for (const tok of this.actionTokens.values()) {
        if (tok.user_id === user.id && !tok.used_at && !tok.revoked_at &&
            (tok.purpose === 'admin_created_activation' || tok.purpose === 'password_reset')) {
          tok.revoked_at = params.nowIso;
        }
      }
      this.faultInjector?.('reissue_after_revoke');
      this.actionTokens.set(token.id, token);
      this.faultInjector?.('reissue_after_insert');
      return { ok: true as const, user: { ...user }, token: { ...token } };
    });
  }

  async completeActivationAtomically(params: {
    tokenHash: string;
    nowIso: string;
    passwordHash: string;
    policyVersion: string;
  }): Promise<
    | { ok: true; user: UserRecord }
    | { ok: false; reason: 'invalid_token' | 'account_not_eligible' }
  > {
    const nowTs = Date.parse(params.nowIso);
    let matchedTok: ActionTokenRecord | null = null;
    for (const tok of this.actionTokens.values()) {
      if (tok.token_hash === params.tokenHash && tok.purpose === 'admin_created_activation') {
        matchedTok = tok;
        break;
      }
    }
    if (!matchedTok || matchedTok.used_at || matchedTok.revoked_at || Date.parse(matchedTok.expires_at) <= nowTs) {
      return { ok: false, reason: 'invalid_token' };
    }
    const user = this.users.get(matchedTok.user_id);
    if (!user || user.trashed_at || user.password_hash || (user.status !== 'pending' && user.status !== 'active')) {
      return { ok: false, reason: 'account_not_eligible' };
    }

    const prevUser = { ...user };
    const prevPref = this.preferences.get(user.id) ? { ...this.preferences.get(user.id)! } : null;
    const prevTokSnapshot = new Map<string, { used_at: string | null; revoked_at: string | null }>();
    for (const [id, t] of this.actionTokens.entries()) {
      prevTokSnapshot.set(id, { used_at: t.used_at, revoked_at: t.revoked_at });
    }
    const prevConsentLen = this.consents.length;

    try {
      matchedTok.used_at = params.nowIso;
      this.faultInjector?.('activation_after_consume');
      for (const tok of this.actionTokens.values()) {
        if (tok.user_id === user.id && tok.id !== matchedTok.id && !tok.used_at && !tok.revoked_at) {
          tok.revoked_at = params.nowIso;
        }
      }
      this.faultInjector?.('activation_after_revoke');

      user.password_hash = params.passwordHash;
      user.status = 'active';
      user.disabled_at = null;
      user.updated_at = params.nowIso;

      this.faultInjector?.('activation_after_password');
      const curPref = this.preferences.get(user.id);
      this.preferences.set(user.id, {
        user_id: user.id,
        theme: curPref?.theme ?? 'system',
        font_size: curPref?.font_size ?? 'normal',
        privacy_contribution: 'none',
        privacy_version: params.policyVersion,
        terms_accepted_at: curPref?.terms_accepted_at ?? params.nowIso,
        updated_at: params.nowIso,
      });

      this.faultInjector?.('activation_after_preferences');

      this.consents.push(
        {
          id: crypto.randomUUID(),
          user_id: user.id,
          consent_type: 'terms',
          choice: 'accepted',
          policy_version: params.policyVersion,
          actor_user_id: user.id,
          changed_at: params.nowIso,
        },
        {
          id: crypto.randomUUID(),
          user_id: user.id,
          consent_type: 'development_program',
          choice: 'acknowledged_pilot_local',
          policy_version: params.policyVersion,
          actor_user_id: user.id,
          changed_at: params.nowIso,
        },
      );
      this.faultInjector?.('activation_after_consent');
      return { ok: true, user: { ...user } };
    } catch (err) {
      this.users.set(user.id, prevUser);
      if (prevPref) this.preferences.set(user.id, prevPref);
      else this.preferences.delete(user.id);
      for (const [id, snap] of prevTokSnapshot.entries()) {
        const t = this.actionTokens.get(id);
        if (t) {
          t.used_at = snap.used_at;
          t.revoked_at = snap.revoked_at;
        }
      }
      this.consents.length = prevConsentLen;
      throw err;
    }
  }

  async completePasswordResetAtomically(params: {
    tokenHash: string;
    nowIso: string;
    passwordHash: string;
  }): Promise<
    | { ok: true; user: UserRecord }
    | { ok: false; reason: 'invalid_token' | 'account_not_eligible' }
  > {
    const nowTs = Date.parse(params.nowIso);
    let matchedTok: ActionTokenRecord | null = null;
    for (const tok of this.actionTokens.values()) {
      if (tok.token_hash === params.tokenHash && tok.purpose === 'password_reset') {
        matchedTok = tok;
        break;
      }
    }
    if (!matchedTok || matchedTok.used_at || matchedTok.revoked_at || Date.parse(matchedTok.expires_at) <= nowTs) {
      return { ok: false, reason: 'invalid_token' };
    }
    const user = this.users.get(matchedTok.user_id);
    if (!user || user.trashed_at || user.status !== 'active' || !user.password_hash) {
      return { ok: false, reason: 'account_not_eligible' };
    }

    const token = matchedTok;
    return this.withAccountRollback(user.id, () => {
      token.used_at = params.nowIso;
      this.faultInjector?.('reset_after_consume');
      for (const tok of this.actionTokens.values()) {
        if (tok.user_id === user.id && tok.purpose === 'password_reset' &&
            tok.id !== token.id && !tok.used_at && !tok.revoked_at) {
          tok.revoked_at = params.nowIso;
        }
      }
      this.faultInjector?.('reset_after_revoke');
      user.password_hash = params.passwordHash;
      user.updated_at = params.nowIso;
      this.faultInjector?.('reset_after_password');
      for (const session of this.sessions.values()) {
        if (session.user_id === user.id && !session.revoked_at) session.revoked_at = params.nowIso;
      }
      this.faultInjector?.('reset_after_sessions');
      return { ok: true as const, user: { ...user } };
    });
  }
}
