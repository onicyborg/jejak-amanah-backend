import { type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { codeAt, currentStep } from '../src/common/totp/totp';
import { createUser, device, TEST_PASSWORD } from './factories/user';
import { base32Decode, createTestApp } from './helpers';

describe('Auth (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
  });
  afterAll(() => app.close());

  const login = (identifier: string, dev: ReturnType<typeof device>, password = TEST_PASSWORD) =>
    http().post('/api/v1/auth/login').send({ identifier, password, device: dev });
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  /** SA web dengan kode keamanan aktif; kembalikan secret & kode cadangan. */
  async function adminWithTotp() {
    const sa = await createUser(prisma, 'SUPER_ADMIN');
    const dev = device('WEB');
    const first = await login(sa.phone, dev).expect(200);
    const token = first.body.data.session.accessToken;
    const setup = await http().post('/api/v1/auth/totp/setup').set(bearer(token)).expect(200);
    const secret = base32Decode(setup.body.data.secret);
    const activate = await http()
      .post('/api/v1/auth/totp/activate')
      .set(bearer(token))
      .send({ totpCode: codeAt(secret, currentStep()) })
      .expect(200);
    return { sa, dev, secret, backupCodes: activate.body.data.backupCodes as string[] };
  }

  it('skenario #11: tim lapangan login web → WEB_ROLE_NOT_ALLOWED (BR-31)', async () => {
    const tl = await createUser(prisma, 'FIELD_TEAM');
    const res = await login(tl.phone, device('WEB')).expect(403);
    expect(res.body.error.code).toBe('WEB_ROLE_NOT_ALLOWED');
  });

  it('kata sandi salah → INVALID_CREDENTIALS tanpa bocor info user', async () => {
    const tl = await createUser(prisma, 'FIELD_TEAM');
    const wrong = await login(tl.phone, device('ANDROID'), 'salah-sekali').expect(401);
    const unknown = await login('089999999999', device('ANDROID')).expect(401);
    expect(wrong.body.error).toEqual(unknown.body.error);
  });

  it('wajib ganti kata sandi dulu (FR-AUTH-003)', async () => {
    const tl = await createUser(prisma, 'FIELD_TEAM', { mustChangePassword: true });
    const res = await login(tl.phone, device('ANDROID')).expect(200);
    const token = res.body.data.session.accessToken;
    const me = await http().get('/api/v1/auth/me').set(bearer(token)).expect(200);
    expect(me.body.data).toMatchObject({ mustChangePassword: true, role: 'FIELD_TEAM', platform: 'ANDROID' });
    expect(me.body.data.permissions).toContain('box.create');

    await http()
      .post('/api/v1/auth/change-password')
      .set(bearer(token))
      .send({ currentPassword: TEST_PASSWORD, newPassword: 'pendek' })
      .expect(400);
    await http()
      .post('/api/v1/auth/change-password')
      .set(bearer(token))
      .send({ currentPassword: TEST_PASSWORD, newPassword: 'kata-sandi-baru-1' })
      .expect(204);
    const after = await http().get('/api/v1/auth/me').set(bearer(token)).expect(200);
    expect(after.body.data.mustChangePassword).toBe(false);
  });

  it('refresh token dirotasi; token lama dipakai ulang → sesi perangkat dicabut (FR-AUTH-004)', async () => {
    const tl = await createUser(prisma, 'FIELD_TEAM');
    const s0 = (await login(tl.phone, device('ANDROID')).expect(200)).body.data.session;
    const s1 = (await http().post('/api/v1/auth/refresh').send({ refreshToken: s0.refreshToken }).expect(200))
      .body.data;
    expect(s1.refreshToken).not.toBe(s0.refreshToken);

    await http().post('/api/v1/auth/refresh').send({ refreshToken: s0.refreshToken }).expect(401);
    // Pencurian terdeteksi: token terbaru pun ikut tidak berlaku, access token ditolak.
    await http().post('/api/v1/auth/refresh').send({ refreshToken: s1.refreshToken }).expect(401);
    await http().get('/api/v1/auth/me').set(bearer(s1.accessToken)).expect(401);
  });

  it('SA di Android: wajib pilih mode, izin mengikuti mode, audit mencatat mode (BR-32, FR-AUTH-017/018)', async () => {
    const sa = await createUser(prisma, 'SUPER_ADMIN');
    const token = (await login(sa.phone, device('ANDROID')).expect(200)).body.data.session.accessToken;
    const me = await http().get('/api/v1/auth/me').set(bearer(token)).expect(200);
    expect(me.body.data).toMatchObject({ modeRequired: true, activeMode: null, permissions: [] });

    const set = await http()
      .put('/api/v1/auth/mode')
      .set(bearer(token))
      .send({ mode: 'TREASURER' })
      .expect(200);
    expect(set.body.data).toMatchObject({ activeMode: 'TREASURER', modeRequired: false });
    expect(set.body.data.permissions).toContain('bank.create');
    expect(set.body.data.permissions).not.toContain('user.manage'); // BR-33: fitur SA tidak ada di Android

    const log = await prisma.auditLog.findFirst({ where: { actorId: sa.id, action: 'MODE_CHANGED' } });
    expect(log).toMatchObject({
      actingMode: 'TREASURER',
      before: { mode: null },
      after: { mode: 'TREASURER' },
    });
  });

  it('PUT /auth/mode dari web ditolak (PLATFORM_NOT_ALLOWED)', async () => {
    const bnd = await createUser(prisma, 'TREASURER');
    const token = (await login(bnd.phone, device('WEB')).expect(200)).body.data.session.accessToken;
    const res = await http()
      .put('/api/v1/auth/mode')
      .set(bearer(token))
      .send({ mode: 'TREASURER' })
      .expect(403);
    expect(res.body.error.code).toBe('PLATFORM_NOT_ALLOWED');
  });

  it('SA web tanpa kode keamanan diarahkan ke setup (D1)', async () => {
    const sa = await createUser(prisma, 'SUPER_ADMIN');
    const token = (await login(sa.phone, device('WEB')).expect(200)).body.data.session.accessToken;
    const me = await http().get('/api/v1/auth/me').set(bearer(token)).expect(200);
    expect(me.body.data.totpSetupRequired).toBe(true);
  });

  it('skenario #4: login web wajib kode keamanan; kode yang sama ditolak saat dipakai ulang', async () => {
    const { sa, dev, secret, backupCodes } = await adminWithTotp();
    expect(backupCodes).toHaveLength(10);

    const step1 = await login(sa.phone, dev).expect(200);
    expect(step1.body.data).toMatchObject({ totpRequired: true, session: null });

    // Kode langkah sekarang sudah dipakai saat aktivasi → replay.
    const replay = await http()
      .post('/api/v1/auth/login/totp')
      .send({ challengeId: step1.body.data.challengeId, totpCode: codeAt(secret, currentStep()) })
      .expect(422);
    expect(replay.body.error.code).toBe('TOTP_REPLAYED');

    const ok = await http()
      .post('/api/v1/auth/login/totp')
      .send({ challengeId: step1.body.data.challengeId, totpCode: codeAt(secret, currentStep() + 1) })
      .expect(200);
    expect(ok.body.data.accessToken).toBeDefined();
    // Tantangan habis setelah dipakai.
    await http()
      .post('/api/v1/auth/login/totp')
      .send({ challengeId: step1.body.data.challengeId, totpCode: codeAt(secret, currentStep() + 1) })
      .expect(401);
  });

  it('kode cadangan hanya sekali pakai dan tercatat di audit (FR-AUTH-015)', async () => {
    const { sa, dev, backupCodes } = await adminWithTotp();
    const c1 = (await login(sa.phone, dev).expect(200)).body.data.challengeId;
    await http()
      .post('/api/v1/auth/login/totp')
      .send({ challengeId: c1, totpCode: backupCodes[0] })
      .expect(200);
    const c2 = (await login(sa.phone, dev).expect(200)).body.data.challengeId;
    await http()
      .post('/api/v1/auth/login/totp')
      .send({ challengeId: c2, totpCode: backupCodes[0] })
      .expect(422);
    expect(await prisma.auditLog.count({ where: { entityId: sa.id, action: 'BACKUP_CODE_USED' } })).toBe(1);
  });

  it('5 kali salah → dikunci 15 menit (FR-AUTH-010)', async () => {
    const { sa, dev, secret } = await adminWithTotp();
    const challengeId = (await login(sa.phone, dev).expect(200)).body.data.challengeId;
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await http().post('/api/v1/auth/login/totp').send({ challengeId, totpCode: '000000' });
      codes.push(res.status);
    }
    expect(codes).toEqual([422, 422, 422, 422, 423]);
    // Kode benar pun ditolak selama terkunci.
    const locked = await http()
      .post('/api/v1/auth/login/totp')
      .send({ challengeId, totpCode: codeAt(secret, currentStep() + 1) })
      .expect(423);
    expect(locked.body.error.code).toBe('TOTP_LOCKED');
  });

  it('dua permintaan bersamaan dengan kode yang sama → hanya satu yang berhasil (anti-replay)', async () => {
    const { sa, secret } = await adminWithTotp();
    const devA = device('WEB');
    const devB = device('WEB');
    const [ca, cb] = await Promise.all([login(sa.phone, devA), login(sa.phone, devB)]);
    const code = codeAt(secret, currentStep() + 1);
    const results = await Promise.all([
      http().post('/api/v1/auth/login/totp').send({ challengeId: ca.body.data.challengeId, totpCode: code }),
      http().post('/api/v1/auth/login/totp').send({ challengeId: cb.body.data.challengeId, totpCode: code }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
  });
});
