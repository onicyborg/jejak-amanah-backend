import { Global, Injectable, Module } from '@nestjs/common';
import type { Tx } from '../prisma/prisma.service';

export type CodePrefix = 'PJL' | 'STR' | 'SRT' | 'BNK';

/** Tanggal dalam WIB (Asia/Jakarta, UTC+7, tanpa DST) sebagai {yy, mm, dd}. */
export function wibDateParts(date: Date) {
  const wib = new Date(date.getTime() + 7 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    yy: pad(wib.getUTCFullYear() % 100),
    mm: pad(wib.getUTCMonth() + 1),
    dd: pad(wib.getUTCDate()),
  };
}

/**
 * Scope urutan untuk satu kode (BR-29): perjalanan per hari, lainnya per bulan, keduanya menurut WIB.
 * Contoh: PJL-261222, STR-2612.
 */
export function sequenceScope(prefix: CodePrefix, at: Date) {
  const { yy, mm, dd } = wibDateParts(at);
  return prefix === 'PJL' ? `PJL-${yy}${mm}${dd}` : `${prefix}-${yy}${mm}`;
}

/** Bentuk kode akhir: PJL-{YYMMDD}-{NN}, STR/SRT/BNK-{YYMM}-{NNNN}. */
export function formatCode(prefix: CodePrefix, at: Date, n: number) {
  return `${sequenceScope(prefix, at)}-${String(n).padStart(prefix === 'PJL' ? 2 : 4, '0')}`;
}

@Injectable()
export class CodeSequenceService {
  /**
   * Ambil kode berikutnya secara atomik. WAJIB dipanggil di dalam transaksi yang sama dengan
   * insert entitasnya, supaya nomor tidak "hangus" bila insert gagal.
   */
  async next(tx: Tx, prefix: CodePrefix, at = new Date()): Promise<string> {
    const scope = sequenceScope(prefix, at);
    const rows = await tx.$queryRaw<{ last_value: number }[]>`
      INSERT INTO code_sequences (id, scope, last_value) VALUES (uuidv7(), ${scope}, 1)
      ON CONFLICT (scope) DO UPDATE SET last_value = code_sequences.last_value + 1
      RETURNING last_value`;
    return formatCode(prefix, at, rows[0].last_value);
  }
}

@Global()
@Module({ providers: [CodeSequenceService], exports: [CodeSequenceService] })
export class CodeSequenceModule {}
