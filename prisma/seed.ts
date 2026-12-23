import { normalizePhone } from '../src/common/phone/phone';
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

// Default pengaturan SRS §14. Hanya mengisi kunci yang belum ada; nilai yang sudah diubah admin tidak ditimpa.
export const DEFAULT_SETTINGS: Record<string, unknown> = {
  duplicate_radius_m: 20,
  pickup_radius_m: 100,
  handover_radius_m: 100,
  handover_expiry_minutes: 60,
  trip_member_confirmation_enabled: false,
  trip_confirmation_timeout_hours: 24,
  pickup_photo_required: false,
  counting_witness_required: false,
  alert_cash_uncounted_days: 7,
  alert_batch_field_days: 3,
  alert_treasurer_undeposited_days: 7,
  alert_avg_per_box_drop_pct: 50,
  geocoding_daily_cap: 300,
  min_app_version: '1.0.0',
  latest_app_version: '1.0.0',
  app_download_url: null,
};

export async function seed(databaseUrl: string) {
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  try {
    const { count } = await prisma.setting.createMany({
      data: Object.entries(DEFAULT_SETTINGS).map(([key, value]) => ({ key, value: value as never })),
      skipDuplicates: true,
    });
    await seedFirstAdmin(prisma);
    return count;
  } finally {
    await prisma.$disconnect();
  }
}

/**
 * Super admin pertama, hanya bila belum ada SA sama sekali. Data diambil dari env SEED_ADMIN_*
 * (lihat .env.example); tidak ada kata sandi bawaan di kode. Login pertama wajib ganti kata sandi.
 */
async function seedFirstAdmin(prisma: PrismaClient) {
  const { SEED_ADMIN_PHONE: phone, SEED_ADMIN_PASSWORD: password, SEED_ADMIN_NAME: name } = process.env;
  if (!phone || !password) return;
  if (await prisma.user.count({ where: { role: 'SUPER_ADMIN' } })) return;
  const { hash } = await import('@node-rs/argon2');
  await prisma.user.create({
    data: {
      fullName: name ?? 'Super Admin',
      phone: normalizePhone(phone) ?? phone,
      username: 'admin',
      role: 'SUPER_ADMIN',
      passwordHash: await hash(password),
      mustChangePassword: true,
    },
  });
  console.log(`Super admin pertama dibuat: ${phone}`);
}

if (require.main === module) {
  const url = process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL belum diisi');
  seed(url).then((n) => console.log(`Seed selesai: ${n} pengaturan baru.`));
}
