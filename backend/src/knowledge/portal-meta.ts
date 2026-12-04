export interface EvidenceRef {
  document_id: string;
  sha256: string;
  page: number;
  start: number;
  end: number;
  source_url?: string;
  pdf_url?: string;
}

export interface LegalPathNode {
  type?: string;
  label?: string;
}

export interface ReferenceSourceMeta {
  sourceUrl: string | null;
  pdfUrl: string | null;
  portalLabel: string | null;
  pdfMode: 'preview' | 'download' | null;
  legalPath: string | null;
}

export function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

export function portalMeta(
  url: string | null,
): { label: string | null; mode: 'preview' | 'download' | null } {
  if (!url) return { label: null, mode: null };
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.endsWith('jdih.jakarta.go.id')) {
      return { label: 'JDIH DKI', mode: 'preview' };
    }
    if (host.endsWith('jdih.kemenkeu.go.id')) {
      return { label: 'JDIH Kemenkeu', mode: 'preview' };
    }
    if (host.endsWith('bapenda.jakarta.go.id')) {
      return { label: 'Bapenda DKI', mode: 'download' };
    }
    if (host.endsWith('peraturan.go.id')) {
      return { label: 'Ditjen PP', mode: 'preview' };
    }
    return { label: host || null, mode: 'preview' };
  } catch {
    return { label: null, mode: null };
  }
}

export function formatLegalPath(kmPath: unknown): string | null {
  if (!Array.isArray(kmPath) || kmPath.length === 0) return null;
  const nodes = kmPath.filter(
    (x): x is LegalPathNode => typeof x === 'object' && x !== null,
  );
  const article =
    nodes.find((x) => x.type === 'article' && x.label)?.label?.trim() || '';
  const paragraph =
    nodes.find((x) => x.type === 'paragraph' && x.label)?.label?.trim() || '';

  if (article) {
    if (paragraph) {
      const parClean = paragraph.toLowerCase().startsWith('ayat')
        ? paragraph
        : `ayat ${paragraph}`;
      return `${article} ${parClean}`;
    }
    return article;
  }

  for (const fallbackType of ['appendix', 'explanation', 'chapter', 'section']) {
    const label =
      nodes.find((x) => x.type === fallbackType && x.label)?.label?.trim() || '';
    if (label) return label;
  }
  return null;
}

export function extractReferenceSourceMeta(
  refs: EvidenceRef[] | undefined,
  fallbackUrls: string[] | undefined,
  kmLegalPath: unknown,
): ReferenceSourceMeta {
  let sourceUrl: string | null = null;
  let pdfUrl: string | null = null;

  if (Array.isArray(refs)) {
    for (const ref of refs) {
      if (!sourceUrl) sourceUrl = safeHttpUrl(ref.source_url);
      if (!pdfUrl) pdfUrl = safeHttpUrl(ref.pdf_url);
      if (sourceUrl && pdfUrl) break;
    }
  }

  if (Array.isArray(fallbackUrls)) {
    for (const raw of fallbackUrls) {
      const u = safeHttpUrl(raw);
      if (!u) continue;
      const pathname = new URL(u).pathname.toLowerCase();
      const isPdf =
        pathname.endsWith('.pdf') ||
        pathname.includes('/download/') ||
        pathname.includes('/unduh/');
      if (isPdf && !pdfUrl) {
        pdfUrl = u;
      } else if (!isPdf && !sourceUrl) {
        sourceUrl = u;
      }
    }
    if (!pdfUrl) {
      for (const raw of fallbackUrls) {
        const u = safeHttpUrl(raw);
        if (u && u !== sourceUrl) {
          pdfUrl = u;
          break;
        }
      }
    }
  }

  const basePortal = portalMeta(sourceUrl || pdfUrl);
  let pdfMode: 'preview' | 'download' | null = basePortal.mode;
  if (pdfUrl) {
    const pdfPortal = portalMeta(pdfUrl);
    if (new URL(pdfUrl).pathname.toLowerCase().includes('/unduh/')) {
      pdfMode = 'download';
    } else if (pdfPortal.mode) {
      pdfMode = pdfPortal.mode;
    }
  } else {
    pdfMode = null;
  }

  return {
    sourceUrl,
    pdfUrl,
    portalLabel: basePortal.label,
    pdfMode,
    legalPath: formatLegalPath(kmLegalPath),
  };
}
