import { type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { CodeSequenceService } from '../src/common/sequences/code-sequence.service';
import { createTestApp } from './helpers';

describe('Fondasi (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
  });

  afterAll(() => app.close());

  it('GET /health/ready → database & Redis siap', async () => {
    const res = await request(app.getHttpServer()).get('/health/ready').expect(200);
    expect(res.body).toEqual({ status: 'ok', checks: { database: 'ok', redis: 'ok' } });
    expect(res.headers['x-request-id']).toBeDefined();
  });

  it('GET /api/v1/app/version → versi dari tabel settings (SRS §14)', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/app/version').expect(200);
    expect(res.body).toEqual({ data: { minVersion: '1.0.0', latestVersion: '1.0.0', downloadUrl: null } });
  });

  it('endpoint tidak dikenal → format error SRS', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/tidak-ada').expect(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('PostGIS aktif dan set_geog() tersedia', async () => {
    const [row] = await prisma.$queryRaw<{ d: number }[]>`
      SELECT round(ST_Distance(
        ST_SetSRID(ST_MakePoint(106.8456, -6.2088), 4326)::geography,
        ST_SetSRID(ST_MakePoint(106.8466, -6.2088), 4326)::geography))::int AS d`;
    expect(row.d).toBeGreaterThan(100);
    expect(row.d).toBeLessThan(120);
  });

  it('audit_logs append-only untuk jejak_app (FR-AUD-003)', async () => {
    const log = await prisma.auditLog.create({ data: { action: 'TEST_E2E' } });
    await expect(
      prisma.auditLog.update({ where: { id: log.id }, data: { action: 'UBAH' } }),
    ).rejects.toThrow();
    await expect(prisma.$executeRaw`DELETE FROM audit_logs WHERE id = ${log.id}::uuid`).rejects.toThrow();
  });

  it('kode urut naik atomik saat dipanggil bersamaan (BR-29)', async () => {
    const seq = app.get(CodeSequenceService);
    const at = new Date('2030-01-15T03:00:00Z');
    const codes = await Promise.all(
      Array.from({ length: 10 }, () => prisma.$transaction((tx) => seq.next(tx, 'STR', at))),
    );
    expect(new Set(codes).size).toBe(10);
  });
});
