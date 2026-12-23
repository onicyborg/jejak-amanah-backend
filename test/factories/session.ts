import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { codeAt, currentStep, encryptSecret, generateSecret, loadTotpKeys } from '../../src/common/totp/totp';
import type { UserRole } from '../../src/generated/prisma/client';
import { createUser, device, TEST_PASSWORD } from './user';

/**
 * Login sungguhan lewat API dan kembalikan access token. SA/BND di web otomatis diberi kode keamanan aktif.
 * Untuk SA di Android, `mode` dipilih lewat PUT /auth/mode.
 */
export async function loginAs(
  app: INestApplication,
  role: UserRole,
  platform: 'WEB' | 'ANDROID',
  opts: { mode?: 'FIELD_TEAM' | 'TREASURER' } = {},
) {
  const prisma = app.get(PrismaService);
  const user = await createUser(prisma, role);
  const http = () => request(app.getHttpServer());
  const dev = device(platform);
  let secret: Buffer | null = null;
  if (platform === 'WEB' && role !== 'FIELD_TEAM') {
    secret = generateSecret();
    await prisma.user.update({
      where: { id: user.id },
      data: {
        totpSecretEnc: new Uint8Array(encryptSecret(secret, loadTotpKeys(process.env))),
        totpEnabledAt: new Date(),
      },
    });
  }
  const res = await http()
    .post('/api/v1/auth/login')
    .send({ identifier: user.phone, password: TEST_PASSWORD, device: dev });
  let token: string = res.body.data?.session?.accessToken;
  if (res.body.data?.totpRequired) {
    const s = await http()
      .post('/api/v1/auth/login/totp')
      .send({ challengeId: res.body.data.challengeId, totpCode: codeAt(secret!, currentStep()) })
      .expect(200);
    token = s.body.data.accessToken;
  }
  if (opts.mode) {
    await http()
      .put('/api/v1/auth/mode')
      .set('Authorization', `Bearer ${token}`)
      .send({ mode: opts.mode })
      .expect(200);
  }
  return { user, token, auth: { Authorization: `Bearer ${token}` } };
}
