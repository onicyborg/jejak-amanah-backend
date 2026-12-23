# jejak-amanah-backend

API Jejak Amanah: NestJS 12 + Prisma 7 + PostgreSQL 18/PostGIS + Redis. Kontrak: `openapi.json` (OpenAPI 3.1).

## Menjalankan secara lokal

Butuh Node ≥ 22, pnpm (lewat `corepack pnpm`), PostgreSQL 18 + PostGIS di port 5432, dan Redis di 6379.

```bash
cp .env.example .env
corepack pnpm install
corepack pnpm db:setup     # role jejak_app + database dev & test
corepack pnpm db:deploy    # terapkan migrasi
corepack pnpm db:seed      # pengaturan default SRS §14
corepack pnpm dev          # http://localhost:3000, dokumentasi di /api/docs
```

## Perintah

| Perintah                       | Guna                                                    |
| ------------------------------ | ------------------------------------------------------- |
| `pnpm test`                    | Unit test                                               |
| `pnpm test:e2e`                | Tes e2e terhadap database `jejak_amanah_test` sungguhan |
| `pnpm lint` / `pnpm typecheck` | Pemeriksaan kode                                        |
| `pnpm openapi:export`          | Tulis ulang `openapi.json` (tidak butuh DB/Redis)       |
| `pnpm db:migrate`              | Buat migrasi baru dari perubahan `prisma/schema.prisma` |

## Aturan penting

- Uang = `BigInt` rupiah, di JSON angka bulat. Pakai helper `src/common/money/rupiah.ts`.
- Aplikasi memakai user `jejak_app` tanpa hak DELETE; `audit_logs` hanya INSERT/SELECT.
- SQL yang tidak bisa ditulis di Prisma ada di `prisma/sql/`; salin ke migrasi yang membutuhkannya,
  dan jalankan ulang `grants.sql` di setiap migrasi yang menambah tabel.
- Kode error hanya dari `docs/03-srs.md` §15 (`src/common/errors/error-codes.ts`).
