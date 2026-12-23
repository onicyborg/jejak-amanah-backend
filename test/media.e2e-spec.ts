import { type INestApplication } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import { uuidv7 } from '../src/common/ids/uuidv7';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { MediaService } from '../src/modules/media/media.service';
import { jpeg, uploadPhoto } from './factories/media';
import { loginAs } from './factories/session';
import { createTestApp, fakeStorage } from './helpers';

describe('Media & geocoding (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
  });
  afterAll(() => app.close());

  const meta = (body: Buffer, over: Record<string, unknown> = {}) => ({
    id: uuidv7(),
    purpose: 'BOX',
    mime: 'image/jpeg',
    sizeBytes: body.length,
    sha256: createHash('sha256').update(body).digest('hex'),
    source: 'CAMERA',
    ...over,
  });

  it('unggah → complete → READY, thumbnail dibuat worker, URL baca 5 menit', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const id = await uploadPhoto(app, tl.auth);
    const m = await prisma.media.findUniqueOrThrow({ where: { id } });
    expect(m).toMatchObject({ status: 'READY', width: 800, height: 600, uploadedBy: tl.user.id });

    for (let i = 0; i < 50 && !(await prisma.media.findUniqueOrThrow({ where: { id } })).thumbKey; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const done = await prisma.media.findUniqueOrThrow({ where: { id } });
    expect(done.thumbKey).toMatch(/_thumb\.jpg$/);

    const other = await loginAs(app, 'TREASURER', 'ANDROID');
    const url = await http().get(`/api/v1/media/${id}/url?variant=thumb`).set(other.auth).expect(200);
    expect(url.body.data.url).toBe(`fake://get/${done.thumbKey}`);
  });

  it('skenario #9: foto bukti dari galeri ditolak, kecuali screenshot mutasi bank (BR-24)', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const body = await jpeg();
    const res = await http()
      .post('/api/v1/media/upload-url')
      .set(tl.auth)
      .send(meta(body, { source: 'GALLERY' }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MEDIA_SOURCE_INVALID');
    await http()
      .post('/api/v1/media/upload-url')
      .set(tl.auth)
      .send(meta(body, { source: 'GALLERY', purpose: 'BANK_MUTATION' }))
      .expect(200);
  });

  it('isi berkas berbeda dari hash → MEDIA_HASH_MISMATCH, tetap bisa diunggah ulang', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const body = await jpeg(0.1);
    const m = meta(body);
    const res = await http().post('/api/v1/media/upload-url').set(tl.auth).send(m).expect(200);
    fakeStorage.upload(res.body.data.uploadUrl, await jpeg(0.9));
    const bad = await http().post(`/api/v1/media/${m.id}/complete`).set(tl.auth);
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('MEDIA_HASH_MISMATCH');

    const again = await http().post('/api/v1/media/upload-url').set(tl.auth).send(m).expect(200);
    fakeStorage.upload(again.body.data.uploadUrl, body);
    await http().post(`/api/v1/media/${m.id}/complete`).set(tl.auth).expect(200);
  });

  it('complete sebelum unggah → MEDIA_NOT_READY; id milik orang lain → FORBIDDEN', async () => {
    const a = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const b = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const body = await jpeg();
    const m = meta(body);
    await http().post('/api/v1/media/upload-url').set(a.auth).send(m).expect(200);
    expect((await http().post(`/api/v1/media/${m.id}/complete`).set(a.auth)).body.error.code).toBe(
      'MEDIA_NOT_READY',
    );
    await http().post('/api/v1/media/upload-url').set(b.auth).send(m).expect(403);
  });

  it('geocoding: alamat dari OpenStreetMap di-cache; layanan dimatikan → GEOCODING_UNAVAILABLE', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const lat = -1.2 - Math.random() / 10;
    const none = await http().get(`/api/v1/geocoding/reverse?lat=${lat}&lng=116.83`).set(tl.auth);
    expect(none.status).toBe(503);
    expect(none.body.error.code).toBe('GEOCODING_UNAVAILABLE');

    const config = app.get(ConfigService);
    const realGet = config.get.bind(config);
    const cfg = jest
      .spyOn(config, 'get')
      .mockImplementation(((k: string) =>
        k === 'GEOCODING_URL' ? 'https://nominatim.contoh' : realGet(k)) as never);
    const spy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          osm_type: 'way',
          osm_id: 373555679,
          display_name:
            'Jl. Uji No. 1, Telaga Sari, Balikpapan Kota, Balikpapan, Kalimantan Timur, 76121, Indonesia',
          address: {
            road: 'Jl. Uji',
            village: 'Telaga Sari',
            city_district: 'Balikpapan Kota',
            city: 'Balikpapan',
          },
        }),
      ),
    );
    try {
      for (let i = 0; i < 2; i++) {
        const res = await http()
          .get(`/api/v1/geocoding/reverse?lat=${lat}&lng=116.83`)
          .set(tl.auth)
          .expect(200);
        expect(res.body.data).toMatchObject({
          address: 'Jl. Uji No. 1, Telaga Sari, Balikpapan Kota, Balikpapan, Kalimantan Timur, 76121',
          village: 'Telaga Sari',
          district: 'Balikpapan Kota',
          city: 'Balikpapan',
          placeId: 'W373555679',
        });
      }
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0])).toContain('/reverse?format=jsonv2');
    } finally {
      spy.mockRestore();
      cfg.mockRestore();
    }

    // Nominatim tanpa nama jalan → nama jalan terdekat dari Photon ditambahkan di depan.
    const lat2 = -3.4 - Math.random() / 10;
    const cfg2 = jest
      .spyOn(config, 'get')
      .mockImplementation(((k: string) =>
        k === 'GEOCODING_URL'
          ? 'https://nominatim.contoh'
          : k === 'PHOTON_URL'
            ? 'https://photon.contoh'
            : realGet(k)) as never);
    const spy2 = jest.spyOn(global, 'fetch').mockImplementation(
      (async (u: URL) =>
        new Response(
          JSON.stringify(
            String(u).includes('photon')
              ? { features: [{ properties: { type: 'street', name: 'Jalan Raya Palam' } }] }
              : {
                  osm_type: 'way',
                  osm_id: 1,
                  display_name: 'Banjarbaru, Kalimantan Selatan, 70731, Indonesia',
                  address: { city: 'Banjarbaru' },
                },
          ),
        )) as never,
    );
    try {
      await new Promise((r) => setTimeout(r, 1200)); // giliran 1 permintaan/detik
      const res = await http()
        .get(`/api/v1/geocoding/reverse?lat=${lat2}&lng=114.81`)
        .set(tl.auth)
        .expect(200);
      expect(res.body.data).toMatchObject({
        address: 'Jalan Raya Palam, Banjarbaru, Kalimantan Selatan, 70731',
        city: 'Banjarbaru',
        village: null,
      });
    } finally {
      spy2.mockRestore();
      cfg2.mockRestore();
    }

    const bnd = await loginAs(app, 'TREASURER', 'ANDROID');
    await http().get(`/api/v1/geocoding/reverse?lat=${lat}&lng=116.83`).set(bnd.auth).expect(403);
  });

  it('pembersih media yatim: hanya file > 7 hari yang tidak dipakai; baris ditandai DELETED (SRS §12)', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const oldOrphan = await uploadPhoto(app, tl.auth);
    const newOrphan = await uploadPhoto(app, tl.auth);
    const used = await uploadPhoto(app, tl.auth, { purpose: 'COUNTING' });
    const old = new Date(Date.now() - 8 * 86_400_000);
    await prisma.media.updateMany({ where: { id: { in: [oldOrphan, used] } }, data: { createdAt: old } });
    const system = await prisma.media.create({
      data: {
        id: uuidv7(),
        r2Key: `receipts/uji/${uuidv7()}.pdf`,
        mime: 'application/pdf',
        sizeBytes: 3,
        sha256: '0'.repeat(64),
        source: 'SYSTEM',
        purpose: 'RECEIPT',
        status: 'READY',
        uploadedBy: tl.user.id,
        createdAt: old,
      },
    });
    const cycle = await prisma.cashCycle.create({
      data: { holderId: tl.user.id, status: 'COUNTED', openedAt: old, countedAt: old },
    });
    await prisma.batch.create({
      data: {
        code: `STR-UJI-${Math.floor(Math.random() * 1e8)}`,
        cashCycleId: cycle.id,
        countedAmount: 10_000n,
        currentAmount: 10_000n,
        boxCount: 1,
        countingPhotoMediaId: used,
        countedBy: tl.user.id,
        countedAt: old,
        holderId: tl.user.id,
        holderSince: old,
      },
    });
    const oldKey = (await prisma.media.findUniqueOrThrow({ where: { id: oldOrphan } })).r2Key;

    expect(await app.get(MediaService).cleanupOrphans()).toBeGreaterThanOrEqual(1);

    const status = async (id: string) => (await prisma.media.findUniqueOrThrow({ where: { id } })).status;
    expect(await status(oldOrphan)).toBe('DELETED');
    expect(fakeStorage.objects.has(oldKey)).toBe(false);
    expect(await status(newOrphan)).toBe('READY');
    expect(await status(used)).toBe('READY');
    expect(await status(system.id)).toBe('READY');
    expect(
      await prisma.auditLog.count({ where: { action: 'MEDIA_ORPHANS_CLEANED' } }),
    ).toBeGreaterThanOrEqual(1);

    // Id yang sudah dibersihkan tidak bisa diunggah ulang.
    const m = await prisma.media.findUniqueOrThrow({ where: { id: oldOrphan } });
    await http()
      .post('/api/v1/media/upload-url')
      .set(tl.auth)
      .send({
        id: m.id,
        purpose: 'BOX',
        mime: 'image/jpeg',
        sizeBytes: m.sizeBytes,
        sha256: m.sha256,
        source: 'CAMERA',
      })
      .expect(404);
  });
});
