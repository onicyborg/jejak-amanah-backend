import { Global, Injectable, Module } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { type Actor, actingMode } from '../auth/actor';
import { PrismaService, type Tx } from '../prisma/prisma.service';

export interface AuditEntry {
  action: string;
  entityType?: string;
  entityId?: string;
  before?: Prisma.InputJsonValue;
  after?: Prisma.InputJsonValue;
}

/**
 * Menulis audit_logs (FR-AUD-001/002). Panggil dengan `tx` di dalam transaksi yang sama
 * dengan perubahan datanya, supaya audit dan data selalu tersimpan bersama atau tidak sama sekali.
 * `actor` null untuk aksi sistem (worker) atau login gagal tanpa user.
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async log(actor: Actor | null, entry: AuditEntry, tx?: Tx) {
    await (tx ?? this.prisma).auditLog.create({
      data: {
        ...entry,
        actorId: actor?.userId ?? null,
        ip: actor?.ip ?? null,
        userAgent: actor?.userAgent ?? null,
        deviceId: actor?.deviceId ?? null,
        actingMode: actor ? actingMode(actor) : null,
      },
    });
  }
}

@Global()
@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
