import { type AuthRepositoryPort, type UserRecord } from './auth.repository';
import {
  validateDisplayName,
  validateEmail,
  validateUnitKerjaInput,
  validateUsername,
} from './account-validation';
import { hashPassword, isArgon2Available, validatePasswordPolicy } from './password';

export interface BootstrapInitialAdminInput {
  name: string;
  username: string;
  email: string;
  password: string;
  unit_kerja?: string | null;
}

export interface BootstrapInitialAdminResult {
  created: boolean;
  admin: Pick<UserRecord, 'id' | 'username' | 'email' | 'name' | 'role' | 'status'>;
  note: string;
}

/**
 * One-time server-side procedure for creating the initial Administrator account.
 * Rules (13B-1):
 * - NEVER exposed as a public HTTP endpoint.
 * - NEVER uses a default/hardcoded password.
 * - NEVER promotes the first self-registrant automatically.
 * - Refuses to run if any active Admin already exists (atomic guard).
 * - Does NOT automatically claim legacy `local-developer` history; ownership transfer
 *   must be executed separately after explicit backup & user approval.
 */
export type BootstrapAdminRepositoryPort = Pick<
  AuthRepositoryPort,
  | 'countActiveAdmins'
  | 'findUserByEmailNormalized'
  | 'findUserByUsernameNormalized'
  | 'createUser'
  | 'upsertPreferences'
>;

export async function bootstrapInitialAdmin(
  repo: BootstrapAdminRepositoryPort,
  input: BootstrapInitialAdminInput,
): Promise<BootstrapInitialAdminResult> {
  if (!isArgon2Available()) {
    throw new Error('Bootstrap Admin gagal: runtime Node.js tidak mendukung crypto.argon2.');
  }

  const existingAdmins = await repo.countActiveAdmins();
  if (existingAdmins > 0) {
    throw new Error(
      `Bootstrap Admin ditolak: sudah terdapat ${existingAdmins} Admin aktif. Gunakan Dashboard Admin untuk menambah Admin baru.`,
    );
  }

  const nameRes = validateDisplayName(input.name);
  if (!nameRes.ok) throw new Error(nameRes.message);

  const userRes = validateUsername(input.username);
  if (!userRes.ok) throw new Error(userRes.message);

  const emailRes = validateEmail(input.email);
  if (!emailRes.ok) throw new Error(emailRes.message);

  const pwdRes = validatePasswordPolicy(input.password);
  if (!pwdRes.ok) throw new Error(pwdRes.message);

  const [dupEmail, dupUser] = await Promise.all([
    repo.findUserByEmailNormalized(emailRes.normalized),
    repo.findUserByUsernameNormalized(userRes.normalized),
  ]);
  if (dupEmail) throw new Error('Bootstrap Admin ditolak: email sudah terdaftar.');
  if (dupUser) throw new Error('Bootstrap Admin ditolak: username sudah terdaftar.');

  const unitRes = validateUnitKerjaInput(input.unit_kerja);
  if (!unitRes.ok) throw new Error(unitRes.message);
  const unitKerja = unitRes.value;
  const passwordHash = await hashPassword(input.password);
  const nowIso = new Date().toISOString();

  const admin = await repo.createUser({
    email: emailRes.value,
    email_normalized: emailRes.normalized,
    username: userRes.value,
    username_normalized: userRes.normalized,
    name: nameRes.value,
    unit_kerja: unitKerja,
    password_hash: passwordHash,
    role: 'admin',
    status: 'active',
    approved_at: nowIso,
  });

  // Do NOT fabricate terms acceptance or policy version during server-side bootstrap (13C-8 / AC05).
  await repo.upsertPreferences(admin.id, {
    theme: 'system',
    font_size: 'normal',
    privacy_contribution: 'none',
    privacy_version: 'unaccepted',
    terms_accepted_at: null,
  });

  return {
    created: true,
    admin: {
      id: admin.id,
      username: admin.username,
      email: admin.email,
      name: admin.name,
      role: admin.role,
      status: admin.status,
    },
    note: 'Admin awal berhasil dibuat. Riwayat lokal lama (local-developer) tidak dipindahkan otomatis; lakukan pemindahan terpisah setelah backup dan persetujuan.',
  };
}
