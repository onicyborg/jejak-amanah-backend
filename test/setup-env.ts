import 'dotenv/config';

// Dijalankan Jest sebelum file tes mana pun dimuat (setupFiles), jadi AppModule sudah melihat env tes.
// Aplikasi berjalan sebagai jejak_app (user terbatas) terhadap database tes, bukan database pengembangan.
if (!process.env.DATABASE_URL_TEST) throw new Error('DATABASE_URL_TEST wajib diisi (lihat .env.example).');
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
process.env.LOG_LEVEL = 'warn';
process.env.JEJAK_TEST = '1';
// Tes mengirim ratusan permintaan dari satu IP; batas umum 120/menit dilonggarkan khusus tes.
process.env.THROTTLE_LIMIT = '100000';
process.env.BULL_PREFIX = 'jejak-test';
// Tes tidak pernah memanggil Nominatim sungguhan; tes geocoding menyalakannya sendiri dengan fetch tiruan.
process.env.GEOCODING_URL = '';
process.env.PHOTON_URL = '';
// Redis terpisah dari pengembangan (DB 15): cache geocoding & kunci uji tidak mengotori data dev.
process.env.REDIS_URL = (process.env.REDIS_URL ?? 'redis://localhost:6379/0').replace(/\/\d*$/, '') + '/15';
