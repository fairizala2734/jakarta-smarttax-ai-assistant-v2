import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

export type AiProfile = 'lite' | 'original';

export interface AppConfig {
  aiProfile: AiProfile;
  port: number;
  frontendOrigin: string;
  databaseUrl: string;
  llmBaseUrl: string;
  llmModel: string;
  llmThinking: boolean;
  llmTimeoutMs: number;
  llmDeepDiveTimeoutMs: number;
  embeddingDim: number;
  embeddingModelDir: string;
  rerankerModelDir: string;
  uploadStagingDir: string;
  kmMaxUploadBytes: number;
  authEnabled: boolean;
  shareFeatureEnabled: boolean;
  sessionIdleTtlMs: number;
  sessionAbsoluteTtlMs: number;
  sessionCookieSecure: boolean;
  appVersion: string;
}

export const DEFAULT_SESSION_IDLE_TTL_MS = 7 * 24 * 3600 * 1000; // 604800000 (7 days)
export const DEFAULT_SESSION_ABSOLUTE_TTL_MS = 30 * 24 * 3600 * 1000; // 2592000000 (30 days)
export const MIN_SESSION_IDLE_TTL_MS = 60_000;
export const MIN_SESSION_ABSOLUTE_TTL_MS = 300_000;

function parseDurationMs(raw: string | undefined, fallback: number, minMs: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < minMs) return fallback;
  return Math.floor(parsed);
}

const projectRoot = path.resolve(__dirname, '../../..');

export function loadAppConfig(): AppConfig {
  const rawProfile = (process.env.AI_PROFILE || 'lite').toLowerCase();
  const aiProfile: AiProfile = rawProfile === 'original' ? 'original' : 'lite';
  const defaultDim = aiProfile === 'original' ? 1024 : 384;
  const maxMiB = Number(process.env.KM_MAX_UPLOAD_MIB || 32);
  const sessionIdleTtlMs = parseDurationMs(
    process.env.SESSION_IDLE_TTL_MS,
    DEFAULT_SESSION_IDLE_TTL_MS,
    MIN_SESSION_IDLE_TTL_MS,
  );
  const sessionAbsoluteTtlMs = parseDurationMs(
    process.env.SESSION_ABSOLUTE_TTL_MS,
    DEFAULT_SESSION_ABSOLUTE_TTL_MS,
    MIN_SESSION_ABSOLUTE_TTL_MS,
  );

  return {
    aiProfile,
    port: Number(process.env.PORT || 8020),
    frontendOrigin: process.env.FRONTEND_ORIGIN || 'http://localhost:3002',
    databaseUrl:
      process.env.DATABASE_URL ||
      'postgresql://jst:jst_local_dev@127.0.0.1:5432/jst_v2',
    llmBaseUrl: process.env.LLM_BASE_URL || 'http://127.0.0.1:8080/v1',
    llmModel: process.env.LLM_MODEL || 'qwen3-1.7b-q4_k_m',
    llmThinking:
      process.env.LLM_THINKING !== undefined
        ? process.env.LLM_THINKING === 'true'
        : aiProfile === 'original',
    llmTimeoutMs: Number(process.env.LLM_TIMEOUT_MS || 180000),
    llmDeepDiveTimeoutMs: Number(
      process.env.LLM_DEEP_DIVE_TIMEOUT_MS || (aiProfile === 'lite' ? 360000 : 240000),
    ),
    embeddingDim: Number(process.env.EMBEDDING_DIM || defaultDim),
    embeddingModelDir: path.resolve(
      projectRoot,
      process.env.EMBEDDING_MODEL_DIR || './models/multilingual-e5-small-onnx',
    ),
    rerankerModelDir: path.resolve(
      projectRoot,
      process.env.RERANKER_MODEL_DIR || './models/reranker-int8-onnx',
    ),
    uploadStagingDir: path.resolve(
      projectRoot,
      process.env.UPLOAD_STAGING_DIR || './staging',
    ),
    kmMaxUploadBytes:
      (Number.isFinite(maxMiB) && maxMiB > 0 ? maxMiB : 32) * 1024 * 1024,
    authEnabled: true,
    shareFeatureEnabled: process.env.SHARE_FEATURE_ENABLED === 'true',
    sessionIdleTtlMs,
    sessionAbsoluteTtlMs,
    sessionCookieSecure: process.env.SESSION_COOKIE_SECURE === 'true',
    appVersion: '2.0.0',
  };
}
