import { type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { uuidv7 } from '../src/common/ids/uuidv7';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { codeAt, currentStep, encryptSecret, generateSecret, loadTotpKeys } from '../src/common/totp/totp';
import { uploadPhoto } from './factories/media';
import { loginAs } from './factories/session';
import { createTestApp } from './helpers';

type Session = Awaited<ReturnType<typeof loginAs>>;

const letters = (n: number) =>
  Array.from({ length: n }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');
const spot = () => ({ lat: -1.0 - Math.random() * 0.8, lng: 116.5 + Math.random() * 0.8 });
const north = (p: { lat: number; lng: number }, m: number) => ({ lat: p.lat + m / 111_320, lng: p.lng });

/**
 * Fase 2a: perjalanan → kas lapangan → penghitungan → batch.
 * Skenario kritis SRS §17: #1 (foto sebelum), #2 (hitung saat perjalanan aktif), #4 (kode dipakai ulang),
 * #13/#14 (mode peran SA), plus konkurensi pada status siklus & perjalanan.
 */
describe('Perjalanan, kas lapangan & penghitungan (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let areaId: string;
  const http = () => request(app.getHttpServer());
  const secrets = new Map<string, Buffer>();
  const usedStep = new Map<string, number>();

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    const code = letters(6);
    areaId = (await prisma.area.create({ data: { code, name: `Area ${code}` } })).id;
  });
  afterAll(() => app.close());

  async function makeBox(at = spot()) {
    const code = `JA-T-${letters(6)}`;
    const creator = (await prisma.user.findFirst({ select: { id: true } }))!.id;
    return prisma.box.create({
      data: {
        id: uuidv7(),
        code,
        placeName: `Kotak ${code}`,
        areaId,
        ...at,
        status: 'ACTIVE',
        createdBy: creator,
      },
    });
  }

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
   * Kode yang belum pernah dipakai user ini (langkah sekarang, atau +1 bila sudah terpakai).
   * Langkah dianggap terpakai hanya bila server menerimanya (`markUsed`).
   */
  function nextCode(s: Session) {
    return codeAt(secrets.get(s.user.id)!, nextStep(s));
  }
  const nextStep = (s: Session) => Math.max(currentStep(), (usedStep.get(s.user.id) ?? 0) + 1);
  const markUsed = (s: Session) => usedStep.set(s.user.id, nextStep(s));

  function startTrip(s: Session, over: Record<string, unknown> = {}) {
    return http()
      .post('/api/v1/trips')
      .set(s.auth)
      .send({
        id: uuidv7(),
        memberIds: [],
        cashKeeperId: s.user.id,
        startedAt: new Date().toISOString(),
        ...over,
      });
  }

  function pickup(s: Session, tripId: string, boxId: string, over: Record<string, unknown> = {}) {
    return http()
      .post(`/api/v1/trips/${tripId}/pickups`)
      .set(s.auth)
      .send({ id: uuidv7(), boxId, pickedAt: new Date().toISOString(), condition: 'NORMAL', ...over });
  }

  async function finish(s: Session, tripId: string, expected = 200) {
    const afterPhotoMediaId = await uploadPhoto(app, s.auth, { purpose: 'CASH_AFTER' });
    return http()
      .post(`/api/v1/trips/${tripId}/finish`)
      .set(s.auth)
      .send({ afterPhotoMediaId, endedAt: new Date().toISOString() })
      .expect(expected);
  }

  /** Satu perjalanan lengkap (mulai → 1 kotak → selesai). */
  async function fullTrip(s: Session, over: Record<string, unknown> = {}) {
    const t = await startTrip(s, over).expect(200);
    const box = await makeBox();
    await pickup(s, t.body.data.id, box.id).expect(200);
    await finish(s, t.body.data.id, 200);
    return t.body.data.id as string;
  }

  /** expected = null: status tidak dicek (untuk uji konkurensi). */
  async function count(
    s: Session,
    cycleId: string,
    amount: number,
    over: Record<string, unknown> = {},
    expected: number | null = 200,
  ) {
    const photoMediaId = await uploadPhoto(app, s.auth, { purpose: 'COUNTING' });
    const res = await http()
      .post('/api/v1/countings')
      .set(s.auth)
      .send({ cashCycleId: cycleId, countedAmount: amount, photoMediaId, totpCode: nextCode(s), ...over });
    if (res.status === 200 && !over.totpCode) markUsed(s);
    if (expected !== null) expect(res.status).toBe(expected);
    return res;
  }

  it('siklus penuh: 2 perjalanan → penghitungan → batch STR (BR-04, BR-05, BR-09, FR-CNT-005)', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    await enableTotp(tl);

    // Kas kosong → foto sebelum dilewati (CASH_EMPTY).
    const req1 = await http()
      .get(`/api/v1/trips/start-requirements?cashKeeperId=${tl.user.id}`)
      .set(tl.auth)
      .expect(200);
    expect(req1.body.data.beforePhotoRequired).toBe(false);
    const t1 = await startTrip(tl).expect(200);
    expect(t1.body.data).toMatchObject({ status: 'IN_PROGRESS', beforePhotoSkippedReason: 'CASH_EMPTY' });
    expect(t1.body.data.code).toMatch(/^PJL-\d{6}-\d{2,}$/);

    const near = spot();
    const b1 = await makeBox(near);
    const b2 = await makeBox(near);
    await pickup(tl, t1.body.data.id, b1.id, north(near, 10)).expect(200);
    const far = await pickup(tl, t1.body.data.id, b2.id, north(near, 500)).expect(200);
    expect(far.body.data.isDistanceFlagged).toBe(true); // BR-26
    expect(await prisma.alert.count({ where: { ruleCode: 'N09', entityId: far.body.data.id } })).toBe(1);
    expect((await prisma.box.findUnique({ where: { id: b1.id } }))!.lastPickedAt).not.toBeNull(); // F-MAP-02

    await finish(tl, t1.body.data.id, 200);
    const afterFinish = await http().get(`/api/v1/trips/${t1.body.data.id}`).set(tl.auth).expect(200);
    expect(afterFinish.body.data.status).toBe('IN_CASH');
    expect(afterFinish.body.data.cashCycleId).toBeTruthy();

    // Skenario #1: kas berisi → foto sebelum wajib.
    const req2 = await http()
      .get(`/api/v1/trips/start-requirements?cashKeeperId=${tl.user.id}`)
      .set(tl.auth)
      .expect(200);
    expect(req2.body.data.beforePhotoRequired).toBe(true);
    const noPhoto = await startTrip(tl).expect(422);
    expect(noPhoto.body.error.code).toBe('TRIP_BEFORE_PHOTO_REQUIRED');
    const before = await uploadPhoto(app, tl.auth, { purpose: 'CASH_BEFORE' });
    const t2 = await fullTrip(tl, { beforePhotoMediaId: before });

    // Skenario #2: masih ada perjalanan berjalan → tidak bisa menghitung.
    const t3 = await startTrip(tl, {
      beforePhotoMediaId: await uploadPhoto(app, tl.auth, { purpose: 'CASH_BEFORE' }),
    }).expect(200);
    const cash = await http().get('/api/v1/cash/me').set(tl.auth).expect(200);
    const cycleId = cash.body.data.cycle.id;
    expect(cash.body.data.cycle).toMatchObject({
      tripCount: 2,
      boxCount: 3,
      canCount: false,
      activeTripCount: 1,
    });
    const blocked = await count(tl, cycleId, 1_000_000, {}, 409);
    expect(blocked.body.error.code).toBe('CYCLE_HAS_ACTIVE_TRIP');
    await http()
      .post(`/api/v1/trips/${t3.body.data.id}/cancel`)
      .set(tl.auth)
      .send({ reason: 'Hujan' })
      .expect(200);

    // FR-CNT-003
    const mismatch = await count(tl, cycleId, 1_000_000, { denominations: { '100000': 5 } }, 422);
    expect(mismatch.body.error.code).toBe('DENOMINATION_MISMATCH');

    // Galeri: sesudah n ↔ sebelum n+1 (FR-CASH-002).
    const gallery = await http().get(`/api/v1/cash/cycles/${cycleId}/gallery`).set(tl.auth).expect(200);
    expect(
      gallery.body.data.map((g: { kind: string; note: string | null }) => `${g.kind}:${g.note ?? ''}`),
    ).toEqual(['BEFORE:CASH_EMPTY', 'AFTER:', 'BEFORE:', 'AFTER:']);

    const ok = await count(tl, cycleId, 1_250_000, { denominations: { '100000': 12, '50000': 1 } }, 200);
    const batch = ok.body.data.batch;
    expect(ok.body.data.status).toBe('DONE');
    expect(batch).toMatchObject({
      status: 'HELD',
      countedAmount: 1_250_000,
      currentAmount: 1_250_000,
      boxCount: 3,
      avgPerBox: 416_666,
      tripCount: 2,
    });
    expect(batch.code).toMatch(/^STR-\d{4}-\d{4}$/);
    expect(batch.holder.id).toBe(tl.user.id);
    expect(batch.events).toEqual([expect.objectContaining({ event: 'CREATED', amountAfter: 1_250_000 })]);
    const trips = await prisma.trip.findMany({ where: { id: { in: [t1.body.data.id, t2] } } });
    expect(trips.every((t) => t.status === 'COUNTED')).toBe(true);
    expect((await prisma.cashCycle.findUnique({ where: { id: cycleId } }))!.status).toBe('COUNTED');

    const mine = await http().get('/api/v1/batches/mine').set(tl.auth).expect(200);
    expect(mine.body.data.map((b: { id: string }) => b.id)).toContain(batch.id);
    const cashAfter = await http().get('/api/v1/cash/me').set(tl.auth).expect(200);
    expect(cashAfter.body.data.cycle).toBeNull();
  });

  it('skenario #4: kode keamanan yang sudah dipakai ditolak di penghitungan (BR-12)', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    await enableTotp(tl);
    await fullTrip(tl);
    const cycle1 = (await http().get('/api/v1/cash/me').set(tl.auth)).body.data.cycle.id;
    const code = nextCode(tl);
    await count(tl, cycle1, 50_000, { totpCode: code }, 200);
    markUsed(tl);

    await fullTrip(tl);
    const cycle2 = (await http().get('/api/v1/cash/me').set(tl.auth)).body.data.cycle.id;
    const replay = await count(tl, cycle2, 60_000, { totpCode: code }, 422);
    expect(replay.body.error.code).toBe('TOTP_REPLAYED');
  });

  it('tim lapangan tanpa kode keamanan diarahkan setup dulu (FR-AUTH-014)', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    await fullTrip(tl);
    const cycleId = (await http().get('/api/v1/cash/me').set(tl.auth)).body.data.cycle.id;
    const res = await http()
      .post('/api/v1/countings')
      .set(tl.auth)
      .send({
        cashCycleId: cycleId,
        countedAmount: 10_000,
        photoMediaId: await uploadPhoto(app, tl.auth, { purpose: 'COUNTING' }),
        totpCode: '123456',
      })
      .expect(403);
    expect(res.body.error.code).toBe('TOTP_SETUP_REQUIRED');
  });

  it('BR-08 satu perjalanan aktif, kirim ulang aman, BR-07 kotak sekali per perjalanan, batal hanya tanpa pengambilan', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const body = {
      id: uuidv7(),
      memberIds: [],
      cashKeeperId: tl.user.id,
      startedAt: new Date().toISOString(),
    };
    const first = await http().post('/api/v1/trips').set(tl.auth).send(body).expect(200);
    const again = await http().post('/api/v1/trips').set(tl.auth).send(body).expect(200);
    expect(again.body.data.code).toBe(first.body.data.code);
    const second = await startTrip(tl).expect(409);
    expect(second.body.error.code).toBe('TRIP_ALREADY_ACTIVE');

    const box = await makeBox();
    const p = { id: uuidv7(), boxId: box.id, pickedAt: new Date().toISOString(), condition: 'NORMAL' };
    await http().post(`/api/v1/trips/${body.id}/pickups`).set(tl.auth).send(p).expect(200);
    await http().post(`/api/v1/trips/${body.id}/pickups`).set(tl.auth).send(p).expect(200); // kiriman ulang
    const dup = await pickup(tl, body.id, box.id).expect(409);
    expect(dup.body.error.code).toBe('PICKUP_DUPLICATE');

    const cancel = await http().post(`/api/v1/trips/${body.id}/cancel`).set(tl.auth).send({}).expect(409);
    expect(cancel.body.error.code).toBe('TRIP_HAS_PICKUPS');
    await http()
      .delete(`/api/v1/trips/${body.id}/pickups/${p.id}`)
      .set(tl.auth)
      .send({ reason: 'Salah pilih kotak' })
      .expect(200);
    await pickup(tl, body.id, box.id).expect(200); // boleh dicatat lagi setelah dihapus
    const noAfter = await http()
      .post(`/api/v1/trips/${body.id}/finish`)
      .set(tl.auth)
      .send({
        afterPhotoMediaId: await uploadPhoto(app, tl.auth, { purpose: 'CASH_BEFORE' }),
        endedAt: new Date().toISOString(),
      })
      .expect(400);
    expect(noAfter.body.error.code).toBe('VALIDATION_ERROR'); // foto salah jenis
    await finish(tl, body.id, 200);
    const locked = await pickup(tl, body.id, (await makeBox()).id).expect(409);
    expect(locked.body.error.code).toBe('TRIP_NOT_EDITABLE');
  });

  it('dibuat tanpa sinyal tanpa foto sebelum padahal wajib → diterima, ditandai, peringatan N15 (SRS §11.1)', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    await fullTrip(tl);
    const res = await startTrip(tl, { createdOffline: true }).expect(200);
    expect(res.body.data.beforePhotoMissingFlag).toBe(true);
    expect(await prisma.alert.count({ where: { ruleCode: 'N15', entityId: res.body.data.id } })).toBe(1);
  });

  it('lokasi palsu → pengambilan diterima, ditandai, peringatan N10 (BR-28)', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const t = await startTrip(tl).expect(200);
    const res = await pickup(tl, t.body.data.id, (await makeBox()).id, { isMockLocation: true }).expect(200);
    expect(res.body.data.isMockLocation).toBe(true);
    expect(await prisma.alert.count({ where: { ruleCode: 'N10', entityId: res.body.data.id } })).toBe(1);
  });

  it('konkurensi: dua mulai perjalanan bersamaan → hanya satu aktif (BR-08)', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const results = await Promise.all([startTrip(tl), startTrip(tl), startTrip(tl)]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(
      results.filter((r) => r.status === 409).every((r) => r.body.error.code === 'TRIP_ALREADY_ACTIVE'),
    ).toBe(true);
    expect(await prisma.trip.count({ where: { tripHolderId: tl.user.id, status: 'IN_PROGRESS' } })).toBe(1);
  });

  it('konkurensi: dua penghitungan bersamaan pada siklus sama → tepat satu batch (BR-09)', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    await enableTotp(tl);
    await fullTrip(tl);
    const cycleId = (await http().get('/api/v1/cash/me').set(tl.auth)).body.data.cycle.id;
    const [a, b] = await Promise.all([
      count(tl, cycleId, 70_000, {}, null),
      count(tl, cycleId, 70_000, {}, null),
    ]);
    expect([a.status, b.status].filter((s) => s === 200)).toHaveLength(1);
    expect(await prisma.batch.count({ where: { cashCycleId: cycleId } })).toBe(1);
  });

  it('skenario #13/#14: SA di Android memakai izin mode; ganti mode tidak membatalkan perjalanan', async () => {
    const sa = await loginAs(app, 'SUPER_ADMIN', 'ANDROID', { mode: 'TREASURER' });
    const denied = await startTrip(sa).expect(403);
    expect(denied.body.error.code).toBe('FORBIDDEN');

    await http().put('/api/v1/auth/mode').set(sa.auth).send({ mode: 'FIELD_TEAM' }).expect(200);
    const t = await startTrip(sa).expect(200);
    await pickup(sa, t.body.data.id, (await makeBox()).id).expect(200);
    await http().put('/api/v1/auth/mode').set(sa.auth).send({ mode: 'TREASURER' }).expect(200);
    expect((await prisma.trip.findUnique({ where: { id: t.body.data.id } }))!.status).toBe('IN_PROGRESS');
    await http().put('/api/v1/auth/mode').set(sa.auth).send({ mode: 'FIELD_TEAM' }).expect(200);
    await finish(sa, t.body.data.id, 200);
    const audit = await prisma.auditLog.findFirst({
      where: { action: 'TRIP_FINISHED', entityId: t.body.data.id },
    });
    expect(audit!.actingMode).toBe('FIELD_TEAM');

    const web = await loginAs(app, 'SUPER_ADMIN', 'WEB');
    const fromWeb = await startTrip(web).expect(403);
    expect(fromWeb.body.error.code).toBe('FORBIDDEN'); // web SA bukan tim lapangan
  });

  it('pindah kas ke user yang sudah punya siklus terbuka → digabung (FR-CASH-004)', async () => {
    const a = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const b = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    await fullTrip(a);
    await fullTrip(b);
    const cycleA = (await http().get('/api/v1/cash/me').set(a.auth)).body.data.cycle.id;
    const cycleB = (await http().get('/api/v1/cash/me').set(b.auth)).body.data.cycle.id;

    await http()
      .post(`/api/v1/cash/cycles/${cycleA}/transfer`)
      .set(a.auth)
      .send({ toUserId: b.user.id })
      .expect(200);
    const dupReq = await http()
      .post(`/api/v1/cash/cycles/${cycleA}/transfer`)
      .set(a.auth)
      .send({ toUserId: b.user.id })
      .expect(409);
    expect(dupReq.body.error.code).toBe('CASH_TRANSFER_PENDING');

    const incoming = (await http().get('/api/v1/cash/me').set(b.auth)).body.data.incomingTransfers;
    expect(incoming).toHaveLength(1);
    const noPhoto = await http()
      .post(`/api/v1/cash/transfers/${incoming[0].eventId}/respond`)
      .set(b.auth)
      .send({ decision: 'ACCEPT' })
      .expect(400);
    expect(noPhoto.body.error.code).toBe('VALIDATION_ERROR');
    const res = await http()
      .post(`/api/v1/cash/transfers/${incoming[0].eventId}/respond`)
      .set(b.auth)
      .send({
        decision: 'ACCEPT',
        photoMediaId: await uploadPhoto(app, b.auth, { purpose: 'CASH_TRANSFER' }),
      })
      .expect(200);
    expect(res.body.data).toMatchObject({ id: cycleB, tripCount: 2 });
    expect((await prisma.cashCycle.findUnique({ where: { id: cycleA } }))!).toMatchObject({
      status: 'MERGED',
      mergedIntoId: cycleB,
    });
    expect((await http().get('/api/v1/cash/me').set(a.auth)).body.data.cycle).toBeNull();
  });

  it('BR-22: user yang memegang batch tidak bisa dinonaktifkan; reset kode keamanan dengan alasan (F-USR-04, N14)', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    await enableTotp(tl);
    await fullTrip(tl);
    const cycleId = (await http().get('/api/v1/cash/me').set(tl.auth)).body.data.cycle.id;
    const batch = (await count(tl, cycleId, 30_000, {}, 200)).body.data.batch;
    const sa = await loginAs(app, 'SUPER_ADMIN', 'WEB');

    const deact = await http().post(`/api/v1/users/${tl.user.id}/deactivate`).set(sa.auth).expect(409);
    expect(deact.body.error.code).toBe('USER_HOLDS_FUNDS');

    const noReason = await http()
      .post(`/api/v1/users/${tl.user.id}/reset-totp`)
      .set(sa.auth)
      .send({})
      .expect(400);
    expect(noReason.body.error.code).toBe('VALIDATION_ERROR');
    const reset = await http()
      .post(`/api/v1/users/${tl.user.id}/reset-totp`)
      .set(sa.auth)
      .send({ reason: 'HP hilang' })
      .expect(200);
    expect(reset.body.data.totpEnabled).toBe(false);
    expect(await prisma.notification.count({ where: { userId: tl.user.id, type: 'TOTP_RESET' } })).toBe(1);
    const devices = await http().get(`/api/v1/users/${tl.user.id}/devices`).set(sa.auth).expect(200);
    expect(devices.body.data.every((d: { revokedAt: string | null }) => d.revokedAt)).toBe(true);

    // Foto bukti dana: bendahara boleh melihat, tim lapangan lain tidak.
    const bnd = await loginAs(app, 'TREASURER', 'WEB');
    await http().get(`/api/v1/media/${batch.countingPhotoMediaId}/url`).set(bnd.auth).expect(200);
    const other = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    await http().get(`/api/v1/media/${batch.countingPhotoMediaId}/url`).set(other.auth).expect(403);
    await http().get(`/api/v1/batches/${batch.id}`).set(other.auth).expect(404);
  });

  it('saksi penghitungan: batch terbentuk setelah saksi memasukkan kodenya (FR-CNT-004)', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const witness = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    await enableTotp(tl);
    await enableTotp(witness);
    await fullTrip(tl);
    const cycleId = (await http().get('/api/v1/cash/me').set(tl.auth)).body.data.cycle.id;
    const res = await count(tl, cycleId, 40_000, { witnessId: witness.user.id }, 200);
    expect(res.body.data).toMatchObject({ status: 'AWAITING_WITNESS', batch: null });
    expect(await prisma.batch.count({ where: { cashCycleId: cycleId } })).toBe(0);
    // Status penghitungan hanya untuk penghitung & saksi (tim lapangan lain tidak melihatnya).
    const outsider = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    await http().get(`/api/v1/countings/${res.body.data.id}`).set(outsider.auth).expect(404);
    await http().get(`/api/v1/countings/${res.body.data.id}`).set(witness.auth).expect(200);

    const wrong = await http()
      .post(`/api/v1/countings/${res.body.data.id}/witness-confirm`)
      .set(tl.auth)
      .send({ totpCode: nextCode(tl) })
      .expect(403);
    expect(wrong.body.error.code).toBe('FORBIDDEN');
    const ok = await http()
      .post(`/api/v1/countings/${res.body.data.id}/witness-confirm`)
      .set(witness.auth)
      .send({ totpCode: nextCode(witness) })
      .expect(200);
    expect(ok.body.data.status).toBe('DONE');
    expect(ok.body.data.batch).toMatchObject({ countedAmount: 40_000, holder: { id: tl.user.id } });
    expect(ok.body.data.batch.witness.id).toBe(witness.user.id);
    await http().get(`/api/v1/countings/${res.body.data.id}`).set(outsider.auth).expect(404);
    expect(
      (await http().get(`/api/v1/countings/${res.body.data.id}`).set(tl.auth).expect(200)).body.data.status,
    ).toBe('DONE');
  });

  it('master tim: buat, ganti anggota & pemegang default (W15, F-TRP-01)', async () => {
    const sa = await loginAs(app, 'SUPER_ADMIN', 'WEB');
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => loginAs(app, 'FIELD_TEAM', 'ANDROID')));
    const created = await http()
      .post('/api/v1/teams')
      .set(sa.auth)
      .send({
        name: 'Tim Uji',
        defaultCashKeeperId: a.user.id,
        members: [{ userId: a.user.id, isDefaultTripHolder: true }, { userId: b.user.id }],
      })
      .expect(201);
    const bnd = await loginAs(app, 'TREASURER', 'WEB');
    const bad = await http()
      .post('/api/v1/teams')
      .set(sa.auth)
      .send({ name: 'Tim Salah', members: [{ userId: bnd.user.id }] })
      .expect(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');

    const updated = await http()
      .patch(`/api/v1/teams/${created.body.data.id}`)
      .set(sa.auth)
      .send({ members: [{ userId: b.user.id, isDefaultTripHolder: true }, { userId: c.user.id }] })
      .expect(200);
    expect(updated.body.data.members.map((m: { id: string }) => m.id).sort()).toEqual(
      [b.user.id, c.user.id].sort(),
    );
    expect(
      updated.body.data.members.find((m: { isDefaultTripHolder: boolean }) => m.isDefaultTripHolder).id,
    ).toBe(b.user.id);
    const mine = await http().get('/api/v1/teams?mine=true').set(c.auth).expect(200);
    expect(mine.body.data.map((t: { id: string }) => t.id)).toContain(created.body.data.id);
  });
});
