import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { loadAppConfig } from '../config/env';
import { AuditLogService } from '../security/audit-log.service';
import { type AppRole } from './access-policy';
import {
  normalizeEmail,
  validateDisplayName,
  validateEmail,
  validateUnitKerjaInput,
  validateUsername,
} from './account-validation';
export { normalizeEmail, validateDisplayName, validateEmail, validateUsername };
import {
  AUTH_REPOSITORY,
  type AuthRepositoryPort,
  type FontSizePreference,
  type PrivacyContributionChoice,
  type ThemePreference,
  type UserPreferencesRecord,
  type UserRecord,
} from './auth.repository';
import {
  Argon2UnavailableError,
  constantTimeEqual,
  deriveSessionCsrfToken,
  generateOpaqueToken,
  hashOpaqueToken,
  hashPassword,
  isArgon2Available,
  validatePasswordPolicy,
  verifyPassword,
} from './password';

export const PRIVACY_POLICY_VERSION = '1.1';

export type AdminAccountState =
  | 'awaiting_activation'
  | 'awaiting_approval'
  | 'active'
  | 'disabled'
  | 'rejected'
  | 'ambiguous';

export interface PublicUserDto {
  id: string;
  username: string;
  email: string;
  email_verified: boolean;
  name: string;
  unit_kerja: string | null;
  role: AppRole;
  status: UserRecord['status'];
  local?: boolean;
  created_at?: string;
}

export interface AdminUserListItemDto extends PublicUserDto {
  account_state: AdminAccountState;
  has_password: boolean;
}

export interface SessionInfoDto {
  id: string;
  current: boolean;
  user_agent: string | null;
  ip_hint: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
}

export interface RegisterDto {
  name: string;
  username: string;
  email: string;
  unit_kerja?: string | null;
  password: string;
  password_confirm: string;
  terms_accepted: boolean;
  policy_version?: string;
  privacy_contribution?: PrivacyContributionChoice;
  invite_token?: string;
}

export interface LoginDto {
  identifier: string;
  password: string;
}

export interface ActivateAccountDto {
  token: string;
  password: string;
  password_confirm: string;
  terms_accepted: boolean;
  policy_version?: string;
  privacy_contribution?: PrivacyContributionChoice;
}

export interface ResetPasswordDto {
  token: string;
  new_password: string;
  new_password_confirm: string;
}

export interface UpdateProfileDto {
  name: string;
  username: string;
  unit_kerja?: string | null;
}

export interface UpdatePreferencesDto {
  theme?: ThemePreference;
  font_size?: FontSizePreference;
  privacy_contribution?: PrivacyContributionChoice;
}

export interface ChangePasswordDto {
  current_password: string;
  new_password: string;
  new_password_confirm: string;
  revoke_other_sessions?: boolean;
}

export interface AuthenticatedContext {
  user: PublicUserDto;
  session_id: string | null;
  csrf_token_hash: string | null;
  csrf_token?: string | null;
  local: boolean;
}

interface LoginAttemptBucket {
  failures: number;
  lockedUntilMs: number;
  lastAttemptMs: number;
}

const GENERIC_LOGIN_ERROR = 'Username/email atau kata sandi tidak valid, atau akun belum aktif.';

export function validateUnitKerja(raw: string | null | undefined): string | null {
  const res = validateUnitKerjaInput(raw);
  if (!res.ok) {
    throw new BadRequestException(res.message);
  }
  return res.value;
}

export function validatePrivacyChoice(raw: unknown): PrivacyContributionChoice {
  if (raw === undefined || raw === null || raw === '') return 'none';
  if (raw === 'full' || raw === 'selective' || raw === 'none') return raw;
  throw new BadRequestException('Pilihan kontribusi privasi tidak valid.');
}

function toPublicUserDto(user: UserRecord): PublicUserDto {
  return {
    id: user.id,
    username: user.username || user.email.split('@')[0],
    email: user.email,
    email_verified: user.email_verified,
    name: user.name,
    unit_kerja: user.unit_kerja,
    role: user.role,
    status: user.status,
    local: false,
    created_at: user.created_at,
  };
}

export function classifyAdminAccountState(
  user: UserRecord,
  hasActivationEvidence: boolean,
): AdminAccountState {
  if (user.trashed_at) return 'ambiguous';
  const hasPassword = Boolean(user.password_hash);
  if ((user.status === 'pending' || user.status === 'active') && !hasPassword) {
    return hasActivationEvidence ? 'awaiting_activation' : 'ambiguous';
  }
  if (user.status === 'pending' && hasPassword) return hasActivationEvidence ? 'ambiguous' : 'awaiting_approval';
  if (user.status === 'active' && hasPassword) return 'active';
  if (user.status === 'disabled') return 'disabled';
  if (user.status === 'rejected') return 'rejected';
  return 'ambiguous';
}

function toAdminUserListItemDto(
  user: UserRecord,
  hasActivationEvidence: boolean,
): AdminUserListItemDto {
  return {
    ...toPublicUserDto(user),
    account_state: classifyAdminAccountState(user, hasActivationEvidence),
    has_password: Boolean(user.password_hash),
  };
}

@Injectable()
export class AuthService {
  private readonly loginAttempts = new Map<string, LoginAttemptBucket>();
  private readonly registrationSuccessByIp = new Map<string, number[]>();
  private readonly reissueAttemptsByKey = new Map<string, number[]>();
  private static readonly MAX_REGISTRATIONS_PER_IP_WINDOW = 30;
  private static readonly REGISTRATION_WINDOW_MS = 15 * 60_000;
  private static readonly MAX_REISSUE_PER_WINDOW = 10;
  private static readonly REISSUE_WINDOW_MS = 15 * 60_000;

  constructor(
    @Inject(AUTH_REPOSITORY) private readonly repo: AuthRepositoryPort,
    private readonly auditLog: AuditLogService,
  ) {}

  private ensureArgon2Ready(): void {
    if (!isArgon2Available()) {
      throw new ServiceUnavailableException(new Argon2UnavailableError().message);
    }
  }

  private checkProgressiveLockout(keys: string[]): void {
    const now = Date.now();
    for (const key of keys) {
      const bucket = this.loginAttempts.get(key);
      if (bucket && bucket.lockedUntilMs > now) {
        const retrySec = Math.max(1, Math.ceil((bucket.lockedUntilMs - now) / 1000));
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            code: 'auth_rate_limited',
            message: `Terlalu banyak percobaan masuk gagal. Coba lagi dalam ${retrySec} detik.`,
            retry_after_seconds: retrySec,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
  }

  private recordLoginFailure(keys: string[]): void {
    const now = Date.now();
    for (const key of keys) {
      const prev = this.loginAttempts.get(key);
      const failures = prev && now - prev.lastAttemptMs < 15 * 60_000 ? prev.failures + 1 : 1;
      // Progressive backoff starting at 5 failures: 15s, 30s, 60s, 120s, max 300s
      let lockMs = 0;
      if (failures >= 5) {
        lockMs = Math.min(300_000, 15_000 * Math.pow(2, failures - 5));
      }
      this.loginAttempts.set(key, {
        failures,
        lockedUntilMs: lockMs > 0 ? now + lockMs : 0,
        lastAttemptMs: now,
      });
      if (this.loginAttempts.size > 4000) {
        const oldest = this.loginAttempts.keys().next().value;
        if (oldest) this.loginAttempts.delete(oldest);
      }
    }
  }

  private clearLoginFailures(keys: string[]): void {
    for (const key of keys) {
      this.loginAttempts.delete(key);
    }
  }

  private checkRegistrationSuccessQuota(ipKey: string): void {
    const now = Date.now();
    const cutoff = now - AuthService.REGISTRATION_WINDOW_MS;
    const recent = (this.registrationSuccessByIp.get(ipKey) || []).filter((ts) => ts > cutoff);
    if (recent.length >= AuthService.MAX_REGISTRATIONS_PER_IP_WINDOW) {
      const oldestTs = recent[0] ?? now;
      const retrySec = Math.max(1, Math.ceil((oldestTs + AuthService.REGISTRATION_WINDOW_MS - now) / 1000));
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          code: 'registration_rate_limited',
          message: `Batas pendaftaran dari jaringan ini tercapai sementara. Coba lagi dalam ${retrySec} detik.`,
          retry_after_seconds: retrySec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.registrationSuccessByIp.set(ipKey, recent);
  }

  private recordRegistrationSuccess(ipKey: string): void {
    const now = Date.now();
    const cutoff = now - AuthService.REGISTRATION_WINDOW_MS;
    const recent = (this.registrationSuccessByIp.get(ipKey) || []).filter((ts) => ts > cutoff);
    recent.push(now);
    this.registrationSuccessByIp.set(ipKey, recent);
    if (this.registrationSuccessByIp.size > 4000) {
      const oldest = this.registrationSuccessByIp.keys().next().value;
      if (oldest) this.registrationSuccessByIp.delete(oldest);
    }
  }

  private checkReissueRateLimit(key: string): void {
    const now = Date.now();
    const cutoff = now - AuthService.REISSUE_WINDOW_MS;
    const recent = (this.reissueAttemptsByKey.get(key) || []).filter((ts) => ts > cutoff);
    if (recent.length >= AuthService.MAX_REISSUE_PER_WINDOW) {
      const oldestTs = recent[0] ?? now;
      const retrySec = Math.max(1, Math.ceil((oldestTs + AuthService.REISSUE_WINDOW_MS - now) / 1000));
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          code: 'reissue_rate_limited',
          message: `Batas penerbitan ulang token aktivasi tercapai sementara. Coba lagi dalam ${retrySec} detik.`,
          retry_after_seconds: retrySec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    recent.push(now);
    this.reissueAttemptsByKey.set(key, recent);
    if (this.reissueAttemptsByKey.size > 4000) {
      const oldest = this.reissueAttemptsByKey.keys().next().value;
      if (oldest) this.reissueAttemptsByKey.delete(oldest);
    }
  }

  /**
   * Resolves the authenticated principal for a request.
   * Local authentication is mandatory: strictly verifies session token hash against DB,
   * idle & absolute TTL, and active account status. NEVER falls back to local-developer.
   */
  async authenticateRequest(rawSessionToken: string | null): Promise<AuthenticatedContext | null> {
    const cfg = loadAppConfig();

    if (!rawSessionToken || rawSessionToken.length < 16) {
      return null;
    }

    const tokenHash = hashOpaqueToken(rawSessionToken);
    const session = await this.repo.findSessionByTokenHash(tokenHash);
    if (!session || session.revoked_at) {
      return null;
    }

    const nowMs = Date.now();
    if (Date.parse(session.expires_at) <= nowMs || Date.parse(session.idle_expires_at) <= nowMs) {
      await this.repo.revokeSession(session.id);
      return null;
    }

    const user = await this.repo.findUserById(session.user_id);
    if (!user || user.status !== 'active' || !user.password_hash || Boolean(user.trashed_at)) {
      return null;
    }

    const nextIdle = new Date(
      Math.min(Date.parse(session.expires_at), nowMs + cfg.sessionIdleTtlMs),
    ).toISOString();
    await this.repo.touchSession(session.id, nextIdle);

    const derivedCsrf = deriveSessionCsrfToken(session.id, session.token_hash);
    return {
      user: toPublicUserDto(user),
      session_id: session.id,
      csrf_token_hash: hashOpaqueToken(derivedCsrf),
      csrf_token: derivedCsrf,
      local: false,
    };
  }

  verifyCsrfToken(ctx: AuthenticatedContext, providedCsrf: string | null | undefined): boolean {
    if (!providedCsrf || !ctx.csrf_token_hash) return false;
    return constantTimeEqual(hashOpaqueToken(providedCsrf), ctx.csrf_token_hash);
  }

  async getSessionPayload(rawSessionToken: string | null): Promise<{
    configured: boolean;
    mode: 'local_accounts';
    app_version: string;
    user: PublicUserDto | null;
    preferences: UserPreferencesRecord | null;
    csrf_token: string | null;
  }> {
    const cfg = loadAppConfig();
    const authCtx = await this.authenticateRequest(rawSessionToken);
    if (!authCtx) {
      return {
        configured: true,
        mode: 'local_accounts',
        app_version: cfg.appVersion,
        user: null,
        preferences: null,
        csrf_token: null,
      };
    }

    const prefs = await this.repo.getPreferences(authCtx.user.id);
    return {
      configured: true,
      mode: 'local_accounts',
      app_version: cfg.appVersion,
      user: authCtx.user,
      preferences: prefs,
      csrf_token: authCtx.csrf_token ?? null,
    };
  }

  async register(
    dto: RegisterDto,
    meta?: { ipHint?: string | null },
  ): Promise<{
    user: PublicUserDto;
    status: 'active' | 'pending';
    message: string;
  }> {
    this.ensureArgon2Ready();

    const ipHint = (meta?.ipHint || 'unknown').slice(0, 64);
    const ipQuotaKey = `reg:quota:ip:${ipHint}`;
    const ipInviteKey = `reg:invite:ip:${ipHint}`;
    const emailKey = `reg:email:${normalizeEmail(dto.email || '').slice(0, 128)}`;
    this.checkRegistrationSuccessQuota(ipQuotaKey);
    if (dto.invite_token && dto.invite_token.trim()) {
      this.checkProgressiveLockout([ipInviteKey, emailKey]);
    } else {
      this.checkProgressiveLockout([emailKey]);
    }

    const nameRes = validateDisplayName(dto.name);
    if (!nameRes.ok) throw new BadRequestException(nameRes.message);

    const userRes = validateUsername(dto.username);
    if (!userRes.ok) throw new BadRequestException(userRes.message);

    const emailRes = validateEmail(dto.email);
    if (!emailRes.ok) throw new BadRequestException(emailRes.message);

    if (dto.terms_accepted !== true) {
      throw new BadRequestException('Anda wajib menyetujui Ketentuan & Kebijakan Privasi.');
    }
    if (String(dto.policy_version || '').trim() !== PRIVACY_POLICY_VERSION) {
      throw new BadRequestException(
        `Versi Ketentuan & Kebijakan Privasi tidak cocok atau belum dimuat (diharapkan v${PRIVACY_POLICY_VERSION}). Muat ulang halaman ketentuan lalu coba lagi.`,
      );
    }

    const pwdPolicy = validatePasswordPolicy(dto.password);
    if (!pwdPolicy.ok) throw new BadRequestException(pwdPolicy.message);
    if (dto.password !== dto.password_confirm) {
      throw new BadRequestException('Konfirmasi kata sandi tidak cocok.');
    }

    const unitKerja = validateUnitKerja(dto.unit_kerja);
    // Keep legacy privacy_contribution strictly 'none' for new registrations (13C-8);
    // development program participation is recorded separately without granting raw chat access.
    const legacyContributionChoice: PrivacyContributionChoice = 'none';

    // Check case-insensitive email & username uniqueness
    const [existingEmail, existingUsername] = await Promise.all([
      this.repo.findUserByEmailNormalized(emailRes.normalized),
      this.repo.findUserByUsernameNormalized(userRes.normalized),
    ]);
    if (existingEmail) {
      this.recordLoginFailure([emailKey]);
      throw new ConflictException('Email sudah terdaftar.');
    }
    if (existingUsername) {
      throw new ConflictException('Username sudah digunakan.');
    }

    const passwordHash = await hashPassword(dto.password);
    const nowIso = new Date().toISOString();

    let finalUser: UserRecord;
    let accountStatus: 'active' | 'pending' = 'pending';

    if (dto.invite_token && dto.invite_token.trim()) {
      const inviteHash = hashOpaqueToken(dto.invite_token.trim());
      // Atomic single transaction: never creates a user row if invite is invalid/expired/used/wrong email
      const redeemed = await this.repo.createUserWithInvitationAtomically({
        user: {
          email: emailRes.value,
          email_normalized: emailRes.normalized,
          username: userRes.value,
          username_normalized: userRes.normalized,
          name: nameRes.value,
          unit_kerja: unitKerja,
          password_hash: passwordHash,
        },
        inviteTokenHash: inviteHash,
        nowIso,
      });
      if (!redeemed) {
        this.recordLoginFailure([ipInviteKey, emailKey]);
        throw new BadRequestException(
          'Kode undangan tidak valid, sudah digunakan, kedaluwarsa, atau tidak cocok dengan email Anda.',
        );
      }
      finalUser = redeemed.user;
      accountStatus = 'active';
    } else {
      finalUser = await this.repo.createUser({
        email: emailRes.value,
        email_normalized: emailRes.normalized,
        username: userRes.value,
        username_normalized: userRes.normalized,
        name: nameRes.value,
        unit_kerja: unitKerja,
        password_hash: passwordHash,
        role: 'user',
        status: 'pending',
        approved_by: null,
        approved_at: null,
      });
    }
    // Track successful registrations in a separate per-IP sliding window suitable for shared LAN/rewrite IPs
    this.recordRegistrationSuccess(ipQuotaKey);

    await this.repo.upsertPreferences(finalUser.id, {
      theme: 'system',
      font_size: 'normal',
      privacy_contribution: legacyContributionChoice,
      privacy_version: PRIVACY_POLICY_VERSION,
      terms_accepted_at: nowIso,
    });
    await this.repo.recordConsent({
      user_id: finalUser.id,
      consent_type: 'terms',
      choice: 'accepted',
      policy_version: PRIVACY_POLICY_VERSION,
      actor_user_id: finalUser.id,
    });
    await this.repo.recordConsent({
      user_id: finalUser.id,
      consent_type: 'development_program',
      choice: 'acknowledged_pilot_local',
      policy_version: PRIVACY_POLICY_VERSION,
      actor_user_id: finalUser.id,
    });

    this.auditLog.record({
      category: 'auth',
      action: accountStatus === 'active' ? 'register_with_invite' : 'register_pending',
      method: 'POST',
      status: 201,
      duration_ms: 0,
      component: 'auth',
    });

    return {
      user: toPublicUserDto(finalUser),
      status: accountStatus,
      message:
        accountStatus === 'active'
          ? 'Akun berhasil dibuat dan langsung aktif. Silakan masuk.'
          : 'Pendaftaran diterima. Akun Anda menunggu persetujuan Admin sebelum dapat masuk.',
    };
  }

  async login(
    dto: LoginDto,
    meta: { ipHint?: string | null; userAgent?: string | null },
  ): Promise<{
    user: PublicUserDto;
    preferences: UserPreferencesRecord;
    rawSessionToken: string;
    rawCsrfToken: string;
    expiresAt: Date;
  }> {
    this.ensureArgon2Ready();

    const identifier = String(dto.identifier || '').trim();
    const password = String(dto.password || '');
    if (!identifier || !password) {
      throw new UnauthorizedException(GENERIC_LOGIN_ERROR);
    }

    const normId = identifier.toLowerCase();
    const ipKey = `ip:${(meta.ipHint || 'unknown').slice(0, 64)}`;
    const acctKey = `acct:${normId.slice(0, 128)}`;
    this.checkProgressiveLockout([ipKey, acctKey]);

    const user = identifier.includes('@')
      ? await this.repo.findUserByEmailNormalized(normId)
      : await this.repo.findUserByUsernameNormalized(normId);

    if (!user || !user.password_hash || user.status !== 'active' || Boolean(user.trashed_at)) {
      this.recordLoginFailure([ipKey, acctKey]);
      throw new UnauthorizedException(GENERIC_LOGIN_ERROR);
    }

    const valid = await verifyPassword(password, user.password_hash);
    if (!valid) {
      this.recordLoginFailure([ipKey, acctKey]);
      throw new UnauthorizedException(GENERIC_LOGIN_ERROR);
    }

    this.clearLoginFailures([acctKey]);

    const cfg = loadAppConfig();
    const nowMs = Date.now();
    const rawSessionToken = generateOpaqueToken(32);
    const tokenHash = hashOpaqueToken(rawSessionToken);
    const expiresAt = new Date(nowMs + cfg.sessionAbsoluteTtlMs);
    const idleExpiresAt = new Date(
      Math.min(nowMs + cfg.sessionIdleTtlMs, expiresAt.getTime()),
    );

    const createdSession = await this.repo.createSession({
      user_id: user.id,
      token_hash: tokenHash,
      csrf_token_hash: 'derived',
      expires_at: expiresAt.toISOString(),
      idle_expires_at: idleExpiresAt.toISOString(),
      user_agent: meta.userAgent ? meta.userAgent.slice(0, 180) : null,
      ip_hint: meta.ipHint ? meta.ipHint.slice(0, 64) : null,
    });
    const rawCsrfToken = deriveSessionCsrfToken(createdSession.id, tokenHash);

    const preferences = await this.repo.getPreferences(user.id);
    return {
      user: toPublicUserDto(user),
      preferences,
      rawSessionToken,
      rawCsrfToken,
      expiresAt,
    };
  }

  async logout(rawSessionToken: string | null): Promise<void> {
    if (rawSessionToken) {
      await this.repo.revokeSessionByTokenHash(hashOpaqueToken(rawSessionToken));
    }
  }

  async activateAccountWithToken(
    dto: ActivateAccountDto,
    meta?: { ipHint?: string | null },
  ): Promise<{ user: PublicUserDto; message: string }> {
    this.ensureArgon2Ready();

    const ipKey = `act:ip:${(meta?.ipHint || 'unknown').slice(0, 64)}`;
    this.checkProgressiveLockout([ipKey]);

    const rawToken = String(dto.token || '').trim();
    if (!rawToken) throw new BadRequestException('Token aktivasi wajib diisi.');
    if (dto.terms_accepted !== true) {
      throw new BadRequestException('Anda wajib menyetujui Ketentuan & Kebijakan Privasi.');
    }
    if (String(dto.policy_version || '').trim() !== PRIVACY_POLICY_VERSION) {
      throw new BadRequestException(
        `Versi Ketentuan & Kebijakan Privasi tidak cocok atau belum dimuat (diharapkan v${PRIVACY_POLICY_VERSION}).`,
      );
    }
    const pwdPolicy = validatePasswordPolicy(dto.password);
    if (!pwdPolicy.ok) throw new BadRequestException(pwdPolicy.message);
    if (dto.password !== dto.password_confirm) {
      throw new BadRequestException('Konfirmasi kata sandi tidak cocok.');
    }

    const nowIso = new Date().toISOString();
    const passwordHash = await hashPassword(dto.password);
    const result = await this.repo.completeActivationAtomically({
      tokenHash: hashOpaqueToken(rawToken),
      nowIso,
      passwordHash,
      policyVersion: PRIVACY_POLICY_VERSION,
    });
    if (!result.ok) {
      this.recordLoginFailure([ipKey]);
      if (result.reason === 'account_not_eligible') {
        throw new BadRequestException(
          'Akun tidak memenuhi syarat untuk aktivasi dengan token ini.',
        );
      }
      throw new BadRequestException('Token aktivasi tidak valid, sudah digunakan, atau kedaluwarsa.');
    }
    this.clearLoginFailures([ipKey]);

    this.auditLog.record({
      category: 'auth',
      action: 'activate_account',
      method: 'POST',
      status: 200,
      duration_ms: 0,
      component: 'auth',
    });

    return {
      user: toPublicUserDto(result.user),
      message: 'Akun berhasil diaktifkan dengan kata sandi pilihan Anda. Silakan masuk.',
    };
  }

  async resetPasswordWithToken(
    dto: ResetPasswordDto,
    meta?: { ipHint?: string | null },
  ): Promise<{ ok: true; message: string }> {
    this.ensureArgon2Ready();

    const ipKey = `rst:ip:${(meta?.ipHint || 'unknown').slice(0, 64)}`;
    this.checkProgressiveLockout([ipKey]);

    const rawToken = String(dto.token || '').trim();
    if (!rawToken) throw new BadRequestException('Token pemulihan wajib diisi.');
    const pwdPolicy = validatePasswordPolicy(dto.new_password);
    if (!pwdPolicy.ok) throw new BadRequestException(pwdPolicy.message);
    if (dto.new_password !== dto.new_password_confirm) {
      throw new BadRequestException('Konfirmasi kata sandi baru tidak cocok.');
    }

    const nowIso = new Date().toISOString();
    const passwordHash = await hashPassword(dto.new_password);
    const result = await this.repo.completePasswordResetAtomically({
      tokenHash: hashOpaqueToken(rawToken),
      nowIso,
      passwordHash,
    });
    if (!result.ok) {
      this.recordLoginFailure([ipKey]);
      if (result.reason === 'account_not_eligible') {
        throw new BadRequestException(
          'Pemulihan kata sandi hanya tersedia untuk akun aktif yang sudah menyelesaikan aktivasi.',
        );
      }
      throw new BadRequestException('Token pemulihan tidak valid, sudah digunakan, atau kedaluwarsa.');
    }
    this.clearLoginFailures([ipKey]);

    this.auditLog.record({
      category: 'auth',
      action: 'reset_password',
      method: 'POST',
      status: 200,
      duration_ms: 0,
      component: 'auth',
    });

    return {
      ok: true,
      message: 'Kata sandi berhasil diperbarui dan seluruh sesi sebelumnya telah dicabut.',
    };
  }

  async updateProfile(ctx: AuthenticatedContext, dto: UpdateProfileDto): Promise<PublicUserDto> {
    if (ctx.local) {
      throw new BadRequestException('Profil lokal pengembangan tidak disimpan di basis data akun.');
    }
    const current = await this.repo.findUserById(ctx.user.id);
    if (!current || current.status !== 'active' || Boolean(current.trashed_at)) {
      throw new UnauthorizedException('Akun tidak aktif.');
    }
    const nameRes = validateDisplayName(dto.name);
    if (!nameRes.ok) throw new BadRequestException(nameRes.message);
    const userRes = validateUsername(dto.username);
    if (!userRes.ok) throw new BadRequestException(userRes.message);
    const unitKerja = validateUnitKerja(dto.unit_kerja);

    const conflict = await this.repo.findUserByUsernameNormalized(userRes.normalized);
    if (conflict && conflict.id !== ctx.user.id) {
      throw new ConflictException('Username sudah digunakan oleh akun lain.');
    }

    const updated = await this.repo.updateUserProfile(ctx.user.id, {
      name: nameRes.value,
      username: userRes.value,
      username_normalized: userRes.normalized,
      unit_kerja: unitKerja,
    });
    return toPublicUserDto(updated);
  }

  async getPreferences(ctx: AuthenticatedContext): Promise<UserPreferencesRecord> {
    return this.repo.getPreferences(ctx.user.id);
  }

  async updatePreferences(
    ctx: AuthenticatedContext,
    dto: UpdatePreferencesDto,
  ): Promise<UserPreferencesRecord> {
    const patch: Partial<{
      theme: ThemePreference;
      font_size: FontSizePreference;
      privacy_contribution: PrivacyContributionChoice;
      privacy_version: string;
    }> = {};

    if (dto.theme !== undefined) {
      if (!['light', 'dark', 'system'].includes(dto.theme)) {
        throw new BadRequestException('Pilihan tema tidak valid.');
      }
      patch.theme = dto.theme;
    }
    if (dto.font_size !== undefined) {
      if (!['small', 'normal', 'large'].includes(dto.font_size)) {
        throw new BadRequestException('Pilihan ukuran teks tidak valid.');
      }
      patch.font_size = dto.font_size;
    }
    if (dto.privacy_contribution !== undefined) {
      patch.privacy_contribution = validatePrivacyChoice(dto.privacy_contribution);
    }

    // Preserve existing privacy_version and terms_accepted_at; never fabricate v1.1 consent via preference patch (13C-8 / AC05)
    const currentPrefs = await this.repo.getPreferences(ctx.user.id);
    const updated = await this.repo.upsertPreferences(ctx.user.id, patch);
    if (patch.privacy_contribution !== undefined) {
      await this.repo.recordConsent({
        user_id: ctx.user.id,
        consent_type: 'privacy_contribution',
        choice: patch.privacy_contribution,
        policy_version: currentPrefs.privacy_version,
        actor_user_id: ctx.user.id,
      });
    }
    return updated;
  }

  async changePassword(
    ctx: AuthenticatedContext,
    dto: ChangePasswordDto,
    meta?: { ipHint?: string | null },
  ): Promise<{ ok: true; revoked_sessions: number }> {
    if (ctx.local) {
      throw new BadRequestException('Ubah kata sandi hanya tersedia pada mode akun lokal.');
    }
    this.ensureArgon2Ready();

    const acctKey = `chpw:acct:${ctx.user.id}`;
    const ipKey = `chpw:ip:${(meta?.ipHint || 'unknown').slice(0, 64)}`;
    this.checkProgressiveLockout([acctKey, ipKey]);

    const user = await this.repo.findUserById(ctx.user.id);
    if (!user || !user.password_hash || user.status !== 'active' || Boolean(user.trashed_at)) {
      throw new UnauthorizedException('Akun tidak memiliki kredensial lokal aktif.');
    }
    const validCurrent = await verifyPassword(dto.current_password, user.password_hash);
    if (!validCurrent) {
      this.recordLoginFailure([acctKey, ipKey]);
      throw new UnauthorizedException('Kata sandi saat ini tidak sesuai.');
    }
    this.clearLoginFailures([acctKey]);
    const policy = validatePasswordPolicy(dto.new_password);
    if (!policy.ok) throw new BadRequestException(policy.message);
    if (dto.new_password !== dto.new_password_confirm) {
      throw new BadRequestException('Konfirmasi kata sandi baru tidak cocok.');
    }

    const nextHash = await hashPassword(dto.new_password);
    await this.repo.updateUserPassword(user.id, nextHash);
    const revoked =
      dto.revoke_other_sessions !== false
        ? await this.repo.revokeAllUserSessions(user.id, ctx.session_id ?? undefined)
        : 0;
    return { ok: true, revoked_sessions: revoked };
  }

  async listOwnSessions(ctx: AuthenticatedContext): Promise<SessionInfoDto[]> {
    if (ctx.local) return [];
    const list = await this.repo.listActiveSessions(ctx.user.id);
    return list.map((s) => ({
      id: s.id,
      current: s.id === ctx.session_id,
      user_agent: s.user_agent,
      ip_hint: s.ip_hint,
      created_at: s.created_at,
      last_seen_at: s.last_seen_at,
      expires_at: s.expires_at,
    }));
  }

  async revokeOwnSession(ctx: AuthenticatedContext, sessionId: string): Promise<{ ok: boolean }> {
    if (ctx.local) return { ok: true };
    const revoked = await this.repo.revokeSession(sessionId, ctx.user.id);
    if (!revoked) throw new NotFoundException('Sesi tidak ditemukan atau sudah dicabut.');
    return { ok: true };
  }

  async revokeAllOwnSessions(
    ctx: AuthenticatedContext,
    includeCurrent = false,
  ): Promise<{ ok: true; revoked_count: number }> {
    if (ctx.local) return { ok: true, revoked_count: 0 };
    const count = await this.repo.revokeAllUserSessions(
      ctx.user.id,
      includeCurrent ? undefined : (ctx.session_id ?? undefined),
    );
    return { ok: true, revoked_count: count };
  }

  // ===================== ADMIN USER MANAGEMENT (13B) =====================

  async adminListUsers(): Promise<AdminUserListItemDto[]> {
    const [users, activationEvidenceIds] = await Promise.all([
      this.repo.listUsers(),
      this.repo.listUserIdsWithActivationEvidence(),
    ]);
    return users
      .filter((u) => !u.trashed_at)
      .map((u) => toAdminUserListItemDto(u, activationEvidenceIds.has(u.id)));
  }

  async adminListInvitations() {
    const list = await this.repo.listInvitations();
    return list.map((i) => ({
      id: i.id,
      email: i.email,
      role: i.role,
      expires_at: i.expires_at,
      used_at: i.used_at,
      revoked_at: i.revoked_at,
      created_at: i.created_at,
    }));
  }

  async adminApproveUser(adminId: string, targetUserId: string): Promise<AdminUserListItemDto> {
    const user = await this.repo.findUserById(targetUserId);
    if (!user) throw new NotFoundException('Pengguna tidak ditemukan.');
    if (user.trashed_at) {
      throw new BadRequestException('Akun berada di Trash. Pulihkan terlebih dahulu sebelum menyetujui.');
    }
    if (!user.password_hash) {
      throw new BadRequestException(
        'Akun belum menyelesaikan aktivasi dan belum memiliki kata sandi. Gunakan penerbitan ulang token aktivasi.',
      );
    }
    if (user.status !== 'pending' || await this.repo.hasActivationTokenEvidence(targetUserId)) {
      throw new BadRequestException(
        `Hanya akun pendaftaran mandiri yang menunggu persetujuan yang dapat disetujui (status saat ini: ${user.status}).`,
      );
    }
    const updated = await this.repo.updateUserStatus(targetUserId, 'active', {
      approved_by: adminId,
      approved_at: new Date().toISOString(),
    });
    return toAdminUserListItemDto(updated, false);
  }

  async adminRejectUser(adminId: string, targetUserId: string): Promise<AdminUserListItemDto> {
    const user = await this.repo.findUserById(targetUserId);
    if (!user) throw new NotFoundException('Pengguna tidak ditemukan.');
    if (user.trashed_at) {
      throw new BadRequestException('Akun berada di Trash dan tidak dapat ditolak.');
    }
    if (user.status !== 'pending' || !user.password_hash || await this.repo.hasActivationTokenEvidence(targetUserId)) {
      throw new BadRequestException(
        'Hanya akun pendaftaran mandiri yang menunggu persetujuan yang dapat ditolak.',
      );
    }
    const updated = await this.repo.updateUserStatus(targetUserId, 'rejected', {
      approved_by: adminId,
    });
    return toAdminUserListItemDto(updated, false);
  }

  async adminSetUserDisabled(
    adminId: string,
    targetUserId: string,
    disabled: boolean,
  ): Promise<AdminUserListItemDto> {
    const existing = await this.repo.findUserById(targetUserId);
    if (!existing) throw new NotFoundException('Pengguna tidak ditemukan.');
    if (existing.trashed_at) {
      throw new BadRequestException('Akun berada di Trash. Pulihkan terlebih dahulu sebelum mengubah status.');
    }
    if (disabled) {
      if (existing.status !== 'active' || !existing.password_hash) {
        throw new BadRequestException('Hanya akun aktif yang dapat dinonaktifkan.');
      }
    } else {
      if (existing.status !== 'disabled') {
        throw new BadRequestException('Hanya akun nonaktif yang dapat diaktifkan kembali.');
      }
      if (!existing.password_hash) {
        throw new BadRequestException(
          'Akun tanpa kata sandi tidak dapat diaktifkan langsung melalui tombol Aktifkan Kembali.',
        );
      }
    }
    const nextStatus = disabled ? 'disabled' : 'active';
    const result = await this.repo.updateUserStatusGuardingLastAdmin(targetUserId, nextStatus, {
      approved_by: !disabled ? adminId : undefined,
      approved_at: !disabled ? new Date().toISOString() : undefined,
      disabled_at: disabled ? new Date().toISOString() : null,
    });
    if (!result.ok) {
      if (result.reason === 'not_found') throw new NotFoundException('Pengguna tidak ditemukan.');
      throw new ForbiddenException('Admin aktif terakhir tidak dapat dinonaktifkan.');
    }
    if (disabled) {
      await this.repo.revokeAllUserSessions(targetUserId);
    }
    const hasEvidence = await this.repo.hasActivationTokenEvidence(targetUserId);
    return toAdminUserListItemDto(result.user, hasEvidence);
  }

  async adminSetUserRole(
    _adminId: string,
    targetUserId: string,
    nextRole: AppRole,
  ): Promise<AdminUserListItemDto> {
    if (nextRole !== 'admin' && nextRole !== 'user') {
      throw new BadRequestException('Peran hanya boleh admin atau user.');
    }
    const existing = await this.repo.findUserById(targetUserId);
    if (!existing) throw new NotFoundException('Pengguna tidak ditemukan.');
    if (existing.trashed_at) {
      throw new BadRequestException('Akun berada di Trash dan perannya tidak dapat diubah.');
    }
    if (existing.status !== 'active' || !existing.password_hash) {
      throw new BadRequestException('Ubah peran hanya tersedia untuk akun aktif yang sudah teraktivasi.');
    }
    const result = await this.repo.updateUserRoleGuardingLastAdmin(targetUserId, nextRole);
    if (!result.ok) {
      if (result.reason === 'not_found') throw new NotFoundException('Pengguna tidak ditemukan.');
      throw new ForbiddenException('Peran Admin aktif terakhir tidak dapat diturunkan.');
    }
    // Privilege change revokes active sessions so new permissions take effect cleanly
    await this.repo.revokeAllUserSessions(targetUserId);
    return toAdminUserListItemDto(result.user, false);
  }

  async adminCreateInvitation(
    adminId: string,
    input: { email: string; role?: AppRole; expires_hours?: number },
  ): Promise<{ id: string; email: string; role: AppRole; invite_token: string; expires_at: string }> {
    const emailRes = validateEmail(input.email);
    if (!emailRes.ok) throw new BadRequestException(emailRes.message);
    const role: AppRole = input.role === 'admin' ? 'admin' : 'user';
    if (await this.repo.findUserByEmailNormalized(emailRes.normalized)) {
      throw new BadRequestException('Email sudah dicadangkan untuk akun lain.');
    }
    const hours = Math.min(168, Math.max(1, Number(input.expires_hours || 48)));
    const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
    const rawToken = generateOpaqueToken(24);

    const inv = await this.repo.createInvitation({
      email: emailRes.value,
      email_normalized: emailRes.normalized,
      role,
      token_hash: hashOpaqueToken(rawToken),
      created_by: adminId,
      expires_at: expiresAt,
    });

    return {
      id: inv.id,
      email: inv.email,
      role: inv.role,
      invite_token: rawToken,
      expires_at: inv.expires_at,
    };
  }

  async adminCreateUserAccount(
    adminId: string,
    input: { name: string; username: string; email: string; unit_kerja?: string | null; role?: AppRole },
  ): Promise<{ user: AdminUserListItemDto; activation_token: string; expires_at: string }> {
    const nameRes = validateDisplayName(input.name);
    if (!nameRes.ok) throw new BadRequestException(nameRes.message);
    const userRes = validateUsername(input.username);
    if (!userRes.ok) throw new BadRequestException(userRes.message);
    const emailRes = validateEmail(input.email);
    if (!emailRes.ok) throw new BadRequestException(emailRes.message);
    const unitKerja = validateUnitKerja(input.unit_kerja);
    const role: AppRole = input.role === 'admin' ? 'admin' : 'user';

    const [dupEmail, dupUser] = await Promise.all([
      this.repo.findUserByEmailNormalized(emailRes.normalized),
      this.repo.findUserByUsernameNormalized(userRes.normalized),
    ]);
    if (dupEmail) throw new ConflictException('Email sudah terdaftar.');
    if (dupUser) throw new ConflictException('Username sudah digunakan.');

    const rawToken = generateOpaqueToken(24);
    const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

    // Atomic single transaction: user + 24h activation token created together
    const { user: created } = await this.repo.createUserWithActivationTokenAtomically({
      user: {
        email: emailRes.value,
        email_normalized: emailRes.normalized,
        username: userRes.value,
        username_normalized: userRes.normalized,
        name: nameRes.value,
        unit_kerja: unitKerja,
        password_hash: null,
        role,
        status: 'pending',
        approved_by: adminId,
      },
      tokenHash: hashOpaqueToken(rawToken),
      createdBy: adminId,
      expiresAt,
    });

    this.auditLog.record({
      category: 'auth',
      action: 'admin_create_user',
      method: 'POST',
      status: 201,
      duration_ms: 0,
      component: 'auth',
    });

    return {
      user: toAdminUserListItemDto(created, true),
      activation_token: rawToken,
      expires_at: expiresAt,
    };
  }

  async adminReissueActivationToken(
    adminId: string,
    targetUserId: string,
  ): Promise<{ activation_token: string; expires_at: string }> {
    this.checkReissueRateLimit(`reissue:${adminId}:${targetUserId}`);
    const rawToken = generateOpaqueToken(24);
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

    const result = await this.repo.reissueActivationTokenAtomically({
      userId: targetUserId,
      adminId,
      tokenHash: hashOpaqueToken(rawToken),
      expiresAt,
      nowIso,
    });
    if (!result.ok) {
      if (result.reason === 'not_found') {
        throw new NotFoundException('Pengguna tidak ditemukan.');
      }
      if (result.reason === 'trashed') {
        throw new BadRequestException(
          'Akun berada di Trash. Pulihkan terlebih dahulu sebelum menerbitkan ulang token aktivasi.',
        );
      }
      throw new BadRequestException(
        'Penerbitan ulang token aktivasi hanya tersedia untuk akun buatan Admin yang belum menyelesaikan aktivasi.',
      );
    }

    this.auditLog.record({
      category: 'auth',
      action: 'admin_reissue_activation_token',
      method: 'POST',
      status: 200,
      duration_ms: 0,
      component: 'auth',
    });

    return {
      activation_token: rawToken,
      expires_at: expiresAt,
    };
  }

  async adminIssuePasswordResetToken(
    adminId: string,
    targetUserId: string,
  ): Promise<{ reset_token: string; expires_at: string; revoked_sessions: number }> {
    const user = await this.repo.findUserById(targetUserId);
    if (!user) throw new NotFoundException('Pengguna tidak ditemukan.');
    if (user.trashed_at) {
      throw new BadRequestException('Akun berada di Trash dan tidak dapat direset kata sandinya.');
    }
    if (!user.password_hash) {
      throw new BadRequestException(
        'Akun belum menyelesaikan aktivasi dan belum memiliki kata sandi. Gunakan Terbitkan Ulang Token Aktivasi.',
      );
    }
    if (user.status !== 'active') {
      throw new BadRequestException('Reset kata sandi hanya tersedia untuk akun aktif.');
    }

    await this.repo.revokeUserActionTokens(targetUserId, 'password_reset');
    const revokedSessions = await this.repo.revokeAllUserSessions(targetUserId);

    const rawToken = generateOpaqueToken(24);
    // Short-lived 30-minute single-use token
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    await this.repo.createActionToken({
      user_id: targetUserId,
      purpose: 'password_reset',
      token_hash: hashOpaqueToken(rawToken),
      created_by: adminId,
      expires_at: expiresAt,
    });

    return {
      reset_token: rawToken,
      expires_at: expiresAt,
      revoked_sessions: revokedSessions,
    };
  }

  async adminRevokeUserSessions(targetUserId: string): Promise<{ ok: true; revoked_count: number }> {
    const user = await this.repo.findUserById(targetUserId);
    if (!user) throw new NotFoundException('Pengguna tidak ditemukan.');
    if (user.trashed_at || !user.password_hash || user.status !== 'active') {
      throw new BadRequestException('Pencabutan sesi hanya untuk akun aktif.');
    }
    const count = await this.repo.revokeAllUserSessions(targetUserId);
    return { ok: true, revoked_count: count };
  }
}
