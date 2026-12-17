import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yauzl from 'yauzl';
import { Pool } from 'pg';
import { PG_POOL } from '../db/database.module';
import { HybridSearchService } from '../retrieval/hybrid-search.service';
import { parseCsvToObjects } from './km-ingestion.service';

// pdf-parse v1.1.1 ships CommonJS export
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfParse = require('pdf-parse') as (
  dataBuffer: Buffer,
  options?: { pagerender?: (pageData: { getTextContent: () => Promise<{ items: Array<{ str?: string; transform?: number[] }> }> }) => Promise<string> },
) => Promise<{ numpages: number; text: string; info?: Record<string, unknown> }>;

export interface ExtractedPdfPage {
  pageNumber: number;
  text: string;
}

export interface KmParityChunk {
  chunkIndex: number;
  pageNumber: number | null;
  legalPath: string | null;
  kmLegalPath: Array<{ type: string; label: string }>;
  scopeContext: string;
  content: string;
  topicTags: string[];
  isPrimaryDomain: boolean;
}

export interface DirectPdfIngestionResult {
  document_id: string;
  doc_name: string;
  domain: string;
  contributor: string;
  sha256: string;
  page_count: number;
  chunks_ingested: number;
  duplicate: boolean;
  topic_tags: string[];
}

export interface DirectExcelIngestionResult {
  document_id: string;
  doc_name: string;
  domain: string;
  contributor: string;
  sha256: string;
  sheets: string[];
  rows_ingested: number;
  chunks_ingested: number;
  duplicate: boolean;
  topic_tags: string[];
}

const DOMAIN_TO_PRIMARY_TAG: Record<string, string> = {
  'PBB-P2': 'pbb_p2',
  JPB: 'pbb_p2',
  BPHTB: 'bphtb',
  REKLAME: 'reklame',
  PBJT: 'pbjt',
  PAT: 'pat',
};

const TOPIC_TAG_RULES: Array<{ tag: string; pattern: RegExp }> = [
  {
    tag: 'pbb_p2',
    pattern:
      /\b(?:pbb\s*[-–]?\s*p2|pajak\s+bumi\s+dan\s+bangunan|\bnjop\b|\bnjoptkp\b|\bnjkp\b|\bsppt\b|\bspop\b|\blspop\b|\bnop\b|\bznt\b|\bnir\b|sim-?pbb|geospasial\s+pajak|jakarta\s+smarttax)\b/i,
  },
  { tag: 'bphtb', pattern: /\b(?:bphtb|bea\s+perolehan\s+hak\s+atas\s+tanah)\b/i },
  { tag: 'reklame', pattern: /\b(?:pajak\s+reklame|\breklame\b)\b/i },
  {
    tag: 'pbjt',
    pattern: /\b(?:pbjt|pajak\s+barang\s+dan\s+jasa\s+tertentu|jasa\s+perhotelan|makanan\s+dan\/atau\s+minuman|kesenian\s+dan\s+hiburan|jasa\s+parkir)\b/i,
  },
  { tag: 'pat', pattern: /\b(?:pajak\s+air\s+tanah|\bpat\b)\b/i },
  {
    tag: 'general_tax',
    pattern:
      /\b(?:pajak\s+daerah|perpajakan\s+daerah|wajib\s+pajak|basis\s+data\s+pajak|sistem\s+informasi\s+geospasial|bapenda|ketentuan\s+umum|monitoring\s+dan\s+evaluasi|pendahuluan|penutup)\b/i,
  },
  {
    tag: 'other_tax_retribusi',
    pattern: /\b(?:retribusi\s+daerah|pajak\s+kendaraan\s+bermotor|\bpkb\b|\bbbnkb\b|pbb-?kb|pajak\s+rokok)\b/i,
  },
];

export function classifyChunkTopicTags(text: string, domain: string): {
  topicTags: string[];
  isPrimaryDomain: boolean;
} {
  const tags = new Set<string>();
  for (const rule of TOPIC_TAG_RULES) {
    if (rule.pattern.test(text)) {
      tags.add(rule.tag);
    }
  }
  const primaryTag = DOMAIN_TO_PRIMARY_TAG[domain] || 'pbb_p2';
  // Ensure every chunk in an explicitly uploaded domain document remains discoverable
  // under its target domain while still carrying accurate cross-topic labels.
  if (tags.size === 0) {
    tags.add('general_tax');
  }
  const isPrimaryDomain = tags.has(primaryTag) || tags.has('general_tax');
  if (!tags.has(primaryTag) && !tags.has('general_tax')) {
    tags.add('general_tax');
  }
  return {
    topicTags: Array.from(tags),
    isPrimaryDomain,
  };
}

export function inferDocumentTitle(filename: string, firstPageText?: string): string {
  const cleanName = path
    .basename(filename, path.extname(filename))
    .replace(/[_]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (firstPageText) {
    const compact = firstPageText.replace(/\r/g, '').replace(/[ \t]+/g, ' ');
    const kindMatch = compact.match(
      /\b(KEPUTUSAN\s+KEPALA\s+BADAN\s+PENDAPATAN\s+DAERAH|KEPUTUSAN\s+GUBERNUR|PERATURAN\s+GUBERNUR|PERATURAN\s+DAERAH|PERATURAN\s+PEMERINTAH|UNDANG[- ]UNDANG|SURAT\s+EDARAN|INSTRUKSI\s+GUBERNUR)[\s\S]{0,160}?NOMOR\s+([A-Z0-9./-]+)\s+TAHUN\s+(\d{4})[\s\S]{0,80}?TENTANG\s+([^\n]+(?:\n[^\n]+){0,2})/i,
    );
    if (kindMatch) {
      const kind = kindMatch[1].replace(/\s+/g, ' ').trim().toUpperCase();
      const num = kindMatch[2].trim();
      const year = kindMatch[3].trim();
      const about = kindMatch[4]
        .replace(/\bDENGAN\s+RAHMAT\s+TUHAN[\s\S]*/i, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180)
        .toUpperCase();
      if (about.length >= 6) {
        return `${kind} Nomor ${num} Tahun ${year} - ${about}`;
      }
      return `${kind} Nomor ${num} Tahun ${year}`;
    }
  }
  return cleanName || 'Dokumen Internal Bapenda';
}

const CHAPTER_HEADING_RE = /^\s*(BAB\s+[IVXLCDM]+)(?:\s+(.+))?$/i;
const PASAL_HEADING_RE = /^\s*(Pasal\s+\d+[A-Z]?)\b/i;
const DIKTUM_HEADING_RE =
  /^\s*(KESATU|KEDUA|KETIGA|KEEMPAT|KELIMA|KEENAM|KETUJUH|KEDELAPAN|KESEMBILAN|KESEPULUH)\s*(?::|$)/i;
const SUBCHAPTER_HEADING_RE = /^\s*(\d{1,2})\.(\d{1,2})(?:\.(\d{1,2}))?\.?\s+([A-Za-z][^\n]{3,90})$/;
const LAMPIRAN_HEADING_RE = /^\s*(Lampiran(?:\s+[IVXLCDM\d]+)?(?:\s+[^\n]{3,120})?)$/i;
const TOC_PAGE_HEADER_RE = /^\s*DAFTAR\s+(?:ISI|TABEL|GAMBAR|LAMPIRAN)\b/i;
const TABLE_HEADER_RE =
  /(?:\b(?:Indikator\s+Kinerja|Penanggung\s+Jawab|Target\s+20\d{2}|2025\s+2026\s+2027|Dimensi\s+Tema\s+Permasalahan)\b)/i;

function truncateAtWordBoundary(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace >= Math.floor(maxLen * 0.5) ? cut.slice(0, lastSpace) : cut).trim();
}

function isTocPage(rawLines: string[]): boolean {
  const nonEmpty = rawLines.filter((l) => l.length > 0);
  if (nonEmpty.length === 0) return false;
  if (nonEmpty.slice(0, 12).some((l) => TOC_PAGE_HEADER_RE.test(l))) {
    return true;
  }
  // An outline / Sistematika page listing 3+ distinct BAB headings on a single page has no chapter prose
  const distinctBabs = new Set<string>();
  for (const l of nonEmpty) {
    const m = l.match(/^\s*(BAB\s+[IVXLCDM]+)\b/i);
    if (m) distinctBabs.add(m[1].replace(/\s+/g, ' ').toUpperCase());
  }
  if (distinctBabs.size >= 3) {
    return true;
  }
  const tocLikeCount = nonEmpty.filter(
    (l) => l.length < 120 && !/^\s*Pasal\s+\d+/i.test(l) && /\s+(?:\d{1,3}|[ivxlcdm]{1,5})$/i.test(l),
  ).length;
  return tocLikeCount >= 6 && tocLikeCount / nonEmpty.length >= 0.35;
}

/**
 * Splits extracted PDF pages into KM-parity structure-aware chunks preserving:
 * - BAB chapters (`km_legal_path: [{ type: 'chapter', label: 'BAB III' }, ...]`)
 * - Pasal / Diktum / numbered sub-chapters (1.1, 3.3, 3.4) / Lampiran
 * - Exact per-line page numbers (every split chunk carries the exact PDF page of its own text)
 * - Isolated TOC / Daftar Isi pages so they never forge BAB headings or contaminate body chunks
 * - Table header preservation across multi-page agenda/target tables
 */
export function chunkDocumentPagesWithKmParity(
  pages: ExtractedPdfPage[],
  docTitle: string,
  domain: string,
  maxChunkChars = 1800,
): KmParityChunk[] {
  interface PageLine {
    pageNumber: number;
    text: string;
  }
  interface RawSection {
    chapter: string | null;
    unitLabel: string | null;
    pageNumber: number;
    isToc?: boolean;
    lines: PageLine[];
  }

  const sections: RawSection[] = [];
  let currentChapter: string | null = null;
  let currentUnit: string | null = null;
  let inLampiran = false;
  let active: RawSection | null = null;

  const flushActive = () => {
    if (!active) return;
    const joined = active.lines
      .map((l) => l.text)
      .join('\n')
      .trim();
    if (joined.length >= 20) {
      sections.push(active);
    }
    active = null;
  };

  for (const page of pages) {
    let chaptersOpenedOnPage = 0;
    const rawLines = (page.text || '')
      .replace(/\r/g, '')
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim());

    // Isolate TOC / Daftar Isi / Daftar Tabel pages completely so they never create fake BAB/Pasal sections
    if (isTocPage(rawLines)) {
      flushActive();
      const tocLines: PageLine[] = rawLines
        .filter((l) => l.length > 0 && !/^(?:\d{1,3}|[ivxlcdm]{1,5})$/i.test(l))
        .map((text) => ({ pageNumber: page.pageNumber, text }));
      if (tocLines.length > 0) {
        sections.push({
          chapter: null,
          unitLabel: 'Daftar Isi',
          pageNumber: page.pageNumber,
          isToc: true,
          lines: tocLines,
        });
      }
      continue;
    }

    for (const line of rawLines) {
      if (!line) {
        if (active && active.lines.length > 0 && active.lines[active.lines.length - 1].text !== '') {
          active.lines.push({ pageNumber: page.pageNumber, text: '' });
        }
        continue;
      }

      // Skip bare page numbers (e.g. "24", "ii", "iv")
      if (/^(?:\d{1,3}|[ivxlcdm]{1,5})$/i.test(line)) continue;

      const chapMatch = line.match(CHAPTER_HEADING_RE);
      const pasalMatch = line.match(PASAL_HEADING_RE);
      const diktumMatch = line.match(DIKTUM_HEADING_RE);
      const subMatch = line.match(SUBCHAPTER_HEADING_RE);
      const lampMatch = line.match(LAMPIRAN_HEADING_RE);

      // Ignore TOC lines that end with a trailing page number (e.g. "BAB I PENDAHULUAN 1" or "1.1 Latar Belakang ... 5"),
      // but never treat a standalone "Pasal 12" heading as a TOC line.
      const isBarePasalHeading = /^\s*Pasal\s+\d+[A-Z]?\s*$/i.test(line);
      const looksLikeTocLine =
        !isBarePasalHeading && /\s+\d{1,3}$/.test(line) && line.length < 110;

      // Ignore Sistematika Penulisan bullets (multiple BAB headings listed on the same page
      // or lines like "BAB II : Menguraikan...")
      const chapRest = chapMatch?.[2]?.trim() || '';
      const isSistematikaBullet =
        chaptersOpenedOnPage >= 1 ||
        Boolean(
          currentUnit &&
            /sistematika\s+penulisan/i.test(currentUnit) &&
            chapMatch &&
            !/^BAB\s+II\b/i.test(chapMatch[1]),
        ) ||
        /^[:;\-–—]/.test(chapRest) ||
        /^(?:berisi|menguraikan|menjelaskan|membahas|memuat|merupakan)\b/i.test(chapRest);

      if (chapMatch && !looksLikeTocLine && !isSistematikaBullet) {
        chaptersOpenedOnPage += 1;
        flushActive();
        inLampiran = false;
        currentChapter = chapMatch[1].replace(/\s+/g, ' ').toUpperCase();
        currentUnit = chapMatch[2] ? truncateAtWordBoundary(chapMatch[2], 80) : null;
        active = {
          chapter: currentChapter,
          unitLabel: currentUnit,
          pageNumber: page.pageNumber,
          lines: [{ pageNumber: page.pageNumber, text: line }],
        };
        continue;
      }

      if (pasalMatch && !looksLikeTocLine) {
        flushActive();
        currentUnit = pasalMatch[1].replace(/\s{2,}/g, ' ').trim();
        active = {
          chapter: currentChapter,
          unitLabel: currentUnit,
          pageNumber: page.pageNumber,
          lines: [{ pageNumber: page.pageNumber, text: line }],
        };
        continue;
      }

      if (diktumMatch) {
        flushActive();
        inLampiran = false;
        currentUnit = `Diktum ${diktumMatch[1].toUpperCase()}`;
        active = {
          chapter: currentChapter,
          unitLabel: currentUnit,
          pageNumber: page.pageNumber,
          lines: [{ pageNumber: page.pageNumber, text: line }],
        };
        continue;
      }

      if (lampMatch && !looksLikeTocLine && line.length <= 140) {
        flushActive();
        inLampiran = true;
        currentChapter = null;
        currentUnit = truncateAtWordBoundary(lampMatch[1], 90);
        active = {
          chapter: null,
          unitLabel: currentUnit,
          pageNumber: page.pageNumber,
          lines: [{ pageNumber: page.pageNumber, text: line }],
        };
        continue;
      }

      const validSubChapter =
        subMatch &&
        !inLampiran &&
        !looksLikeTocLine &&
        Number(subMatch[1]) <= 15 &&
        Number(subMatch[2]) <= 15 &&
        !/^(?:Belum|Kurang(?:nya)?|Perlu(?:nya)?|Masih|Tidak|Adanya)\b/i.test(subMatch[4].trim());

      if (validSubChapter) {
        flushActive();
        const subNum = [subMatch[1], subMatch[2], subMatch[3]].filter(Boolean).join('.');
        currentUnit = truncateAtWordBoundary(`${subNum} ${subMatch[4].trim()}`, 90);
        active = {
          chapter: currentChapter,
          unitLabel: currentUnit,
          pageNumber: page.pageNumber,
          lines: [{ pageNumber: page.pageNumber, text: line }],
        };
        continue;
      }

      if (!active) {
        active = {
          chapter: currentChapter,
          unitLabel: currentUnit || `Halaman ${page.pageNumber}`,
          pageNumber: page.pageNumber,
          lines: [],
        };
      }
      active.lines.push({ pageNumber: page.pageNumber, text: line });
    }
  }
  flushActive();

  // Split oversized sections cleanly at page/line boundaries while preserving exact page numbers & table headers
  const chunks: KmParityChunk[] = [];
  for (const sec of sections) {
    const kmLegalPath: Array<{ type: string; label: string }> = [];
    if (sec.chapter) kmLegalPath.push({ type: 'chapter', label: sec.chapter });
    if (sec.unitLabel) {
      const unitType = /^Pasal\b/i.test(sec.unitLabel)
        ? 'article'
        : /^Diktum\b/i.test(sec.unitLabel)
          ? 'diktum'
          : sec.isToc
            ? 'toc'
            : 'section';
      kmLegalPath.push({ type: unitType, label: sec.unitLabel });
    }
    const legalPath =
      [sec.chapter, sec.unitLabel].filter(Boolean).join(' > ').replace(/\s{2,}/g, ' ').trim() ||
      `Halaman ${sec.pageNumber}`;

    const headerLine = sec.lines.find((l) => l.text.trim().length > 0)?.text || '';
    let activeTableHeader = '';
    const parts: Array<{ pageNumber: number; text: string }> = [];

    let bufLines: string[] = [];
    let bufLen = 0;
    let partPage: number | null = null;
    let lastLinePage: number | null = null;

    const pushCurrentBuf = () => {
      const text = bufLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
      if (text.length >= 20) {
        parts.push({ pageNumber: partPage ?? sec.pageNumber, text });
      }
      bufLines = [];
      bufLen = 0;
      partPage = null;
    };

    for (let i = 0; i < sec.lines.length; i++) {
      const ln = sec.lines[i];
      const text = ln.text;

      if (TABLE_HEADER_RE.test(text)) {
        const nextLine = sec.lines[i + 1]?.text || '';
        activeTableHeader =
          nextLine && /(?:Awal\s+Akhir|2025\s+2026|Target|Penanggung)/i.test(nextLine)
            ? `${text}\n${nextLine}`
            : text;
      }

      const crossedPage =
        lastLinePage !== null && ln.pageNumber !== lastLinePage && bufLen >= 350;
      const exceedsBudget = bufLen + text.length + 1 > maxChunkChars && bufLen >= 200;

      if (crossedPage || exceedsBudget) {
        pushCurrentBuf();
        const prefix =
          activeTableHeader && !text.startsWith(activeTableHeader.split('\n')[0])
            ? activeTableHeader
            : headerLine && !text.startsWith(headerLine)
              ? headerLine
              : '';
        if (prefix) {
          bufLines.push(prefix);
          bufLen += prefix.length + 1;
        }
      }

      if (partPage === null && text.trim().length > 0) {
        partPage = ln.pageNumber;
      }
      bufLines.push(text);
      bufLen += text.length + 1;
      if (text.trim().length > 0) {
        lastLinePage = ln.pageNumber;
      }
    }
    pushCurrentBuf();

    for (const part of parts) {
      const { topicTags, isPrimaryDomain } = classifyChunkTopicTags(
        `${docTitle}\n${legalPath}\n${part.text}`,
        domain,
      );
      chunks.push({
        chunkIndex: chunks.length,
        pageNumber: part.pageNumber,
        legalPath,
        kmLegalPath,
        scopeContext: `${docTitle} | ${legalPath}`,
        content: part.text,
        topicTags,
        isPrimaryDomain,
      });
    }
  }

  return chunks;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCharCode(Number(d)));
}

function colRefToIndex(ref: string): number {
  const letters = (ref.match(/^[A-Z]+/i)?.[0] || 'A').toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

/**
 * Zero-dependency .xlsx reader powered by existing `yauzl` package.
 * Extracts all worksheets with sheet names and structured row arrays.
 */
export async function parseXlsxSheets(
  buffer: Buffer,
): Promise<Array<{ name: string; rows: string[][] }>> {
  const entries = new Map<string, Buffer>();
  await new Promise<void>((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) return reject(err || new Error('Invalid XLSX archive'));
      zipfile.readEntry();
      zipfile.on('entry', (entry) => {
        if (/\/$/.test(entry.fileName)) {
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (streamErr, stream) => {
          if (streamErr || !stream) return reject(streamErr || new Error('Failed reading XLSX entry'));
          const bufs: Buffer[] = [];
          stream.on('data', (d: Buffer) => bufs.push(d));
          stream.on('end', () => {
            entries.set(entry.fileName, Buffer.concat(bufs));
            zipfile.readEntry();
          });
          stream.on('error', reject);
        });
      });
      zipfile.on('end', () => resolve());
      zipfile.on('error', reject);
    });
  });

  // 1. Parse sharedStrings.xml
  const sharedStrings: string[] = [];
  const ssBuf = entries.get('xl/sharedStrings.xml');
  if (ssBuf) {
    const ssXml = ssBuf.toString('utf-8');
    for (const siMatch of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const parts = Array.from(siMatch[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)).map((m) =>
        decodeXmlEntities(m[1]),
      );
      sharedStrings.push(parts.join(''));
    }
  }

  // 2. Map sheet names from workbook.xml + workbook.xml.rels
  const relMap = new Map<string, string>();
  const relsBuf = entries.get('xl/_rels/workbook.xml.rels');
  if (relsBuf) {
    const relsXml = relsBuf.toString('utf-8');
    for (const m of relsXml.matchAll(/Id="([^"]+)"[^>]*Target="([^"]+)"/g)) {
      relMap.set(m[1], m[2].replace(/^\/?/, ''));
    }
  }

  const sheetSpecs: Array<{ name: string; target: string }> = [];
  const wbBuf = entries.get('xl/workbook.xml');
  if (wbBuf) {
    const wbXml = wbBuf.toString('utf-8');
    for (const m of wbXml.matchAll(/<sheet\b[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"/g)) {
      const target = relMap.get(m[2]);
      if (target) {
        const fullTarget = target.startsWith('xl/') ? target : `xl/${target}`;
        sheetSpecs.push({ name: decodeXmlEntities(m[1]), target: fullTarget });
      }
    }
  }
  if (sheetSpecs.length === 0) {
    for (const k of Array.from(entries.keys()).sort()) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(k)) {
        sheetSpecs.push({ name: path.basename(k, '.xml'), target: k });
      }
    }
  }

  const sheets: Array<{ name: string; rows: string[][] }> = [];
  for (const spec of sheetSpecs) {
    const sheetBuf = entries.get(spec.target);
    if (!sheetBuf) continue;
    const xml = sheetBuf.toString('utf-8');
    const rows: string[][] = [];
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const rowCells: string[] = [];
      for (const cMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cMatch[1];
        const inner = cMatch[2];
        const refMatch = attrs.match(/\br="([A-Z]+\d+)"/i);
        const typeMatch = attrs.match(/\bt="([^"]+)"/i);
        const cellType = typeMatch ? typeMatch[1] : '';
        const colIdx = refMatch ? colRefToIndex(refMatch[1]) : rowCells.length;

        let val = '';
        if (cellType === 's') {
          const vMatch = inner.match(/<v>(\d+)<\/v>/);
          if (vMatch) val = sharedStrings[Number(vMatch[1])] ?? '';
        } else if (cellType === 'inlineStr') {
          const tParts = Array.from(inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)).map((m) =>
            decodeXmlEntities(m[1]),
          );
          val = tParts.join('');
        } else {
          const vMatch = inner.match(/<v>([\s\S]*?)<\/v>/);
          if (vMatch) val = decodeXmlEntities(vMatch[1]);
        }
        while (rowCells.length <= colIdx) rowCells.push('');
        rowCells[colIdx] = val.trim();
      }
      if (rowCells.some((c) => c.length > 0)) {
        rows.push(rowCells);
      }
    }
    if (rows.length > 0) {
      sheets.push({ name: spec.name, rows });
    }
  }
  return sheets;
}

@Injectable()
export class DirectSourceIngestionService {
  private readonly logger = new Logger(DirectSourceIngestionService.name);
  private readonly archiveDir = path.resolve(process.cwd(), 'data', 'direct_uploads');

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Optional() private readonly hybridSearchService?: HybridSearchService,
  ) {}

  private archiveOriginalFile(buffer: Buffer, sha256: string, originalFilename: string): string {
    if (!fs.existsSync(this.archiveDir)) {
      fs.mkdirSync(this.archiveDir, { recursive: true });
    }
    const safeBase = path
      .basename(originalFilename)
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .slice(0, 100);
    const outPath = path.join(this.archiveDir, `${sha256.slice(0, 16)}_${safeBase}`);
    if (!fs.existsSync(outPath)) {
      fs.writeFileSync(outPath, buffer);
    }
    return outPath;
  }

  async extractPdfPages(buffer: Buffer): Promise<ExtractedPdfPage[]> {
    const pages: ExtractedPdfPage[] = [];
    let pageCounter = 0;

    await pdfParse(buffer, {
      pagerender: async (pageData) => {
        pageCounter += 1;
        const textContent = await pageData.getTextContent();
        let lastY: number | null = null;
        let lastEndX: number | null = null;
        let pageText = '';
        for (const item of textContent.items) {
          const str = item.str || '';
          const y = Array.isArray(item.transform) ? item.transform[5] : null;
          const x = Array.isArray(item.transform) ? item.transform[4] : null;
          const width = typeof (item as { width?: number }).width === 'number'
            ? (item as { width?: number }).width!
            : 0;
          if (lastY !== null && y !== null && Math.abs(y - lastY) > 4) {
            pageText += '\n' + str;
          } else {
            const gap = lastEndX !== null && x !== null ? x - lastEndX : null;
            const needsSpace =
              pageText.length > 0 &&
              !pageText.endsWith('\n') &&
              !pageText.endsWith(' ') &&
              !str.startsWith(' ') &&
              (gap === null || gap > 1.5);
            pageText += (needsSpace ? ' ' : '') + str;
          }
          if (y !== null) lastY = y;
          if (x !== null) lastEndX = x + width;
        }
        pages.push({ pageNumber: pageCounter, text: pageText.trim() });
        return pageText;
      },
    });

    return pages;
  }

  async ingestPdf(
    buffer: Buffer,
    originalFilename: string,
    domain: string,
    contributor: string,
  ): Promise<DirectPdfIngestionResult> {
    if (!buffer || buffer.length < 5 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new BadRequestException('File bukan PDF yang valid (header %PDF- tidak ditemukan).');
    }

    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const archivePath = this.archiveOriginalFile(buffer, sha256, originalFilename);
    const pages = await this.extractPdfPages(buffer);
    const nonEmptyPages = pages.filter((p) => p.text.trim().length > 0);
    if (nonEmptyPages.length === 0) {
      throw new BadRequestException(
        'PDF tidak memiliki teks yang dapat diekstrak (kemungkinan PDF hasil scan tanpa layer OCR).',
      );
    }

    const docTitle = inferDocumentTitle(originalFilename, nonEmptyPages[0]?.text);
    const chunks = chunkDocumentPagesWithKmParity(nonEmptyPages, docTitle, domain);
    if (chunks.length === 0) {
      throw new BadRequestException('Tidak ada bagian teks substansial yang dapat diindeks dari PDF.');
    }

    const docKey = `direct-pdf:${sha256}`;
    const allTags = Array.from(new Set(chunks.flatMap((c) => c.topicTags)));
    const client = await this.pool.connect();
    let docId = '';
    let duplicate = false;

    try {
      await client.query('BEGIN');
      const existingRes = await client.query<{ id: string }>(
        `SELECT id FROM documents WHERE document_key = $1 LIMIT 1`,
        [docKey],
      );
      if (existingRes.rows[0]) {
        duplicate = true;
        docId = existingRes.rows[0].id;
        await client.query(`DELETE FROM document_chunks WHERE document_id = $1`, [docId]);
        await client.query(
          `UPDATE documents
           SET title = $1, theme_code = $2, contributor = $3, status = 'active',
               metadata_json = $4::jsonb, updated_at = NOW()
           WHERE id = $5`,
          [
            docTitle,
            domain,
            contributor || 'Dokumen Internal',
            JSON.stringify({
              contributor,
              original_filename: originalFilename,
              archive_path: archivePath,
              sha256,
              page_count: pages.length,
              ingested_via: 'direct_pdf',
              topic_tags: allTags,
            }),
            docId,
          ],
        );
      } else {
        const insRes = await client.query<{ id: string }>(
          `INSERT INTO documents (
            document_key, external_doc_id, theme_code, title, source_type, source_format,
            contributor, status, portal_label, pdf_mode, legal_status, metadata_json
          ) VALUES ($1, $2, $3, $4, 'pdf_regulasi', 'direct_pdf', $5, 'active', $5, 'local_internal', 'Internal', $6::jsonb)
          RETURNING id`,
          [
            docKey,
            `internal-pdf-${sha256.slice(0, 12)}`,
            domain,
            docTitle,
            contributor || 'Dokumen Internal',
            JSON.stringify({
              contributor,
              original_filename: originalFilename,
              archive_path: archivePath,
              sha256,
              page_count: pages.length,
              ingested_via: 'direct_pdf',
              topic_tags: allTags,
            }),
          ],
        );
        docId = insRes.rows[0].id;
      }

      for (const ch of chunks) {
        await client.query(
          `INSERT INTO document_chunks (
            document_id, km_record_id, chunk_index, page_number, legal_path,
            scope_context, content, metadata_json
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
          [
            docId,
            `direct-pdf:${sha256.slice(0, 12)}:${ch.chunkIndex}`,
            ch.chunkIndex,
            ch.pageNumber,
            ch.legalPath,
            ch.scopeContext,
            ch.content,
            JSON.stringify({
              doc_name: docTitle,
              domain,
              contributor,
              source_format: 'direct_pdf',
              km_legal_path: ch.kmLegalPath,
              topic_tags: ch.topicTags,
              is_primary_domain: ch.isPrimaryDomain,
              sha256,
            }),
          ],
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (this.hybridSearchService) {
      await this.hybridSearchService.backfillMissingEmbeddings();
    }

    this.logger.log(
      `Direct PDF ingest (${domain}, ${contributor}): "${docTitle}" pages=${pages.length}, chunks=${chunks.length}, dup=${duplicate}`,
    );

    return {
      document_id: docId,
      doc_name: docTitle,
      domain,
      contributor,
      sha256,
      page_count: pages.length,
      chunks_ingested: chunks.length,
      duplicate,
      topic_tags: allTags,
    };
  }

  async ingestExcelOrCsv(
    buffer: Buffer,
    originalFilename: string,
    domain: string,
    contributor: string,
  ): Promise<DirectExcelIngestionResult> {
    const ext = path.extname(originalFilename || '').toLowerCase();
    if (ext === '.xls') {
      throw new BadRequestException(
        'Format .xls lama tidak didukung demi keamanan. Silakan konversi ke .xlsx atau .csv terlebih dahulu.',
      );
    }
    if (ext !== '.xlsx' && ext !== '.csv') {
      throw new BadRequestException('Format file harus .xlsx atau .csv.');
    }

    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const archivePath = this.archiveOriginalFile(buffer, sha256, originalFilename);
    const docTitle = inferDocumentTitle(originalFilename);

    let sheetTables: Array<{ name: string; headers: string[]; dataRows: string[][] }> = [];
    if (ext === '.csv') {
      const objs = parseCsvToObjects(buffer.toString('utf-8'));
      if (objs.length > 0) {
        const headers = Object.keys(objs[0]);
        const dataRows = objs.map((o) => headers.map((h) => String(o[h] ?? '').trim()));
        sheetTables.push({ name: 'CSV', headers, dataRows });
      }
    } else {
      if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
        throw new BadRequestException('File .xlsx tidak valid (signature ZIP tidak ditemukan).');
      }
      const parsedSheets = await parseXlsxSheets(buffer);
      for (const s of parsedSheets) {
        if (s.rows.length < 2) continue;
        const headers = s.rows[0].map((h, i) => h || `Kolom_${i + 1}`);
        const dataRows = s.rows.slice(1);
        sheetTables.push({ name: s.name, headers, dataRows });
      }
    }

    const totalRows = sheetTables.reduce((sum, s) => sum + s.dataRows.length, 0);
    if (totalRows === 0) {
      throw new BadRequestException('File Excel/CSV tidak memiliki baris data yang dapat diindeks.');
    }

    const chunks: KmParityChunk[] = [];
    const rowsPerChunk = 15;
    for (const sheet of sheetTables) {
      const headerLine = `| ${sheet.headers.join(' | ')} |`;
      const sepLine = `| ${sheet.headers.map(() => '---').join(' | ')} |`;
      for (let start = 0; start < sheet.dataRows.length; start += rowsPerChunk) {
        const slice = sheet.dataRows.slice(start, start + rowsPerChunk);
        const end = start + slice.length;
        const rowLines = slice.map((r) => `| ${sheet.headers.map((_, i) => r[i] ?? '').join(' | ')} |`);
        const content = `Tabel: ${docTitle} — Sheet "${sheet.name}" (Baris ${start + 1}–${end})\n${headerLine}\n${sepLine}\n${rowLines.join('\n')}`;
        const legalPath = `Sheet ${sheet.name} > Baris ${start + 1}-${end}`;
        const { topicTags, isPrimaryDomain } = classifyChunkTopicTags(`${docTitle}\n${content}`, domain);
        chunks.push({
          chunkIndex: chunks.length,
          pageNumber: null,
          legalPath,
          kmLegalPath: [
            { type: 'chapter', label: `SHEET ${sheet.name.toUpperCase()}` },
            { type: 'section', label: `Baris ${start + 1}-${end}` },
          ],
          scopeContext: `${docTitle} | ${legalPath}`,
          content,
          topicTags,
          isPrimaryDomain,
        });
      }
    }

    const docKey = `direct-excel:${sha256}`;
    const allTags = Array.from(new Set(chunks.flatMap((c) => c.topicTags)));
    const client = await this.pool.connect();
    let docId = '';
    let duplicate = false;

    try {
      await client.query('BEGIN');
      const existingRes = await client.query<{ id: string }>(
        `SELECT id FROM documents WHERE document_key = $1 LIMIT 1`,
        [docKey],
      );
      if (existingRes.rows[0]) {
        duplicate = true;
        docId = existingRes.rows[0].id;
        await client.query(`DELETE FROM document_chunks WHERE document_id = $1`, [docId]);
        await client.query(
          `UPDATE documents
           SET title = $1, theme_code = $2, contributor = $3, status = 'active',
               metadata_json = $4::jsonb, updated_at = NOW()
           WHERE id = $5`,
          [
            docTitle,
            domain,
            contributor || 'Dokumen Internal',
            JSON.stringify({
              contributor,
              original_filename: originalFilename,
              archive_path: archivePath,
              sha256,
              sheets: sheetTables.map((s) => s.name),
              rows_ingested: totalRows,
              ingested_via: 'direct_excel',
              topic_tags: allTags,
            }),
            docId,
          ],
        );
      } else {
        const insRes = await client.query<{ id: string }>(
          `INSERT INTO documents (
            document_key, external_doc_id, theme_code, title, source_type, source_format,
            contributor, status, portal_label, pdf_mode, legal_status, metadata_json
          ) VALUES ($1, $2, $3, $4, 'excel_data', 'direct_excel', $5, 'active', $5, 'local_internal', 'Internal', $6::jsonb)
          RETURNING id`,
          [
            docKey,
            `internal-excel-${sha256.slice(0, 12)}`,
            domain,
            docTitle,
            contributor || 'Dokumen Internal',
            JSON.stringify({
              contributor,
              original_filename: originalFilename,
              archive_path: archivePath,
              sha256,
              sheets: sheetTables.map((s) => s.name),
              rows_ingested: totalRows,
              ingested_via: 'direct_excel',
              topic_tags: allTags,
            }),
          ],
        );
        docId = insRes.rows[0].id;
      }

      for (const ch of chunks) {
        await client.query(
          `INSERT INTO document_chunks (
            document_id, km_record_id, chunk_index, page_number, legal_path,
            scope_context, content, metadata_json
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
          [
            docId,
            `direct-excel:${sha256.slice(0, 12)}:${ch.chunkIndex}`,
            ch.chunkIndex,
            ch.pageNumber,
            ch.legalPath,
            ch.scopeContext,
            ch.content,
            JSON.stringify({
              doc_name: docTitle,
              domain,
              contributor,
              source_format: 'direct_excel',
              km_legal_path: ch.kmLegalPath,
              topic_tags: ch.topicTags,
              is_primary_domain: ch.isPrimaryDomain,
              sha256,
            }),
          ],
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (this.hybridSearchService) {
      await this.hybridSearchService.backfillMissingEmbeddings();
    }

    this.logger.log(
      `Direct Excel/CSV ingest (${domain}, ${contributor}): "${docTitle}" rows=${totalRows}, chunks=${chunks.length}, dup=${duplicate}`,
    );

    return {
      document_id: docId,
      doc_name: docTitle,
      domain,
      contributor,
      sha256,
      sheets: sheetTables.map((s) => s.name),
      rows_ingested: totalRows,
      chunks_ingested: chunks.length,
      duplicate,
      topic_tags: allTags,
    };
  }
}
