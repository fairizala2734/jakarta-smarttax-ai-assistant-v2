import {
  BadRequestException,
  Injectable,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as yauzl from 'yauzl';
import { loadAppConfig } from '../config/env';

const MAX_EXPANDED = 256 * 1024 * 1024;
const MAX_MEMBERS = 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;

export class InvalidPackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPackageError';
  }
}

function requireValid(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new InvalidPackageError(message);
  }
}

export interface ManifestFileItem {
  path: string;
  size_bytes: number;
  sha256: string;
}

export interface ManifestDocumentItem {
  document_id: string;
  files: {
    md: ManifestFileItem;
    json: ManifestFileItem;
  };
}

export interface KmManifest {
  schema_version: string;
  status: string;
  batch_id: string;
  files: ManifestFileItem[];
  knowledge_payloads: string[];
  documents: ManifestDocumentItem[];
}

export interface InspectedPackageSummary {
  batch_id: string;
  documents: number;
  selected_records: number;
}

export interface StagedPackageResult extends InspectedPackageSummary {
  fingerprint: string;
  status: 'staged_draft';
  duplicate: boolean;
  stagedPath: string;
}

function openZip(filePath: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      filePath,
      {
        lazyEntries: true,
        decodeStrings: true,
        validateEntrySizes: true,
        autoClose: false,
      },
      (err, zipFile) => {
        if (err || !zipFile) return reject(err || new Error('Failed to open ZIP'));
        resolve(zipFile);
      },
    );
  });
}

function readAllEntries(zipFile: yauzl.ZipFile): Promise<yauzl.Entry[]> {
  return new Promise((resolve, reject) => {
    const entries: yauzl.Entry[] = [];
    zipFile.on('entry', (entry: yauzl.Entry) => {
      entries.push(entry);
      if (entries.length > MAX_MEMBERS) {
        zipFile.close();
        reject(new InvalidPackageError('ZIP memiliki terlalu banyak file.'));
        return;
      }
      zipFile.readEntry();
    });
    zipFile.on('end', () => resolve(entries));
    zipFile.on('error', (err) => reject(err));
    zipFile.readEntry();
  });
}

function readEntryBuffer(
  zipFile: yauzl.ZipFile,
  entry: yauzl.Entry,
  maxBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (err, stream) => {
      if (err || !stream) return reject(err || new Error('Failed to read ZIP entry'));
      const chunks: Buffer[] = [];
      let total = 0;
      stream.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          stream.destroy();
          reject(new InvalidPackageError('Ukuran entri ZIP melebihi batas.'));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', (streamErr) => reject(streamErr));
    });
  });
}

function hashAndCountEntry(
  zipFile: yauzl.ZipFile,
  entry: yauzl.Entry,
  remainingExpandedBudget: number,
): Promise<{ size: number; sha256: string }> {
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (err, stream) => {
      if (err || !stream) return reject(err || new Error('Failed to stream ZIP entry'));
      const hash = crypto.createHash('sha256');
      let size = 0;
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > remainingExpandedBudget) {
          stream.destroy();
          reject(new InvalidPackageError('Isi ZIP terlalu besar.'));
          return;
        }
        hash.update(chunk);
      });
      stream.on('end', () => resolve({ size, sha256: hash.digest('hex') }));
      stream.on('error', (streamErr) => reject(streamErr));
    });
  });
}

function unicodeCodePointLength(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      }
    }
    count++;
  }
  return count;
}

@Injectable()
export class KmUploadService {
  async inspectPackageFile(filePath: string): Promise<InspectedPackageSummary> {
    const zipFile = await openZip(filePath);
    try {
      const entries = await readAllEntries(zipFile);
      requireValid(entries.length <= MAX_MEMBERS, 'ZIP memiliki terlalu banyak file.');
      const declaredTotal = entries.reduce((acc, e) => acc + e.uncompressedSize, 0);
      requireValid(declaredTotal <= MAX_EXPANDED, 'Isi ZIP terlalu besar.');

      const entryMap = new Map<string, yauzl.Entry>();
      for (const entry of entries) {
        const name = entry.fileName;
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
        const parts = name.split('/');
        const safePath =
          parts.every((p) => p !== '' && p !== '.' && p !== '..') &&
          !name.includes('\\') &&
          !name.includes(':') &&
          !name.includes('\0') &&
          (entry.generalPurposeBitFlag & 1) === 0 &&
          (mode === 0 || mode === 0o100000);
        requireValid(safePath, 'ZIP berisi entri yang tidak diizinkan.');
        requireValid(!entryMap.has(name), 'ZIP berisi nama file duplikat.');
        entryMap.set(name, entry);
      }

      const manifestEntry = entryMap.get('manifest.json');
      requireValid(manifestEntry, 'manifest.json tidak ditemukan.');
      requireValid(
        manifestEntry.uncompressedSize <= MAX_MANIFEST_BYTES,
        'Manifest terlalu besar.',
      );

      const manifestRaw = await readEntryBuffer(
        zipFile,
        manifestEntry,
        MAX_MANIFEST_BYTES,
      );
      requireValid(
        manifestRaw.length <= MAX_MANIFEST_BYTES,
        'Manifest terlalu besar.',
      );

      const manifest = JSON.parse(manifestRaw.toString('utf-8')) as KmManifest;
      requireValid(
        manifest.schema_version === 'km-draft-package-1.0',
        'UNSUPPORTED_SCHEMA',
      );
      requireValid(
        manifest.status === 'Unverified Draft',
        'Status paket harus Unverified Draft.',
      );
      requireValid(
        typeof manifest.batch_id === 'string' && manifest.batch_id.trim().length > 0,
        'Batch ID tidak valid.',
      );
      requireValid(Array.isArray(manifest.files), 'Inventaris manifest tidak valid.');

      const inventory = new Map<string, ManifestFileItem>();
      for (const item of manifest.files) {
        inventory.set(item.path, item);
      }

      requireValid(
        inventory.size === manifest.files.length &&
          inventory.size === entryMap.size - 1,
        'Inventaris ZIP tidak sesuai manifest.',
      );
      for (const name of entryMap.keys()) {
        if (name !== 'manifest.json') {
          requireValid(inventory.has(name), 'Inventaris ZIP tidak sesuai manifest.');
        }
      }

      let expanded = 0;
      for (const [name, item] of inventory.entries()) {
        const entry = entryMap.get(name)!;
        const { size, sha256 } = await hashAndCountEntry(
          zipFile,
          entry,
          MAX_EXPANDED - expanded,
        );
        expanded += size;
        requireValid(
          Number.isInteger(item.size_bytes) &&
            size === item.size_bytes &&
            sha256 === item.sha256,
          `CHECKSUM_OR_SIZE_MISMATCH: ${name}`,
        );
      }

      requireValid(
        Array.isArray(manifest.knowledge_payloads) &&
          manifest.knowledge_payloads.length === 1 &&
          manifest.knowledge_payloads[0] === 'knowledge_records.jsonl' &&
          inventory.has('knowledge_records.jsonl'),
        'Payload knowledge terkurasi tidak didukung.',
      );

      const documents = new Map<
        string,
        { pages: Map<number, number>; units: Set<string> }
      >();

      for (const item of manifest.documents) {
        const documentId = item.document_id;
        requireValid(
          /^[0-9a-f]{64}$/.test(documentId) && !documents.has(documentId),
          'ID dokumen tidak valid atau duplikat.',
        );
        for (const kind of ['md', 'json'] as const) {
          const pointer = item.files[kind];
          const p = pointer.path;
          const invItem = inventory.get(p);
          requireValid(
            p.startsWith('documents/') &&
              p.endsWith('.' + kind) &&
              invItem &&
              pointer.size_bytes === invItem.size_bytes &&
              pointer.sha256 === invItem.sha256,
            'Pointer dokumen tidak sesuai inventaris.',
          );
        }

        const docJsonEntry = entryMap.get(item.files.json.path)!;
        const docRaw = await readEntryBuffer(zipFile, docJsonEntry, MAX_EXPANDED);
        const doc = JSON.parse(docRaw.toString('utf-8')) as {
          provenance: { sha256: string };
          extraction: { pages: Array<{ number: number; raw_text: string }> };
          knowledge: { units: Array<{ unit_id: string; document_id: string }> };
        };
        requireValid(
          doc.provenance?.sha256 === documentId,
          'Provenance dokumen tidak sesuai ID.',
        );

        const pages = new Map<number, number>();
        for (const page of doc.extraction.pages) {
          pages.set(page.number, unicodeCodePointLength(page.raw_text));
        }
        const units = new Set<string>();
        for (const unit of doc.knowledge.units) {
          if (unit.document_id === documentId) {
            units.add(unit.unit_id);
          }
        }
        documents.set(documentId, { pages, units });
      }

      requireValid(documents.size > 0, 'Paket tidak memiliki dokumen.');

      const recordsEntry = entryMap.get('knowledge_records.jsonl')!;
      const recordsBuf = await readEntryBuffer(zipFile, recordsEntry, MAX_EXPANDED);
      const lines = recordsBuf
        .toString('utf-8')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0);

      const seenRecords = new Set<string>();
      for (const line of lines) {
        const record = JSON.parse(line) as {
          document_id: string;
          record_id: string;
          text: string;
          unit_ids: string[];
          evidence_refs: Array<{
            document_id: string;
            sha256: string;
            page: number;
            start: number;
            end: number;
          }>;
        };
        const documentId = record.document_id;
        const key = `${documentId}::${record.record_id}`;
        requireValid(
          documents.has(documentId) &&
            !seenRecords.has(key) &&
            typeof record.record_id === 'string' &&
            record.record_id.length > 0 &&
            typeof record.text === 'string' &&
            record.text.trim().length > 0,
          'Identitas atau teks record tidak valid.',
        );

        const docInfo = documents.get(documentId)!;
        requireValid(
          Array.isArray(record.unit_ids) &&
            record.unit_ids.every((uid) => docInfo.units.has(uid)) &&
            Array.isArray(record.evidence_refs) &&
            record.evidence_refs.length > 0,
          'Referensi unit atau bukti record tidak valid.',
        );

        for (const ref of record.evidence_refs) {
          const pageLen = docInfo.pages.get(ref.page);
          requireValid(
            ref.document_id === documentId &&
              ref.sha256 === documentId &&
              Number.isInteger(ref.page) &&
              Number.isInteger(ref.start) &&
              Number.isInteger(ref.end) &&
              pageLen !== undefined &&
              ref.start >= 0 &&
              ref.start < ref.end &&
              ref.end <= pageLen,
            'Locator bukti record di luar halaman sumber.',
          );
        }
        seenRecords.add(key);
      }

      return {
        batch_id: manifest.batch_id,
        documents: documents.size,
        selected_records: seenRecords.size,
      };
    } finally {
      zipFile.close();
    }
  }

  async receivePackage(
    fileBuffer: Buffer,
    originalName: string,
  ): Promise<StagedPackageResult> {
    const cfg = loadAppConfig();
    const ext = path.extname(originalName || '').toLowerCase();
    if (ext === '.xls') {
      throw new BadRequestException(
        'Format .xls lama tidak didukung. Gunakan format .xlsx atau paket KM .zip.',
      );
    }

    if (fileBuffer.length > cfg.kmMaxUploadBytes) {
      throw new PayloadTooLargeException('Batas upload ZIP adalah 32 MiB.');
    }

    const digest = crypto.createHash('sha256').update(fileBuffer).digest('hex');
    const stagingDir = path.join(cfg.uploadStagingDir, 'km-drafts');
    await fs.promises.mkdir(stagingDir, { recursive: true });

    const tmpPath = path.join(
      stagingDir,
      `${digest}.${process.pid}.${Date.now()}.tmp`,
    );
    const destination = path.join(stagingDir, `${digest}.zip`);

    await fs.promises.writeFile(tmpPath, fileBuffer);
    try {
      let summary: InspectedPackageSummary;
      try {
        summary = await this.inspectPackageFile(tmpPath);
      } catch (err) {
        if (err instanceof InvalidPackageError) {
          throw new UnprocessableEntityException(err.message);
        }
        throw new UnprocessableEntityException(
          'Struktur ZIP atau data Knowledge Management tidak valid.',
        );
      }

      let duplicate = false;
      if (fs.existsSync(destination)) {
        duplicate = true;
        await fs.promises.unlink(tmpPath).catch(() => undefined);
      } else {
        try {
          await fs.promises.rename(tmpPath, destination);
        } catch (renameErr: unknown) {
          const code = (renameErr as NodeJS.ErrnoException)?.code;
          if (code === 'EEXIST') {
            duplicate = true;
            await fs.promises.unlink(tmpPath).catch(() => undefined);
          } else {
            throw renameErr;
          }
        }
      }

      return {
        ...summary,
        fingerprint: digest,
        status: 'staged_draft',
        duplicate,
        stagedPath: destination,
      };
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }
}
