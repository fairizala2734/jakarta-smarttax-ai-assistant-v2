import {
  pgTable,
  uuid,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  customType,
  index,
} from 'drizzle-orm/pg-core';

import { loadAppConfig } from '../config/env';

const vectorType = customType<{ data: number[] | null; driverData: string | null }>({
  dataType() {
    const dim = loadAppConfig().embeddingDim;
    return `vector(${dim})`;
  },
  toDriver(value: number[] | null): string | null {
    if (!value) return null;
    return `[${value.join(',')}]`;
  },
  fromDriver(value: string | null): number[] | null {
    if (!value) return null;
    return value
      .replace(/^\[|\]$/g, '')
      .split(',')
      .filter(Boolean)
      .map(Number);
  },
});

const tsvectorType = customType<{ data: string | null; driverData: string | null }>({
  dataType() {
    return 'tsvector';
  },
});

export const documents = pgTable(
  'documents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    documentKey: text('document_key').notNull().unique(),
    externalDocId: text('external_doc_id'),
    themeCode: text('theme_code').notNull().default('PBB-P2'),
    title: text('title').notNull(),
    sourceType: text('source_type').notNull().default('pdf_regulasi'),
    sourceFormat: text('source_format').notNull().default('km_zip'),
    contributor: text('contributor').notNull().default('Knowledge Management'),
    status: text('status').notNull().default('active'),
    sourceUrl: text('source_url'),
    pdfUrl: text('pdf_url'),
    portalLabel: text('portal_label'),
    pdfMode: text('pdf_mode'),
    kmRevision: text('km_revision'),
    kmRevisionAt: timestamp('km_revision_at', { withTimezone: true }),
    kmPackage: text('km_package'),
    legalStatus: text('legal_status'),
    supersedesId: uuid('supersedes_id'),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_documents_theme_status').on(table.themeCode, table.status),
    index('idx_documents_external_doc_id').on(table.externalDocId),
  ],
);

export const documentChunks = pgTable(
  'document_chunks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    kmRecordId: text('km_record_id'),
    chunkIndex: integer('chunk_index').notNull().default(0),
    pageNumber: integer('page_number'),
    legalPath: text('legal_path'),
    scopeContext: text('scope_context'),
    content: text('content').notNull(),
    tsv: tsvectorType('tsv'),
    embedding: vectorType('embedding'),
    evidenceRefsJson: jsonb('evidence_refs_json').$type<unknown[]>(),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_chunks_document_id').on(table.documentId),
    index('idx_chunks_km_record_id').on(table.kmRecordId),
  ],
);

export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: text('account_id').notNull().default('local-default'),
    themeCode: text('theme_code').notNull().default('PBB-P2'),
    title: text('title').notNull().default('Percakapan Baru'),
    isPinned: boolean('is_pinned').notNull().default(false),
    isSaved: boolean('is_saved').notNull().default(false),
    revision: integer('revision').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index('idx_conversations_account').on(table.accountId, table.updatedAt)],
);

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    content: text('content').notNull(),
    referencesJson: jsonb('references_json').$type<unknown[]>(),
    timingsJson: jsonb('timings_json').$type<Record<string, unknown>>(),
    modelUsed: text('model_used'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index('idx_messages_conversation').on(table.conversationId, table.createdAt)],
);

export const roomMemories = pgTable('room_memories', {
  conversationId: uuid('conversation_id')
    .primaryKey()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  summaryText: text('summary_text').notNull().default(''),
  factsJson: jsonb('facts_json').$type<Record<string, unknown>>(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const ingestionJobs = pgTable(
  'ingestion_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    jobType: text('job_type').notNull(),
    status: text('status').notNull(),
    fileName: text('file_name').notNull(),
    fingerprint: text('fingerprint'),
    domain: text('domain').notNull().default('PBB-P2'),
    statsJson: jsonb('stats_json').$type<Record<string, unknown>>(),
    errorMessage: text('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index('idx_ingestion_jobs_status').on(table.status, table.createdAt)],
);

// Skema Go-Live (Disiapkan, OFF di Localhost saat AUTH_ENABLED=false)
export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  role: text('role').notNull().default('user'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const sessions = pgTable('sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const sharedConversations = pgTable('shared_conversations', {
  id: uuid('id').defaultRandom().primaryKey(),
  conversationId: uuid('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  shareToken: text('share_token').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});
