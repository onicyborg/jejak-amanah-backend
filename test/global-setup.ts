import 'dotenv/config';
import { execSync } from 'node:child_process';

// Siapkan database tes: terapkan semua migrasi (sebagai pemilik) lalu isi pengaturan default.
export default function globalSetup() {
  const migrateUrl = process.env.DATABASE_URL_TEST_MIGRATE;
  if (!migrateUrl || !process.env.DATABASE_URL_TEST) {
    throw new Error('DATABASE_URL_TEST dan DATABASE_URL_TEST_MIGRATE wajib diisi (lihat .env.example).');
  }
  const env = { ...process.env, DATABASE_URL_MIGRATE: migrateUrl };
  execSync('prisma migrate deploy', { stdio: 'inherit', env });
  execSync('prisma db seed', { stdio: 'inherit', env });
}
