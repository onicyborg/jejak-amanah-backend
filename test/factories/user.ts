import { randomUUID } from 'node:crypto';
import type { PrismaService } from '../../src/common/prisma/prisma.service';
import type { UserRole } from '../../src/generated/prisma/client';
import { hashPassword } from '../../src/modules/auth/auth.service';

export const TEST_PASSWORD = 'rahasia-uji-123';

/** User uji dengan nomor HP acak agar tes bisa diulang di database yang sama. */
export async function createUser(
  prisma: PrismaService,
  role: UserRole,
  over: { mustChangePassword?: boolean } = {},
) {
  const phone = `+628${Math.floor(1e9 + Math.random() * 9e9)}`;
  return prisma.user.create({
    data: {
      fullName: `Uji ${role}`,
      phone,
      role,
      passwordHash: await hashPassword(TEST_PASSWORD),
      mustChangePassword: over.mustChangePassword ?? false,
    },
  });
}

export const device = (platform: 'ANDROID' | 'WEB') => ({ deviceUid: randomUUID(), platform, model: 'uji' });
