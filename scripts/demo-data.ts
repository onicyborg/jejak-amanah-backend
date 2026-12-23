/**
 * Data demo untuk presentasi (Fase 2c), dibuat di database DEVELOPMENT (satu database untuk dev & demo).
 * Semua data dibuat lewat API asli backend yang sedang berjalan, jadi aturan bisnis, kode keamanan, audit,
 * dan jejak pemegang dana berlaku seperti pemakaian nyata. Foto adalah gambar contoh bertulisan "FOTO DEMO".
 * Hanya satu kali: data uang tidak bisa dihapus, jadi skrip berhenti bila akun "Admin Demo" sudah ada.
 *
 * Pakai: backend dev menyala, lalu `pnpm demo:data`   (DEMO_API_URL default http://localhost:3000)
 * Hasil akun + QR kode keamanan: ../presentasi/akun-demo.md (di luar repo, jangan dibagikan).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import 'dotenv/config';
import { hash } from '@node-rs/argon2';
import { PrismaPg } from '@prisma/adapter-pg';
import { toFile } from 'qrcode';
import sharp from 'sharp';
import { uuidv7 } from '../src/common/ids/uuidv7';
import { codeAt, currentStep, PERIOD_SECONDS } from '../src/common/totp/totp';
import { PrismaClient } from '../src/generated/prisma/client';

const API = `${process.env.DEMO_API_URL ?? 'http://localhost:3000'}/api/v1`;
const OUT_DIR = join(__dirname, '..', '..', 'presentasi');
const PESANTREN = { lat: -3.47827, lng: 114.80915 }; // titik awal perjalanan (Palam, Banjarbaru)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Account {
  id: string;
  fullName: string;
  phone: string;
  role: 'SUPER_ADMIN' | 'TREASURER' | 'FIELD_TEAM';
  platform: 'WEB' | 'ANDROID';
  token: string;
  secret: Buffer;
  secretB32: string;
  lastStep: number;
}

// ---- HTTP ---------------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- skrip demo: respons API dibaca bebas
async function call<T = any>(
  who: Account | string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const token = typeof who === 'string' ? who : who?.token;
  const res = await fetch(API + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (res.status === 204 ? null : await res.json().catch(() => null)) as {
    data?: T;
    error?: unknown;
  } | null;
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(json?.error ?? json)}`);
  return json?.data as T;
}

/** Kode keamanan berikutnya yang belum pernah dipakai (server menolak langkah yang sama dua kali). */
async function code(a: Account) {
  const target = Math.max(currentStep(), a.lastStep + 1);
  while (currentStep() < target - 1) await sleep(1000);
  a.lastStep = target;
  return codeAt(a.secret, target);
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Decode(s: string) {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// ---- akun ---------------------------------------------------------------------------------

/** Login pertama sungguhan: kata sandi sementara → ganti kata sandi → aktifkan kode keamanan. */
async function firstLogin(
  phone: string,
  tempPassword: string,
  newPassword: string,
  platform: Account['platform'],
): Promise<Account> {
  const device = { deviceUid: randomUUID(), platform, model: 'Skrip data demo' };
  const login = await call(null, 'POST', '/auth/login', {
    identifier: phone,
    password: tempPassword,
    device,
  });
  const token: string = login.session.accessToken;
  await call(token, 'POST', '/auth/change-password', { currentPassword: tempPassword, newPassword });
  const setup = await call(token, 'POST', '/auth/totp/setup');
  const secret = base32Decode(setup.secret);
  const step = currentStep();
  await call(token, 'POST', '/auth/totp/activate', { totpCode: codeAt(secret, step) });
  const me = await call(token, 'GET', '/auth/me');
  return {
    id: me.id,
    fullName: me.fullName,
    phone: me.phone,
    role: me.role,
    platform,
    token,
    secret,
    secretB32: setup.secret,
    lastStep: step,
  };
}

// ---- foto ---------------------------------------------------------------------------------

const COLORS = ['#1E3A5F', '#2B5D8C', '#16A34A', '#7C5E10', '#6B4E9B', '#0F766E', '#9A3412'];
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

async function photo(caption: string) {
  const bg = COLORS[Math.floor(Math.random() * COLORS.length)];
  const svg = `<svg width="1024" height="768" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="${bg}"/>
    <text x="512" y="350" font-family="sans-serif" font-size="72" font-weight="700" fill="#fff" text-anchor="middle">FOTO DEMO</text>
    <text x="512" y="430" font-family="sans-serif" font-size="34" fill="#fff" text-anchor="middle">${esc(caption)}</text>
    <text x="512" y="720" font-family="sans-serif" font-size="22" fill="#ffffffaa" text-anchor="middle">Jejak Amanah · data contoh presentasi · ${randomBytes(3).toString('hex')}</text>
  </svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 70 }).toBuffer();
}

/** Alur unggah seperti di HP: upload-url → PUT ke penyimpanan → complete. */
async function upload(
  a: Account,
  purpose: string,
  caption: string,
  at: { lat: number; lng: number } = PESANTREN,
  source: 'CAMERA' | 'GALLERY' = 'CAMERA',
) {
  const body = await photo(caption);
  const id = uuidv7();
  const res = await call(a, 'POST', '/media/upload-url', {
    id,
    purpose,
    mime: 'image/jpeg',
    sizeBytes: body.length,
    sha256: createHash('sha256').update(body).digest('hex'),
    source,
    capturedAt: new Date().toISOString(),
    lat: at.lat,
    lng: at.lng,
    accuracyM: 6,
  });
  const put = await fetch(res.uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'image/jpeg', ...(res.headers ?? {}) },
    body: new Uint8Array(body),
  });
  if (!put.ok) throw new Error(`Unggah foto gagal: ${put.status} ${await put.text()}`);
  await call(a, 'POST', `/media/${id}/complete`);
  return id;
}

// ---- kotak --------------------------------------------------------------------------------

const AREAS = [
  { code: 'CPK', name: 'Cempaka', center: { lat: -3.4795, lng: 114.8105 }, spread: 0.012 },
  { code: 'BJB', name: 'Banjarbaru Kota', center: { lat: -3.4425, lng: 114.8345 }, spread: 0.012 },
  { code: 'LDU', name: 'Landasan Ulin', center: { lat: -3.4455, lng: 114.7605 }, spread: 0.012 },
];
const PLACES = [
  'Masjid Al-Ikhlas',
  'Musholla Nurul Huda',
  'Warung Makan Bu Sari',
  'Toko Sembako Barokah',
  'Apotek Sehat Sentosa',
  'Bengkel Motor Jaya',
  'Rumah Makan Padang Sederhana',
  'Minimarket Amanah',
  'Toko Bangunan Sinar Abadi',
  'Masjid Darussalam',
  'Kedai Kopi Pagi',
  'Toko Kue Lestari',
  'Laundry Bersih Wangi',
  'Klinik Pratama Medika',
  'Toko Buah Segar',
  'Warung Bakso Pak Kumis',
  'Toko Pakaian Annisa',
  'Depot Air Isi Ulang Tirta',
  'Musholla Al-Furqon',
  'Toko Elektronik Cahaya',
  'Kantin Sekolah Harapan',
  'Pangkalan Gas Berkah',
  'Toko Obat Herbal Syifa',
  'Warung Soto Banjar Bu Imah',
  'Fotokopi Cepat',
  'Toko Mainan Ceria',
  'Masjid At-Taqwa',
  'Rumah Makan Ikan Bakar',
  'Toko Kelontong Rizki',
  'Konter Pulsa Mandiri',
  'Bengkel Las Maju',
  'Toko Sepatu Langkah',
  'Warung Nasi Kuning Acil',
  'Swalayan Keluarga',
];
const LANDMARKS = [
  'Dekat kasir',
  'Samping pintu masuk',
  'Di meja depan',
  'Dekat rak minuman',
  'Di teras depan',
];

function spot(center: { lat: number; lng: number }, spread: number, taken: { lat: number; lng: number }[]) {
  for (;;) {
    const p = {
      lat: +(center.lat + (Math.random() - 0.5) * spread).toFixed(6),
      lng: +(center.lng + (Math.random() - 0.5) * spread).toFixed(6),
    };
    // Jauh dari kotak lain (radius duplikat BR-25 hanya 20 m, di sini ≥ 150 m supaya rapi di peta).
    if (taken.every((t) => Math.hypot((t.lat - p.lat) * 111_000, (t.lng - p.lng) * 111_000) > 150)) {
      taken.push(p);
      return p;
    }
  }
}

async function geocode(a: Account, p: { lat: number; lng: number }) {
  try {
    return await call(a, 'GET', `/geocoding/reverse?lat=${p.lat}&lng=${p.lng}`);
  } catch {
    return null; // geocoder tidak tersedia → alamat manual sederhana
  }
}

// ---- alur dana ----------------------------------------------------------------------------

interface Box {
  id: string;
  code: string;
  placeName: string;
  lat: number;
  lng: number;
}

async function trip(tl: Account, boxes: Box[]) {
  const req = await call(tl, 'GET', `/trips/start-requirements?cashKeeperId=${tl.id}`);
  const beforePhotoMediaId = req.beforePhotoRequired
    ? await upload(tl, 'CASH_BEFORE', `Kas sebelum berangkat · ${tl.fullName}`)
    : undefined;
  const t = await call(tl, 'POST', '/trips', {
    id: uuidv7(),
    memberIds: [],
    cashKeeperId: tl.id,
    startedAt: new Date().toISOString(),
    ...(beforePhotoMediaId ? { beforePhotoMediaId } : {}),
  });
  for (const b of boxes) {
    const at = { lat: b.lat + 0.00003, lng: b.lng - 0.00002 };
    const photoMediaId = await upload(tl, 'PICKUP', `Pengambilan ${b.code} · ${b.placeName}`, at);
    await call(tl, 'POST', `/trips/${t.id}/pickups`, {
      id: uuidv7(),
      boxId: b.id,
      pickedAt: new Date().toISOString(),
      condition: 'NORMAL',
      photoMediaId,
      ...at,
      accuracyM: 5,
    });
  }
  const afterPhotoMediaId = await upload(tl, 'CASH_AFTER', `Kas sesudah perjalanan ${t.code}`);
  await call(tl, 'POST', `/trips/${t.id}/finish`, { afterPhotoMediaId, endedAt: new Date().toISOString() });
  console.log(`  perjalanan ${t.code}: ${boxes.length} kotak (${tl.fullName})`);
}

/** Rincian pecahan yang pas dengan nominal (FR-CNT-003). */
function denominations(amount: number) {
  const d: Record<string, number> = {};
  let rest = amount;
  for (const [note, share] of [
    [100000, 0.45],
    [50000, 0.25],
    [20000, 0.12],
    [10000, 0.08],
    [5000, 0.05],
    [2000, 0.03],
    [1000, 1],
  ] as const) {
    const n = Math.floor((note === 1000 ? rest : Math.min(rest, amount * share)) / note);
    if (n > 0) d[String(note)] = n;
    rest -= n * note;
  }
  if (rest > 0) d.coins = rest;
  return d;
}

async function counting(tl: Account, amount: number, witness?: Account) {
  const cycle = (await call(tl, 'GET', '/cash/me')).cycle;
  const photoMediaId = await upload(tl, 'COUNTING', `Hasil hitung Rp ${amount.toLocaleString('id-ID')}`);
  const res = await call(tl, 'POST', '/countings', {
    cashCycleId: cycle.id,
    countedAmount: amount,
    denominations: denominations(amount),
    photoMediaId,
    ...(witness ? { witnessId: witness.id } : {}),
    totpCode: await code(tl),
  });
  const done = witness
    ? await call(witness, 'POST', `/countings/${res.id}/witness-confirm`, { totpCode: await code(witness) })
    : res;
  console.log(`  penghitungan ${done.batch.code}: Rp ${amount.toLocaleString('id-ID')} (${tl.fullName})`);
  return done.batch as { id: string; code: string };
}

async function handover(
  from: Account,
  to: Account,
  batchIds: string[],
  received?: { amount: number; reason: string },
) {
  const giveMedia = await upload(from, 'HANDOVER_GIVE', `Serah terima ${from.fullName} → ${to.fullName}`);
  const h = await call(from, 'POST', '/handovers', {
    batchIds,
    receiverId: to.id,
    photoMediaId: giveMedia,
    ...PESANTREN,
    accuracyM: 6,
    totpCode: await code(from),
  });
  const receiveMedia = await upload(to, 'HANDOVER_RECEIVE', `Diterima ${to.fullName} · ${h.code}`);
  const r = await call(to, 'POST', `/handovers/${h.id}/respond`, {
    decision: received ? 'ACCEPT_WITH_DISCREPANCY' : 'ACCEPT',
    ...(received
      ? { items: [{ batchId: batchIds[0], receivedAmount: received.amount }], reason: received.reason }
      : {}),
    photoMediaId: receiveMedia,
    lat: PESANTREN.lat + 0.00002,
    lng: PESANTREN.lng,
    accuracyM: 6,
    totpCode: await code(to),
  });
  console.log(`  serah terima ${h.code}: ${from.fullName} → ${to.fullName} (${r.status})`);
}

async function deposit(bnd: Account, accountId: string, batchIds: string[], amount: number) {
  const slipMediaId = await upload(bnd, 'BANK_SLIP', 'Slip setoran bank');
  const mutationMediaId = await upload(
    bnd,
    'BANK_MUTATION',
    'Tangkapan layar mutasi rekening',
    PESANTREN,
    'GALLERY',
  );
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
  const d = await call(bnd, 'POST', '/bank-deposits', {
    batchIds,
    bankAccountId: accountId,
    depositedAt: today,
    amount,
    slipMediaId,
    mutationMediaId,
    note: 'Setoran demo',
    totpCode: await code(bnd),
  });
  console.log(`  setoran bank ${d.code}: Rp ${amount.toLocaleString('id-ID')}`);
  return d.id as string;
}

// ---- utama --------------------------------------------------------------------------------

async function main() {
  const password = `Demo-${randomBytes(4).toString('hex')}`;
  const db = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL!,
    }),
  });
  const existingSpots = await db.box.findMany({
    where: { lat: { not: null }, lng: { not: null } },
    select: { lat: true, lng: true },
  });

  console.log('1. Akun');
  // Admin demo dibuat seperti seed SA pertama (wajib ganti kata sandi saat login pertama). Akun SA pemilik
  // tidak dipakai karena kode keamanannya hanya ada di HP pemilik.
  if (await db.user.findUnique({ where: { phone: '+6281200000100' } }))
    throw new Error(
      'Data demo sudah ada di database development (akun Admin Demo ditemukan). Tidak dibuat ulang.',
    );
  const tempPw = randomBytes(12).toString('hex');
  await db.user.create({
    data: {
      fullName: 'Admin Demo',
      phone: '+6281200000100',
      username: 'admindemo',
      role: 'SUPER_ADMIN',
      passwordHash: await hash(tempPw),
      mustChangePassword: true,
    },
  });
  await db.$disconnect();
  const sa = await firstLogin('+6281200000100', tempPw, password, 'WEB');
  const people = [
    {
      fullName: 'Siti Aminah',
      nickname: 'Bu Siti',
      phone: '+6281200000101',
      role: 'TREASURER',
      platform: 'WEB',
    },
    {
      fullName: 'Ahmad Fauzi',
      nickname: 'Fauzi',
      phone: '+6281200000102',
      role: 'FIELD_TEAM',
      platform: 'ANDROID',
    },
    {
      fullName: 'Rudi Hartono',
      nickname: 'Rudi',
      phone: '+6281200000103',
      role: 'FIELD_TEAM',
      platform: 'ANDROID',
    },
    {
      fullName: 'Muhammad Ilham',
      nickname: 'Ilham',
      phone: '+6281200000104',
      role: 'FIELD_TEAM',
      platform: 'ANDROID',
    },
  ] as const;
  const accounts: Account[] = [];
  for (const p of people) {
    const created = await call(sa, 'POST', '/users', {
      fullName: p.fullName,
      nickname: p.nickname,
      phone: p.phone,
      role: p.role,
    });
    accounts.push(await firstLogin(p.phone, created.temporaryPassword, password, p.platform));
  }
  const [bnd, fauzi, rudi, ilham] = accounts;
  await writeAccounts([sa, ...accounts], password);

  console.log('2. Area, rekening, kotak');
  const areaIds: string[] = [];
  for (const a of AREAS) areaIds.push((await call(sa, 'POST', '/areas', { code: a.code, name: a.name })).id);
  const account = await call(sa, 'POST', '/bank-accounts', {
    bankName: 'Bank Syariah Indonesia',
    accountNumber: '7000000001',
    accountHolder: 'Yayasan Pesantren (Demo)',
  });

  const taken: { lat: number; lng: number }[] = existingSpots.map((b) => ({
    lat: b.lat!,
    lng: b.lng!,
  }));
  const boxes: Box[][] = [[], [], []];
  const fieldTeam = [fauzi, rudi, ilham];
  const places = [...PLACES].sort(() => Math.random() - 0.5);
  for (let i = 0; i < 33; i++) {
    const ai = i % 3;
    const area = AREAS[ai];
    const tl = fieldTeam[ai];
    const p = spot(area.center, area.spread, taken);
    const geo = await geocode(tl, p);
    const placeName = places[i];
    const position = await upload(tl, 'BOX', `${placeName} · posisi kotak`, p);
    const storefront = await upload(tl, 'BOX', `${placeName} · tampak depan`, p);
    const box = await call(tl, 'POST', '/boxes', {
      id: uuidv7(),
      placeName,
      areaId: areaIds[ai],
      ...p,
      address: geo?.address ?? `${area.name}, Banjarbaru, Kalimantan Selatan`,
      addressSource: geo ? 'GOOGLE' : 'MANUAL',
      googlePlaceId: geo?.placeId ?? null,
      village: geo?.village ?? null,
      district: geo?.district ?? area.name,
      city: geo?.city ?? 'Banjarbaru',
      landmark: LANDMARKS[i % LANDMARKS.length],
      contactName: `Pemilik ${placeName.split(' ').slice(-1)[0]}`,
      picUserId: tl.id,
      boxType: (['SMALL', 'MEDIUM', 'LARGE'] as const)[i % 3],
      installedAt: '2026-11-0' + ((i % 9) + 1),
      targetIntervalDays: 14,
      photos: [
        { kind: 'POSITION', mediaId: position },
        { kind: 'STOREFRONT', mediaId: storefront },
      ],
      clientCreatedAt: new Date().toISOString(),
    });
    boxes[ai].push({ id: box.id, code: box.code, placeName, lat: p.lat, lng: p.lng });
    process.stdout.write(`  kotak ${i + 1}/33 ${box.code}\r`);
    await sleep(1100); // geocoder: 1 permintaan per detik
  }
  // Stok gudang: kotak yang sudah punya kode stiker tetapi belum dipasang (area boleh kosong).
  for (let i = 1; i <= 4; i++) {
    await call(fieldTeam[i % 3], 'POST', '/boxes', {
      id: uuidv7(),
      code: `JA-GDG-${String(i).padStart(4, '0')}`,
      ...(i % 2 ? { areaId: areaIds[i % 3] } : {}),
      boxType: 'MEDIUM',
      notes: 'Stok di gudang pesantren',
      clientCreatedAt: new Date().toISOString(),
    });
  }
  console.log('');

  console.log('3. Siklus dana');
  // A. Lengkap sampai terverifikasi: Fauzi → bendahara → bank → admin memverifikasi.
  await trip(fauzi, boxes[0].slice(0, 5));
  await trip(fauzi, boxes[0].slice(5, 9));
  const batchA = await counting(fauzi, 1_385_000);
  await handover(fauzi, bnd, [batchA.id]);
  const depA = await deposit(bnd, account.id, [batchA.id], 1_385_000);
  await call(sa, 'POST', `/bank-deposits/${depA}/verify`, { decision: 'VERIFY', totpCode: await code(sa) });
  console.log('  setoran A terverifikasi');

  // B. Dengan saksi, diterima bendahara dengan selisih, setoran menunggu verifikasi admin.
  await trip(rudi, boxes[1].slice(0, 4));
  await trip(rudi, boxes[1].slice(4, 8));
  const batchB = await counting(rudi, 962_000, ilham);
  await handover(rudi, bnd, [batchB.id], {
    amount: 957_000,
    reason: 'Satu lembar Rp 5.000 robek dan tidak terbaca, disisihkan untuk ditukar.',
  });
  await deposit(bnd, account.id, [batchB.id], 957_000);

  // C. Sudah dihitung, dana masih dipegang tim lapangan (Ilham).
  await trip(ilham, boxes[2].slice(0, 6));
  await counting(ilham, 740_000);

  // D. Kas lapangan terbuka: perjalanan selesai, belum dihitung (Fauzi).
  await trip(fauzi, boxes[0].slice(9, 11));

  console.log(`Selesai. Akun & QR kode keamanan: ${join(OUT_DIR, 'akun-demo.md')}`);
}

async function writeAccounts(list: Account[], password: string) {
  mkdirSync(join(OUT_DIR, 'qr'), { recursive: true });
  const label = { SUPER_ADMIN: 'Super admin', TREASURER: 'Bendahara', FIELD_TEAM: 'Tim lapangan' };
  const rows: string[] = [];
  for (const a of list) {
    const file = `qr/${a.phone.replace('+', '')}.png`;
    const url = `otpauth://totp/Jejak%20Amanah%20Demo:${encodeURIComponent(a.phone)}?secret=${a.secretB32}&issuer=Jejak%20Amanah%20Demo&digits=6&period=${PERIOD_SECONDS}`;
    await toFile(join(OUT_DIR, file), url, { margin: 1, width: 240 });
    rows.push(
      `| ${a.fullName} | ${label[a.role]} | \`${a.phone.replace('+62', '0')}\` | \`${a.secretB32}\` | ![QR](${file}) |`,
    );
  }
  writeFileSync(
    join(OUT_DIR, 'akun-demo.md'),
    `# Akun demo Jejak Amanah (database jejak_amanah_demo)

Hanya untuk presentasi lokal. **Jangan dibagikan / jangan di-commit.**
Semua akun memakai kata sandi yang sama: \`${password}\`

Pindai QR tiap akun di aplikasi authenticator (Google Authenticator) sebelum presentasi.

| Nama | Peran | Nomor HP | Kunci kode keamanan | QR |
|---|---|---|---|---|
${rows.join('\n')}
`,
  );
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
