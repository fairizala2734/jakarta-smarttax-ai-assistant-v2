import { Global, Inject, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Pool } from 'pg';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from './schema';
import { loadAppConfig } from '../config/env';
import { BossService } from './boss.service';

export const PG_POOL = Symbol('PG_POOL');
export const DRIZZLE_DB = Symbol('DRIZZLE_DB');
export type DrizzleDb = NodePgDatabase<typeof schema>;

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      useFactory: () => {
        const cfg = loadAppConfig();
        return new Pool({
          connectionString: cfg.databaseUrl,
          max: 16,
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 5_000,
        });
      },
    },
    {
      provide: DRIZZLE_DB,
      inject: [PG_POOL],
      useFactory: (pool: Pool): DrizzleDb => drizzle(pool, { schema }),
    },
    BossService,
  ],
  exports: [PG_POOL, DRIZZLE_DB, BossService],
})
export class DatabaseModule implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseModule.name);

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onModuleInit(): Promise<void> {
    const cfg = loadAppConfig();
    const dim = cfg.embeddingDim;

    await this.pool.query('CREATE EXTENSION IF NOT EXISTS vector;');
    await this.pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm;');
    await this.pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto;');

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS documents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        document_key TEXT NOT NULL UNIQUE,
        external_doc_id TEXT,
        theme_code TEXT NOT NULL DEFAULT 'PBB-P2',
        title TEXT NOT NULL,
        source_type TEXT NOT NULL DEFAULT 'pdf_regulasi',
        source_format TEXT NOT NULL DEFAULT 'km_zip',
        contributor TEXT NOT NULL DEFAULT 'Knowledge Management',
        status TEXT NOT NULL DEFAULT 'active',
        source_url TEXT,
        pdf_url TEXT,
        portal_label TEXT,
        pdf_mode TEXT,
        km_revision TEXT,
        km_revision_at TIMESTAMPTZ,
        km_package TEXT,
        legal_status TEXT,
        supersedes_id UUID REFERENCES documents(id) ON DELETE SET NULL,
        metadata_json JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_documents_theme_status ON documents (theme_code, status);
      CREATE INDEX IF NOT EXISTS idx_documents_external_doc_id ON documents (external_doc_id);

      CREATE TABLE IF NOT EXISTS document_chunks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        km_record_id TEXT,
        chunk_index INTEGER NOT NULL DEFAULT 0,
        page_number INTEGER,
        legal_path TEXT,
        scope_context TEXT,
        content TEXT NOT NULL,
        tsv TSVECTOR GENERATED ALWAYS AS (
          to_tsvector('indonesian', coalesce(legal_path, '') || ' ' || content)
        ) STORED,
        embedding VECTOR(${dim}),
        evidence_refs_json JSONB,
        metadata_json JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_chunks_document_id ON document_chunks (document_id);
      CREATE INDEX IF NOT EXISTS idx_chunks_km_record_id ON document_chunks (km_record_id);
      CREATE INDEX IF NOT EXISTS idx_chunks_tsv_gin ON document_chunks USING GIN (tsv);
      CREATE INDEX IF NOT EXISTS idx_chunks_content_trgm ON document_chunks USING GIN (content gin_trgm_ops);
      CREATE INDEX IF NOT EXISTS idx_chunks_embedding_hnsw ON document_chunks USING hnsw (embedding vector_cosine_ops);`);

    // Guard pgvector column dimension against accidental data loss when switching profiles
    const colTypeRes = await this.pool.query<{ col_type: string }>(
      `SELECT format_type(a.atttypid, a.atttypmod) AS col_type
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       WHERE c.relname = 'document_chunks' AND a.attname = 'embedding' AND NOT a.attisdropped`,
    );
    const currentType = (colTypeRes.rows[0]?.col_type || '').toLowerCase();
    const expectedType = `vector(${dim})`;
    if (currentType && currentType !== expectedType) {
      const embCountRes = await this.pool.query<{ embedded_count: string }>(
        `SELECT COUNT(*)::text AS embedded_count FROM document_chunks WHERE embedding IS NOT NULL`,
      );
      const embeddedCount = Number(embCountRes.rows[0]?.embedded_count || 0);
      if (embeddedCount > 0) {
        const msg =
          `Refusing automatic embedding dimension change (${currentType} -> ${expectedType}) ` +
          `because ${embeddedCount} active embeddings exist. Align AI_PROFILE/EMBEDDING_DIM ` +
          `with the database or run a verified migration on a backed-up copy.`;
        this.logger.error(msg);
        throw new Error(msg);
      }
      this.logger.warn(
        `Embedding column dimension changed on empty vector column (${currentType} -> ${expectedType}); updating column type and HNSW index.`,
      );
      await this.pool.query(`
        DROP INDEX IF EXISTS idx_chunks_embedding_hnsw;
        ALTER TABLE document_chunks ALTER COLUMN embedding TYPE VECTOR(${dim});
        CREATE INDEX IF NOT EXISTS idx_chunks_embedding_hnsw ON document_chunks USING hnsw (embedding vector_cosine_ops);
      `);
    }

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS conversations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        account_id TEXT NOT NULL DEFAULT 'local-default',
        theme_code TEXT NOT NULL DEFAULT 'PBB-P2',
        title TEXT NOT NULL DEFAULT 'Percakapan Baru',
        is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
        is_saved BOOLEAN NOT NULL DEFAULT FALSE,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_account ON conversations (account_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        references_json JSONB,
        timings_json JSONB,
        model_used TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages (conversation_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS room_memories (
        conversation_id UUID PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        summary_text TEXT NOT NULL DEFAULT '',
        facts_json JSONB,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS ingestion_jobs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        job_type TEXT NOT NULL,
        status TEXT NOT NULL,
        file_name TEXT NOT NULL,
        fingerprint TEXT,
        domain TEXT NOT NULL DEFAULT 'PBB-P2',
        stats_json JSONB,
        error_message TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_ingestion_jobs_status ON ingestion_jobs (status, created_at DESC);

      CREATE TABLE IF NOT EXISTS km_structured_artifacts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        package_fingerprint TEXT NOT NULL,
        domain TEXT NOT NULL DEFAULT 'PBB-P2',
        artifact_type TEXT NOT NULL,
        artifact_path TEXT NOT NULL,
        row_count INTEGER NOT NULL DEFAULT 0,
        payload_json JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (package_fingerprint, artifact_path)
      );
      CREATE INDEX IF NOT EXISTS idx_km_structured_domain_type ON km_structured_artifacts (domain, artifact_type, created_at DESC);

      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS shared_conversations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        share_token TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    this.logger.log(`PostgreSQL schema initialized (pgvector dim=${dim}, tsvector GIN, pg_trgm GIN, HNSW).`);
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
