import { type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { uuidv7 } from '../src/common/ids/uuidv7';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { SettingsService } from '../src/common/settings/settings.service';
import { StaleFundsService } from '../src/modules/alerts/stale-funds';
import { DashboardService } from '../src/modules/dashboard/dashboard.module';
import { ReportsService } from '../src/modules/reports/reports.module';
import { loginAs } from './factories/session';
import { createUser } from './factories/user';
import { createTestApp, fakeStorage } from './helpers';

const DAY = 86_400_000;

/**
 * Fase 2c: peringatan dana mengendap N04–N06 (FR-ALR-001..005, D3) dan laporan R01/R02 (FR-RPT-001..005).
 */
describe('Peringatan & laporan (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let stale: StaleFundsService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    stale = app.get(StaleFundsService);
  });
  afterAll(() => app.close());

  const photo = (uploadedBy: string, purpose: 'COUNTING' | 'CASH_AFTER') =>
    prisma.media.create({
      data: {
        id: uuidv7(),
        r2Key: `media/uji/${uuidv7()}.jpg`,
        mime: 'image/jpeg',
        sizeBytes: 10,
        sha256: '0'.repeat(64),
        source: 'CAMERA',
        purpose,
        status: 'READY',
        uploadedBy,
      },
    });

  async function makeBatch(holderId: string, amount: bigint, heldDaysAgo: number) {
    const since = new Date(Date.now() - heldDaysAgo * DAY);
    const media = await photo(holderId, 'COUNTING');
    const cycle = await prisma.cashCycle.create({
      data: { holderId, status: 'COUNTED', openedAt: since, countedAt: since },
    });
    return prisma.batch.create({
      data: {
        code: `STR-UJI-${Math.floor(Math.random() * 1e8)}`,
        cashCycleId: cycle.id,
        countedAmount: amount,
        currentAmount: amount,
        boxCount: 2,
        countingPhotoMediaId: media.id,
        countedBy: holderId,
        countedAt: since,
        holderId,
        holderSince: since,
      },
    });
  }

  /** Kas terbuka berisi satu perjalanan IN_CASH yang selesai `daysAgo` hari lalu. */
  async function makeOpenCash(holderId: string, daysAgo: number) {
    const ended = new Date(Date.now() - daysAgo * DAY);
    const cycle = await prisma.cashCycle.create({ data: { holderId, status: 'OPEN', openedAt: ended } });
    await prisma.trip.create({
      data: {
        id: uuidv7(),
        code: `PJL-UJI-${Math.floor(Math.random() * 1e8)}`,
        tripHolderId: holderId,
        cashKeeperId: holderId,
        cashCycleId: cycle.id,
        status: 'IN_CASH',
        startedAt: new Date(ended.getTime() - 3_600_000),
        endedAt: ended,
        afterPhotoMediaId: (await photo(holderId, 'CASH_AFTER')).id,
        beforePhotoSkippedReason: 'CASH_EMPTY',
      },
    });
    return cycle;
  }

  const alertsFor = (entityId: string) =>
    prisma.alert.findMany({ where: { entityId }, orderBy: { createdAt: 'asc' } });

  describe('Dana mengendap N04–N06', () => {
    it('membuat peringatan sesuai ambang, tidak ganda, memberi tahu pemegang, lalu selesai sendiri', async () => {
      const tl = await createUser(prisma, 'FIELD_TEAM');
      const bnd = await createUser(prisma, 'TREASURER');
      const fieldOld = await makeBatch(tl.id, 500_000n, 4); // > 3 hari → N05
      const fieldNew = await makeBatch(tl.id, 100_000n, 1); // belum lewat ambang
      const bndOld = await makeBatch(bnd.id, 900_000n, 8); // > 7 hari → N06
      const bndNew = await makeBatch(bnd.id, 50_000n, 5); // 5 hari: lewat ambang lapangan, tapi bukan N06
      const cash = await makeOpenCash(tl.id, 9); // > 7 hari → N04

      await stale.evaluate();
      const [n05] = await alertsFor(fieldOld.id);
      const [n06] = await alertsFor(bndOld.id);
      const [n04] = await alertsFor(cash.id);
      expect(n05).toMatchObject({ ruleCode: 'N05', severity: 'HIGH', status: 'OPEN', subjectUserId: tl.id });
      expect(n06).toMatchObject({ ruleCode: 'N06', severity: 'HIGH', status: 'OPEN', subjectUserId: bnd.id });
      expect(n04).toMatchObject({ ruleCode: 'N04', entityType: 'CASH_CYCLE', subjectUserId: tl.id });
      expect(n05.message).toContain('Rp 500.000');
      expect(await alertsFor(fieldNew.id)).toHaveLength(0);
      expect(await alertsFor(bndNew.id)).toHaveLength(0);

      // PRD §12: N04/N05 juga ke pemegang; N06 ke BND & SA (pemegangnya bendahara itu sendiri).
      const tlNotes = await prisma.notification.findMany({ where: { userId: tl.id, type: 'ALERT' } });
      expect(tlNotes.map((n) => (n.data as { rule: string }).rule).sort()).toEqual(['N04', 'N05']);
      expect(tlNotes.find((n) => (n.data as { rule: string }).rule === 'N05')?.deepLink).toBe(
        `jejakamanah://batches/${fieldOld.id}`,
      );

      // FR-ALR-003: evaluasi ulang tidak membuat peringatan ganda.
      await stale.evaluate();
      expect(await alertsFor(fieldOld.id)).toHaveLength(1);
      expect(await prisma.notification.count({ where: { userId: tl.id, type: 'ALERT' } })).toBe(2);

      // FR-ALR-004: kondisi hilang → RESOLVED (juga yang sudah ACKNOWLEDGED).
      await prisma.alert.update({ where: { id: n06.id }, data: { status: 'ACKNOWLEDGED' } });
      await prisma.batch.update({
        where: { id: fieldOld.id },
        data: { holderId: bnd.id, holderSince: new Date() },
      });
      await prisma.batch.update({ where: { id: bndOld.id }, data: { status: 'DEPOSITED' } });
      await prisma.cashCycle.update({
        where: { id: cash.id },
        data: { status: 'COUNTED', countedAt: new Date() },
      });
      await stale.evaluate();
      for (const id of [fieldOld.id, bndOld.id, cash.id]) {
        const [a] = await alertsFor(id);
        expect(a.status).toBe('RESOLVED');
        expect(a.resolvedAt).not.toBeNull();
      }

      // Muncul lagi setelah selesai = peringatan baru (yang lama tetap tercatat).
      await prisma.batch.update({
        where: { id: fieldOld.id },
        data: { holderId: tl.id, holderSince: new Date(Date.now() - 4 * DAY) },
      });
      await stale.evaluate();
      const again = await alertsFor(fieldOld.id);
      expect(again.map((a) => a.status)).toEqual(['RESOLVED', 'OPEN']);
    });

    it('ambang mengikuti Pengaturan (alert_batch_field_days)', async () => {
      const tl = await createUser(prisma, 'FIELD_TEAM');
      const b = await makeBatch(tl.id, 75_000n, 2);
      const before = await prisma.setting.findUniqueOrThrow({ where: { key: 'alert_batch_field_days' } });
      await prisma.setting.update({ where: { key: 'alert_batch_field_days' }, data: { value: 1 } });
      app.get(SettingsService).invalidate();
      try {
        await stale.evaluate();
        const [a] = await alertsFor(b.id);
        expect(a?.ruleCode).toBe('N05');
      } finally {
        await prisma.setting.update({
          where: { key: 'alert_batch_field_days' },
          data: { value: before.value! },
        });
        app.get(SettingsService).invalidate();
      }
    });

    it('W13: hitungan per tingkat, saring, dan tandai ditangani dengan catatan (FR-ALR-005)', async () => {
      const bnd = await loginAs(app, 'TREASURER', 'WEB');
      const tl = await createUser(prisma, 'FIELD_TEAM');
      const b = await makeBatch(tl.id, 120_000n, 6);
      await stale.evaluate();
      const [a] = await alertsFor(b.id);

      const counts = await http().get('/api/v1/alerts/counts').set(bnd.auth).expect(200);
      expect(counts.body.data.openHigh).toBeGreaterThanOrEqual(1);
      expect(counts.body.data.open).toBe(
        counts.body.data.openHigh + counts.body.data.openMedium + counts.body.data.openLow,
      );

      const high = await http()
        .get('/api/v1/alerts?status=OPEN&severity=HIGH&limit=100')
        .set(bnd.auth)
        .expect(200);
      expect(high.body.data.every((x: { severity: string }) => x.severity === 'HIGH')).toBe(true);
      expect(high.body.data.map((x: { id: string }) => x.id)).toContain(a.id);

      await http()
        .post(`/api/v1/alerts/${a.id}/acknowledge`)
        .set(bnd.auth)
        .send({ note: 'Sudah ditelepon, besok diserahkan' })
        .expect(204);
      const after = await prisma.alert.findUniqueOrThrow({ where: { id: a.id } });
      expect(after).toMatchObject({ status: 'ACKNOWLEDGED', acknowledgedBy: bnd.user.id });
      expect(await prisma.auditLog.count({ where: { action: 'ALERT_ACKNOWLEDGED', entityId: a.id } })).toBe(
        1,
      );

      // Tim lapangan tidak membuka daftar peringatan.
      const tlS = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
      await http().get('/api/v1/alerts/counts').set(tlS.auth).expect(403);
    });
  });

  describe('Laporan R01/R02', () => {
    async function waitDone(auth: Record<string, string>, id: string) {
      for (let i = 0; i < 60; i++) {
        const r = await http().get(`/api/v1/reports/${id}`).set(auth).expect(200);
        if (r.body.data.status === 'DONE' || r.body.data.status === 'FAILED') return r.body.data;
        await new Promise((res) => setTimeout(res, 250));
      }
      throw new Error('laporan tidak selesai');
    }
    const month = () => new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 7);

    it('R01 PDF & Excel: antrean → selesai → unduh 15 menit, tercatat di audit', async () => {
      const bnd = await loginAs(app, 'TREASURER', 'WEB');
      const tl = await createUser(prisma, 'FIELD_TEAM');
      await makeBatch(tl.id, 250_000n, 0);

      for (const [format, magic] of [
        ['PDF', '%PDF'],
        ['XLSX', 'PK'],
      ] as const) {
        const created = await http()
          .post('/api/v1/reports')
          .set({ ...bnd.auth, 'Idempotency-Key': uuidv7() })
          .send({ type: 'R01', format, month: month() })
          .expect(201);
        expect(created.body.data).toMatchObject({ type: 'R01', format, status: 'QUEUED' });
        const job = await waitDone(bnd.auth, created.body.data.id);
        expect(job.status).toBe('DONE');

        const media = await prisma.reportJob.findUniqueOrThrow({
          where: { id: job.id },
          include: { result: true },
        });
        expect(media.result).toMatchObject({ purpose: 'REPORT', source: 'SYSTEM', status: 'READY' });
        expect(fakeStorage.objects.get(media.result!.r2Key)!.subarray(0, magic.length).toString()).toBe(
          magic,
        );

        const dl = await http().post(`/api/v1/reports/${job.id}/download`).set(bnd.auth).expect(201);
        expect(dl.body.data.fileName).toBe(`laporan-bulanan-${month()}.${format === 'PDF' ? 'pdf' : 'xlsx'}`);
        const ttl = new Date(dl.body.data.expiresAt).getTime() - Date.now();
        expect(ttl).toBeGreaterThan(14 * 60_000);
        expect(ttl).toBeLessThanOrEqual(15 * 60_000);
        expect(
          await prisma.auditLog.count({ where: { action: 'REPORT_DOWNLOADED', entityId: job.id } }),
        ).toBe(1);
      }
    });

    it('R01: angka ringkasan sama dengan dashboard (FR-RPT-005)', async () => {
      const m = month();
      const data = await app.get(ReportsService).monthly(m, new Date());
      const last = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate();
      const dash = await app.get(DashboardService).summary({ from: `${m}-01`, to: `${m}-${last}` });
      expect(data.summary.counted).toBe(BigInt(dash.countedTotal));
      expect(data.summary.deposited).toBe(BigInt(dash.depositedTotal));
      expect(data.summary.tripCount).toBe(dash.tripCount);
      expect(data.batches.reduce((a, b) => a + b.counted, 0n)).toBe(data.summary.counted);
    });

    it('R02 PDF per batch; R02 Excel dan bulan yang belum berjalan ditolak', async () => {
      const sa = await loginAs(app, 'SUPER_ADMIN', 'WEB');
      const b = await makeBatch(sa.user.id, 80_000n, 0);
      const created = await http()
        .post('/api/v1/reports')
        .set({ ...sa.auth, 'Idempotency-Key': uuidv7() })
        .send({ type: 'R02', format: 'PDF', batchId: b.id })
        .expect(201);
      expect(created.body.data.title).toBe(`Rantai serah terima ${b.code}`);
      expect((await waitDone(sa.auth, created.body.data.id)).status).toBe('DONE');

      const list = await http().get(`/api/v1/reports?type=R02&batchId=${b.id}`).set(sa.auth).expect(200);
      expect(list.body.data.map((r: { id: string }) => r.id)).toEqual([created.body.data.id]);

      await http()
        .post('/api/v1/reports')
        .set({ ...sa.auth, 'Idempotency-Key': uuidv7() })
        .send({ type: 'R02', format: 'XLSX', batchId: b.id })
        .expect(400);
      await http()
        .post('/api/v1/reports')
        .set({ ...sa.auth, 'Idempotency-Key': uuidv7() })
        .send({ type: 'R01', format: 'PDF', month: '2099-01' })
        .expect(400);
      await http()
        .post('/api/v1/reports')
        .set({ ...sa.auth, 'Idempotency-Key': uuidv7() })
        .send({ type: 'R02', format: 'PDF', batchId: uuidv7() })
        .expect(404);
    });

    it('laporan hanya bisa dibuka pemintanya; tim lapangan tidak bisa meminta laporan', async () => {
      const a = await loginAs(app, 'TREASURER', 'WEB');
      const other = await loginAs(app, 'SUPER_ADMIN', 'WEB');
      const created = await http()
        .post('/api/v1/reports')
        .set({ ...a.auth, 'Idempotency-Key': uuidv7() })
        .send({ type: 'R01', format: 'PDF', month: month() })
        .expect(201);
      await http().get(`/api/v1/reports/${created.body.data.id}`).set(other.auth).expect(404);
      await http().post(`/api/v1/reports/${created.body.data.id}/download`).set(other.auth).expect(404);

      const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
      await http()
        .post('/api/v1/reports')
        .set({ ...tl.auth, 'Idempotency-Key': uuidv7() })
        .send({ type: 'R01', format: 'PDF', month: month() })
        .expect(403);
    });

    it('unduh sebelum selesai → REPORT_NOT_READY', async () => {
      const a = await loginAs(app, 'TREASURER', 'WEB');
      const job = await prisma.reportJob.create({
        data: {
          type: 'R01',
          format: 'PDF',
          params: { month: month() },
          requestedBy: a.user.id,
          status: 'PROCESSING',
        },
      });
      const res = await http().post(`/api/v1/reports/${job.id}/download`).set(a.auth).expect(409);
      expect(res.body.error.code).toBe('REPORT_NOT_READY');
    });
  });
});
