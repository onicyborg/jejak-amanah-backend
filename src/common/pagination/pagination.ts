import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

/** Paginasi kursor SRS §8.1: `?cursor=&limit=` → `{ data, nextCursor }`. Kursor = id (UUIDv7, urut waktu). */
export class CursorQuery {
  @ApiPropertyOptional({ description: 'nextCursor dari halaman sebelumnya' })
  @IsOptional()
  @IsUUID()
  cursor?: string;

  @ApiPropertyOptional({ type: 'integer', default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/**
 * Argumen Prisma: terbaru dulu, ambil satu lebih untuk tahu ada halaman berikutnya.
 * `where` digabung dengan filter pemanggil.
 */
export function pageArgs<W extends object>(q: CursorQuery, where: W) {
  return {
    take: (q.limit ?? 20) + 1,
    orderBy: { id: 'desc' as const },
    where: q.cursor ? { AND: [where, { id: { lt: q.cursor } }] } : where,
  };
}

export function toPage<T extends { id: string }>(rows: T[], q: CursorQuery) {
  const take = q.limit ?? 20;
  const data = rows.slice(0, take);
  return { data, nextCursor: rows.length > take ? data[data.length - 1].id : null };
}
