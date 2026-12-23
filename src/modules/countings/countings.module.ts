import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Redis } from 'ioredis';
import { CurrentActor, Roles } from '../../common/auth/access';
import { type Actor, effectiveRole } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { uuidv7 } from '../../common/ids/uuidv7';
import { Idempotent } from '../../common/idempotency/idempotency.interceptor';
import { fromApiAmount, toApiAmount } from '../../common/money/rupiah';
import { pageArgs, toPage } from '../../common/pagination/pagination';
import { PrismaService, type Tx } from '../../common/prisma/prisma.service';
import { REDIS } from '../../common/redis/redis.module';
import { CodeSequenceService } from '../../common/sequences/code-sequence.service';
import { SettingsService } from '../../common/settings/settings.service';
import { TotpService } from '../../common/totp/totp.service';
import type { Prisma } from '../../generated/prisma/client';
import { CashModule, CashService } from '../cash/cash.module';
import { MediaModule } from '../media/media.module';
import { MediaService } from '../media/media.service';
import { NotificationsService } from '../notifications/notifications.module';
import {
  type BatchDetailDto,
  type BatchDto,
  BatchListResponse,
  BatchPageResponse,
  BatchQuery,
  BatchResponse,
  CountingResultResponse,
  CreateCountingDto,
  NOTE_DENOMINATIONS,
  WitnessConfirmDto,
} from './countings.dto';

const WITNESS_TTL_SECONDS = 30 * 60; // FR-CNT-004

const brief = { select: { id: true, fullName: true, nickname: true, role: true } } as const;
const batchInclude = {
  counter: brief,
  witness: brief,
  holder: brief,
  _count: { select: { trips: true } },
} as const;
type BatchRow = Prisma.BatchGetPayload<{ include: typeof batchInclude }>;

const toBatchDto = (b: BatchRow): BatchDto => ({
  id: b.id,
  code: b.code,
  status: b.status,
  countedAmount: toApiAmount(b.countedAmount),
  currentAmount: toApiAmount(b.currentAmount),
  denominations: (b.denominations as Record<string, number> | null) ?? null,
  boxCount: b.boxCount,
  avgPerBox: b.avgPerBox === null ? null : toApiAmount(b.avgPerBox),
  countingPhotoMediaId: b.countingPhotoMediaId,
  countedBy: b.counter,
  witness: b.witness,
  witnessVerifiedAt: b.witnessVerifiedAt,
  countedAt: b.countedAt,
  holder: b.holder,
  holderSince: b.holderSince,
  hasDiscrepancy: b.hasDiscrepancy,
  note: b.note,
  cashCycleId: b.cashCycleId,
  tripCount: b._count.trips,
});

/** FR-CNT-003: rincian pecahan harus berjumlah sama dengan nominal. Mengembalikan bentuk bersihnya. */
export function checkDenominations(d: Record<string, number> | null | undefined, amount: number) {
  if (!d || !Object.keys(d).length) return null;
  let total = 0n;
  const clean: Record<string, number> = {};
  for (const [k, v] of Object.entries(d)) {
    if (!Number.isSafeInteger(v) || v < 0)
      throw new AppError('VALIDATION_ERROR', { fields: [`Jumlah pecahan ${k} harus bilangan bulat ≥ 0`] });
    if (k === 'coins') total += BigInt(v);
    else if ((NOTE_DENOMINATIONS as readonly string[]).includes(k)) total += BigInt(k) * BigInt(v);
    else throw new AppError('VALIDATION_ERROR', { fields: [`Pecahan ${k} tidak dikenal`] });
    if (v > 0) clean[k] = v;
  }
  if (total !== BigInt(amount)) throw new AppError('DENOMINATION_MISMATCH', { total: Number(total), amount });
  return clean;
}

interface PendingCounting {
  id: string;
  cashCycleId: string;
  counterId: string;
  witnessId: string;
  countedAmount: number;
  denominations: Record<string, number> | null;
  photoMediaId: string;
  note: string | null;
  tripIds: string[];
  countedAt: string;
  deadline: string;
}

/**
 * Penghitungan → batch (FR-CNT-001..007, BR-09..12). Selalu online (TOTP diverifikasi server).
 * Tanpa saksi: batch langsung terbentuk. Dengan saksi: menunggu saksi memasukkan kodenya dalam 30 menit.
 */
@Injectable()
export class CountingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly codes: CodeSequenceService,
    private readonly settings: SettingsService,
    private readonly totp: TotpService,
    private readonly media: MediaService,
    private readonly cash: CashService,
    private readonly notifications: NotificationsService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async create(actor: Actor, dto: CreateCountingDto) {
    const denominations = checkDenominations(dto.denominations, dto.countedAmount);
    const witnessRequired = await this.settings.get('counting_witness_required');
    if (witnessRequired && !dto.witnessId)
      throw new AppError('VALIDATION_ERROR', { fields: ['Saksi penghitungan wajib dipilih'] });
    if (dto.witnessId === actor.userId)
      throw new AppError('VALIDATION_ERROR', { fields: ['Saksi harus orang lain'] });

    const id = uuidv7();
    let pushIds: string[] = [];
    const result = await this.prisma.$transaction(
      async (tx) => {
        const tripIds = await this.assertCountable(tx, actor, dto.cashCycleId);
        await this.media.assertUsable(tx, actor, dto.photoMediaId, 'COUNTING');
        await this.totp.verify(tx, actor, actor.userId, dto.totpCode); // BR-11/12

        if (!dto.witnessId) {
          const batch = await this.createBatch(tx, actor, {
            id,
            cashCycleId: dto.cashCycleId,
            counterId: actor.userId,
            witnessId: null,
            countedAmount: dto.countedAmount,
            denominations,
            photoMediaId: dto.photoMediaId,
            note: dto.note ?? null,
            tripIds,
            countedAt: new Date(),
          });
          return {
            id,
            status: 'DONE' as const,
            witnessDeadline: null,
            witness: null,
            countedAmount: dto.countedAmount,
            batch,
          };
        }

        const witness = await tx.user.findFirst({
          where: {
            id: dto.witnessId,
            status: 'ACTIVE',
            role: { in: ['FIELD_TEAM', 'TREASURER', 'SUPER_ADMIN'] },
          },
          select: brief.select,
        });
        if (!witness) throw new AppError('VALIDATION_ERROR', { fields: ['Saksi tidak valid'] });
        const deadline = new Date(Date.now() + WITNESS_TTL_SECONDS * 1000);
        const pending: PendingCounting = {
          id,
          cashCycleId: dto.cashCycleId,
          counterId: actor.userId,
          witnessId: witness.id,
          countedAmount: dto.countedAmount,
          denominations,
          photoMediaId: dto.photoMediaId,
          note: dto.note ?? null,
          tripIds,
          countedAt: new Date().toISOString(),
          deadline: deadline.toISOString(),
        };
        await this.redis.set(this.key(id), JSON.stringify(pending), 'EX', WITNESS_TTL_SECONDS);
        pushIds = await this.notifications.notify(tx, [witness.id], {
          type: 'COUNTING_WITNESS_REQUEST',
          title: 'Anda diminta menjadi saksi penghitungan',
          body: 'Buka aplikasi dan masukkan kode keamanan Anda dalam 30 menit.',
          deepLink: `jejakamanah://countings/${id}`,
          data: { countingId: id },
          highPriority: true,
        });
        await this.audit.log(
          actor,
          {
            action: 'COUNTING_SUBMITTED',
            entityType: 'cash_cycle',
            entityId: dto.cashCycleId,
            after: { countingId: id, countedAmount: dto.countedAmount, witnessId: witness.id },
          },
          tx,
        );
        return {
          id,
          status: 'AWAITING_WITNESS' as const,
          witnessDeadline: deadline,
          witness,
          countedAmount: dto.countedAmount,
          batch: null,
        };
      },
      { timeout: 15_000 },
    );
    await this.notifications.push(pushIds);
    return result;
  }

  async witnessConfirm(actor: Actor, id: string, code: string) {
    const existing = await this.prisma.batch.findUnique({ where: { id } });
    if (existing) {
      if (existing.witnessId !== actor.userId) throw new AppError('FORBIDDEN');
      return this.result(id);
    }
    const raw = await this.redis.get(this.key(id));
    if (!raw) throw new AppError('COUNTING_EXPIRED');
    const p = JSON.parse(raw) as PendingCounting;
    if (p.witnessId !== actor.userId) throw new AppError('FORBIDDEN');

    await this.prisma.$transaction(
      async (tx) => {
        // Kirim ulang bersamaan (jaringan lambat): yang kedua menunggu kunci siklus lalu melihat batch sudah ada.
        await tx.$queryRaw`SELECT id FROM cash_cycles WHERE id = ${p.cashCycleId}::uuid FOR UPDATE`;
        if (await tx.batch.count({ where: { id } })) return;
        const counter = await tx.user.findUniqueOrThrow({ where: { id: p.counterId } });
        const counterActor: Actor = { ...actor, userId: counter.id, role: counter.role };
        const tripIds = await this.assertCountable(tx, counterActor, p.cashCycleId);
        // Isi siklus berubah sejak dihitung → hitungan tidak berlaku lagi.
        if (tripIds.length !== p.tripIds.length || tripIds.some((t) => !p.tripIds.includes(t)))
          throw new AppError('COUNTING_EXPIRED');
        await this.totp.verify(tx, actor, actor.userId, code);
        await this.createBatch(tx, actor, {
          ...p,
          tripIds,
          countedAt: new Date(p.countedAt),
          witnessVerifiedAt: new Date(),
        });
      },
      { timeout: 15_000 },
    );
    await this.redis.del(this.key(id));
    return this.result(id);
  }

  /** Status penghitungan untuk penghitung/saksi (menunggu saksi / selesai / kedaluwarsa). */
  async result(id: string, actor?: Actor) {
    const batch = await this.prisma.batch.findUnique({ where: { id }, include: batchInclude });
    if (batch && actor && !(await this.prisma.batch.count({ where: { id, ...this.visibility(actor) } })))
      throw new AppError('NOT_FOUND');
    if (batch) {
      return {
        id,
        status: 'DONE' as const,
        witnessDeadline: null,
        witness: batch.witness,
        countedAmount: toApiAmount(batch.countedAmount),
        batch: await this.detail(this.prisma, id),
      };
    }
    const raw = await this.redis.get(this.key(id));
    if (!raw)
      return {
        id,
        status: 'EXPIRED' as const,
        witnessDeadline: null,
        witness: null,
        countedAmount: null,
        batch: null,
      };
    const p = JSON.parse(raw) as PendingCounting;
    if (actor && effectiveRole(actor) === 'FIELD_TEAM' && ![p.counterId, p.witnessId].includes(actor.userId))
      throw new AppError('NOT_FOUND');
    const witness = await this.prisma.user.findUnique({ where: { id: p.witnessId }, select: brief.select });
    return {
      id,
      status: 'AWAITING_WITNESS' as const,
      witnessDeadline: new Date(p.deadline),
      witness,
      countedAmount: p.countedAmount,
      batch: null,
    };
  }

  // ---- batch ------------------------------------------------------------------

  async listBatches(actor: Actor, q: BatchQuery) {
    const where: Prisma.BatchWhereInput = {
      ...(q.status ? { status: q.status } : {}),
      ...(q.holderId ? { holderId: q.holderId } : {}),
      ...this.visibility(actor),
    };
    const rows = await this.prisma.batch.findMany({ ...pageArgs(q, where), include: batchInclude });
    return toPage(rows.map(toBatchDto), q);
  }

  /** Batch yang sedang saya pegang (M17). */
  async mine(actor: Actor) {
    const rows = await this.prisma.batch.findMany({
      where: { holderId: actor.userId, status: { in: ['HELD', 'IN_HANDOVER'] } },
      include: batchInclude,
      orderBy: { countedAt: 'desc' },
    });
    return rows.map(toBatchDto);
  }

  async getBatch(actor: Actor, id: string) {
    if (!(await this.prisma.batch.count({ where: { id, ...this.visibility(actor) } })))
      throw new AppError('NOT_FOUND');
    return this.detail(this.prisma, id);
  }

  private async detail(db: Tx | PrismaService, id: string): Promise<BatchDetailDto> {
    const b = await db.batch.findUniqueOrThrow({
      where: { id },
      include: {
        ...batchInclude,
        trips: { include: { trip: { include: { tripHolder: brief } } } },
        events: { include: { fromUser: brief, toUser: brief }, orderBy: { id: 'asc' } },
        handoverItems: {
          include: { handover: { include: { giver: brief, receiver: brief } } },
          orderBy: { id: 'asc' },
        },
        depositItems: {
          include: { bankDeposit: { include: { creator: brief, verifier: brief, bankAccount: true } } },
          orderBy: { id: 'asc' },
        },
      },
    });
    return {
      ...toBatchDto(b),
      trips: b.trips
        .map(({ trip: t }) => ({
          id: t.id,
          code: t.code,
          startedAt: t.startedAt,
          endedAt: t.endedAt,
          pickupCount: t.pickupCount,
          tripHolder: t.tripHolder,
          beforePhotoMediaId: t.beforePhotoMediaId,
          afterPhotoMediaId: t.afterPhotoMediaId,
        }))
        .sort((a, c) => a.startedAt.getTime() - c.startedAt.getTime()),
      events: b.events.map((e) => ({
        id: e.id,
        event: e.event,
        fromUser: e.fromUser,
        toUser: e.toUser,
        amountBefore: e.amountBefore === null ? null : toApiAmount(e.amountBefore),
        amountAfter: e.amountAfter === null ? null : toApiAmount(e.amountAfter),
        handoverId: e.handoverId,
        bankDepositId: e.bankDepositId,
        createdAt: e.createdAt,
      })),
      // FR-DSB-003: termasuk serah terima yang ditolak / dibatalkan / kedaluwarsa.
      handovers: b.handoverItems.map(({ handover: h, ...i }) => ({
        id: h.id,
        code: h.code,
        status: h.status,
        giver: h.giver,
        receiver: h.receiver,
        amountGiven: toApiAmount(i.amountGiven),
        amountReceived: i.amountReceived === null ? null : toApiAmount(i.amountReceived),
        givenAt: h.givenAt,
        respondedAt: h.respondedAt,
        reason: h.reason,
        isDistanceFlagged: h.isDistanceFlagged,
      })),
      deposits: b.depositItems.map(({ bankDeposit: d, ...i }) => ({
        id: d.id,
        code: d.code,
        status: d.status,
        bankName: d.bankAccount.bankName,
        amount: toApiAmount(i.amount),
        depositedAt: d.depositedAt.toISOString().slice(0, 10),
        createdAt: d.createdAt,
        createdBy: d.creator,
        verifiedBy: d.verifier,
        verifiedAt: d.verifiedAt,
        revisionReason: d.revisionReason,
      })),
    };
  }

  /** Tim lapangan: batch yang ia pegang, hitung, saksikan, atau pernah terlibat serah terimanya. */
  private visibility(actor: Actor): Prisma.BatchWhereInput {
    if (effectiveRole(actor) !== 'FIELD_TEAM') return {};
    return {
      OR: [
        { holderId: actor.userId },
        { countedBy: actor.userId },
        { witnessId: actor.userId },
        { events: { some: { OR: [{ fromUserId: actor.userId }, { toUserId: actor.userId }] } } },
        {
          handoverItems: {
            some: { handover: { OR: [{ giverId: actor.userId }, { receiverId: actor.userId }] } },
          },
        },
      ],
    };
  }

  // ---- inti -------------------------------------------------------------------

  /**
   * FR-CNT-001 + BR-09: pemegang siklus OPEN, ≥ 1 perjalanan IN_CASH, tidak ada perjalanan berjalan /
   * menunggu konfirmasi milik penyimpan kas ini, tidak ada pindah kas yang menunggu. Mengunci siklus.
   */
  private async assertCountable(tx: Tx, actor: Actor, cycleId: string): Promise<string[]> {
    const rows = await tx.$queryRaw<{ holder_id: string; status: string }[]>`
      SELECT holder_id, status FROM cash_cycles WHERE id = ${cycleId}::uuid FOR UPDATE`;
    const cycle = rows[0];
    if (!cycle) throw new AppError('NOT_FOUND');
    if (cycle.holder_id !== actor.userId) throw new AppError('FORBIDDEN');
    if (cycle.status !== 'OPEN') throw new AppError('CYCLE_NOT_COUNTABLE');
    const active = await tx.trip.count({
      where: {
        OR: [{ cashKeeperId: cycle.holder_id }, { cashCycleId: cycleId }],
        status: { in: ['IN_PROGRESS', 'AWAITING_CONFIRM'] },
      },
    });
    if (active) throw new AppError('CYCLE_HAS_ACTIVE_TRIP');
    if (await this.cash.pendingRequest(tx, cycleId)) throw new AppError('CASH_TRANSFER_PENDING');
    const trips = await tx.trip.findMany({
      where: { cashCycleId: cycleId, status: 'IN_CASH' },
      select: { id: true },
    });
    if (!trips.length) throw new AppError('CYCLE_NOT_COUNTABLE');
    return trips.map((t) => t.id);
  }

  /** FR-CNT-005/006 dalam satu transaksi: batch HELD, batch_trips, perjalanan COUNTED, siklus ditutup, event CREATED. */
  private async createBatch(
    tx: Tx,
    actor: Actor,
    p: {
      id: string;
      cashCycleId: string;
      counterId: string;
      witnessId: string | null;
      countedAmount: number;
      denominations: Record<string, number> | null;
      photoMediaId: string;
      note: string | null;
      tripIds: string[];
      countedAt: Date;
      witnessVerifiedAt?: Date;
    },
  ) {
    const amount = fromApiAmount(p.countedAmount);
    const boxCount = await tx.tripPickup.count({
      where: { tripId: { in: p.tripIds }, deletedAt: null, condition: 'NORMAL' },
    });
    const code = await this.codes.next(tx, 'STR', p.countedAt);
    const now = new Date();
    await tx.batch.create({
      data: {
        id: p.id,
        code,
        cashCycleId: p.cashCycleId,
        countedAmount: amount,
        currentAmount: amount,
        denominations: p.denominations ?? undefined,
        boxCount,
        avgPerBox: boxCount > 0 ? amount / BigInt(boxCount) : null,
        countingPhotoMediaId: p.photoMediaId,
        countedBy: p.counterId,
        witnessId: p.witnessId,
        witnessVerifiedAt: p.witnessVerifiedAt ?? null,
        countedAt: p.countedAt,
        holderId: p.counterId,
        holderSince: now,
        note: p.note,
        trips: { create: p.tripIds.map((tripId) => ({ tripId })) },
      },
    });
    await tx.trip.updateMany({ where: { id: { in: p.tripIds } }, data: { status: 'COUNTED' } });
    await tx.cashCycle.update({
      where: { id: p.cashCycleId },
      data: { status: 'COUNTED', countedAt: now, batchId: p.id },
    });
    await tx.cashCycleCustodyEvent.create({
      data: { cashCycleId: p.cashCycleId, event: 'COUNTED', fromUserId: p.counterId, note: code },
    });
    await tx.batchCustodyEvent.create({
      data: { batchId: p.id, event: 'CREATED', toUserId: p.counterId, amountAfter: amount },
    });
    await this.audit.log(
      actor,
      {
        action: 'BATCH_CREATED',
        entityType: 'batch',
        entityId: p.id,
        after: {
          code,
          cashCycleId: p.cashCycleId,
          countedAmount: p.countedAmount,
          boxCount,
          tripIds: p.tripIds,
          witnessId: p.witnessId,
        },
      },
      tx,
    );
    return this.detail(tx, p.id);
  }

  private key(id: string) {
    return `counting:${id}`;
  }
}

@ApiTags('countings')
@ApiBearerAuth()
@Controller('countings')
export class CountingsController {
  constructor(private readonly countings: CountingsService) {}

  @Post()
  @HttpCode(200)
  @Roles('FIELD_TEAM', 'SUPER_ADMIN')
  @Idempotent()
  @ApiOperation({
    operationId: 'countings_create',
    summary: 'Penghitungan kas lapangan → batch (butuh kode keamanan)',
  })
  @ApiOkResponse({ type: CountingResultResponse })
  async create(
    @CurrentActor() actor: Actor,
    @Body() dto: CreateCountingDto,
  ): Promise<CountingResultResponse> {
    return { data: await this.countings.create(actor, dto) };
  }

  @Get(':id')
  @ApiOperation({ operationId: 'countings_get', summary: 'Status penghitungan (menunggu saksi / selesai)' })
  @ApiOkResponse({ type: CountingResultResponse })
  async get(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<CountingResultResponse> {
    return { data: await this.countings.result(id, actor) };
  }

  @Post(':id/witness-confirm')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'countings_witnessConfirm',
    summary: 'Saksi mengonfirmasi dengan kode keamanannya',
  })
  @ApiOkResponse({ type: CountingResultResponse })
  async witness(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: WitnessConfirmDto,
  ): Promise<CountingResultResponse> {
    return { data: await this.countings.witnessConfirm(actor, id, dto.totpCode) };
  }
}

@ApiTags('batches')
@ApiBearerAuth()
@Controller('batches')
export class BatchesController {
  constructor(private readonly countings: CountingsService) {}

  @Get()
  @ApiOperation({ operationId: 'batches_list', summary: 'Daftar batch (tim lapangan: yang terlibat)' })
  @ApiOkResponse({ type: BatchPageResponse })
  list(@CurrentActor() actor: Actor, @Query() q: BatchQuery): Promise<BatchPageResponse> {
    return this.countings.listBatches(actor, q);
  }

  @Get('mine')
  @ApiOperation({ operationId: 'batches_mine', summary: 'Batch yang saya pegang' })
  @ApiOkResponse({ type: BatchListResponse })
  async mine(@CurrentActor() actor: Actor): Promise<BatchListResponse> {
    return { data: await this.countings.mine(actor) };
  }

  @Get(':id')
  @ApiOperation({ operationId: 'batches_get', summary: 'Detail batch + jejak pemegang' })
  @ApiOkResponse({ type: BatchResponse })
  async get(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string): Promise<BatchResponse> {
    return { data: await this.countings.getBatch(actor, id) };
  }
}

@Module({
  imports: [MediaModule, CashModule],
  controllers: [CountingsController, BatchesController],
  providers: [CountingsService],
})
export class CountingsModule {}
