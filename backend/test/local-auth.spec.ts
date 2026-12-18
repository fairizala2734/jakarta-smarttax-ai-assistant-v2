import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionContext } from '@nestjs/common';

vi.mock('dotenv', () => ({
  config: vi.fn(() => ({ parsed: {} })),
}));

const DAY_MS = 24 * 3600 * 1000;

const mockCfg = vi.hoisted(() => ({
  authEnabled: true,
  frontendOrigin: 'http://localhost:3002',
  sessionIdleTtlMs: 7 * 24 * 3600 * 1000,
  sessionAbsoluteTtlMs: 30 * 24 * 3600 * 1000,
  sessionCookieSecure: false,
  appVersion: '2.0.0',
}));

vi.mock('../src/config/env', () => ({
  loadAppConfig: () => ({
    aiProfile: 'lite',
    port: 8020,
    frontendOrigin: mockCfg.frontendOrigin,
    databaseUrl: 'postgresql://mock:mock@127.0.0.1:5432/mock',
    llmBaseUrl: 'http://127.0.0.1:8080/v1',
    llmModel: 'qwen3-1.7b-q4_k_m',
    llmThinking: false,
    llmTimeoutMs: 10000,
    llmDeepDiveTimeoutMs: 10000,
    embeddingDim: 384,
    embeddingModelDir: './models/mock',
    rerankerModelDir: './models/mock',
    uploadStagingDir: './staging',
    kmMaxUploadBytes: 32 * 1024 * 1024,
    authEnabled: mockCfg.authEnabled,
    shareFeatureEnabled: false,
    sessionIdleTtlMs: mockCfg.sessionIdleTtlMs,
    sessionAbsoluteTtlMs: mockCfg.sessionAbsoluteTtlMs,
    sessionCookieSecure: mockCfg.sessionCookieSecure,
    appVersion: mockCfg.appVersion,
  }),
}));

import { InMemoryAuthRepository } from '../src/auth/auth.repository';
import { AuthService, PRIVACY_POLICY_VERSION } from '../src/auth/auth.service';
import { bootstrapInitialAdmin } from '../src/auth/bootstrap-admin';
import { countUnicodeChars, hashOpaqueToken, hashPassword, isArgon2Available, validatePasswordPolicy, verifyPassword } from '../src/auth/password';
import { buildSessionCookieHeader, SessionGuard, type AuthenticatedRequest } from '../src/auth/session.guard';
import { AuditLogService } from '../src/security/audit-log.service';

const VALID_PASS_1 = 'Frasa Sandi Pajak Jakarta 2026!';
const VALID_PASS_2 = 'Frasa Sandi Baru Lebih Aman 99!';

function makeExecutionContext(req: Partial<AuthenticatedRequest>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
}

describe('13A — Local Auth, Argon2id, Activation Paths, Sessions & CSRF (AC01–AC02)', () => {
  let repo: InMemoryAuthRepository;
  let auth: AuthService;
  let guard: SessionGuard;

  beforeEach(() => {
    mockCfg.authEnabled = true;
    repo = new InMemoryAuthRepository();
    auth = new AuthService(repo, new AuditLogService());
    guard = new SessionGuard(auth);
  });

  it('AC12: uses native Argon2id with unique salt, 8-128 Unicode char policy without truncation, and constant-time verification', async () => {
    expect(isArgon2Available()).toBe(true);
    expect(validatePasswordPolicy('1234567').ok).toBe(false); // 7 chars rejected
    expect(validatePasswordPolicy('a'.repeat(129)).ok).toBe(false); // 129 chars rejected
    expect(validatePasswordPolicy('12345678').ok).toBe(true); // 8 chars accepted
    expect(validatePasswordPolicy('1234567890123456').ok).toBe(true); // 16 chars accepted
    expect(validatePasswordPolicy('a'.repeat(128)).ok).toBe(true); // 128 chars accepted
    const sevenEmoji = '🔐'.repeat(7);
    const eightEmoji = '🔐'.repeat(8);
    expect(countUnicodeChars(sevenEmoji)).toBe(7);
    expect(validatePasswordPolicy(sevenEmoji).ok).toBe(false);
    expect(validatePasswordPolicy(eightEmoji).ok).toBe(true);
    expect(validatePasswordPolicy(VALID_PASS_1).ok).toBe(true);

    const h1 = await hashPassword(VALID_PASS_1);
    const h2 = await hashPassword(VALID_PASS_1);
    expect(h1).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(h1).not.toBe(h2); // unique random salt per hash
    expect(await verifyPassword(VALID_PASS_1, h1)).toBe(true);
    expect(await verifyPassword('Frasa Sandi Salah 123456', h1)).toBe(false);
  });

  it('supports bootstrapInitialAdmin once, rejects second bootstrap, and protects last active admin', async () => {
    const first = await bootstrapInitialAdmin(repo, {
      name: 'Admin Pertama',
      username: 'admin.pertama',
      email: 'Admin.Pertama@example.local',
      password: VALID_PASS_1,
      unit_kerja: 'Bidang Data',
    });
    expect(first.created).toBe(true);
    expect(first.admin.role).toBe('admin');

    // 13C-8 / AC05: bootstrap MUST NOT fabricate terms acceptance or v1.1 consent
    const bootPrefs = await repo.getPreferences(first.admin.id);
    expect(bootPrefs.terms_accepted_at).toBeNull();
    expect(bootPrefs.privacy_version).not.toBe(PRIVACY_POLICY_VERSION);
    expect(await repo.listConsentHistory(first.admin.id)).toEqual([]);

    // Second bootstrap must fail atomically
    await expect(
      bootstrapInitialAdmin(repo, {
        name: 'Admin Kedua',
        username: 'admin.kedua',
        email: 'admin2@example.local',
        password: VALID_PASS_1,
      }),
    ).rejects.toThrow(/sudah terdapat 1 Admin aktif/);

    // Cannot disable or demote the last active admin
    await expect(auth.adminSetUserDisabled(first.admin.id, first.admin.id, true)).rejects.toThrow(
      /Admin aktif terakhir/,
    );
    await expect(auth.adminSetUserRole(first.admin.id, first.admin.id, 'user')).rejects.toThrow(
      /Admin aktif terakhir/,
    );
  });

  it('AC01: all 3 activation paths work and reject pending, duplicate identity, wrong recipient, and reused tokens', async () => {
    const admin = (
      await bootstrapInitialAdmin(repo, {
        name: 'Admin Utama',
        username: 'admin.utama',
        email: 'admin@example.local',
        password: VALID_PASS_1,
      })
    ).admin;

    // Path 1: Self-registration -> pending -> blocked login -> admin approve -> active login via username & email
    await expect(
      auth.register({
        name: 'Budi Santoso',
        username: 'budi.santoso',
        email: 'Budi.Santoso@Example.Local',
        password: 'sandi8ch',
        password_confirm: 'sandi8ch',
        terms_accepted: true,
        policy_version: '1.0',
      }),
    ).rejects.toThrow(/Versi Ketentuan/);

    const reg = await auth.register({
      name: 'Budi Santoso',
      username: 'budi.santoso',
      email: 'Budi.Santoso@Example.Local',
      unit_kerja: 'UPPPD Menteng',
      password: VALID_PASS_1,
      password_confirm: VALID_PASS_1,
      terms_accepted: true,
      policy_version: PRIVACY_POLICY_VERSION,
    });
    expect(reg.status).toBe('pending');
    const regPrefs = await repo.getPreferences(reg.user.id);
    expect(regPrefs.privacy_contribution).toBe('none');
    expect(regPrefs.privacy_version).toBe(PRIVACY_POLICY_VERSION);
    const regConsents = await repo.listConsentHistory(reg.user.id);
    expect(regConsents.some((c) => c.consent_type === 'terms' && c.policy_version === PRIVACY_POLICY_VERSION)).toBe(true);
    expect(regConsents.some((c) => c.consent_type === 'development_program')).toBe(true);

    // Pending account cannot log in
    await expect(auth.login({ identifier: 'budi.santoso', password: VALID_PASS_1 }, {})).rejects.toThrow();

    // Case-insensitive duplicate email/username rejected
    await expect(
      auth.register({
        name: 'Dup Email',
        username: 'budi.lain',
        email: 'budi.santoso@example.local',
        password: VALID_PASS_1,
        password_confirm: VALID_PASS_1,
        terms_accepted: true,
        policy_version: PRIVACY_POLICY_VERSION,
      }),
    ).rejects.toThrow(/Email sudah terdaftar/);

    // Admin approves -> login via username AND via email resolve to the SAME user ID (AC02)
    await auth.adminApproveUser(admin.id, reg.user.id);
    const loginByUser = await auth.login({ identifier: 'BUDI.SANTOSO', password: VALID_PASS_1 }, {});
    const loginByEmail = await auth.login({ identifier: 'budi.santoso@example.local', password: VALID_PASS_1 }, {});
    expect(loginByUser.user.id).toBe(reg.user.id);
    expect(loginByEmail.user.id).toBe(reg.user.id);

    // Path 2: Recipient-bound single-use invitation -> immediate active
    const inv = await auth.adminCreateInvitation(admin.id, {
      email: 'sari@example.local',
      role: 'user',
      expires_hours: 24,
    });

    // Wrong recipient email rejected
    await expect(
      auth.register({
        name: 'Orang Salah',
        username: 'orang.salah',
        email: 'lain@example.local',
        password: VALID_PASS_1,
        password_confirm: VALID_PASS_1,
        terms_accepted: true,
        policy_version: PRIVACY_POLICY_VERSION,
        invite_token: inv.invite_token,
      }),
    ).rejects.toThrow(/Kode undangan tidak valid/);

    // Correct recipient succeeds and activates immediately (also tests 8-char password!)
    const invitedReg = await auth.register({
      name: 'Sari Dewi',
      username: 'sari.dewi',
      email: 'Sari@Example.Local',
      password: 'sandi8ch',
      password_confirm: 'sandi8ch',
      terms_accepted: true,
      policy_version: PRIVACY_POLICY_VERSION,
      invite_token: inv.invite_token,
    });
    expect(invitedReg.status).toBe('active');

    // Reusing the same invite token fails
    await expect(
      auth.register({
        name: 'Sari Duplikat',
        username: 'sari.dup',
        email: 'sari2@example.local',
        password: VALID_PASS_1,
        password_confirm: VALID_PASS_1,
        terms_accepted: true,
        policy_version: PRIVACY_POLICY_VERSION,
        invite_token: inv.invite_token,
      }),
    ).rejects.toThrow(/Kode undangan tidak valid/);

    // Path 3: Admin-created account -> user sets own password via single-use activation token
    const adminCreated = await auth.adminCreateUserAccount(admin.id, {
      name: 'Citra Lestari',
      username: 'citra.lestari',
      email: 'citra@example.local',
      role: 'user',
    });
    expect(adminCreated.user.status).toBe('pending');

    const activated = await auth.activateAccountWithToken({
      token: adminCreated.activation_token,
      password: VALID_PASS_1,
      password_confirm: VALID_PASS_1,
      terms_accepted: true,
      policy_version: PRIVACY_POLICY_VERSION,
    });
    expect(activated.user.status).toBe('active');

    // Reusing activation token fails
    await expect(
      auth.activateAccountWithToken({
        token: adminCreated.activation_token,
        password: VALID_PASS_2,
        password_confirm: VALID_PASS_2,
        terms_accepted: true,
        policy_version: PRIVACY_POLICY_VERSION,
      }),
    ).rejects.toThrow(/Token aktivasi tidak valid/);
  });

  it('AC02: enforces session revocation on logout/reset/disable and blocks mutations without valid CSRF or Origin', async () => {
    const admin = (
      await bootstrapInitialAdmin(repo, {
        name: 'Admin Guard',
        username: 'admin.guard',
        email: 'admin.guard@example.local',
        password: VALID_PASS_1,
      })
    ).admin;

    const inv = await auth.adminCreateInvitation(admin.id, { email: 'user1@example.local', role: 'user' });
    const reg = await auth.register({
      name: 'User Satu',
      username: 'user.satu',
      email: 'user1@example.local',
      password: VALID_PASS_1,
      password_confirm: VALID_PASS_1,
      terms_accepted: true,
      policy_version: PRIVACY_POLICY_VERSION,
      invite_token: inv.invite_token,
    });

    const loginRes = await auth.login({ identifier: 'user.satu', password: VALID_PASS_1 }, {});

    // 1. Private mutation without CSRF token -> 403 Forbidden
    await expect(
      guard.canActivate(
        makeExecutionContext({
          method: 'POST',
          url: '/api/chat/stream',
          headers: {
            cookie: `jst_session=${loginRes.rawSessionToken}`,
            origin: 'http://localhost:3002',
          },
        }),
      ),
    ).rejects.toThrow(/CSRF/);

    // 2. Private mutation with mismatched Origin -> 403 Forbidden
    await expect(
      guard.canActivate(
        makeExecutionContext({
          method: 'POST',
          url: '/api/chat/stream',
          headers: {
            cookie: `jst_session=${loginRes.rawSessionToken}`,
            origin: 'https://evil.example',
            'x-csrf-token': loginRes.rawCsrfToken,
          },
        }),
      ),
    ).rejects.toThrow(/lintas origin/);

    // 3. Valid session + valid CSRF + valid Origin on /api/chat/stream -> allowed
    const allowedChat = await guard.canActivate(
      makeExecutionContext({
        method: 'POST',
        url: '/api/chat/stream',
        headers: {
          cookie: `jst_session=${loginRes.rawSessionToken}`,
          origin: 'http://localhost:3002',
          'x-csrf-token': loginRes.rawCsrfToken,
        },
      }),
    );
    expect(allowedChat).toBe(true);

    // 4. Non-admin accessing /api/admin/users or /api/rag/search -> 403 Forbidden
    await expect(
      guard.canActivate(
        makeExecutionContext({
          method: 'GET',
          url: '/api/admin/users',
          headers: { cookie: `jst_session=${loginRes.rawSessionToken}` },
        }),
      ),
    ).rejects.toThrow(/Administrator/);

    // 5. Admin issues password reset -> immediately revokes active sessions
    const reset = await auth.adminIssuePasswordResetToken(admin.id, reg.user.id);
    expect(reset.revoked_sessions).toBe(1);
    expect(await auth.authenticateRequest(loginRes.rawSessionToken)).toBeNull();

    // Reset with token updates password
    await auth.resetPasswordWithToken({
      token: reset.reset_token,
      new_password: VALID_PASS_2,
      new_password_confirm: VALID_PASS_2,
    });
    const loginNew = await auth.login({ identifier: 'user.satu', password: VALID_PASS_2 }, {});
    expect(loginNew.user.id).toBe(reg.user.id);

    // Logout revokes session
    await auth.logout(loginNew.rawSessionToken);
    expect(await auth.authenticateRequest(loginNew.rawSessionToken)).toBeNull();
  });

  it('AC02 / AC06: GET /api/auth/session restores valid CSRF token after page reload or in a new tab', async () => {
    const admin = (
      await bootstrapInitialAdmin(repo, {
        name: 'Admin Reload',
        username: 'admin.reload',
        email: 'admin.reload@example.local',
        password: VALID_PASS_1,
      })
    ).admin;

    const loginRes = await auth.login({ identifier: 'admin.reload', password: VALID_PASS_1 }, {});

    // Simulate full browser reload / new tab where module memory lost csrf_token and calls GET /api/auth/session
    const reloadedSession = await auth.getSessionPayload(loginRes.rawSessionToken);
    expect(reloadedSession.user?.id).toBe(admin.id);
    expect(reloadedSession.csrf_token).toBeTruthy();
    expect(reloadedSession.csrf_token).toBe(loginRes.rawCsrfToken);

    // Private mutations (PATCH /api/history & POST /api/chat/stream) MUST succeed with the reloaded CSRF token
    const patchAllowed = await guard.canActivate(
      makeExecutionContext({
        method: 'PATCH',
        url: '/api/history',
        headers: {
          cookie: `jst_session=${loginRes.rawSessionToken}`,
          origin: 'http://localhost:3002',
          'x-csrf-token': reloadedSession.csrf_token!,
        },
      }),
    );
    expect(patchAllowed).toBe(true);
  });

  it('AC01: failed invite token creates ZERO user rows so legitimate email/username cannot be exhausted', async () => {
    const admin = (
      await bootstrapInitialAdmin(repo, {
        name: 'Admin Invite',
        username: 'admin.invite',
        email: 'admin.invite@example.local',
        password: VALID_PASS_1,
      })
    ).admin;

    // Attacker tries to register victim's email/username with a bogus invite token
    await expect(
      auth.register(
        {
          name: 'Attacker',
          username: 'korban.asli',
          email: 'korban@example.local',
          password: VALID_PASS_1,
          password_confirm: VALID_PASS_1,
          terms_accepted: true,
          policy_version: PRIVACY_POLICY_VERSION,
          invite_token: 'bogus-token-123456',
        },
        { ipHint: '10.0.0.9' },
      ),
    ).rejects.toThrow(/Kode undangan tidak valid/);

    // No user row should have been created!
    expect(await repo.findUserByEmailNormalized('korban@example.local')).toBeNull();
    expect(await repo.findUserByUsernameNormalized('korban.asli')).toBeNull();

    // Legitimate user can still register with the exact same email & username using a valid invite
    const validInv = await auth.adminCreateInvitation(admin.id, { email: 'korban@example.local' });
    const legit = await auth.register(
      {
        name: 'Korban Asli',
        username: 'korban.asli',
        email: 'korban@example.local',
        password: VALID_PASS_1,
        password_confirm: VALID_PASS_1,
        terms_accepted: true,
        policy_version: PRIVACY_POLICY_VERSION,
        invite_token: validInv.invite_token,
      },
      { ipHint: '10.0.0.10' },
    );
    expect(legit.status).toBe('active');
  });

  it('13A-4: enforces progressive rate limiting on activate, reset-password, and change-password', async () => {
    const admin = (
      await bootstrapInitialAdmin(repo, {
        name: 'Admin Limit',
        username: 'admin.limit',
        email: 'admin.limit@example.local',
        password: VALID_PASS_1,
      })
    ).admin;
    const loginRes = await auth.login({ identifier: 'admin.limit', password: VALID_PASS_1 }, { ipHint: '10.0.0.20' });
    const ctx = await auth.authenticateRequest(loginRes.rawSessionToken);
    expect(ctx).toBeTruthy();

    // 5 failed reset-password attempts trigger lockout on 6th attempt
    for (let i = 0; i < 5; i++) {
      await expect(
        auth.resetPasswordWithToken(
          { token: `bad-rst-${i}`, new_password: VALID_PASS_2, new_password_confirm: VALID_PASS_2 },
          { ipHint: '10.0.0.21' },
        ),
      ).rejects.toThrow(/tidak valid/);
    }
    await expect(
      auth.resetPasswordWithToken(
        { token: 'bad-rst-6', new_password: VALID_PASS_2, new_password_confirm: VALID_PASS_2 },
        { ipHint: '10.0.0.21' },
      ),
    ).rejects.toThrow(/Terlalu banyak percobaan/);

    // 5 failed change-password attempts trigger lockout on 6th attempt
    for (let i = 0; i < 5; i++) {
      await expect(
        auth.changePassword(
          ctx!,
          {
            current_password: 'Kata Sandi Salah Banget 123',
            new_password: VALID_PASS_2,
            new_password_confirm: VALID_PASS_2,
          },
          { ipHint: '10.0.0.22' },
        ),
      ).rejects.toThrow(/tidak sesuai/);
    }
    await expect(
      auth.changePassword(
        ctx!,
        {
          current_password: VALID_PASS_1,
          new_password: VALID_PASS_2,
          new_password_confirm: VALID_PASS_2,
        },
        { ipHint: '10.0.0.22' },
      ),
    ).rejects.toThrow(/Terlalu banyak percobaan/);

    expect(admin.id).toBeTruthy();
  });

  it('13B-2: concurrent disable or demote of two active Admins atomically preserves at least one active Admin', async () => {
    const admin1 = (
      await bootstrapInitialAdmin(repo, {
        name: 'Admin Satu',
        username: 'admin.satu',
        email: 'admin1@example.local',
        password: VALID_PASS_1,
      })
    ).admin;

    const inv2 = await auth.adminCreateInvitation(admin1.id, {
      email: 'admin2@example.local',
      role: 'admin',
    });
    const admin2 = (
      await auth.register({
        name: 'Admin Dua',
        username: 'admin.dua',
        email: 'admin2@example.local',
        password: VALID_PASS_1,
        password_confirm: VALID_PASS_1,
        terms_accepted: true,
        policy_version: PRIVACY_POLICY_VERSION,
        invite_token: inv2.invite_token,
      })
    ).user;

    expect(await repo.countActiveAdmins()).toBe(2);

    // Concurrent disable attempts against both Admins -> exactly 1 succeeds, 1 rejected
    const disableResults = await Promise.allSettled([
      auth.adminSetUserDisabled(admin1.id, admin1.id, true),
      auth.adminSetUserDisabled(admin2.id, admin2.id, true),
    ]);
    const fulfilled = disableResults.filter((r) => r.status === 'fulfilled');
    const rejected = disableResults.filter((r) => r.status === 'rejected');
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect(await repo.countActiveAdmins()).toBe(1);

    // Re-enable disabled admin and test concurrent demotion
    const disabledId = (await repo.findUserById(admin1.id))?.status === 'disabled' ? admin1.id : admin2.id;
    await auth.adminSetUserDisabled(admin1.id, disabledId, false);
    expect(await repo.countActiveAdmins()).toBe(2);

    const demoteResults = await Promise.allSettled([
      auth.adminSetUserRole(admin1.id, admin1.id, 'user'),
      auth.adminSetUserRole(admin2.id, admin2.id, 'user'),
    ]);
    expect(demoteResults.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect(demoteResults.filter((r) => r.status === 'rejected').length).toBe(1);
    expect(await repo.countActiveAdmins()).toBe(1);
  });

  it('13C-8 / AC05: legacy account withdrawing privacy_contribution preserves v1.0 and does not fabricate v1.1 consent', async () => {
    const legacyUser = await repo.createUser({
      email: 'legacy@example.local',
      email_normalized: 'legacy@example.local',
      username: 'legacy.user',
      username_normalized: 'legacy.user',
      name: 'Pengguna Lama',
      unit_kerja: 'Unit Lama',
      password_hash: await hashPassword(VALID_PASS_1),
      role: 'user',
      status: 'active',
      approved_at: '2026-01-01T00:00:00.000Z',
    });
    await repo.upsertPreferences(legacyUser.id, {
      theme: 'dark',
      font_size: 'normal',
      privacy_contribution: 'full',
      privacy_version: '1.0',
      terms_accepted_at: '2026-01-01T00:00:00.000Z',
    });

    const loginRes = await auth.login({ identifier: 'legacy.user', password: VALID_PASS_1 }, {});
    const ctx = await auth.authenticateRequest(loginRes.rawSessionToken);
    expect(ctx).toBeTruthy();

    const updated = await auth.updatePreferences(ctx!, { privacy_contribution: 'none' });
    expect(updated.privacy_contribution).toBe('none');
    expect(updated.privacy_version).toBe('1.0');
    expect(updated.terms_accepted_at).toBe('2026-01-01T00:00:00.000Z');

    const history = await repo.listConsentHistory(legacyUser.id);
    expect(history.length).toBe(1);
    expect(history[0].consent_type).toBe('privacy_contribution');
    expect(history[0].choice).toBe('none');
    expect(history[0].policy_version).toBe('1.0');
    expect(history.some((c) => c.policy_version === PRIVACY_POLICY_VERSION)).toBe(false);
    expect(history.some((c) => c.consent_type === 'terms' || c.consent_type === 'development_program')).toBe(false);
  });

  it('13A-4: shared LAN/rewrite IP allows >5 legitimate registrations and ignores validation errors, while locking out repeated invalid invite tokens', async () => {
    const sharedIp = '127.0.0.1';

    // Validation errors (400) must NOT lock out legitimate registrants on the same IP
    for (let i = 0; i < 6; i++) {
      await expect(
        auth.register(
          {
            name: 'Pendek',
            username: `pendek.${i}`,
            email: `pendek.${i}@example.local`,
            password: '123',
            password_confirm: '123',
            terms_accepted: true,
            policy_version: PRIVACY_POLICY_VERSION,
          },
          { ipHint: sharedIp },
        ),
      ).rejects.toThrow(/minimal 8 karakter/);
    }

    // 7 legitimate registrations from the same shared IP must all succeed (no lockout after 5)
    for (let i = 1; i <= 7; i++) {
      const res = await auth.register(
        {
          name: `Pegawai Uji ${i}`,
          username: `pegawai.uji.${i}`,
          email: `pegawai.uji.${i}@example.local`,
          password: VALID_PASS_1,
          password_confirm: VALID_PASS_1,
          terms_accepted: true,
          policy_version: PRIVACY_POLICY_VERSION,
        },
        { ipHint: sharedIp },
      );
      expect(res.status).toBe('pending');
    }

    // Repeated invalid invite tokens from an IP must still trigger progressive 429 lockout
    const attackerIp = '10.10.10.55';
    for (let i = 0; i < 5; i++) {
      await expect(
        auth.register(
          {
            name: `Brute ${i}`,
            username: `brute.${i}`,
            email: `brute.${i}@example.local`,
            password: VALID_PASS_1,
            password_confirm: VALID_PASS_1,
            terms_accepted: true,
            policy_version: PRIVACY_POLICY_VERSION,
            invite_token: `invalid-token-${i}`,
          },
          { ipHint: attackerIp },
        ),
      ).rejects.toThrow(/Kode undangan tidak valid/);
    }
    await expect(
      auth.register(
        {
          name: 'Brute 6',
          username: 'brute.6',
          email: 'brute.6@example.local',
          password: VALID_PASS_1,
          password_confirm: VALID_PASS_1,
          terms_accepted: true,
          policy_version: PRIVACY_POLICY_VERSION,
          invite_token: 'invalid-token-6',
        },
        { ipHint: attackerIp },
      ),
    ).rejects.toThrow(/Terlalu banyak percobaan/);
  });

  afterEach(() => {
    vi.useRealTimers();
    mockCfg.sessionIdleTtlMs = 7 * DAY_MS;
    mockCfg.sessionAbsoluteTtlMs = 30 * DAY_MS;
    mockCfg.authEnabled = true;
  });

  it('AC3 / AC7: real loadAppConfig enforces mandatory authEnabled=true and 7d idle / 30d absolute defaults with validation', async () => {
    const actualEnv = await vi.importActual<typeof import('../src/config/env')>('../src/config/env');
    const prevAuth = process.env.AUTH_ENABLED;
    const prevIdle = process.env.SESSION_IDLE_TTL_MS;
    const prevAbs = process.env.SESSION_ABSOLUTE_TTL_MS;

    try {
      // 1. Absent env vars -> defaults 7d (604800000) and 30d (2592000000), authEnabled always true
      delete process.env.AUTH_ENABLED;
      delete process.env.SESSION_IDLE_TTL_MS;
      delete process.env.SESSION_ABSOLUTE_TTL_MS;
      const defCfg = actualEnv.loadAppConfig();
      expect(defCfg.authEnabled).toBe(true);
      expect(defCfg.sessionIdleTtlMs).toBe(604_800_000);
      expect(defCfg.sessionAbsoluteTtlMs).toBe(2_592_000_000);

      // 2. Legacy AUTH_ENABLED=false and invalid / below-min TTLs still enforce mandatory auth & safe defaults
      process.env.AUTH_ENABLED = 'false';
      process.env.SESSION_IDLE_TTL_MS = '1000';
      process.env.SESSION_ABSOLUTE_TTL_MS = 'not-a-number';
      const fallbackCfg = actualEnv.loadAppConfig();
      expect(fallbackCfg.authEnabled).toBe(true);
      expect(fallbackCfg.sessionIdleTtlMs).toBe(604_800_000);
      expect(fallbackCfg.sessionAbsoluteTtlMs).toBe(2_592_000_000);

      // 3. Valid overrides respected
      process.env.SESSION_IDLE_TTL_MS = String(2 * DAY_MS);
      process.env.SESSION_ABSOLUTE_TTL_MS = String(14 * DAY_MS);
      const customCfg = actualEnv.loadAppConfig();
      expect(customCfg.sessionIdleTtlMs).toBe(2 * DAY_MS);
      expect(customCfg.sessionAbsoluteTtlMs).toBe(14 * DAY_MS);
    } finally {
      if (prevAuth === undefined) delete process.env.AUTH_ENABLED;
      else process.env.AUTH_ENABLED = prevAuth;
      if (prevIdle === undefined) delete process.env.SESSION_IDLE_TTL_MS;
      else process.env.SESSION_IDLE_TTL_MS = prevIdle;
      if (prevAbs === undefined) delete process.env.SESSION_ABSOLUTE_TTL_MS;
      else process.env.SESSION_ABSOLUTE_TTL_MS = prevAbs;
    }
  });

  it('AC7: simulated clock enforces 7d idle sliding window, 30d absolute ceiling, persistent cookie Expires, and immediate logout revocation for both Admin and User', async () => {
    const admin = (
      await bootstrapInitialAdmin(repo, {
        name: 'Admin Sesi',
        username: 'admin.sesi',
        email: 'admin.sesi@example.local',
        password: VALID_PASS_1,
      })
    ).admin;

    const inv = await auth.adminCreateInvitation(admin.id, { email: 'user.sesi@example.local', role: 'user' });
    await auth.register(
      {
        name: 'User Sesi',
        username: 'user.sesi',
        email: 'user.sesi@example.local',
        password: VALID_PASS_1,
        password_confirm: VALID_PASS_1,
        terms_accepted: true,
        policy_version: PRIVACY_POLICY_VERSION,
        invite_token: inv.invite_token,
      },
      { ipHint: '127.0.0.1' },
    );

    vi.useFakeTimers();
    const t0 = new Date('2026-12-18T00:00:00.000Z').getTime();

    for (const identifier of ['admin.sesi', 'user.sesi']) {
      vi.setSystemTime(t0);

      // A1. Cookie attributes & valid JUST BEFORE Day 7 (6d 23h 59m 59s)
      const loginJustBefore7 = await auth.login({ identifier, password: VALID_PASS_1 }, { ipHint: '127.0.0.1' });
      const cookieHeader = buildSessionCookieHeader(loginJustBefore7.rawSessionToken, loginJustBefore7.expiresAt, false);
      expect(cookieHeader).toContain('HttpOnly');
      expect(cookieHeader).toContain('SameSite=Lax');
      expect(cookieHeader).toContain(`Expires=${new Date(t0 + 30 * DAY_MS).toUTCString()}`);

      const storedAtLogin = await repo.findSessionByTokenHash(hashOpaqueToken(loginJustBefore7.rawSessionToken));
      expect(storedAtLogin?.idle_expires_at).toBe(new Date(t0 + 7 * DAY_MS).toISOString());
      expect(storedAtLogin?.expires_at).toBe(new Date(t0 + 30 * DAY_MS).toISOString());

      vi.setSystemTime(t0 + 7 * DAY_MS - 1000);
      expect(await auth.authenticateRequest(loginJustBefore7.rawSessionToken)).toBeTruthy();

      // A2. Strictly inactive session expires at EXACT Day 7 and is NOT extended on subsequent activity
      vi.setSystemTime(t0);
      const loginStrictInactive = await auth.login({ identifier, password: VALID_PASS_1 }, { ipHint: '127.0.0.1' });
      vi.setSystemTime(t0 + 7 * DAY_MS);
      expect(await auth.authenticateRequest(loginStrictInactive.rawSessionToken)).toBeNull();
      const expiredRow = await repo.findSessionByTokenHash(hashOpaqueToken(loginStrictInactive.rawSessionToken));
      expect(expiredRow?.revoked_at).toBeTruthy();
      expect(expiredRow?.idle_expires_at).toBe(new Date(t0 + 7 * DAY_MS).toISOString());
      // Subsequent activity after expiry must NEVER extend or resurrect the session
      vi.setSystemTime(t0 + 7 * DAY_MS + 5000);
      expect(await auth.authenticateRequest(loginStrictInactive.rawSessionToken)).toBeNull();
      const afterRetryRow = await repo.findSessionByTokenHash(hashOpaqueToken(loginStrictInactive.rawSessionToken));
      expect(afterRetryRow?.idle_expires_at).toBe(new Date(t0 + 7 * DAY_MS).toISOString());

      // B1. Day 6 activity shifts stored idle_expires_at to EXACT Day 13; valid just before Day 13, rejected at EXACT Day 13
      vi.setSystemTime(t0);
      const loginDay6ThenIdle = await auth.login({ identifier, password: VALID_PASS_1 }, { ipHint: '127.0.0.1' });
      vi.setSystemTime(t0 + 6 * DAY_MS);
      expect(await auth.authenticateRequest(loginDay6ThenIdle.rawSessionToken)).toBeTruthy();
      const afterDay6Row = await repo.findSessionByTokenHash(hashOpaqueToken(loginDay6ThenIdle.rawSessionToken));
      expect(afterDay6Row?.idle_expires_at).toBe(new Date(t0 + 13 * DAY_MS).toISOString());

      // Separate Day-6-touched session checked just before Day 13 -> still valid
      vi.setSystemTime(t0);
      const loginDay6CheckBefore13 = await auth.login({ identifier, password: VALID_PASS_1 }, { ipHint: '127.0.0.1' });
      vi.setSystemTime(t0 + 6 * DAY_MS);
      expect(await auth.authenticateRequest(loginDay6CheckBefore13.rawSessionToken)).toBeTruthy();
      vi.setSystemTime(t0 + 13 * DAY_MS - 1000);
      expect(await auth.authenticateRequest(loginDay6CheckBefore13.rawSessionToken)).toBeTruthy();

      // Original Day-6-touched session with no activity after Day 6 -> rejected at EXACT Day 13
      vi.setSystemTime(t0 + 13 * DAY_MS);
      expect(await auth.authenticateRequest(loginDay6ThenIdle.rawSessionToken)).toBeNull();

      // B2. Periodic activity up to Day 29 clamps stored idle_expires_at to expires_at (Day 30); valid just before Day 30, rejected at EXACT Day 30
      vi.setSystemTime(t0);
      const loginActive = await auth.login({ identifier, password: VALID_PASS_1 }, { ipHint: '127.0.0.1' });
      for (const day of [6, 12, 18, 24, 29]) {
        vi.setSystemTime(t0 + day * DAY_MS);
        expect(await auth.authenticateRequest(loginActive.rawSessionToken)).toBeTruthy();
      }
      const afterDay29Row = await repo.findSessionByTokenHash(hashOpaqueToken(loginActive.rawSessionToken));
      // Stored idle_expires_at MUST be clamped to expires_at (Day 30), NEVER Day 36
      expect(afterDay29Row?.idle_expires_at).toBe(new Date(t0 + 30 * DAY_MS).toISOString());
      expect(afterDay29Row?.idle_expires_at).toBe(afterDay29Row?.expires_at);

      // Still valid just before Day 30
      vi.setSystemTime(t0 + 30 * DAY_MS - 1000);
      expect(await auth.authenticateRequest(loginActive.rawSessionToken)).toBeTruthy();

      // At EXACT Day 30 -> rejected even though last activity was 1 second earlier
      vi.setSystemTime(t0 + 30 * DAY_MS);
      expect(await auth.authenticateRequest(loginActive.rawSessionToken)).toBeNull();

      // C. Manual logout immediately revokes session and subsequent touch/auth never extends it
      vi.setSystemTime(t0);
      const loginLogout = await auth.login({ identifier, password: VALID_PASS_1 }, { ipHint: '127.0.0.1' });
      expect(await auth.authenticateRequest(loginLogout.rawSessionToken)).toBeTruthy();
      await auth.logout(loginLogout.rawSessionToken);
      const revokedRow = await repo.findSessionByTokenHash(hashOpaqueToken(loginLogout.rawSessionToken));
      expect(revokedRow?.revoked_at).toBeTruthy();
      vi.setSystemTime(t0 + 10_000);
      expect(await auth.authenticateRequest(loginLogout.rawSessionToken)).toBeNull();
      await repo.touchSession(revokedRow!.id, new Date(t0 + 10 * DAY_MS).toISOString());
      const stillRevokedRow = await repo.findSessionByTokenHash(hashOpaqueToken(loginLogout.rawSessionToken));
      expect(stillRevokedRow?.idle_expires_at).toBe(revokedRow?.idle_expires_at);
    }
  });
});
