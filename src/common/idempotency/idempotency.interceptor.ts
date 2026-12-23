import {
  applyDecorators,
  CallHandler,
  ExecutionContext,
  Inject,
  Injectable,
  NestInterceptor,
  SetMetadata,
  UseInterceptors,
} from '@nestjs/common';
import { ApiHeader } from '@nestjs/swagger';
import { createHash } from 'node:crypto';
import type { Response } from 'express';
import { Redis } from 'ioredis';
import { from, of, type Observable } from 'rxjs';
import { catchError, mergeMap } from 'rxjs/operators';
import type { RequestWithActor } from '../auth/access';
import { AppError } from '../errors/app-error';
import { REDIS } from '../redis/redis.module';

const TTL_SECONDS = 24 * 60 * 60; // SRS §8.1: respons disimpan 24 jam
const PROCESSING_TTL_SECONDS = 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Stored =
  { state: 'processing'; hash: string } | { state: 'done'; hash: string; status: number; body: unknown };

/**
 * Header `Idempotency-Key` (UUID) untuk POST yang membuat entitas (SRS §8.1).
 * - Kunci sama + isi sama + sudah selesai → respons pertama dikirim ulang, tanpa menulis apa pun lagi.
 * - Kunci sama + masih diproses → IDEMPOTENCY_IN_PROGRESS.
 * - Kunci sama + isi berbeda → IDEMPOTENCY_KEY_REUSED.
 * Tanpa header, permintaan diproses biasa (klien kita selalu mengirimnya untuk aksi pembuatan).
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = ctx.switchToHttp();
    const req = http.getRequest<RequestWithActor>();
    const res = http.getResponse<Response>();
    const key = req.header('idempotency-key');
    if (!key) return next.handle();
    if (!UUID.test(key)) throw new AppError('VALIDATION_ERROR', { idempotencyKey: 'harus UUID' });

    const redisKey = `idem:${req.actor?.userId ?? 'anon'}:${req.method}:${req.route?.path ?? req.path}:${key}`;
    const hash = createHash('sha256')
      .update(JSON.stringify(req.body ?? null))
      .digest('hex');

    return from(this.claim(redisKey, hash)).pipe(
      mergeMap((existing) => {
        if (existing) {
          if (existing.hash !== hash) throw new AppError('IDEMPOTENCY_KEY_REUSED');
          if (existing.state === 'processing') throw new AppError('IDEMPOTENCY_IN_PROGRESS');
          res.status(existing.status);
          return of(existing.body);
        }
        return next.handle().pipe(
          mergeMap(async (body: unknown) => {
            const done: Stored = { state: 'done', hash, status: res.statusCode, body };
            await this.redis.set(redisKey, JSON.stringify(done), 'EX', TTL_SECONDS);
            return body;
          }),
          catchError(async (err: unknown) => {
            // Gagal → kunci dilepas supaya klien boleh mencoba lagi dengan kunci yang sama.
            await this.redis.del(redisKey);
            throw err;
          }),
        );
      }),
    );
  }

  /** Klaim kunci secara atomik; kembalikan isi lama bila kunci sudah dipakai. */
  private async claim(redisKey: string, hash: string): Promise<Stored | null> {
    const processing: Stored = { state: 'processing', hash };
    const ok = await this.redis.set(redisKey, JSON.stringify(processing), 'EX', PROCESSING_TTL_SECONDS, 'NX');
    if (ok === 'OK') return null;
    const raw = await this.redis.get(redisKey);
    return raw ? (JSON.parse(raw) as Stored) : null;
  }
}

export const IDEMPOTENT = 'idempotent';

/** Pasang pada POST yang membuat entitas. */
export const Idempotent = () =>
  applyDecorators(
    SetMetadata(IDEMPOTENT, true),
    UseInterceptors(IdempotencyInterceptor),
    ApiHeader({ name: 'Idempotency-Key', required: false, description: 'UUID unik per percobaan aksi' }),
  );
