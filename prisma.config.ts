import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// Migrasi berjalan sebagai pemilik skema (DATABASE_URL_MIGRATE). Aplikasi memakai
// user terbatas jejak_app (DATABASE_URL) yang tidak punya hak DELETE/TRUNCATE (NFR-SEC-11).
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    url: process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL ?? '',
  },
});
