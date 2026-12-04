import { describe, it, expect } from 'vitest';
import {
  extractReferenceSourceMeta,
  formatLegalPath,
  portalMeta,
  safeHttpUrl,
} from '../src/knowledge/portal-meta';

describe('portal-meta', () => {
  it('validates safe http/https urls and rejects credentials or javascript', () => {
    expect(safeHttpUrl('https://jdih.jakarta.go.id/dokumen/1')).toBe(
      'https://jdih.jakarta.go.id/dokumen/1',
    );
    expect(safeHttpUrl('https://user:pass@jdih.jakarta.go.id/a')).toBeNull();
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull();
  });

  it('maps portal labels and pdf modes accurately', () => {
    expect(portalMeta('https://jdih.jakarta.go.id/dok/1')).toEqual({
      label: 'JDIH DKI',
      mode: 'preview',
    });
    expect(portalMeta('https://bapenda.jakarta.go.id/publikasi/a.pdf')).toEqual({
      label: 'Bapenda DKI',
      mode: 'download',
    });
    expect(portalMeta('https://jdih.kemenkeu.go.id/api/download/1')).toEqual({
      label: 'JDIH Kemenkeu',
      mode: 'preview',
    });
  });

  it('formats legal path for article + paragraph', () => {
    expect(
      formatLegalPath([
        { type: 'chapter', label: 'BAB II' },
        { type: 'article', label: 'Pasal 33' },
        { type: 'paragraph', label: '(1)' },
      ]),
    ).toBe('Pasal 33 ayat (1)');
  });

  it('extracts source_url, pdf_url, portal_label, pdf_mode, legal_path', () => {
    const res = extractReferenceSourceMeta(
      [
        {
          document_id: 'a'.repeat(64),
          sha256: 'a'.repeat(64),
          page: 1,
          start: 0,
          end: 10,
          source_url: 'https://jdih.jakarta.go.id/dokumen/detail/123',
          pdf_url: 'https://jdih.jakarta.go.id/uploads/perda-1-2024.pdf',
        },
      ],
      undefined,
      [{ type: 'article', label: 'Pasal 5' }],
    );
    expect(res).toEqual({
      sourceUrl: 'https://jdih.jakarta.go.id/dokumen/detail/123',
      pdfUrl: 'https://jdih.jakarta.go.id/uploads/perda-1-2024.pdf',
      portalLabel: 'JDIH DKI',
      pdfMode: 'preview',
      legalPath: 'Pasal 5',
    });
  });
});
