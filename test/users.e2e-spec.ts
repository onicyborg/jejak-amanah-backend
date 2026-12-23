import { type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { device } from './factories/user';
import { loginAs } from './factories/session';
import { createTestApp } from './helpers';

const phone = () => `08${Math.floor(1e9 + Math.random() * 9e9)}`;
const areaCode = () =>
  Array.from({ length: 5 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');

describe('Users, areas, settings, audit, versi (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let sa: Awaited<ReturnType<typeof loginAs>>;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    sa = await loginAs(app, 'SUPER_ADMIN', 'WEB');
  });
  afterAll(() => app.close());

  it('SA membuat user: nomor HP disimpan E.164, kata sandi sementara bisa dipakai login (FR-USR-001/002)', async () => {
    const raw = phone();
    const res = await http()
      .post('/api/v1/users')
      .set(sa.auth)
      .send({ fullName: 'Fauzi', phone: raw, role: 'FIELD_TEAM' })
      .expect(201);
    const { user, temporaryPassword } = res.body.data;
    expect(user).toMatchObject({ phone: `+62${raw.slice(1)}`, mustChangePassword: true, status: 'ACTIVE' });

    const login = await http()
      .post('/api/v1/auth/login')
      .send({ identifier: raw, password: temporaryPassword, device: device('ANDROID') })
      .expect(200);
    expect(login.body.data.session.accessToken).toBeDefined();

    const dup = await http()
      .post('/api/v1/users')
      .set(sa.auth)
      .send({ fullName: 'Dobel', phone: raw, role: 'TREASURER' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('ALREADY_EXISTS');
    expect(dup.body.error.details.fields).toEqual(['phone']);
  });

  it('username opsional & unik; login bisa pakai username atau nomor HP (FR-USR-001, FR-AUTH-001)', async () => {
    const uname = `uji.${Math.floor(Math.random() * 1e9)}`;
    const raw = phone();
    const res = await http()
      .post('/api/v1/users')
      .set(sa.auth)
      .send({
        fullName: 'Pakai Username',
        phone: raw,
        username: `  ${uname.toUpperCase()} `,
        role: 'FIELD_TEAM',
      })
      .expect(201);
    const { user, temporaryPassword } = res.body.data;
    expect(user.username).toBe(uname);

    // Tanpa username tetap boleh; username yang sama ditolak.
    await http()
      .post('/api/v1/users')
      .set(sa.auth)
      .send({ fullName: 'Tanpa', phone: phone(), role: 'FIELD_TEAM' })
      .expect(201);
    const dup = await http()
      .post('/api/v1/users')
      .set(sa.auth)
      .send({ fullName: 'Kembar', phone: phone(), username: uname, role: 'FIELD_TEAM' })
      .expect(409);
    expect(dup.body.error.code).toBe('ALREADY_EXISTS');
    expect(dup.body.error.details.fields).toContain('username');
    await http()
      .post('/api/v1/users')
      .set(sa.auth)
      .send({ fullName: 'Salah', phone: phone(), username: 'a b', role: 'FIELD_TEAM' })
      .expect(400);

    for (const identifier of [uname, uname.toUpperCase(), raw]) {
      await http()
        .post('/api/v1/auth/login')
        .send({ identifier, password: temporaryPassword, device: device('ANDROID') })
        .expect(200);
    }

    // Username bisa diganti dan dikosongkan; setelah dikosongkan tidak bisa dipakai login.
    await http().patch(`/api/v1/users/${user.id}`).set(sa.auth).send({ username: '' }).expect(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).username).toBeNull();
    await http()
      .post('/api/v1/auth/login')
      .send({ identifier: uname, password: temporaryPassword, device: device('ANDROID') })
      .expect(401);
  });

  it('nonaktifkan user mencabut sesinya; tidak bisa menonaktifkan diri sendiri (FR-USR-004)', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    await http().get('/api/v1/auth/me').set(tl.auth).expect(200);
    await http().post(`/api/v1/users/${tl.user.id}/deactivate`).set(sa.auth).expect(200);
    await http().get('/api/v1/auth/me').set(tl.auth).expect(401);
    await http().post(`/api/v1/users/${sa.user.id}/deactivate`).set(sa.auth).expect(403);
    const audit = await prisma.auditLog.findFirst({
      where: { entityId: tl.user.id, action: 'USER_DEACTIVATED' },
    });
    expect(audit).toMatchObject({ actorId: sa.user.id, actingMode: 'WEB' });
  });

  it('ganti role tercatat di audit dan sesi lama dicabut (FR-USR-003)', async () => {
    const bnd = await loginAs(app, 'TREASURER', 'ANDROID');
    await http().patch(`/api/v1/users/${bnd.user.id}`).set(sa.auth).send({ role: 'FIELD_TEAM' }).expect(200);
    await http().get('/api/v1/auth/me').set(bnd.auth).expect(401);
    const log = await prisma.auditLog.findFirst({
      where: { entityId: bnd.user.id, action: 'USER_ROLE_CHANGED' },
    });
    expect(log).toMatchObject({ before: { role: 'TREASURER' }, after: { role: 'FIELD_TEAM' } });
  });

  it('reset kata sandi → kata sandi sementara baru + wajib ganti (FR-USR-005)', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const res = await http().post(`/api/v1/users/${tl.user.id}/reset-password`).set(sa.auth).expect(200);
    expect(res.body.data.temporaryPassword).toMatch(/^[A-Za-z2-9]{12}$/);
    await http().get('/api/v1/auth/me').set(tl.auth).expect(401);
  });

  it('skenario #12: SA di Android (mode apa pun) memanggil fitur khusus SA → PLATFORM_NOT_ALLOWED', async () => {
    for (const mode of ['FIELD_TEAM', 'TREASURER'] as const) {
      const saHp = await loginAs(app, 'SUPER_ADMIN', 'ANDROID', { mode });
      for (const call of [
        http().get('/api/v1/users').set(saHp.auth),
        http().get('/api/v1/settings').set(saHp.auth),
      ]) {
        const res = await call;
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('PLATFORM_NOT_ALLOWED');
      }
    }
  });

  it('bendahara web tidak bisa kelola user, tapi bisa membaca log audit (PRD §7.1)', async () => {
    const bnd = await loginAs(app, 'TREASURER', 'WEB');
    expect((await http().get('/api/v1/users').set(bnd.auth)).body.error.code).toBe('FORBIDDEN');
    const logs = await http().get('/api/v1/audit-logs?limit=5').set(bnd.auth).expect(200);
    expect(logs.body.data.length).toBeLessThanOrEqual(5);
  });

  it('area: kode unik huruf besar, bisa diubah, daftar untuk semua role (FR-MST-001)', async () => {
    const code = areaCode();
    const created = await http()
      .post('/api/v1/areas')
      .set(sa.auth)
      .send({ code: code.toLowerCase(), name: 'Uji' })
      .expect(201);
    expect(created.body.data.code).toBe(code);
    await http().post('/api/v1/areas').set(sa.auth).send({ code, name: 'Lagi' }).expect(409);
    await http().post('/api/v1/areas').set(sa.auth).send({ code: 'A1', name: 'Salah' }).expect(400);
    await http()
      .patch(`/api/v1/areas/${created.body.data.id}`)
      .set(sa.auth)
      .send({ isActive: false })
      .expect(200);

    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const list = await http().get('/api/v1/areas?activeOnly=true').set(tl.auth).expect(200);
    expect(list.body.data.find((a: { code: string }) => a.code === code)).toBeUndefined();
  });

  it('area: tim lapangan & SA mode Tim lapangan di HP boleh tambah/ubah, bendahara tidak', async () => {
    const tl = await loginAs(app, 'FIELD_TEAM', 'ANDROID');
    const code = areaCode();
    const created = await http()
      .post('/api/v1/areas')
      .set(tl.auth)
      .send({ code, name: 'Area TL' })
      .expect(201);
    await http()
      .patch(`/api/v1/areas/${created.body.data.id}`)
      .set(tl.auth)
      .send({ name: 'Area TL baru', isActive: false })
      .expect(200);
    const audit = await app
      .get(PrismaService)
      .auditLog.findFirst({ where: { entityId: created.body.data.id, action: 'AREA_UPDATED' } });
    expect(audit?.actorId).toBe(tl.user.id);

    const saTl = await loginAs(app, 'SUPER_ADMIN', 'ANDROID', { mode: 'FIELD_TEAM' });
    await http().post('/api/v1/areas').set(saTl.auth).send({ code: areaCode(), name: 'Area SA' }).expect(201);

    for (const bnd of [
      await loginAs(app, 'TREASURER', 'ANDROID'),
      await loginAs(app, 'TREASURER', 'WEB'),
      await loginAs(app, 'SUPER_ADMIN', 'ANDROID', { mode: 'TREASURER' }),
    ]) {
      const res = await http().post('/api/v1/areas').set(bnd.auth).send({ code: areaCode(), name: 'X' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });

  it('pengaturan: nilai divalidasi dan perubahan tercatat (W16)', async () => {
    const bad = await http()
      .put('/api/v1/settings')
      .set(sa.auth)
      .send({ values: { duplicate_radius_m: 'jauh', foo: 1 } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.fields).toHaveLength(2);
    const ok = await http()
      .put('/api/v1/settings')
      .set(sa.auth)
      .send({ values: { duplicate_radius_m: 20 } })
      .expect(200);
    expect(ok.body.data.find((s: { key: string }) => s.key === 'duplicate_radius_m').value).toBe(20);
    const log = await http()
      .get('/api/v1/audit-logs?action=SETTINGS_UPDATED&limit=1')
      .set(sa.auth)
      .expect(200);
    expect(log.body.data[0]).toMatchObject({ actor: { id: sa.user.id }, actingMode: 'WEB' });
  });

  it('aplikasi di bawah versi minimum → 426 UPGRADE_REQUIRED, cek versi tetap terbuka (D6)', async () => {
    await http()
      .put('/api/v1/settings')
      .set(sa.auth)
      .send({ values: { min_app_version: '1.2.0' } })
      .expect(200);
    try {
      const old = await http()
        .post('/api/v1/auth/login')
        .set('X-App-Version', '1.1.9')
        .send({ identifier: 'x', password: 'y', device: device('ANDROID') });
      expect(old.status).toBe(426);
      expect(old.body.error).toMatchObject({ code: 'UPGRADE_REQUIRED', details: { minVersion: '1.2.0' } });
      await http().get('/api/v1/app/version').set('X-App-Version', '1.1.9').expect(200);
    } finally {
      await http()
        .put('/api/v1/settings')
        .set(sa.auth)
        .send({ values: { min_app_version: '1.0.0' } })
        .expect(200);
    }
  });
});
