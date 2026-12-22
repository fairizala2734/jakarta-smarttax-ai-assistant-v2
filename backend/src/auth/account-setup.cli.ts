import * as readline from 'node:readline';
import { Client } from 'pg';
import {
  bootstrapFirstAdminTransactional,
  inspectEnvironmentReadOnly,
  maskIdentifier,
  type TargetProfile,
  verifyTargetDatabaseMetadata,
} from './account-setup.service';
import {
  applyLegacyHistoryTransfer,
  isAllowedLegacySource,
  planLegacyHistoryTransfer,
  verifyLegacyHistoryTransfer,
} from '../conversations/legacy-history-transfer';

export interface ParsedCliArgs {
  command: string | null;
  help: boolean;
  flags: Record<string, string | boolean>;
  rejectedSecretArg: string | null;
}

const FORBIDDEN_SECRET_FLAGS = new Set([
  '--password',
  '--password-confirm',
  '--database-url',
  '--dsn',
  '--pg-url',
]);

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const flags: Record<string, string | boolean> = {};
  let command: string | null = null;
  let help = false;
  let rejectedSecretArg: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const key = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      if (FORBIDDEN_SECRET_FLAGS.has(key.toLowerCase())) {
        rejectedSecretArg = key;
        continue;
      }
      if (eqIdx >= 0) {
        flags[key.slice(2)] = token.slice(eqIdx + 1);
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith('-')) {
          flags[key.slice(2)] = next;
          i += 1;
        } else {
          flags[key.slice(2)] = true;
        }
      }
      continue;
    }
    if (!command) {
      command = token;
    }
  }

  return { command, help, flags, rejectedSecretArg };
}

export function formatCliHelp(): string {
  return [
    'Jakarta SmartTax v2 — Operator CLI (Aktivasi Akun Lokal & Transfer History)',
    '',
    'Penggunaan:',
    '  node dist/auth/account-setup.cli.js <perintah> [opsi]',
    '',
    'Perintah:',
    '  inspect          Inventaris baca-saja (skema, akun tersamar, kandidat history legacy)',
    '  bootstrap-admin  Buat Admin awal pertama secara interaktif & atomik (jika 0 Admin aktif)',
    '  plan-history     Simulasi transfer history legacy baca-saja + hasilkan sidik keadaan',
    '  apply-history    Eksekusi transfer history transaksional terikat sidik keadaan simulasi',
    '  verify           Verifikasi pasca-transfer pada koneksi baca-saja baru',
    '',
    'Prasyarat keamanan koneksi (TIDAK memuat .env dan TIDAK memakai URL fallback):',
    '  Setel variabel lingkungan sesi shell: JST_OPERATOR_DATABASE_URL',
    '  Dilarang mengirim password atau DSN melalui argumen perintah (argv).',
    '',
    'Opsi wajib untuk semua perintah DB:',
    '  --profile <lite|original>       Konfirmasi profil target (lite=384, original=1024)',
    '  --confirm-target <db_name>      Konfirmasi nama database PostgreSQL target',
    '  --expected-port <port>          Konfirmasi port TCP server PostgreSQL target',
    '',
    'Opsi bootstrap-admin:',
    '  --name <nama> --username <user> --email <email> [--unit-kerja <unit>]',
    '  (Password & konfirmasi dibaca secara tersembunyi dari terminal interaktif)',
    '',
    'Opsi plan-history / apply-history / verify:',
    '  --source <local-developer|local-default>   Sumber legacy terkonfirmasi',
    '  --target-admin <uuid>                      UUID Admin aktif tujuan',
    '  --plan-fingerprint <sha256>                (apply-history) Sidik keadaan dari plan-history',
    '  --backup-verified                          (apply-history) Konfirmasi backup terverifikasi',
    '  --writes-frozen                            (apply-history) Konfirmasi jendela tanpa penulisan',
    '  --confirm-apply                            (apply-history) Konfirmasi eksplisit eksekusi',
    '  --expected-rooms <n> --expected-messages <n> [--expected-revision <n>]  (verify)',
  ].join('\n');
}

function sanitizeOperatorError(err: unknown): string {
  const raw = err instanceof Error ? err.message : 'Terjadi kesalahan operasi.';
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[DSN_REDACTED]')
    .replace(/password\s*=\s*[^\s'"]+/gi, 'password=[REDACTED]')
    .slice(0, 320);
}

async function promptHiddenPassword(label: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error(
      'Password bootstrap Admin harus dimasukkan melalui terminal interaktif (TTY).',
    );
  }
  return new Promise<string>((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    const mutable = rl as unknown as {
      stdoutMuted?: boolean;
      _writeToOutput?: (s: string) => void;
    };
    process.stdout.write(label);
    mutable.stdoutMuted = true;
    mutable._writeToOutput = (s: string) => {
      if (!mutable.stdoutMuted) {
        process.stdout.write(s);
      }
    };
    rl.question('', (answer) => {
      mutable.stdoutMuted = false;
      process.stdout.write('\n');
      rl.close();
      resolve(answer);
    });
    rl.on('error', reject);
  });
}

function resolveProfile(raw: string | boolean | undefined): TargetProfile {
  if (raw === 'lite' || raw === 'original') return raw;
  throw new Error('Opsi --profile wajib diisi dengan nilai "lite" atau "original".');
}

function resolveRequiredString(
  flags: Record<string, string | boolean>,
  key: string,
): string {
  const v = flags[key];
  if (typeof v !== 'string' || !v.trim()) {
    throw new Error(`Opsi --${key} wajib diisi.`);
  }
  return v.trim();
}

export async function runAccountSetupCli(
  argv: string[],
  io: {
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
    env?: NodeJS.ProcessEnv;
    readPassword?: (label: string) => Promise<string>;
    createClient?: (connectionString: string) => Promise<Client>;
  } = {},
): Promise<number> {
  const out = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const errOut = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const env = io.env ?? process.env;

  const parsed = parseCliArgs(argv);

  if (parsed.rejectedSecretArg) {
    errOut(
      `Ditolak: argumen rahasia (${parsed.rejectedSecretArg}) tidak boleh dikirim via argv. Gunakan JST_OPERATOR_DATABASE_URL dan input terminal tersembunyi.`,
    );
    return 2;
  }

  if (parsed.help || !parsed.command) {
    out(formatCliHelp());
    return 0;
  }

  const validCommands = new Set([
    'inspect',
    'bootstrap-admin',
    'plan-history',
    'apply-history',
    'verify',
  ]);
  if (!validCommands.has(parsed.command)) {
    errOut(`Perintah tidak dikenal: "${parsed.command}". Jalankan --help untuk bantuan.`);
    return 2;
  }

  let client: Client | null = null;
  try {
    const profile = resolveProfile(parsed.flags['profile']);
    const expectedDbName = resolveRequiredString(parsed.flags, 'confirm-target');
    const expectedPortRaw = resolveRequiredString(parsed.flags, 'expected-port');
    if (!/^\d+$/.test(expectedPortRaw)) {
      throw new Error('Opsi --expected-port harus berupa nomor port integer yang valid.');
    }
    const expectedPort = Number(expectedPortRaw);
    if (expectedPort < 1 || expectedPort > 65535) {
      throw new Error('Opsi --expected-port harus berada di rentang 1–65535.');
    }

    const dsn = (env.JST_OPERATOR_DATABASE_URL || '').trim();
    if (!dsn) {
      throw new Error(
        'Variabel lingkungan JST_OPERATOR_DATABASE_URL wajib disetel pada sesi operator (tidak ada URL fallback dan .env tidak dimuat otomatis).',
      );
    }

    if (io.createClient) {
      client = await io.createClient(dsn);
    } else {
      client = new Client({ connectionString: dsn });
      await client.connect();
    }

    if (parsed.command === 'inspect') {
      const report = await inspectEnvironmentReadOnly(client, {
        profile,
        expectedDbName,
        expectedPort,
      });
      out(JSON.stringify(report, null, 2));
      return report.target.ok ? 0 : 1;
    }

    // All subsequent commands require a valid, matching JST v2 target & ready 0013 schema
    const meta = await verifyTargetDatabaseMetadata(client, {
      profile,
      expectedDbName,
      expectedPort,
    });
    if (!meta.ok || meta.schema_state !== 'ready') {
      errOut(
        JSON.stringify(
          {
            ok: false,
            schema_state: meta.schema_state,
            errors:
              meta.errors.length > 0
                ? meta.errors
                : [`Skema belum siap (${meta.schema_state}).`],
          },
          null,
          2,
        ),
      );
      return 1;
    }

    if (parsed.command === 'bootstrap-admin') {
      const name = resolveRequiredString(parsed.flags, 'name');
      const username = resolveRequiredString(parsed.flags, 'username');
      const email = resolveRequiredString(parsed.flags, 'email');
      const unitKerja =
        typeof parsed.flags['unit-kerja'] === 'string'
          ? parsed.flags['unit-kerja']
          : null;
      const readPw = io.readPassword ?? promptHiddenPassword;
      const password = await readPw('Kata sandi Admin (tersembunyi): ');
      const confirm = await readPw('Konfirmasi kata sandi Admin: ');
      if (password !== confirm) {
        throw new Error('Konfirmasi kata sandi tidak cocok.');
      }

      const result = await bootstrapFirstAdminTransactional(client, {
        name,
        username,
        email,
        password,
        unit_kerja: unitKerja,
      });
      out(
        JSON.stringify(
          {
            created: result.created,
            admin_id_prefix: result.admin.id.slice(0, 8),
            masked_username: maskIdentifier(result.admin.username),
            masked_email: maskIdentifier(result.admin.email),
            role: result.admin.role,
            status: result.admin.status,
            note: result.note,
          },
          null,
          2,
        ),
      );
      return 0;
    }

    const sourceRaw = resolveRequiredString(parsed.flags, 'source');
    if (!isAllowedLegacySource(sourceRaw)) {
      throw new Error(
        `Sumber "${sourceRaw}" tidak valid. Gunakan "local-developer" atau "local-default".`,
      );
    }
    const targetAdminId = resolveRequiredString(parsed.flags, 'target-admin');

    if (parsed.command === 'plan-history') {
      const summary = await planLegacyHistoryTransfer({
        client,
        instanceFingerprint: meta.instance_fingerprint,
        profile,
        sourceAccountId: sourceRaw,
        targetAdminId,
      });
      out(JSON.stringify(summary, null, 2));
      return summary.can_apply ? 0 : 1;
    }

    if (parsed.command === 'apply-history') {
      if (parsed.flags['confirm-apply'] !== true) {
        throw new Error('Opsi --confirm-apply wajib disertakan untuk mengeksekusi transfer.');
      }
      const planFingerprint = resolveRequiredString(parsed.flags, 'plan-fingerprint');
      const result = await applyLegacyHistoryTransfer({
        client,
        instanceFingerprint: meta.instance_fingerprint,
        profile,
        sourceAccountId: sourceRaw,
        targetAdminId,
        expectedPlanFingerprint: planFingerprint,
        backupVerified: parsed.flags['backup-verified'] === true,
        writesFrozenConfirmed: parsed.flags['writes-frozen'] === true,
      });
      out(JSON.stringify(result, null, 2));
      return 0;
    }

    if (parsed.command === 'verify') {
      const expectedRooms = Number(resolveRequiredString(parsed.flags, 'expected-rooms'));
      const expectedMessages = Number(
        resolveRequiredString(parsed.flags, 'expected-messages'),
      );
      const expectedRevisionRaw = parsed.flags['expected-revision'];
      const expectedRevision =
        typeof expectedRevisionRaw === 'string' && /^\d+$/.test(expectedRevisionRaw)
          ? Number(expectedRevisionRaw)
          : undefined;
      if (!Number.isInteger(expectedRooms) || !Number.isInteger(expectedMessages)) {
        throw new Error('--expected-rooms dan --expected-messages harus berupa bilangan bulat.');
      }
      const result = await verifyLegacyHistoryTransfer({
        client,
        sourceAccountId: sourceRaw,
        targetAdminId,
        expectedTargetRooms: expectedRooms,
        expectedTargetMessages: expectedMessages,
        expectedTargetRevision: expectedRevision,
      });
      out(JSON.stringify(result, null, 2));
      return result.verified ? 0 : 1;
    }

    return 2;
  } catch (err) {
    errOut(`Gagal: ${sanitizeOperatorError(err)}`);
    return 1;
  } finally {
    if (client) {
      await client.end().catch(() => {});
    }
  }
}

if (require.main === module) {
  runAccountSetupCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`Gagal fatal: ${sanitizeOperatorError(err)}\n`);
      process.exitCode = 1;
    },
  );
}
