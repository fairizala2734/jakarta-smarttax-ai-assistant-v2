import { describe, expect, it } from 'vitest';
import {
  classifyDocumentSizeTier,
  computeDynamicMaxTokens,
  normalizeChapterIdentifier,
} from '../src/retrieval/document-adaptive-plan.util';
import { remapSequentialCitations } from '../src/chat/citation.util';
import { getProfileStrategy } from '../src/config/profile-strategy';
import type { SearchHit } from '../src/retrieval/hybrid-search.service';

function makeSearchHit(idx: number, pasal: number): SearchHit {
  return {
    chunk_id: `c-${idx}`,
    document_id: 'doc-1',
    chunk_index: idx,
    title: 'Perda Nomor 1 Tahun 2024',
    theme_code: 'PBB-P2',
    page_number: idx + 1,
    legal_path: `BAB II > Pasal ${pasal}`,
    content: `Pasal ${pasal} mengatur ketentuan pokok mengenai PBB-P2 DKI Jakarta.`,
    source_url: null,
    pdf_url: null,
    portal_label: null,
    pdf_mode: null,
    legal_status: 'Berlaku',
    scores: {
      vector: 1,
      fts: 0,
      trgm: 0,
      pasal_boost: 0,
      passage_boost: 0,
      rerank_logit: null,
      final: 1,
    },
  };
}

describe('Reusable Document Foundation Utilities', () => {
  it('classifies document size across 3 dimensions (including pageless Excel/CSV)', () => {
    expect(
      classifyDocumentSizeTier({ totalChunks: 6, totalChars: 7500, pageMin: 1, pageMax: 4 }).tier,
    ).toBe('short');
    expect(
      classifyDocumentSizeTier({ totalChunks: 10, totalChars: 42_000, pageMin: 1, pageMax: 4 }).tier,
    ).toBe('long');
    expect(
      classifyDocumentSizeTier({ totalChunks: 18, totalChars: 24_000, pageMin: null, pageMax: null }).tier,
    ).toBe('medium');
  });

  it('normalizes Arabic and Roman chapter strings', () => {
    expect(normalizeChapterIdentifier('bab 3')).toBe('BAB III');
    expect(normalizeChapterIdentifier('BAB iii - Objek Pajak')).toBe('BAB III');
    expect(normalizeChapterIdentifier('bab 14')).toBe('BAB XIV');
    expect(normalizeChapterIdentifier('Pasal 12')).toBeNull();
  });

  it('computes dynamic max tokens safely within slotCtxLimit', () => {
    const orig = getProfileStrategy('original').budget;
    const lite = getProfileStrategy('lite').budget;

    expect(
      computeDynamicMaxTokens({
        slotCtxLimit: orig.slotCtxLimit,
        estimatedInputChars: 12_000,
        profileCap: orig.deepDiveMaxTokens,
      }),
    ).toBe(4400);

    const tight = computeDynamicMaxTokens({
      slotCtxLimit: lite.slotCtxLimit,
      estimatedInputChars: 19_600,
      profileCap: lite.deepDiveMaxTokens,
    });
    expect(tight).toBeLessThan(1400);
    expect(tight).toBeGreaterThanOrEqual(256);
  });

  it('supports cumulative citation numbers beyond [99]', () => {
    const hits = [makeSearchHit(0, 10), makeSearchHit(1, 11), makeSearchHit(2, 12)];
    const { answer, references } = remapSequentialCitations(
      'Ketentuan Pasal 10 berlaku [1]. Lalu Pasal 11 [2] dan Pasal 12 [3].',
      hits,
      99,
    );
    expect(answer).toContain('[99]');
    expect(answer).toContain('[100]');
    expect(answer).toContain('[101]');
    expect(references.map((r) => r.number)).toEqual([99, 100, 101]);
  });
});
