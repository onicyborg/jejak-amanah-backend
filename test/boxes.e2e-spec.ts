import { type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { uuidv7 } from '../src/common/ids/uuidv7';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { uploadPhoto } from './factories/media';
import { loginAs } from './factories/session';
import { createTestApp } from './helpers';

const letters = (n: number) =>
  Array.from({ length: n }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');
// Titik acak di sekitar Balikpapan, jauh dari titik tes lain (≈ kilometer).
const spot = () => ({ lat: -1.0 - Math.random() * 0.8, lng: 116.5 + Math.random() * 0.8 });
// Geser ±meter ke utara.
const north = (p: { lat: number; lng: number }, m: number) => ({ lat: p.lat + m / 111_320, lng: p.lng });

describe('Kotak amal + sinkron (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tl: Awaited<ReturnType<typeof loginAs>>;
  let sa: Awaited<ReturnType<typeof loginAs>>;
  let areaId: string;
  let areaCode: string;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    sa = await loginAs(app, 'SUPER_ADMIN', 'WEB');
    areaCode = letters(6);
    areaId = (await prisma.area.create({ data: { code: areaCode, name: `Area ${areaCode}` } })).id;
  });
  afterAll(() => app.close());

  async function boxBody(over: Record<string, unknown> = {}, who = tl) {
    const p = spot();
    return {
      id: uuidv7(),
      placeName: 'Masjid Uji',
      areaId,
      ...p,
      gpsAccuracyM: 6,
      photos: [
        { kind: 'POSITION', mediaId: await uploadPhoto(app, who.auth) },
        { kind: 'STOREFRONT', mediaId: await uploadPhoto(app, who.auth) },
      ],
      ...over,
    };
  }

  it('tambah kotak: kode otomatis JA-{AREA}-{NNNN}, kirim ulang id sama tidak membuat dobel (BR-30, FR-BOX-002)', async () => {
    const body = await boxBody();
    const res = await http().post('/api/v1/boxes').set(tl.auth).send(body).expect(201);
    expect(res.body.data).toMatchObject({
      code: `JA-${areaCode}-0001`,
      status: 'ACTIVE',
      placement: { placedBy: { id: tl.user.id } },
    });
    expect(res.body.data.photos).toHaveLength(2);
    const again = await http().post('/api/v1/boxes').set(tl.auth).send(body).expect(200);
    expect(again.body.data.id).toBe(body.id);
    expect(await prisma.box.count({ where: { id: body.id } })).toBe(1);
    const hist = await http().get(`/api/v1/boxes/${body.id}/history`).set(tl.auth).expect(200);
    expect(hist.body.data.map((h: { changeType: string }) => h.changeType)).toEqual(['PLACED', 'CREATED']);
  });

  it('kode lama dari catatan kertas dipakai apa adanya dan tetap unik (D4)', async () => {
    const code = `LAMA-${letters(4)}`;
    const res = await http()
      .post('/api/v1/boxes')
      .set(tl.auth)
      .send(await boxBody({ code: code.toLowerCase() }))
      .expect(201);
    expect(res.body.data.code).toBe(code);
    const dup = await http()
      .post('/api/v1/boxes')
      .set(tl.auth)
      .send(await boxBody({ code }));
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('ALREADY_EXISTS');
  });

  it('foto wajib: posisi + tampak depan; foto bekas kotak lain ditolak (FR-BOX-009)', async () => {
    const body = await boxBody();
    const noFront = await http()
      .post('/api/v1/boxes')
      .set(tl.auth)
      .send({ ...body, photos: [body.photos[0], { kind: 'CLOSEUP', mediaId: body.photos[1].mediaId }] });
    expect(noFront.status).toBe(400);
    await http().post('/api/v1/boxes').set(tl.auth).send(body).expect(201);
    const reuse = await http()
      .post('/api/v1/boxes')
      .set(tl.auth)
      .send({ ...(await boxBody()), photos: body.photos });
    expect(reuse.body.error.code).toBe('MEDIA_ALREADY_USED');
    const notMine = await http()
      .post('/api/v1/boxes')
      .set(sa.auth)
      .send({ ...(await boxBody({}, sa)), photos: (await boxBody()).photos });
    expect(notMine.status).toBe(403);
  });

  it('skenario #10: kotak baru < radius duplikat dari kotak aktif → wajib alasan (BR-25)', async () => {
    const first = await boxBody();
    await http().post('/api/v1/boxes').set(tl.auth).send(first).expect(201);
    const near = north(first, 12);
    const check = await http()
      .get(`/api/v1/boxes/duplicates?lat=${near.lat}&lng=${near.lng}`)
      .set(tl.auth)
      .expect(200);
    expect(check.body).toMatchObject({ radiusM: 20, data: [{ id: first.id }] });
    expect(check.body.data[0].distanceM).toBeGreaterThan(10);
    expect(check.body.data[0].distanceM).toBeLessThan(14);

    const second = await boxBody(near);
    const blocked = await http().post('/api/v1/boxes').set(tl.auth).send(second).expect(422);
    expect(blocked.body.error).toMatchObject({
      code: 'DUPLICATE_REASON_REQUIRED',
      details: { duplicates: [{ id: first.id }] },
    });
    const ok = await http()
      .post('/api/v1/boxes')
      .set(tl.auth)
      .send({ ...second, duplicateOverrideReason: 'Kotak kedua di lantai 2' })
      .expect(201);
    expect(ok.body.data.duplicateOverrideReason).toBe('Kotak kedua di lantai 2');

    // 25 m ke selatan: di luar radius dari kedua kotak, tidak dianggap duplikat.
    await http()
      .post('/api/v1/boxes')
      .set(tl.auth)
      .send(await boxBody(north(first, -25)))
      .expect(201);
  });

  it('10 kotak bersamaan di area yang sama → kode otomatis tetap unik dan berurutan (BR-30)', async () => {
    const code = letters(6);
    const area = await prisma.area.create({ data: { code, name: 'Paralel' } });
    const bodies = await Promise.all(Array.from({ length: 10 }, () => boxBody({ areaId: area.id })));
    const res = await Promise.all(bodies.map((b) => http().post('/api/v1/boxes').set(tl.auth).send(b)));
    expect(res.map((r) => r.status)).toEqual(Array(10).fill(201));
    const codes = res.map((r) => r.body.data.code).sort();
    expect(codes).toEqual(
      Array.from({ length: 10 }, (_, i) => `JA-${code}-${String(i + 1).padStart(4, '0')}`),
    );
  });

  it('koreksi lokasi → LOCATION_CHANGED (penempatan ikut berubah); kotak terpasang tidak bisa diubah statusnya (FR-BOX-007/008)', async () => {
    const body = await boxBody();
    await http().post('/api/v1/boxes').set(tl.auth).send(body).expect(201);
    const moved = north(body, 40);
    await http()
      .patch(`/api/v1/boxes/${body.id}`)
      .set(tl.auth)
      .send({ ...moved, landmark: 'Depan toko' })
      .expect(200);
    await http().post(`/api/v1/boxes/${body.id}/status`).set(tl.auth).send({ status: 'DAMAGED' }).expect(400);
    const placed = await http()
      .post(`/api/v1/boxes/${body.id}/status`)
      .set(tl.auth)
      .send({ status: 'DAMAGED', note: 'Gembok rusak' })
      .expect(409);
    expect(placed.body.error.code).toBe('BOX_ALREADY_PLACED');

    const hist = await http().get(`/api/v1/boxes/${body.id}/history`).set(tl.auth).expect(200);
    expect(hist.body.data.map((h: { changeType: string }) => h.changeType)).toEqual([
      'LOCATION_CHANGED',
      'PLACED',
      'CREATED',
    ]);
    const [p] = (await http().get(`/api/v1/boxes/${body.id}/placements`).set(tl.auth).expect(200)).body.data;
    expect(p).toMatchObject({ landmark: 'Depan toko', removedAt: null });
    expect(p.lat).toBeCloseTo(moved.lat, 6);
    const loc = hist.body.data[0];
    expect(loc.after).toMatchObject({ landmark: 'Depan toko' });
    expect(loc.before.lat).toBeCloseTo(body.lat, 6);
    expect(
      await prisma.$queryRaw<
        { ok: boolean }[]
      >`SELECT ST_DWithin(geog, ST_MakePoint(${moved.lng}, ${moved.lat})::geography, 0.5) AS ok FROM boxes WHERE id = ${body.id}::uuid`,
    ).toEqual([{ ok: true }]);
  });

  it('ganti foto wajib: foto lama dinonaktifkan, bukan dihapus; kode hanya bisa diubah SA', async () => {
    const body = await boxBody();
    await http().post('/api/v1/boxes').set(tl.auth).send(body).expect(201);
    const newPos = await uploadPhoto(app, tl.auth);
    const res = await http()
      .post(`/api/v1/boxes/${body.id}/photos`)
      .set(tl.auth)
      .send({ kind: 'POSITION', mediaId: newPos })
      .expect(200);
    expect(res.body.data.photos.find((p: { kind: string }) => p.kind === 'POSITION').mediaId).toBe(newPos);
    expect(await prisma.boxPhoto.count({ where: { boxId: body.id } })).toBe(3);
    expect(await prisma.boxPhoto.count({ where: { boxId: body.id, isActive: true } })).toBe(2);
    await http().patch(`/api/v1/boxes/${body.id}`).set(tl.auth).send({ code: 'GANTI-1' }).expect(403);
  });

  it('bendahara hanya melihat (peta), tidak bisa menambah kotak; peta bisa dibatasi bbox', async () => {
    const bnd = await loginAs(app, 'TREASURER', 'ANDROID');
    const body = await boxBody();
    await http().post('/api/v1/boxes').set(bnd.auth).send(body).expect(403);
    await http().post('/api/v1/boxes').set(tl.auth).send(body).expect(201);
    const bbox = `${body.lng - 0.001},${body.lat - 0.001},${body.lng + 0.001},${body.lat + 0.001}`;
    const map = await http().get(`/api/v1/boxes/map?bbox=${bbox}`).set(bnd.auth).expect(200);
    expect(map.body.data.map((b: { id: string }) => b.id)).toContain(body.id);
    expect(map.body.data[0].thumbMediaId).toBeDefined();
  });

  it('sinkron: opId sama diproses sekali; pull mengembalikan perubahan sejak kursor (SRS §11.2)', async () => {
    const start = await http().get('/api/v1/sync/pull').set(tl.auth).expect(200);
    let cursor = start.body.data.nextCursor;
    while ((await http().get(`/api/v1/sync/pull?since=${cursor}`).set(tl.auth)).body.data.hasMore) {
      cursor = (await http().get(`/api/v1/sync/pull?since=${cursor}`).set(tl.auth)).body.data.nextCursor;
    }
    const latest = await http().get(`/api/v1/sync/pull?since=${cursor}`).set(tl.auth).expect(200);
    cursor = latest.body.data.nextCursor;

    const body = await boxBody();
    const ops = [
      { opId: uuidv7(), entity: 'box', action: 'create', payload: body },
      {
        opId: uuidv7(),
        entity: 'box',
        action: 'update',
        entityId: body.id,
        payload: { landmark: 'Samping pos ronda' },
      },
      { opId: uuidv7(), entity: 'box', action: 'status', entityId: body.id, payload: { status: 'ACTIVE' } },
    ];
    const first = await http().post('/api/v1/sync/push').set(tl.auth).send({ ops }).expect(200);
    expect(first.body.data.map((r: { status: string }) => r.status)).toEqual(['OK', 'OK', 'ERROR']);
    expect(first.body.data[2]).toMatchObject({ retryable: false, error: { code: 'VALIDATION_ERROR' } });
    const again = await http().post('/api/v1/sync/push').set(tl.auth).send({ ops }).expect(200);
    expect(again.body.data).toEqual(first.body.data);
    expect(await prisma.boxHistory.count({ where: { boxId: body.id } })).toBe(3); // CREATED, PLACED, UPDATED

    const pulled = await http().get(`/api/v1/sync/pull?since=${cursor}`).set(tl.auth).expect(200);
    expect(pulled.body.data.boxes.map((b: { id: string }) => b.id)).toContain(body.id);
    expect(pulled.body.data.areas.length).toBeGreaterThan(0);

    const web = await http().post('/api/v1/sync/push').set(sa.auth).send({ ops: [] });
    expect(web.body.error.code).toBe('PLATFORM_NOT_ALLOWED');
  });

  it('stiker QR (PDF) dan export CSV untuk SA web; statistik pendataan', async () => {
    const pdf = await http()
      .post('/api/v1/boxes/qr-sheet')
      .set(sa.auth)
      .send({ areaId })
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

    const csv = await http().get(`/api/v1/boxes/export.csv?areaId=${areaId}`).set(sa.auth).expect(200);
    expect(csv.text).toContain(`JA-${areaCode}-0001`);
    const stats = await http().get('/api/v1/boxes/stats').set(tl.auth).expect(200);
    expect(stats.body.data.total).toBeGreaterThan(0);
    expect(stats.body.data.byArea.find((a: { code: string }) => a.code === areaCode).count).toBeGreaterThan(
      3,
    );
  });

  // ---- kotak vs penempatan (gudang, pasang, tarik, pindah) ----

  function startTrip(s = tl) {
    return http()
      .post('/api/v1/trips')
      .set(s.auth)
      .send({ id: uuidv7(), memberIds: [], cashKeeperId: s.user.id, startedAt: new Date().toISOString() })
      .expect(200)
      .then((r) => r.body.data.id as string);
  }
  async function endTrips(s = tl) {
    await prisma.trip.updateMany({
      where: { tripHolderId: s.user.id, status: 'IN_PROGRESS' },
      data: { status: 'CANCELLED' },
    });
  }
  const pickupBody = (over: Record<string, unknown> = {}) => ({
    id: uuidv7(),
    pickedAt: new Date().toISOString(),
    condition: 'NORMAL',
    ...over,
  });
  async function placeBody(over: Record<string, unknown> = {}) {
    const { id: _id, ...rest } = await boxBody(over);
    void _id;
    return { placementId: uuidv7(), ...rest };
  }

  it('kotak gudang: tanpa lokasi → STORED, area boleh kosong asal kode diisi, tidak tampil di peta', async () => {
    const pic = await loginAs(app, 'TREASURER', 'WEB');
    const noCode = await http().post('/api/v1/boxes').set(tl.auth).send({ id: uuidv7() }).expect(400);
    expect(noCode.body.error.code).toBe('VALIDATION_ERROR');
    const code = `GDG-${letters(5)}`;
    const res = await http()
      .post('/api/v1/boxes')
      .set(tl.auth)
      .send({ id: uuidv7(), code, picUserId: pic.user.id, boxType: 'MEDIUM' })
      .expect(201);
    expect(res.body.data).toMatchObject({
      code,
      status: 'STORED',
      area: null,
      placement: null,
      lat: null,
      pic: { id: pic.user.id },
      photos: [],
    });
    // Dengan area tanpa kode: kode otomatis tetap jalan.
    const auto = await http().post('/api/v1/boxes').set(tl.auth).send({ id: uuidv7(), areaId }).expect(201);
    expect(auto.body.data.code).toMatch(new RegExp(`^JA-${areaCode}-\\d{4}$`));
    // Kotak gudang tidak bisa diberi titik lewat ubah data; harus "pasang".
    const patch = await http()
      .patch(`/api/v1/boxes/${res.body.data.id}`)
      .set(tl.auth)
      .send(spot())
      .expect(409);
    expect(patch.body.error.code).toBe('BOX_NOT_PLACED');
    // Status manual boleh untuk kotak yang tidak terpasang, ACTIVE tidak.
    await http()
      .post(`/api/v1/boxes/${res.body.data.id}/status`)
      .set(tl.auth)
      .send({ status: 'ACTIVE', note: 'coba' })
      .expect(400);
    await http()
      .post(`/api/v1/boxes/${res.body.data.id}/status`)
      .set(tl.auth)
      .send({ status: 'DAMAGED', note: 'Engsel patah' })
      .expect(200);
    const map = await http().get('/api/v1/boxes/map').set(tl.auth).expect(200);
    expect(map.body.data.map((b: { id: string }) => b.id)).not.toContain(res.body.data.id);
    const list = await http().get(`/api/v1/boxes?picUserId=${pic.user.id}`).set(sa.auth).expect(200);
    expect(list.body.data.map((b: { id: string }) => b.id)).toEqual([res.body.data.id]);
    // PIC harus akun aktif.
    const bad = await http()
      .post('/api/v1/boxes')
      .set(tl.auth)
      .send({ id: uuidv7(), code: `X-${letters(5)}`, picUserId: uuidv7() });
    expect(bad.status).toBe(400);
  });

  it('pasang kotak gudang: wajib lokasi + foto, idempoten, hanya tim lapangan di Android', async () => {
    const created = await http()
      .post('/api/v1/boxes')
      .set(tl.auth)
      .send({ id: uuidv7(), code: `PSG-${letters(5)}` })
      .expect(201);
    const id = created.body.data.id;
    const body = await placeBody({ contactName: 'Pak Imam', contactPhone: '081200000001' });
    await http().post(`/api/v1/boxes/${id}/place`).set(sa.auth).send(body).expect(403);
    await http()
      .post(`/api/v1/boxes/${id}/place`)
      .set(tl.auth)
      .send({ ...body, photos: body.photos.slice(0, 1) })
      .expect(400);
    const res = await http().post(`/api/v1/boxes/${id}/place`).set(tl.auth).send(body).expect(200);
    expect(res.body.data).toMatchObject({
      status: 'ACTIVE',
      placeName: 'Masjid Uji',
      area: { id: areaId },
      contactName: 'Pak Imam',
      placement: { id: body.placementId },
    });
    expect(res.body.data.installedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await http().post(`/api/v1/boxes/${id}/place`).set(tl.auth).send(body).expect(200); // kiriman ulang
    const twice = await http()
      .post(`/api/v1/boxes/${id}/place`)
      .set(tl.auth)
      .send(await placeBody())
      .expect(409);
    expect(twice.body.error.code).toBe('BOX_ALREADY_PLACED');
    expect(await prisma.boxPhoto.count({ where: { boxId: id, placementId: body.placementId } })).toBe(2);
  });

  it('tarik kotak: wajib perjalanan aktif; isi masuk perjalanan, penempatan ditutup, kotak ke gudang', async () => {
    await endTrips();
    const body = await boxBody();
    await http().post('/api/v1/boxes').set(tl.auth).send(body).expect(201);
    const noTrip = await http()
      .post(`/api/v1/boxes/${body.id}/withdraw`)
      .set(tl.auth)
      .send({ reason: 'Tempat tutup', pickup: pickupBody() })
      .expect(409);
    expect(noTrip.body.error.code).toBe('ACTIVE_TRIP_REQUIRED');

    const tripId = await startTrip();
    const noPickup = await http()
      .post(`/api/v1/boxes/${body.id}/withdraw`)
      .set(tl.auth)
      .send({ reason: 'Tempat tutup' })
      .expect(400);
    expect(noPickup.body.error.code).toBe('VALIDATION_ERROR');
    const pk = pickupBody({ ...body, condition: 'PLACE_CLOSED' });
    const res = await http()
      .post(`/api/v1/boxes/${body.id}/withdraw`)
      .set(tl.auth)
      .send({
        reason: 'Tempat tutup permanen',
        pickup: { id: pk.id, pickedAt: pk.pickedAt, condition: pk.condition, lat: body.lat, lng: body.lng },
      })
      .expect(200);
    expect(res.body.data).toMatchObject({
      status: 'STORED',
      placement: null,
      lat: null,
      placeName: null,
      photos: [],
    });
    expect(res.body.data.code).toMatch(new RegExp(`^JA-${areaCode}-`));

    const pickup = await prisma.tripPickup.findUniqueOrThrow({ where: { id: pk.id } });
    expect(pickup).toMatchObject({ tripId, boxId: body.id, condition: 'PLACE_CLOSED' });
    const [pl] = (await http().get(`/api/v1/boxes/${body.id}/placements`).set(tl.auth).expect(200)).body.data;
    expect(pl).toMatchObject({
      removedReason: 'Tempat tutup permanen',
      removedTripId: tripId,
      pickupCount: 1,
    });
    expect(pickup.placementId).toBe(pl.id);
    const trip = await http().get(`/api/v1/trips/${tripId}`).set(tl.auth).expect(200);
    expect(trip.body.data.pickups[0]).toMatchObject({ boxId: body.id, boxPlaceName: 'Masjid Uji' });

    // Kotak gudang tidak dihitung duplikat: kotak baru di titik yang sama boleh tanpa alasan.
    await http()
      .post('/api/v1/boxes')
      .set(tl.auth)
      .send(await boxBody(north(body, 3)))
      .expect(201);
    // Kiriman ulang dari HP (jawaban pertama tidak sampai): aman, tidak menarik/mencatat dua kali.
    const again = await http()
      .post(`/api/v1/boxes/${body.id}/withdraw`)
      .set(tl.auth)
      .send({ reason: 'lagi' })
      .expect(200);
    expect(again.body.data).toMatchObject({ status: 'STORED', placement: null });
    const hist = await http().get(`/api/v1/boxes/${body.id}/history`).set(tl.auth).expect(200);
    expect(hist.body.data[0]).toMatchObject({ changeType: 'REMOVED', note: 'Tempat tutup permanen' });
    expect(hist.body.data.filter((h: { changeType: string }) => h.changeType === 'REMOVED')).toHaveLength(1);
    // Petugas lain (bukan penarik) tetap ditolak.
    const other = await http()
      .post(`/api/v1/boxes/${body.id}/withdraw`)
      .set((await loginAs(app, 'FIELD_TEAM', 'ANDROID')).auth)
      .send({ reason: 'lagi' });
    expect(other.status).toBe(409);
    await endTrips();
  });

  it('tarik kotak yang sudah diambil di perjalanan ini memakai pengambilan itu (tidak dobel)', async () => {
    await endTrips();
    const body = await boxBody();
    await http().post('/api/v1/boxes').set(tl.auth).send(body).expect(201);
    const tripId = await startTrip();
    const pk = pickupBody({ boxId: body.id });
    await http().post(`/api/v1/trips/${tripId}/pickups`).set(tl.auth).send(pk).expect(200);
    await http()
      .post(`/api/v1/boxes/${body.id}/withdraw`)
      .set(tl.auth)
      .send({ reason: 'Dibawa pulang' })
      .expect(200);
    expect(await prisma.tripPickup.count({ where: { tripId, boxId: body.id } })).toBe(1);
    expect((await prisma.boxPlacement.findFirstOrThrow({ where: { boxId: body.id } })).removedPickupId).toBe(
      pk.id,
    );
    await endTrips();
  });

  it('pindah kotak: kode tetap, area ikut penempatan baru, riwayat 2 penempatan; bendahara & web ditolak', async () => {
    await endTrips();
    const body = await boxBody();
    const created = await http().post('/api/v1/boxes').set(tl.auth).send(body).expect(201);
    const code2 = letters(6);
    const area2 = (await prisma.area.create({ data: { code: code2, name: `Area ${code2}` } })).id;
    const tripId = await startTrip();
    const move = {
      ...(await placeBody({ areaId: area2, placeName: 'Warung Baru' })),
      reason: 'Pindah ke warung',
      pickup: pickupBody(),
    };
    const bnd = await loginAs(app, 'TREASURER', 'ANDROID');
    await http().post(`/api/v1/boxes/${body.id}/move`).set(bnd.auth).send(move).expect(403);
    await http().post(`/api/v1/boxes/${body.id}/move`).set(sa.auth).send(move).expect(403);
    const res = await http().post(`/api/v1/boxes/${body.id}/move`).set(tl.auth).send(move).expect(200);
    expect(res.body.data).toMatchObject({
      code: created.body.data.code,
      status: 'ACTIVE',
      placeName: 'Warung Baru',
      area: { id: area2 },
      placement: { id: move.placementId },
    });
    await http().post(`/api/v1/boxes/${body.id}/move`).set(tl.auth).send(move).expect(200); // kiriman ulang
    const pls = (await http().get(`/api/v1/boxes/${body.id}/placements`).set(tl.auth).expect(200)).body.data;
    expect(
      pls.map((p: { placeName: string; removedAt: string | null }) => [p.placeName, !!p.removedAt]),
    ).toEqual([
      ['Warung Baru', false],
      ['Masjid Uji', true],
    ]);
    expect(pls[1].removedTripId).toBe(tripId);
    expect(
      await prisma.boxPhoto.count({
        where: { boxId: body.id, isActive: true, placementId: move.placementId },
      }),
    ).toBe(2);
    expect(await prisma.boxPhoto.count({ where: { boxId: body.id, isActive: true } })).toBe(2);
    await endTrips();
  });

  it('pindah ke titik dekat kotak lain tanpa alasan ditolak sebelum isi dicatat (BR-25)', async () => {
    await endTrips();
    const other = await boxBody();
    await http().post('/api/v1/boxes').set(tl.auth).send(other).expect(201);
    const body = await boxBody();
    await http().post('/api/v1/boxes').set(tl.auth).send(body).expect(201);
    const tripId = await startTrip();
    const move = { ...(await placeBody(north(other, 5))), reason: 'Pindah', pickup: pickupBody() };
    const res = await http().post(`/api/v1/boxes/${body.id}/move`).set(tl.auth).send(move).expect(422);
    expect(res.body.error.code).toBe('DUPLICATE_REASON_REQUIRED');
    expect(await prisma.tripPickup.count({ where: { tripId } })).toBe(0);
    expect((await prisma.box.findUniqueOrThrow({ where: { id: body.id } })).status).toBe('ACTIVE');
    await endTrips();
  });

  it('konkurensi: dua tarik bersamaan → hanya satu berhasil, satu penempatan ditutup', async () => {
    await endTrips();
    const body = await boxBody();
    await http().post('/api/v1/boxes').set(tl.auth).send(body).expect(201);
    await startTrip();
    const res = await Promise.all(
      [0, 1].map(() =>
        http()
          .post(`/api/v1/boxes/${body.id}/withdraw`)
          .set(tl.auth)
          .send({ reason: 'Bersamaan', pickup: pickupBody() }),
      ),
    );
    // Kiriman ganda dari petugas yang sama: satu menarik, yang lain ditolak atau dianggap kiriman ulang.
    expect(res.some((r) => r.status === 200)).toBe(true);
    expect(res.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    expect(await prisma.tripPickup.count({ where: { boxId: body.id, deletedAt: null } })).toBe(1);
    expect(await prisma.boxPlacement.count({ where: { boxId: body.id, removedAt: { not: null } } })).toBe(1);
    await endTrips();
  });
});
