import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { AppError } from './app-error';
import { ERROR_CODES, type ErrorCode } from './error-codes';

export interface ErrorBody {
  error: { code: ErrorCode; message: string; details: Record<string, unknown> };
}

const STATUS_TO_CODE: Partial<Record<number, ErrorCode>> = {
  [HttpStatus.BAD_REQUEST]: 'VALIDATION_ERROR',
  [HttpStatus.UNAUTHORIZED]: 'UNAUTHENTICATED',
  [HttpStatus.FORBIDDEN]: 'FORBIDDEN',
  [HttpStatus.NOT_FOUND]: 'NOT_FOUND',
  [HttpStatus.PAYLOAD_TOO_LARGE]: 'VALIDATION_ERROR',
  [HttpStatus.TOO_MANY_REQUESTS]: 'RATE_LIMITED',
};

/** Ubah kesalahan apa pun menjadi format error SRS §8.1. Detail internal tidak pernah bocor ke klien. */
export function toErrorResponse(exception: unknown): { status: number; body: ErrorBody } {
  if (exception instanceof AppError) {
    return {
      status: exception.status,
      body: { error: { code: exception.code, message: exception.message, details: exception.details } },
    };
  }

  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const code = STATUS_TO_CODE[status] ?? (status >= 500 ? 'INTERNAL_ERROR' : 'VALIDATION_ERROR');
    const res = exception.getResponse();
    // ValidationPipe mengirim daftar pesan per field; teruskan agar form bisa menandai field yang salah.
    const fields =
      code === 'VALIDATION_ERROR' && typeof res === 'object' && res !== null && 'message' in res
        ? { fields: (res as { message: unknown }).message }
        : {};
    return {
      status,
      body: { error: { code, message: ERROR_CODES[code].message, details: fields } },
    };
  }

  // Pelanggaran unique (Prisma P2002), mis. dua permintaan bersamaan dengan nomor HP yang sama.
  if (isUniqueViolation(exception)) {
    return {
      status: HttpStatus.CONFLICT,
      body: {
        error: {
          code: 'ALREADY_EXISTS',
          message: ERROR_CODES.ALREADY_EXISTS.message,
          details: uniqueFields(exception),
        },
      },
    };
  }

  return {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    body: { error: { code: 'INTERNAL_ERROR', message: ERROR_CODES.INTERNAL_ERROR.message, details: {} } },
  };
}

type PrismaKnownError = { code: string; meta?: Record<string, unknown> };

function isUniqueViolation(e: unknown): e is PrismaKnownError {
  return typeof e === 'object' && e !== null && (e as PrismaKnownError).code === 'P2002';
}

function uniqueFields(e: PrismaKnownError): Record<string, unknown> {
  const target = e.meta?.target;
  const cause = (
    e.meta?.driverAdapterError as
      | { cause?: { table?: string; constraint?: { fields?: string[]; index?: string } } }
      | undefined
  )?.cause;
  const fields = Array.isArray(target)
    ? target
    : (cause?.constraint?.fields ?? fieldsFromIndex(cause?.constraint?.index, cause?.table));
  return { fields: fields.map((f) => String(f).replace(/"/g, '')) };
}

/**
 * Adapter pg hanya menyebut nama indeks unik, mis. `users_username_key`. Ambil nama kolomnya
 * (`username`) supaya klien tahu field mana yang bentrok. Indeks buatan sendiri dibiarkan kosong.
 */
function fieldsFromIndex(index?: string, table?: string): string[] {
  if (!index || !table || !index.startsWith(`${table}_`) || !index.endsWith('_key')) return [];
  const column = index.slice(table.length + 1, -'_key'.length);
  return [column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())];
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const { status, body } = toErrorResponse(exception);
    if (status >= 500) this.logger.error(exception);
    host.switchToHttp().getResponse<Response>().status(status).json(body);
  }
}
