import { Controller, Get, Injectable, Module, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { IsOptional, Matches } from 'class-validator';
import { CurrentActor, Roles } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import { AppError } from '../../common/errors/app-error';
import { toApiAmount } from '../../common/money/rupiah';
import { PrismaService } from '../../common/prisma/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import { UserBriefDto } from '../teams/teams.module';

// ---- DTO ---------------------------------------------------------------------------------

export class HolderCashDto {
  @ApiProperty() cycleId!: string;
  @ApiProperty({ type: 'integer' }) tripCount!: number;
  @ApiProperty({ type: 'integer' }) boxCount!: number;
  @ApiProperty({ description: 'Perjalanan tertua di kas ini selesai' }) since!: Date;
}
export class HolderBatchesDto {
  @ApiProperty({ type: 'integer' }) count!: number;
  @ApiProperty({ type: 'integer', format: 'int64' }) total!: number;
  @ApiProperty({ type: 'integer', format: 'int64' }) inHandoverTotal!: number;
  @ApiProperty({ description: 'Batch tertua mulai dipegang' }) oldestSince!: Date;
}
export class CustodyHolderDto {
  @ApiProperty({ type: UserBriefDto }) user!: UserBriefDto;
  @ApiPropertyOptional({ type: HolderCashDto, nullable: true }) cash!: HolderCashDto | null;
  @ApiPropertyOptional({ type: HolderBatchesDto, nullable: true }) batches!: HolderBatchesDto | null;
}
export class CustodyTotalsDto {
  @ApiProperty({ type: 'integer', format: 'int64', description: 'Batch di tangan tim lapangan' })
  fieldHeld!: number;
  @ApiProperty({ type: 'integer', format: 'int64', description: 'Batch di tangan bendahara / super admin' })
  treasurerHeld!: number;
  @ApiProperty({ type: 'integer', format: 'int64' }) inHandover!: number;
  @ApiProperty({ type: 'integer', format: 'int64', description: 'Sudah disetor, menunggu verifikasi' })
  awaitingVerification!: number;
  @ApiProperty({ type: 'integer' }) awaitingVerificationCount!: number;
  @ApiProperty({ type: 'integer', description: 'Siklus kas lapangan yang belum dihitung' })
  uncountedCycles!: number;
}
export class CustodyDto {
  @ApiProperty({ type: [CustodyHolderDto] }) holders!: CustodyHolderDto[];
  @ApiProperty({ type: CustodyTotalsDto }) totals!: CustodyTotalsDto;
}
export class CustodyResponse {
  @ApiProperty({ type: CustodyDto }) data!: CustodyDto;
}

export class SummaryQuery {
  @ApiPropertyOptional({
    example: '2026-12-01',
    description: 'Tanggal awal (WIB), default awal bulan berjalan',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;
  @ApiPropertyOptional({
    example: '2026-12-31',
    description: 'Tanggal akhir (WIB, inklusif), default hari ini',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;
}
export class SummaryDto {
  @ApiProperty() from!: string;
  @ApiProperty() to!: string;
  @ApiProperty({ type: 'integer' }) tripCount!: number;
  @ApiProperty({ type: 'integer' }) pickupCount!: number;
  @ApiProperty({ type: 'integer', format: 'int64' }) countedTotal!: number;
  @ApiProperty({ type: 'integer', format: 'int64', description: 'Diterima bendahara/SA dari tim lapangan' })
  receivedTotal!: number;
  @ApiProperty({ type: 'integer', format: 'int64' }) depositedTotal!: number;
  @ApiProperty({ type: 'integer', format: 'int64' }) verifiedTotal!: number;
  @ApiProperty({
    type: 'integer',
    format: 'int64',
    description: 'Jumlah selisih serah terima (diserahkan − diterima)',
  })
  discrepancyTotal!: number;
  @ApiProperty({
    type: 'integer',
    format: 'int64',
    description: 'Sekarang: batch yang belum terverifikasi bank',
  })
  inTransitTotal!: number;
}
export class SummaryResponse {
  @ApiProperty({ type: SummaryDto }) data!: SummaryDto;
}

export class MyBatchDto {
  @ApiProperty() id!: string;
  @ApiProperty() code!: string;
  @ApiProperty({ enum: ['HELD', 'IN_HANDOVER'] }) status!: string;
  @ApiProperty({ type: 'integer', format: 'int64' }) currentAmount!: number;
  @ApiProperty() hasDiscrepancy!: boolean;
  @ApiProperty() holderSince!: Date;
}
export class MeDashboardDto {
  @ApiProperty({ type: 'integer', format: 'int64', description: 'Dana di tangan Anda (batch dipegang)' })
  heldTotal!: number;
  @ApiProperty({ type: [MyBatchDto] }) batches!: MyBatchDto[];
  @ApiPropertyOptional({ type: HolderCashDto, nullable: true }) openCycle!: HolderCashDto | null;
  @ApiPropertyOptional({ type: String, nullable: true }) activeTripId!: string | null;
  @ApiProperty({ type: 'integer' }) incomingHandovers!: number;
  @ApiProperty({ type: 'integer' }) outgoingHandovers!: number;
}
export class MeDashboardResponse {
  @ApiProperty({ type: MeDashboardDto }) data!: MeDashboardDto;
}

// ---- Service -----------------------------------------------------------------------------

/** Tanggal WIB hari ini sebagai YYYY-MM-DD. */
const wibToday = () => new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
/** Awal hari WIB (00.00 WIB) dalam UTC. */
const wibStart = (d: string) => new Date(`${d}T00:00:00+07:00`);

interface CashRow {
  holder_id: string;
  cycle_id: string;
  trip_count: number;
  box_count: number;
  since: Date;
}

/** Dashboard posisi dana (FR-DSB-001/002, F-DSB-07). */
@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  /** Siklus kas lapangan terbuka yang berisi perjalanan selesai (F-DSB-02). */
  private openCycles(holderId?: string) {
    const filter = holderId ? Prisma.sql`AND c.holder_id = ${holderId}::uuid` : Prisma.empty;
    return this.prisma.$queryRaw<CashRow[]>`
      SELECT c.holder_id, c.id AS cycle_id,
             count(DISTINCT t.id)::int AS trip_count,
             count(p.id)::int AS box_count,
             coalesce(min(t.ended_at), c.opened_at) AS since
      FROM cash_cycles c
      JOIN trips t ON t.cash_cycle_id = c.id AND t.status IN ('AWAITING_CONFIRM', 'IN_CASH')
      LEFT JOIN trip_pickups p ON p.trip_id = t.id AND p.deleted_at IS NULL
      WHERE c.status = 'OPEN' ${filter}
      GROUP BY c.id`;
  }

  async custody() {
    const [cash, batches, deposits] = await Promise.all([
      this.openCycles(),
      this.prisma.batch.groupBy({
        by: ['holderId', 'status'],
        where: { status: { in: ['HELD', 'IN_HANDOVER'] } },
        _sum: { currentAmount: true },
        _count: { _all: true },
        _min: { holderSince: true },
      }),
      this.prisma.bankDeposit.aggregate({
        where: { status: 'PENDING_VERIFICATION' },
        _sum: { amount: true },
        _count: { _all: true },
      }),
    ]);
    const ids = [...new Set([...cash.map((c) => c.holder_id), ...batches.map((b) => b.holderId)])];
    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, fullName: true, nickname: true, role: true },
    });
    const totals = { fieldHeld: 0n, treasurerHeld: 0n, inHandover: 0n };
    const holders = users.map((user) => {
      const c = cash.find((x) => x.holder_id === user.id);
      const mine = batches.filter((b) => b.holderId === user.id);
      let total = 0n;
      let inHandover = 0n;
      let count = 0;
      let oldest: Date | null = null;
      for (const g of mine) {
        const sum = g._sum.currentAmount ?? 0n;
        total += sum;
        if (g.status === 'IN_HANDOVER') inHandover += sum;
        count += g._count._all;
        if (g._min.holderSince && (!oldest || g._min.holderSince < oldest)) oldest = g._min.holderSince;
      }
      if (user.role === 'FIELD_TEAM') totals.fieldHeld += total - inHandover;
      else totals.treasurerHeld += total - inHandover;
      totals.inHandover += inHandover;
      return {
        user,
        cash: c
          ? { cycleId: c.cycle_id, tripCount: c.trip_count, boxCount: c.box_count, since: c.since }
          : null,
        batches: count
          ? {
              count,
              total: toApiAmount(total),
              inHandoverTotal: toApiAmount(inHandover),
              oldestSince: oldest!,
            }
          : null,
      };
    });
    // Urut: yang memegang paling lama di atas.
    const age = (h: (typeof holders)[number]) =>
      Math.min(h.cash?.since.getTime() ?? Infinity, h.batches?.oldestSince.getTime() ?? Infinity);
    holders.sort((a, b) => age(a) - age(b));
    return {
      holders,
      totals: {
        fieldHeld: toApiAmount(totals.fieldHeld),
        treasurerHeld: toApiAmount(totals.treasurerHeld),
        inHandover: toApiAmount(totals.inHandover),
        awaitingVerification: toApiAmount(deposits._sum.amount ?? 0n),
        awaitingVerificationCount: deposits._count._all,
        uncountedCycles: cash.length,
      },
    };
  }

  async summary(q: SummaryQuery) {
    const today = wibToday();
    const from = q.from ?? `${today.slice(0, 7)}-01`;
    const to = q.to ?? today;
    if (from > to)
      throw new AppError('VALIDATION_ERROR', { fields: ['Tanggal awal harus sebelum tanggal akhir'] });
    const start = wibStart(from);
    const end = new Date(wibStart(to).getTime() + 86_400_000);
    const [[row]] = await Promise.all([
      this.prisma.$queryRaw<
        {
          trips: number;
          pickups: number;
          counted: bigint;
          received: bigint;
          deposited: bigint;
          verified: bigint;
          discrepancy: bigint;
          in_transit: bigint;
        }[]
      >`
      SELECT
        (SELECT count(*)::int FROM trips WHERE started_at >= ${start} AND started_at < ${end} AND status <> 'CANCELLED') AS trips,
        (SELECT count(*)::int FROM trip_pickups WHERE picked_at >= ${start} AND picked_at < ${end} AND deleted_at IS NULL) AS pickups,
        (SELECT coalesce(sum(counted_amount), 0)::bigint FROM batches WHERE counted_at >= ${start} AND counted_at < ${end}) AS counted,
        (SELECT coalesce(sum(e.amount_after), 0)::bigint FROM batch_custody_events e
           JOIN users f ON f.id = e.from_user_id JOIN users t ON t.id = e.to_user_id
           WHERE e.event = 'HANDOVER_ACCEPTED' AND f.role = 'FIELD_TEAM' AND t.role <> 'FIELD_TEAM'
             AND e.created_at >= ${start} AND e.created_at < ${end}) AS received,
        (SELECT coalesce(sum(amount), 0)::bigint FROM bank_deposits
           WHERE deposited_at >= ${from}::date AND deposited_at <= ${to}::date AND status <> 'NEEDS_REVISION') AS deposited,
        (SELECT coalesce(sum(amount), 0)::bigint FROM bank_deposits
           WHERE deposited_at >= ${from}::date AND deposited_at <= ${to}::date AND status = 'VERIFIED') AS verified,
        (SELECT coalesce(sum(amount_before - amount_after), 0)::bigint FROM batch_custody_events
           WHERE event = 'HANDOVER_ACCEPTED' AND amount_before <> amount_after
             AND created_at >= ${start} AND created_at < ${end}) AS discrepancy,
        (SELECT coalesce(sum(current_amount), 0)::bigint FROM batches WHERE status <> 'VERIFIED') AS in_transit`,
    ]);
    return {
      from,
      to,
      tripCount: row.trips,
      pickupCount: row.pickups,
      countedTotal: toApiAmount(row.counted),
      receivedTotal: toApiAmount(row.received),
      depositedTotal: toApiAmount(row.deposited),
      verifiedTotal: toApiAmount(row.verified),
      discrepancyTotal: toApiAmount(row.discrepancy),
      inTransitTotal: toApiAmount(row.in_transit),
    };
  }

  async me(actor: Actor) {
    const me = actor.userId;
    const [batches, cycles, trip, incoming, outgoing] = await Promise.all([
      this.prisma.batch.findMany({
        where: { holderId: me, status: { in: ['HELD', 'IN_HANDOVER'] } },
        select: {
          id: true,
          code: true,
          status: true,
          currentAmount: true,
          hasDiscrepancy: true,
          holderSince: true,
        },
        orderBy: { holderSince: 'asc' },
      }),
      this.openCycles(me),
      this.prisma.trip.findFirst({
        where: { tripHolderId: me, status: 'IN_PROGRESS' },
        select: { id: true },
      }),
      this.prisma.handover.count({
        where: { receiverId: me, status: 'PENDING', expiresAt: { gt: new Date() } },
      }),
      this.prisma.handover.count({
        where: { giverId: me, status: 'PENDING', expiresAt: { gt: new Date() } },
      }),
    ]);
    const c = cycles[0];
    return {
      heldTotal: toApiAmount(batches.reduce((s, b) => s + b.currentAmount, 0n)),
      batches: batches.map((b) => ({ ...b, currentAmount: toApiAmount(b.currentAmount) })),
      openCycle: c
        ? { cycleId: c.cycle_id, tripCount: c.trip_count, boxCount: c.box_count, since: c.since }
        : null,
      activeTripId: trip?.id ?? null,
      incomingHandovers: incoming,
      outgoingHandovers: outgoing,
    };
  }
}

@ApiTags('Dashboard')
@ApiBearerAuth()
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @Get('custody')
  @Roles('TREASURER', 'SUPER_ADMIN')
  @ApiOperation({ operationId: 'dashboard_custody', summary: 'Posisi dana sekarang per pemegang (W02)' })
  @ApiOkResponse({ type: CustodyResponse })
  async custody(): Promise<CustodyResponse> {
    return { data: await this.dashboard.custody() };
  }

  @Get('summary')
  @Roles('TREASURER', 'SUPER_ADMIN')
  @ApiOperation({
    operationId: 'dashboard_summary',
    summary: 'Ringkasan periode (default bulan berjalan, WIB)',
  })
  @ApiOkResponse({ type: SummaryResponse })
  async summary(@Query() q: SummaryQuery): Promise<SummaryResponse> {
    return { data: await this.dashboard.summary(q) };
  }

  @Get('me')
  @ApiOperation({
    operationId: 'dashboard_me',
    summary: 'Beranda HP: dana di tangan saya, kas, serah terima masuk',
  })
  @ApiOkResponse({ type: MeDashboardResponse })
  async me(@CurrentActor() actor: Actor): Promise<MeDashboardResponse> {
    return { data: await this.dashboard.me(actor) };
  }
}

@Module({ controllers: [DashboardController], providers: [DashboardService], exports: [DashboardService] })
export class DashboardModule {}
