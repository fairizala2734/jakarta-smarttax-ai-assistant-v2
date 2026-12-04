import { describe, it, expect } from 'vitest';
import {
  BadRequestException,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { KmUploadService } from '../src/knowledge/km-upload.service';
import { parseCsvToObjects } from '../src/knowledge/km-ingestion.service';

describe('KmUploadService', () => {
  const service = new KmUploadService();

  it('rejects legacy .xls files with HTTP 400 BadRequestException', async () => {
    await expect(
      service.receivePackage(Buffer.from('dummy'), 'data_pajak.xls'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects uploads exceeding 32 MiB with HTTP 413 PayloadTooLargeException', async () => {
    const oversized = Buffer.alloc(32 * 1024 * 1024 + 1, 0);
    await expect(
      service.receivePackage(oversized, 'oversized.zip'),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
  });

  it('rejects corrupted non-ZIP files with HTTP 422 UnprocessableEntityException', async () => {
    await expect(
      service.receivePackage(Buffer.from('not a valid zip file'), 'broken.zip'),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });
});

  it('parses KM structured CSV tables with quoted fields accurately', () => {
    const csv = 'tahun,nama_jalan,njop_per_m2\n2023,"JL. GEDUNG PINANG, V",29223000\n2023,JL. KARTIKA UTAMA,28855000\n';
    const rows = parseCsvToObjects(csv);
    expect(rows.length).toBe(2);
    expect(rows[0]).toEqual({
      tahun: '2023',
      nama_jalan: 'JL. GEDUNG PINANG, V',
      njop_per_m2: '29223000',
    });
  });
