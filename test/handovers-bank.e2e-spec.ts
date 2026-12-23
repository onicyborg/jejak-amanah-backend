import { type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { uuidv7 } from '../src/common/ids/uuidv7';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { codeAt, currentStep, encryptSecret, generateSecret, loadTotpKeys } from '../src/common/totp/totp';
import { HandoversService } from '../src/modules/handovers/handovers.module';
import { uploadPhoto } from './factories/media';
import { loginAs } from './factories/session';
import { createTestApp } from './helpers';

type Session = Awaited<ReturnType<typeof loginAs>>;

/**
 * Fase 2b: serah terima & setoran bank.
 * Skenario kritis SRS §17: #3, #4 (penerima), #5, #6, #7, #8, #12, #13, plus konkurensi 20× pada
 * pemegang/status batch, kode keamanan paralel, Idempotency-Key paralel, dan urutan kode SRT.
 */
describe('Serah terima & setoran bank (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());
  const secrets = new Map<string, Buffer>();

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
  });
  afterAll(() => app.close());

  async function enableTotp(s: Session) {
    const secret = generateSecret();
    await prisma.user.update({
      where: { id: s.user.id },
      data: {
        totpSecretEnc: new Uint8Array(encryptSecret(secret, loadTotpKeys(process.env))),
        totpEnabledAt: new Date(),
      },
    });
    secrets.set(s.user.id, secret);
  }
  /**
   * Kode untuk langkah sekarang. Anti-replay (BR-12) direset dulu agar satu user bisa melakukan beberapa aksi
   * dalam 30 detik; tes yang menguji replay/konkurensi mengirim kode sendiri tanpa lewat sini.
   */
  async function nextCode(s: Session) {
    await prisma.user.update({ where: { id: s.user.id }, data: { totpLastUsedStep: null } });
    return codeAt(secrets.get(s.user.id)!, currentStep());
  }

  async function user(
    role: 'FIELD_TEAM' | 'TREASURER' | 'SUPER_ADMIN',
    platform: 'WEB' | 'ANDROID' = 'ANDROID',
    mode?: 'FIELD_TEAM' | 'TREASURER',
  ) {
    const s = await loginAs(app, role, platform, mode ? { mode } : {});
    await enableTotp(s);
    return s;
  }

  /** Batch HELD milik `holderId` tanpa melewati alur perjalanan (alur penuh diuji di tes siklus). */
  async function makeBatch(holderId: string, amount: bigint) {
    const now = new Date();
    const media = await prisma.media.create({
      data: {
        id: uuidv7(),
        r2Key: `media/uji/${uuidv7()}.jpg`,
        mime: 'image/jpeg',
        sizeBytes: 10,
        sha256: '0'.repeat(64),
        source: 'CAMERA',
        purpose: 'COUNTING',
        status: 'READY',
        uploadedBy: holderId,
      },
    });
    const cycle = await prisma.cashCycle.create({
      data: { holderId, status: 'COUNTED', openedAt: now, countedAt: now },
    });
    const code = `STR-UJI-${Math.floor(Math.random() * 1e8)}`;
    const batch = await prisma.batch.create({
      data: {
        code,
        cashCycleId: cycle.id,
        countedAmount: amount,
        currentAmount: amount,
        boxCount: 1,
        countingPhotoMediaId: media.id,
        countedBy: holderId,
        countedAt: now,
        holderId,
        holderSince: now,
      },
    });
    await prisma.batchCustodyEvent.create({
      data: { batchId: batch.id, event: 'CREATED', toUserId: holderId, amountAfter: amount },
    });
    return batch;
  }

  async function give(
    s: Session,
    receiverId: string,
    batchIds: string[],
    over: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) {
    const photoMediaId = await uploadPhoto(app, s.auth, { purpose: 'HANDOVER_GIVE' });
    const res = await http()
      .post('/api/v1/handovers')
      .set({ ...s.auth, ...headers })
      .send({
        batchIds,
        receiverId,
        photoMediaId,
        lat: -1.2654,
        lng: 116.8312,
        totpCode: over.totpCode ?? (await nextCode(s)),
        ...over,
      });
    return res;
  }

  async function respond(s: Session, id: string, body: Record<string, unknown>) {
    const photoMediaId =
      body.decision === 'REJECT'
        ? undefined
        : await uploadPhoto(app, s.auth, { purpose: 'HANDOVER_RECEIVE' });
    const res = await http()
      .post(`/api/v1/handovers/${id}/respond`)
      .set(s.auth)
      .send({
        photoMediaId,
        lat: -1.2654,
        lng: 116.8312,
        totpCode: body.totpCode ?? (await nextCode(s)),
        ...body,
      });
    return res;
  }

  async function deposit(s: Session, batchIds: string[], amount: number, over: Record<string, unknown> = {}) {
    const account = await prisma.bankAccount.create({
      data: { bankName: 'BSI', accountNumber: '7123456789', accountHolder: 'Yayasan Uji' },
    });
    const slipMediaId = await uploadPhoto(app, s.auth, { purpose: 'BANK_SLIP' });
    const mutationMediaId = await uploadPhoto(app, s.auth, { purpose: 'BANK_MUTATION', source: 'GALLERY' });
    const res = await http()
      .post('/api/v1/bank-deposits')
      .set(s.auth)
      .send({
        batchIds,
        bankAccountId: account.id,
        depositedAt: '2026-12-23',
        amount,
        slipMediaId,
        mutationMediaId,
        totpCode: over.totpCode ?? (await nextCode(s)),
        ...over,
      });
    return res;
  }

  async function verify(s: Session, id: string, body: Record<string, unknown>) {
    return http()
      .post(`/api/v1/bank-deposits/${id}/verify`)
      .set(s.auth)
      .send({ totpCode: await nextCode(s), ...body });
  }

  // ------------------------------------------------------------------------------------------

  it('siklus penuh: TL → TL → bendahara → setoran → verifikasi SA, tanda terima PDF tiap serah terima', async () => {
    const tl1 = await user('FIELD_TEAM');
    const tl2 = await user('FIELD_TEAM');
    const bnd = await user('TREASURER');
    const sa = await user('SUPER_ADMIN', 'WEB');
    const b = await makeBatch(tl1.user.id, 1_250_000n);

    const h1 = await give(tl1, tl2.user.id, [b.id]);
    expect(h1.status).toBe(200);
    expect(h1.body.data.code).toMatch(/^SRT-\d{4}-\d{4}$/);
    expect((await prisma.batch.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('IN_HANDOVER');
    const incoming = await http().get('/api/v1/handovers/incoming').set(tl2.auth).expect(200);
    expect(incoming.body.data.map((x: { id: string }) => x.id)).toContain(h1.body.data.id);
    expect((await http().get('/api/v1/dashboard/me').set(tl2.auth)).body.data.incomingHandovers).toBe(1);

    const r1 = await respond(tl2, h1.body.data.id, { decision: 'ACCEPT' });
    expect(r1.status).toBe(200);
    expect(r1.body.data.status).toBe('ACCEPTED');
    expect(r1.body.data.distanceM).toBeLessThan(1);
    let batch = await prisma.batch.findUniqueOrThrow({ where: { id: b.id } });
    expect([batch.status, batch.holderId]).toEqual(['HELD', tl2.user.id]);

    const h2 = await give(tl2, bnd.user.id, [b.id]);
    expect(h2.status).toBe(200);
    expect((await respond(bnd, h2.body.data.id, { decision: 'ACCEPT' })).status).toBe(200);

    // Tanda terima: PDF tersimpan, SHA-256 cocok, halaman publik minimal.
    for (const h of [h1, h2]) {
      const rc = await http().get(`/api/v1/handovers/${h.body.data.id}/receipt`).set(bnd.auth).expect(200);
      expect(rc.body.data.sha256).toMatch(/^[0-9a-f]{64}$/);
      const pub = await http().get(`/api/v1/public/receipts/${h.body.data.id}`).expect(200);
      expect(pub.body.data).toEqual(
        expect.objectContaining({
          code: h.body.data.code,
          totalAmount: 1_250_000,
          receiptSha256: rc.body.data.sha256,
        }),
      );
      expect(pub.body.data).not.toHaveProperty('giverId');
      const m = await prisma.handover.findUniqueOrThrow({
        where: { id: h.body.data.id },
        include: { receipt: true },
      });
      expect(m.receipt).toEqual(
        expect.objectContaining({ mime: 'application/pdf', source: 'SYSTEM', purpose: 'RECEIPT' }),
      );
    }
    // TL yang tidak terlibat tidak bisa melihat serah terima orang lain (FR-DSB-004).
    const outsider = await user('FIELD_TEAM');
    await http().get(`/api/v1/handovers/${h2.body.data.id}`).set(outsider.auth).expect(404);

    const d = await deposit(bnd, [b.id], 1_250_000);
    expect(d.status).toBe(200);
    expect(d.body.data.code).toMatch(/^BNK-\d{4}-\d{4}$/);
    expect((await prisma.batch.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('DEPOSITED');
    const summary = await http().get('/api/v1/dashboard/custody').set(sa.auth).expect(200);
    expect(summary.body.data.totals.awaitingVerificationCount).toBeGreaterThanOrEqual(1);

    const v = await verify(sa, d.body.data.id, { decision: 'VERIFY' });
    expect(v.status).toBe(200);
    batch = await prisma.batch.findUniqueOrThrow({ where: { id: b.id } });
    expect(batch.status).toBe('VERIFIED');
    expect(batch.countedAmount).toBe(1_250_000n);

    // Timeline lengkap (FR-DSB-003)
    const detail = await http().get(`/api/v1/batches/${b.id}`).set(sa.auth).expect(200);
    expect(detail.body.data.events.map((e: { event: string }) => e.event)).toEqual([
      'CREATED',
      'HANDOVER_ACCEPTED',
      'HANDOVER_ACCEPTED',
      'BANK_DEPOSITED',
      'BANK_VERIFIED',
    ]);
    expect(detail.body.data.handovers).toHaveLength(2);
    expect(detail.body.data.deposits[0].status).toBe('VERIFIED');
  });

  it('skenario #3: bukan pemegang → HANDOVER_NOT_HOLDER; BR-14 penerima diri sendiri / nonaktif ditolak', async () => {
    const owner = await user('FIELD_TEAM');
    const other = await user('FIELD_TEAM');
    const b = await makeBatch(owner.user.id, 100_000n);
    expect((await give(other, owner.user.id, [b.id])).body.error.code).toBe('HANDOVER_NOT_HOLDER');
    expect((await give(owner, owner.user.id, [b.id])).body.error.code).toBe('HANDOVER_INVALID_RECEIVER');
    await prisma.user.update({ where: { id: other.user.id }, data: { status: 'INACTIVE' } });
    expect((await give(owner, other.user.id, [b.id])).body.error.code).toBe('HANDOVER_INVALID_RECEIVER');
    expect((await prisma.batch.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('HELD');
  });

  it('skenario #4: penerima memakai kode yang sudah dipakai → TOTP_REPLAYED', async () => {
    const giver = await user('FIELD_TEAM');
    const recv = await user('TREASURER');
    const b1 = await makeBatch(giver.user.id, 50_000n);
    const b2 = await makeBatch(giver.user.id, 60_000n);
    const h1 = await give(giver, recv.user.id, [b1.id]);
    const h2 = await give(giver, recv.user.id, [b2.id]);
    const code = await nextCode(recv);
    expect((await respond(recv, h1.body.data.id, { decision: 'ACCEPT', totpCode: code })).status).toBe(200);
    const again = await respond(recv, h2.body.data.id, { decision: 'ACCEPT', totpCode: code });
    expect(again.body.error.code).toBe('TOTP_REPLAYED');
    expect((await prisma.handover.findUniqueOrThrow({ where: { id: h2.body.data.id } })).status).toBe(
      'PENDING',
    );
  });

  it('skenario #5: tidak direspons sampai batas waktu → EXPIRED, batch kembali ke pemberi, N03', async () => {
    const giver = await user('FIELD_TEAM');
    const recv = await user('FIELD_TEAM');
    const b = await makeBatch(giver.user.id, 80_000n);
    const h = await give(giver, recv.user.id, [b.id]);
    await prisma.handover.update({
      where: { id: h.body.data.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await respond(recv, h.body.data.id, { decision: 'ACCEPT' })).body.error.code).toBe(
      'HANDOVER_EXPIRED',
    );
    expect(await app.get(HandoversService).expireDue()).toBeGreaterThanOrEqual(1);
    const after = await prisma.handover.findUniqueOrThrow({ where: { id: h.body.data.id } });
    expect(after.status).toBe('EXPIRED');
    const batch = await prisma.batch.findUniqueOrThrow({ where: { id: b.id } });
    expect([batch.status, batch.holderId]).toEqual(['HELD', giver.user.id]);
    expect(
      await prisma.notification.count({ where: { userId: giver.user.id, type: 'HANDOVER_EXPIRED' } }),
    ).toBe(1);
    // Batch bisa diserahkan lagi setelah kedaluwarsa (indeks parsial BR-13 sudah lepas).
    expect((await give(giver, recv.user.id, [b.id])).status).toBe(200);
  });

  it('skenario #6: selisih → current_amount berubah, counted_amount tetap, alasan wajib, peringatan N07', async () => {
    const giver = await user('FIELD_TEAM');
    const recv = await user('TREASURER');
    const b1 = await makeBatch(giver.user.id, 500_000n);
    const b2 = await makeBatch(giver.user.id, 300_000n);
    const h = await give(giver, recv.user.id, [b1.id, b2.id]);
    expect(h.body.data.totalAmount).toBe(800_000);
    const id = h.body.data.id;
    expect(
      (await respond(recv, id, { decision: 'ACCEPT_WITH_DISCREPANCY', items: [] })).body.error.code,
    ).toBe('REASON_REQUIRED');
    const partial = await respond(recv, id, {
      decision: 'ACCEPT_WITH_DISCREPANCY',
      reason: 'Kurang satu lembar',
      items: [{ batchId: b1.id, receivedAmount: 450_000 }],
    });
    expect(partial.body.error.code).toBe('VALIDATION_ERROR'); // FR-HO-005: per batch
    const ok = await respond(recv, id, {
      decision: 'ACCEPT_WITH_DISCREPANCY',
      reason: 'Kurang satu lembar 50 ribu',
      items: [
        { batchId: b1.id, receivedAmount: 450_000 },
        { batchId: b2.id, receivedAmount: 300_000 },
      ],
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data.receivedTotalAmount).toBe(750_000);
    const x = await prisma.batch.findUniqueOrThrow({ where: { id: b1.id } });
    expect([x.countedAmount, x.currentAmount, x.hasDiscrepancy]).toEqual([500_000n, 450_000n, true]);
    expect((await prisma.batch.findUniqueOrThrow({ where: { id: b2.id } })).hasDiscrepancy).toBe(false);
    expect(await prisma.alert.count({ where: { ruleCode: 'N07', entityId: id } })).toBe(1);
    const sum = await http().get('/api/v1/dashboard/summary').set(recv.auth).expect(200);
    expect(sum.body.data.discrepancyTotal).toBeGreaterThanOrEqual(50_000);
  });

  it('BR-17 tolak wajib alasan, batch tetap; batal oleh pemberi; BR-27 jarak jauh ditandai + N08', async () => {
    const giver = await user('FIELD_TEAM');
    const recv = await user('FIELD_TEAM');
    const b = await makeBatch(giver.user.id, 70_000n);
    const h = await give(giver, recv.user.id, [b.id]);
    expect((await respond(recv, h.body.data.id, { decision: 'REJECT' })).body.error.code).toBe(
      'REASON_REQUIRED',
    );
    const rej = await respond(recv, h.body.data.id, {
      decision: 'REJECT',
      reason: 'Uangnya belum saya terima',
    });
    expect(rej.body.data.status).toBe('REJECTED');
    expect((await prisma.batch.findUniqueOrThrow({ where: { id: b.id } })).holderId).toBe(giver.user.id);
    expect((await respond(recv, h.body.data.id, { decision: 'ACCEPT' })).body.error.code).toBe(
      'HANDOVER_ALREADY_RESPONDED',
    );

    const h2 = await give(giver, recv.user.id, [b.id]);
    await http().post(`/api/v1/handovers/${h2.body.data.id}/cancel`).set(recv.auth).send({}).expect(403);
    const c = await http()
      .post(`/api/v1/handovers/${h2.body.data.id}/cancel`)
      .set(giver.auth)
      .send({})
      .expect(200);
    expect(c.body.data.status).toBe('CANCELLED');
    expect((await prisma.batch.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('HELD');

    const h3 = await give(giver, recv.user.id, [b.id]);
    const far = await respond(recv, h3.body.data.id, {
      decision: 'ACCEPT',
      lat: -1.2654 + 500 / 111_320,
      lng: 116.8312,
    });
    expect(far.body.data.isDistanceFlagged).toBe(true);
    expect(far.body.data.distanceM).toBeGreaterThan(400);
    expect(await prisma.alert.count({ where: { ruleCode: 'N08', entityId: h3.body.data.id } })).toBe(1);
  });

  it('BR-18..21: setoran hanya pemegang BND/SA, foto wajib, alasan beda nominal; #7 verifikasi diri sendiri ditolak; revisi → HELD + N13', async () => {
    const tl = await user('FIELD_TEAM');
    const sa1 = await user('SUPER_ADMIN', 'WEB');
    const sa2 = await user('SUPER_ADMIN', 'WEB');
    const tlBatch = await makeBatch(tl.user.id, 90_000n);
    expect((await deposit(tl, [tlBatch.id], 90_000)).status).toBe(403); // BR-18: role

    const b = await makeBatch(sa1.user.id, 200_000n);
    const noSlip = await deposit(sa1, [b.id], 200_000, { slipMediaId: uuidv7() });
    expect(noSlip.body.error.code).toBe('MEDIA_NOT_READY'); // BR-19
    const gallerySlip = await http()
      .post('/api/v1/media/upload-url')
      .set(sa1.auth)
      .send({
        id: uuidv7(),
        purpose: 'BANK_SLIP',
        mime: 'image/jpeg',
        sizeBytes: 10,
        sha256: '0'.repeat(64),
        source: 'GALLERY',
      });
    expect(gallerySlip.body.error.code).toBe('MEDIA_SOURCE_INVALID'); // BR-24: slip wajib kamera
    expect((await deposit(sa1, [b.id], 195_000)).body.error.code).toBe('REASON_REQUIRED'); // BR-20
    const d = await deposit(sa1, [b.id], 195_000, { differenceReason: 'Biaya admin setor tunai' });
    expect(d.status).toBe(200);

    const self = await verify(sa1, d.body.data.id, { decision: 'VERIFY' });
    expect(self.body.error.code).toBe('SELF_VERIFICATION_FORBIDDEN'); // skenario #7, BR-21
    expect((await verify(sa2, d.body.data.id, { decision: 'REVISE' })).body.error.code).toBe(
      'REASON_REQUIRED',
    );
    const rev = await verify(sa2, d.body.data.id, { decision: 'REVISE', reason: 'Mutasi belum terlihat' });
    expect(rev.body.data.status).toBe('NEEDS_REVISION');
    const back = await prisma.batch.findUniqueOrThrow({ where: { id: b.id } });
    expect([back.status, back.holderId]).toEqual(['HELD', sa1.user.id]);
    expect(await prisma.notification.count({ where: { userId: sa1.user.id, type: 'DEPOSIT_RESULT' } })).toBe(
      1,
    );
    expect((await verify(sa2, d.body.data.id, { decision: 'VERIFY' })).body.error.code).toBe(
      'DEPOSIT_ALREADY_VERIFIED',
    );
    // Setoran baru untuk batch yang sama boleh (NEEDS_REVISION final).
    expect((await deposit(sa1, [b.id], 200_000)).status).toBe(200);
  });

  it('skenario #12/#13: SA di Android tidak bisa verifikasi; mode TL tidak bisa setor, mode BND bisa', async () => {
    const saTl = await user('SUPER_ADMIN', 'ANDROID', 'FIELD_TEAM');
    const b = await makeBatch(saTl.user.id, 120_000n);
    expect((await deposit(saTl, [b.id], 120_000)).status).toBe(403);
    await http().put('/api/v1/auth/mode').set(saTl.auth).send({ mode: 'TREASURER' }).expect(200);
    const d = await deposit(saTl, [b.id], 120_000);
    expect(d.status).toBe(200);
    const audit = await prisma.auditLog.findFirst({
      where: { action: 'BANK_DEPOSIT_CREATED', entityId: d.body.data.id },
    });
    expect(audit?.actingMode).toBe('TREASURER');
    const other = await user('SUPER_ADMIN', 'ANDROID', 'TREASURER');
    const v = await verify(other, d.body.data.id, { decision: 'VERIFY' });
    expect(v.body.error.code).toBe('PLATFORM_NOT_ALLOWED');
  });

  it('skenario #8: pemegang batch atau penerima serah terima menunggu tidak bisa dinonaktifkan (BR-22)', async () => {
    const sa = await user('SUPER_ADMIN', 'WEB');
    const giver = await user('FIELD_TEAM');
    const recv = await user('FIELD_TEAM');
    const b = await makeBatch(giver.user.id, 40_000n);
    await give(giver, recv.user.id, [b.id]);
    for (const u of [giver, recv]) {
      const res = await http().post(`/api/v1/users/${u.user.id}/deactivate`).set(sa.auth).send({});
      expect(res.body.error.code).toBe('USER_HOLDS_FUNDS');
    }
  });

  it('indeks unik parsial menolak dua item PENDING untuk batch yang sama (BR-13, lapis database)', async () => {
    const giver = await user('FIELD_TEAM');
    const recv = await user('FIELD_TEAM');
    const b = await makeBatch(giver.user.id, 10_000n);
    const h = await give(giver, recv.user.id, [b.id]);
    await expect(
      prisma.handoverItem.create({ data: { handoverId: h.body.data.id, batchId: b.id, amountGiven: 1n } }),
    ).rejects.toThrow();
    const other = await prisma.handover.findUniqueOrThrow({ where: { id: h.body.data.id } });
    await expect(
      prisma.$executeRaw`INSERT INTO handover_items (id, handover_id, batch_id, amount_given) VALUES (uuidv7(), ${other.id}::uuid, ${b.id}::uuid, 1)`,
    ).rejects.toThrow();
  });

  // ---- Konkurensi 20× (SRS §17) --------------------------------------------------------------

  it('konkurensi 20×: dua serah terima bersamaan untuk batch yang sama → tepat satu PENDING', async () => {
    for (let i = 0; i < 20; i++) {
      const giver = await user('FIELD_TEAM');
      const [r1, r2] = await Promise.all([user('FIELD_TEAM'), user('TREASURER')]);
      const b = await makeBatch(giver.user.id, 25_000n);
      await nextCode(giver);
      const step = currentStep();
      const p1 = await uploadPhoto(app, giver.auth, { purpose: 'HANDOVER_GIVE' });
      const p2 = await uploadPhoto(app, giver.auth, { purpose: 'HANDOVER_GIVE' });
      const send = (receiverId: string, photoMediaId: string, s: number) =>
        http()
          .post('/api/v1/handovers')
          .set(giver.auth)
          .send({
            batchIds: [b.id],
            receiverId,
            photoMediaId,
            totpCode: codeAt(secrets.get(giver.user.id)!, s),
          });
      // Dua kode sah berbeda (langkah sekarang dan berikutnya) agar yang diuji benar-benar kunci batch.
      const res = await Promise.all([send(r1.user.id, p1, step), send(r2.user.id, p2, step + 1)]);
      expect(res.filter((r) => r.status === 200)).toHaveLength(1);
      for (const r of res.filter((x) => x.status !== 200))
        expect(['BATCH_IN_HANDOVER', 'TOTP_REPLAYED', 'ALREADY_EXISTS']).toContain(r.body.error.code);
      expect(await prisma.handoverItem.count({ where: { batchId: b.id, isPending: true } })).toBe(1);
    }
  }, 240_000);

  it('konkurensi 20×: dua respons bersamaan dengan kode yang sama → tepat satu diterima, satu custody event', async () => {
    for (let i = 0; i < 20; i++) {
      const giver = await user('FIELD_TEAM');
      const recv = await user('TREASURER');
      const b = await makeBatch(giver.user.id, 30_000n);
      const h = await give(giver, recv.user.id, [b.id]);
      const code = await nextCode(recv);
      const [p1, p2] = await Promise.all([
        uploadPhoto(app, recv.auth, { purpose: 'HANDOVER_RECEIVE' }),
        uploadPhoto(app, recv.auth, { purpose: 'HANDOVER_RECEIVE' }),
      ]);
      const send = (photoMediaId: string) =>
        http()
          .post(`/api/v1/handovers/${h.body.data.id}/respond`)
          .set(recv.auth)
          .send({ decision: 'ACCEPT', photoMediaId, totpCode: code });
      const res = await Promise.all([send(p1), send(p2)]);
      expect(res.filter((r) => r.status === 200)).toHaveLength(1);
      expect(
        await prisma.batchCustodyEvent.count({ where: { batchId: b.id, event: 'HANDOVER_ACCEPTED' } }),
      ).toBe(1);
    }
  }, 240_000);

  it('konkurensi 20×: Idempotency-Key sama dikirim bersamaan → satu serah terima', async () => {
    for (let i = 0; i < 20; i++) {
      const giver = await user('FIELD_TEAM');
      const recv = await user('FIELD_TEAM');
      const b = await makeBatch(giver.user.id, 15_000n);
      const photoMediaId = await uploadPhoto(app, giver.auth, { purpose: 'HANDOVER_GIVE' });
      const key = uuidv7();
      const body = {
        batchIds: [b.id],
        receiverId: recv.user.id,
        photoMediaId,
        totpCode: await nextCode(giver),
      };
      const res = await Promise.all(
        [0, 1].map(() =>
          http()
            .post('/api/v1/handovers')
            .set({ ...giver.auth, 'Idempotency-Key': key })
            .send(body),
        ),
      );
      expect(res.some((r) => r.status === 200)).toBe(true);
      for (const r of res.filter((x) => x.status !== 200))
        expect(r.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      expect(await prisma.handover.count({ where: { giverId: giver.user.id } })).toBe(1);
      // Kirim ulang setelah selesai → jawaban yang sama, tidak membuat baru.
      const replay = await http()
        .post('/api/v1/handovers')
        .set({ ...giver.auth, 'Idempotency-Key': key })
        .send(body)
        .expect(200);
      expect(replay.body.data.id).toBe(res.find((r) => r.status === 200)!.body.data.id);
    }
  }, 240_000);

  it('konkurensi: 20 serah terima bersamaan dari 20 pemberi → 20 kode SRT unik berurutan', async () => {
    const recv = await user('TREASURER');
    const givers = await Promise.all(Array.from({ length: 20 }, () => user('FIELD_TEAM')));
    const batches = await Promise.all(givers.map((g) => makeBatch(g.user.id, 5_000n)));
    const photos = await Promise.all(
      givers.map((g) => uploadPhoto(app, g.auth, { purpose: 'HANDOVER_GIVE' })),
    );
    const codes = await Promise.all(givers.map((g) => nextCode(g)));
    const res = await Promise.all(
      givers.map((g, i) =>
        http()
          .post('/api/v1/handovers')
          .set(g.auth)
          .send({
            batchIds: [batches[i].id],
            receiverId: recv.user.id,
            photoMediaId: photos[i],
            totpCode: codes[i],
          }),
      ),
    );
    expect(res.every((r) => r.status === 200)).toBe(true);
    const nums = res.map((r) => Number(r.body.data.code.slice(-4))).sort((a, b) => a - b);
    expect(new Set(nums).size).toBe(20);
    expect(nums[19] - nums[0]).toBe(19);
  }, 120_000);
});
