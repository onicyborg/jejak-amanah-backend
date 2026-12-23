import {
  Body,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Module,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentActor, Roles } from '../../common/auth/access';
import { type Actor, effectiveRole } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { pageArgs, toPage } from '../../common/pagination/pagination';
import { PrismaService, type Tx } from '../../common/prisma/prisma.service';
import type { Prisma } from '../../generated/prisma/client';
import { MediaModule } from '../media/media.module';
import { MediaService } from '../media/media.service';
import { NotificationsService } from '../notifications/notifications.module';
import { toTripDto, tripInclude } from '../trips/trips.service';
import { lockOpenCycle } from './cash-cycle';
import {
  CashCycleDetailDto,
  CashCycleDto,
  CashCyclePageResponse,
  CashCycleQuery,
  CashCycleResponse,
  CashMeResponse,
  CashTransferDto,
  GalleryItemDto,
  GalleryResponse,
  RequestTransferDto,
  RespondTransferDto,
} from './cash.dto';

const brief = { select: { id: true, fullName: true, nickname: true, role: true } } as const;
const cycleInclude = {
  holder: brief,
  batch: { select: { code: true } },
  trips: { select: { pickupCount: true } },
} as const;
type CycleRow = Prisma.CashCycleGetPayload<{ include: typeof cycleInclude }>;

const DAY_MS = 86_400_000;

const toCycleDto = (c: CycleRow, now = Date.now()): CashCycleDto => ({
  id: c.id,
  status: c.status,
  holder: c.holder,
  openedAt: c.openedAt,
  firstTripAt: c.firstTripAt,
  ageDays: c.firstTripAt && c.status === 'OPEN' ? Math.floor((now - c.firstTripAt.getTime()) / DAY_MS) : null,
  countedAt: c.countedAt,
  batchId: c.batchId,
  batchCode: c.batch?.code ?? null,
  mergedIntoId: c.mergedIntoId,
  tripCount: c.trips.length,
  boxCount: c.trips.reduce((a, t) => a + t.pickupCount, 0),
});

/**
 * Kas lapangan (FR-CASH-001..004, BR-03, BR-04): satu siklus terbuka per pemegang, pindah pemegang
 * dengan konfirmasi + foto penerima, gabung siklus bila penerima sudah punya siklus terbuka.
 */
@Injectable()
export class CashService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly media: MediaService,
    private readonly notifications: NotificationsService,
  ) {}

  async me(actor: Actor) {
    const open = await this.prisma.cashCycle.findFirst({ where: { holderId: actor.userId, status: 'OPEN' } });
    return {
      cycle: open ? await this.detail(this.prisma, open.id) : null,
      incomingTransfers: await this.incomingTransfers(actor.userId),
    };
  }

  async list(actor: Actor, q: CashCycleQuery) {
    const where: Prisma.CashCycleWhereInput = {
      ...(q.status ? { status: q.status } : {}),
      ...this.visibility(actor),
    };
    const rows = await this.prisma.cashCycle.findMany({ ...pageArgs(q, where), include: cycleInclude });
    return toPage(
      rows.map((c) => toCycleDto(c)),
      q,
    );
  }

  async get(actor: Actor, id: string) {
    if (!(await this.prisma.cashCycle.count({ where: { id, ...this.visibility(actor) } })))
      throw new AppError('NOT_FOUND');
    return this.detail(this.prisma, id);
  }

  /** FR-CASH-002: foto dana berurutan (sesudah perjalanan n ↔ sebelum perjalanan n+1). */
  async gallery(actor: Actor, id: string): Promise<GalleryItemDto[]> {
    if (!(await this.prisma.cashCycle.count({ where: { id, ...this.visibility(actor) } })))
      throw new AppError('NOT_FOUND');
    const trips = await this.prisma.trip.findMany({
      where: { cashCycleId: id },
      orderBy: { startedAt: 'asc' },
    });
    return trips.flatMap((t) => [
      {
        tripId: t.id,
        tripCode: t.code,
        kind: 'BEFORE' as const,
        mediaId: t.beforePhotoMediaId,
        note: t.beforePhotoMediaId
          ? null
          : t.beforePhotoMissingFlag
            ? ('MISSING' as const)
            : t.beforePhotoSkippedReason === 'CASH_EMPTY'
              ? ('CASH_EMPTY' as const)
              : null,
        at: t.startedAt,
      },
      {
        tripId: t.id,
        tripCode: t.code,
        kind: 'AFTER' as const,
        mediaId: t.afterPhotoMediaId,
        note: null,
        at: t.endedAt,
      },
    ]);
  }

  async requestTransfer(actor: Actor, cycleId: string, dto: RequestTransferDto) {
    if (dto.toUserId === actor.userId)
      throw new AppError('VALIDATION_ERROR', { fields: ['Pilih orang lain sebagai penerima kas'] });
    let pushIds: string[] = [];
    const result = await this.prisma.$transaction(async (tx) => {
      const cycle = await this.lockCycle(tx, cycleId);
      if (cycle.holderId !== actor.userId) throw new AppError('FORBIDDEN');
      if (cycle.status !== 'OPEN') throw new AppError('CYCLE_NOT_COUNTABLE');
      if (await this.pendingRequest(tx, cycleId)) throw new AppError('CASH_TRANSFER_PENDING');
      const receiver = await tx.user.findFirst({
        where: { id: dto.toUserId, status: 'ACTIVE', role: { in: ['FIELD_TEAM', 'SUPER_ADMIN'] } },
      });
      if (!receiver) throw new AppError('VALIDATION_ERROR', { fields: ['Penerima kas tidak valid'] });
      const ev = await tx.cashCycleCustodyEvent.create({
        data: {
          cashCycleId: cycleId,
          event: 'TRANSFER_REQUESTED',
          fromUserId: actor.userId,
          toUserId: dto.toUserId,
          note: dto.note ?? null,
        },
      });
      pushIds = await this.notifications.notify(tx, [dto.toUserId], {
        type: 'CASH_TRANSFER_REQUEST',
        title: 'Ada kas lapangan untuk Anda',
        body: 'Seseorang ingin memindahkan kas lapangan kepada Anda. Buka untuk menerima dengan foto.',
        deepLink: `jejakamanah://cash/transfers/${ev.id}`,
        data: { eventId: ev.id, cashCycleId: cycleId },
        highPriority: true,
      });
      await this.audit.log(
        actor,
        {
          action: 'CASH_TRANSFER_REQUESTED',
          entityType: 'cash_cycle',
          entityId: cycleId,
          after: { eventId: ev.id, toUserId: dto.toUserId },
        },
        tx,
      );
      return this.detail(tx, cycleId);
    });
    await this.notifications.push(pushIds);
    return result;
  }

  async respondTransfer(actor: Actor, eventId: string, dto: RespondTransferDto) {
    if (dto.decision === 'REJECT' && !dto.note?.trim()) throw new AppError('REASON_REQUIRED');
    if (dto.decision === 'ACCEPT' && !dto.photoMediaId)
      throw new AppError('VALIDATION_ERROR', { fields: ['Foto kas yang diterima wajib diambil'] });
    let pushIds: string[] = [];
    const result = await this.prisma.$transaction(async (tx) => {
      const req = await tx.cashCycleCustodyEvent.findUnique({ where: { id: eventId } });
      if (!req || req.event !== 'TRANSFER_REQUESTED') throw new AppError('NOT_FOUND');
      if (req.toUserId !== actor.userId) throw new AppError('FORBIDDEN');
      const cycle = await this.lockCycle(tx, req.cashCycleId);
      const pending = await this.pendingRequest(tx, cycle.id);
      if (pending?.id !== eventId || cycle.status !== 'OPEN' || cycle.holderId !== req.fromUserId)
        throw new AppError('CASH_TRANSFER_RESOLVED');

      let targetId = cycle.id;
      if (dto.decision === 'REJECT') {
        await tx.cashCycleCustodyEvent.create({
          data: {
            cashCycleId: cycle.id,
            event: 'TRANSFER_REJECTED',
            fromUserId: req.fromUserId,
            toUserId: actor.userId,
            note: dto.note ?? null,
          },
        });
      } else {
        await this.media.assertUsable(tx, actor, dto.photoMediaId!, 'CASH_TRANSFER');
        const base = {
          fromUserId: req.fromUserId,
          toUserId: actor.userId,
          photoMediaId: dto.photoMediaId!,
          lat: dto.lat ?? null,
          lng: dto.lng ?? null,
          note: dto.note ?? null,
        };
        await tx.cashCycleCustodyEvent.create({
          data: { cashCycleId: cycle.id, event: 'TRANSFERRED', ...base },
        });
        const receiverCycle = await lockOpenCycle(tx, actor.userId);
        if (receiverCycle) {
          // FR-CASH-004: penerima sudah punya siklus terbuka → digabung ke siklus penerima.
          targetId = receiverCycle;
          await tx.trip.updateMany({
            where: { cashCycleId: cycle.id },
            data: { cashCycleId: receiverCycle },
          });
          await tx.cashCycle.update({
            where: { id: cycle.id },
            data: { status: 'MERGED', mergedIntoId: receiverCycle },
          });
          await tx.$executeRaw`
            UPDATE cash_cycles SET first_trip_at = LEAST(first_trip_at, ${cycle.firstTripAt}), updated_at = now()
            WHERE id = ${receiverCycle}::uuid`;
          await tx.cashCycleCustodyEvent.createMany({
            data: [
              {
                cashCycleId: cycle.id,
                event: 'MERGED',
                fromUserId: req.fromUserId,
                toUserId: actor.userId,
                note: `Digabung ke siklus ${receiverCycle}`,
              },
              {
                cashCycleId: receiverCycle,
                event: 'MERGED',
                fromUserId: req.fromUserId,
                toUserId: actor.userId,
                note: `Gabungan dari siklus ${cycle.id}`,
              },
            ],
          });
        } else {
          await tx.cashCycle.update({ where: { id: cycle.id }, data: { holderId: actor.userId } });
        }
      }
      pushIds = await this.notifications.notify(tx, [req.fromUserId!], {
        type: 'CASH_TRANSFER_RESULT',
        title: dto.decision === 'ACCEPT' ? 'Kas lapangan sudah diterima' : 'Pemindahan kas ditolak',
        body: dto.decision === 'ACCEPT' ? 'Penerima sudah mengonfirmasi dengan foto.' : `Alasan: ${dto.note}`,
        deepLink: `jejakamanah://cash`,
        data: { cashCycleId: targetId },
      });
      await this.audit.log(
        actor,
        {
          action: dto.decision === 'ACCEPT' ? 'CASH_TRANSFER_ACCEPTED' : 'CASH_TRANSFER_REJECTED',
          entityType: 'cash_cycle',
          entityId: cycle.id,
          after: { eventId, targetCycleId: targetId, merged: targetId !== cycle.id, note: dto.note ?? null },
        },
        tx,
      );
      return this.detail(tx, targetId);
    });
    await this.notifications.push(pushIds);
    return result;
  }

  // ---------------------------------------------------------------------------

  async detail(db: Tx | PrismaService, id: string): Promise<CashCycleDetailDto> {
    const c = await db.cashCycle.findUnique({
      where: { id },
      include: {
        ...cycleInclude,
        events: { include: { fromUser: brief, toUser: brief }, orderBy: { id: 'asc' } },
      },
    });
    if (!c) throw new AppError('NOT_FOUND');
    const trips = await db.trip.findMany({
      where: { cashCycleId: id },
      include: tripInclude,
      orderBy: { startedAt: 'asc' },
    });
    const activeTripCount =
      c.status === 'OPEN'
        ? await db.trip.count({
            where: { cashKeeperId: c.holderId, status: { in: ['IN_PROGRESS', 'AWAITING_CONFIRM'] } },
          })
        : 0;
    const pending = c.status === 'OPEN' ? await this.pendingRequest(db, id) : null;
    const inCash = trips.filter((t) => t.status === 'IN_CASH').length;
    return {
      ...toCycleDto(c),
      trips: trips.map(toTripDto),
      events: c.events.map((e) => ({
        id: e.id,
        event: e.event,
        fromUser: e.fromUser,
        toUser: e.toUser,
        photoMediaId: e.photoMediaId,
        note: e.note,
        createdAt: e.createdAt,
      })),
      pendingTransfer: pending ? this.transferDto(pending, c.events, trips.length) : null,
      activeTripCount,
      canCount: c.status === 'OPEN' && inCash > 0 && activeTripCount === 0 && !pending,
    };
  }

  private transferDto(
    req: {
      id: string;
      cashCycleId: string;
      note: string | null;
      createdAt: Date;
      fromUserId: string | null;
      toUserId: string | null;
    },
    events: {
      id: string;
      fromUser: CashTransferDto['fromUser'] | null;
      toUser: CashTransferDto['toUser'] | null;
    }[],
    tripCount: number,
  ): CashTransferDto {
    const ev = events.find((e) => e.id === req.id)!;
    return {
      eventId: req.id,
      cashCycleId: req.cashCycleId,
      fromUser: ev.fromUser!,
      toUser: ev.toUser!,
      note: req.note,
      requestedAt: req.createdAt,
      tripCount,
    };
  }

  private async incomingTransfers(userId: string): Promise<CashTransferDto[]> {
    const requests = await this.prisma.cashCycleCustodyEvent.findMany({
      where: { event: 'TRANSFER_REQUESTED', toUserId: userId, cashCycle: { status: 'OPEN' } },
      include: {
        fromUser: brief,
        toUser: brief,
        cashCycle: { include: { _count: { select: { trips: true } } } },
      },
    });
    const out: CashTransferDto[] = [];
    for (const r of requests) {
      const pending = await this.pendingRequest(this.prisma, r.cashCycleId);
      if (pending?.id !== r.id) continue;
      out.push({
        eventId: r.id,
        cashCycleId: r.cashCycleId,
        fromUser: r.fromUser!,
        toUser: r.toUser!,
        note: r.note,
        requestedAt: r.createdAt,
        tripCount: r.cashCycle._count.trips,
      });
    }
    return out;
  }

  /** Permintaan pindah kas yang belum dijawab: event transfer terakhir masih TRANSFER_REQUESTED. */
  async pendingRequest(db: Tx | PrismaService, cycleId: string) {
    const last = await db.cashCycleCustodyEvent.findFirst({
      where: {
        cashCycleId: cycleId,
        event: { in: ['TRANSFER_REQUESTED', 'TRANSFERRED', 'TRANSFER_REJECTED'] },
      },
      orderBy: { id: 'desc' },
    });
    return last?.event === 'TRANSFER_REQUESTED' ? last : null;
  }

  private async lockCycle(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM cash_cycles WHERE id = ${id}::uuid FOR UPDATE`;
    if (!rows.length) throw new AppError('NOT_FOUND');
    return tx.cashCycle.findUniqueOrThrow({ where: { id } });
  }

  /** Tim lapangan: siklus yang ia pegang atau pernah terlibat pindah kas. */
  private visibility(actor: Actor): Prisma.CashCycleWhereInput {
    if (effectiveRole(actor) !== 'FIELD_TEAM') return {};
    return {
      OR: [
        { holderId: actor.userId },
        { events: { some: { OR: [{ fromUserId: actor.userId }, { toUserId: actor.userId }] } } },
      ],
    };
  }
}

@ApiTags('cash')
@ApiBearerAuth()
@Controller('cash')
export class CashController {
  constructor(private readonly cash: CashService) {}

  @Get('me')
  @ApiOperation({ operationId: 'cash_me', summary: 'Kas lapangan saya (siklus terbuka + pindah kas masuk)' })
  @ApiOkResponse({ type: CashMeResponse })
  async me(@CurrentActor() actor: Actor): Promise<CashMeResponse> {
    return { data: await this.cash.me(actor) };
  }

  @Get('cycles')
  @ApiOperation({ operationId: 'cash_cycles', summary: 'Daftar siklus kas lapangan' })
  @ApiOkResponse({ type: CashCyclePageResponse })
  list(@CurrentActor() actor: Actor, @Query() q: CashCycleQuery): Promise<CashCyclePageResponse> {
    return this.cash.list(actor, q);
  }

  @Get('cycles/:id')
  @ApiOperation({ operationId: 'cash_cycle', summary: 'Detail siklus kas lapangan' })
  @ApiOkResponse({ type: CashCycleResponse })
  async get(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<CashCycleResponse> {
    return { data: await this.cash.get(actor, id) };
  }

  @Get('cycles/:id/gallery')
  @ApiOperation({ operationId: 'cash_gallery', summary: 'Galeri foto dana sebelum/sesudah' })
  @ApiOkResponse({ type: GalleryResponse })
  async gallery(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<GalleryResponse> {
    return { data: await this.cash.gallery(actor, id) };
  }

  @Post('cycles/:id/transfer')
  @HttpCode(200)
  @Roles('FIELD_TEAM')
  @ApiOperation({ operationId: 'cash_requestTransfer', summary: 'Minta pindah pemegang kas lapangan' })
  @ApiOkResponse({ type: CashCycleResponse })
  async transfer(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RequestTransferDto,
  ): Promise<CashCycleResponse> {
    return { data: await this.cash.requestTransfer(actor, id, dto) };
  }

  @Post('transfers/:eventId/respond')
  @HttpCode(200)
  @Roles('FIELD_TEAM')
  @ApiOperation({
    operationId: 'cash_respondTransfer',
    summary: 'Terima (dengan foto) atau tolak pindah kas',
  })
  @ApiOkResponse({ type: CashCycleResponse })
  async respond(
    @CurrentActor() actor: Actor,
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() dto: RespondTransferDto,
  ): Promise<CashCycleResponse> {
    return { data: await this.cash.respondTransfer(actor, eventId, dto) };
  }
}

@Module({
  imports: [MediaModule],
  controllers: [CashController],
  providers: [CashService],
  exports: [CashService],
})
export class CashModule {}
