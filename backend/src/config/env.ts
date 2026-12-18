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

const projectRoot = path.resolve(__dirname, '../../..');

export function loadAppConfig(): AppConfig {
  const rawProfile = (process.env.AI_PROFILE || 'lite').toLowerCase();
  const aiProfile: AiProfile = rawProfile === 'original' ? 'original' : 'lite';
  const defaultDim = aiProfile === 'original' ? 1024 : 384;
  const maxMiB = Number(process.env.KM_MAX_UPLOAD_MIB || 32);
  const idleTtl = Number(process.env.SESSION_IDLE_TTL_MS || 12 * 3600 * 1000);
  const absTtl = Number(process.env.SESSION_ABSOLUTE_TTL_MS || 7 * 24 * 3600 * 1000);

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
    authEnabled: process.env.AUTH_ENABLED === 'true',
    shareFeatureEnabled: process.env.SHARE_FEATURE_ENABLED === 'true',
    sessionIdleTtlMs: Number.isFinite(idleTtl) && idleTtl >= 60_000 ? idleTtl : 12 * 3600 * 1000,
    sessionAbsoluteTtlMs:
      Number.isFinite(absTtl) && absTtl >= 300_000 ? absTtl : 7 * 24 * 3600 * 1000,
    sessionCookieSecure: process.env.SESSION_COOKIE_SECURE === 'true',
    appVersion: '2.0.0',
  };
}
