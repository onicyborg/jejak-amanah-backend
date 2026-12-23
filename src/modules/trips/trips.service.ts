import { Injectable } from '@nestjs/common';
import { type Actor, effectiveRole } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { pageArgs, toPage } from '../../common/pagination/pagination';
import { PrismaService, type Tx } from '../../common/prisma/prisma.service';
import { CodeSequenceService } from '../../common/sequences/code-sequence.service';
import { SettingsService } from '../../common/settings/settings.service';
import { Prisma } from '../../generated/prisma/client';
import { AlertsService } from '../alerts/alerts.module';
import { moveTripToCash, openCycleState } from '../cash/cash-cycle';
import { MediaService } from '../media/media.service';
import { NotificationsService } from '../notifications/notifications.module';
import type {
  AddPickupDto,
  CancelTripDto,
  ConfirmTripDto,
  FinishTripDto,
  StartTripDto,
  TripDetailDto,
  TripDto,
  TripPickupDto,
  TripQuery,
} from './trips.dto';

const brief = { select: { id: true, fullName: true, nickname: true, role: true } } as const;
export const tripInclude = {
  team: { select: { id: true, name: true } },
  tripHolder: brief,
  cashKeeper: brief,
  members: { include: { user: brief }, orderBy: { id: 'asc' as const } },
} as const;
const detailInclude = {
  ...tripInclude,
  pickups: {
    include: { box: { select: { code: true, placeName: true } }, placement: { select: { placeName: true } } },
    orderBy: { pickedAt: 'asc' as const },
  },
} as const;

type TripRow = Prisma.TripGetPayload<{ include: typeof tripInclude }>;
type TripDetailRow = Prisma.TripGetPayload<{ include: typeof detailInclude }>;
type PickupRow = TripDetailRow['pickups'][number];

export const toTripDto = (t: TripRow): TripDto => ({
  id: t.id,
  code: t.code,
  status: t.status,
  team: t.team,
  tripHolder: t.tripHolder,
  cashKeeper: t.cashKeeper,
  cashCycleId: t.cashCycleId,
  cashKeeperConfirmedAt: t.cashKeeperConfirmedAt,
  startedAt: t.startedAt,
  startLat: t.startLat,
  startLng: t.startLng,
  endedAt: t.endedAt,
  endLat: t.endLat,
  endLng: t.endLng,
  beforePhotoMediaId: t.beforePhotoMediaId,
  beforePhotoSkippedReason: t.beforePhotoSkippedReason,
  beforePhotoMissingFlag: t.beforePhotoMissingFlag,
  afterPhotoMediaId: t.afterPhotoMediaId,
  pickupCount: t.pickupCount,
  cancelledReason: t.cancelledReason,
  members: t.members.map((m) => ({
    ...m.user,
    confirmation: m.confirmation,
    confirmationNote: m.confirmationNote,
    confirmedAt: m.confirmedAt,
  })),
  updatedAt: t.updatedAt,
});

const toPickupDto = (p: PickupRow): TripPickupDto => ({
  id: p.id,
  boxId: p.boxId,
  boxCode: p.box.code,
  // Nama tempat saat diambil (kotak bisa sudah dipindah atau ditarik).
  boxPlaceName: p.placement?.placeName ?? p.box.placeName ?? '',
  pickedAt: p.pickedAt,
  lat: p.lat,
  lng: p.lng,
  accuracyM: p.accuracyM,
  distanceM: p.distanceM,
  isDistanceFlagged: p.isDistanceFlagged,
  isMockLocation: p.isMockLocation,
  condition: p.condition,
  photoMediaId: p.photoMediaId,
  note: p.note,
  deletedAt: p.deletedAt,
  deletedReason: p.deletedReason,
});

const toDetail = (t: TripDetailRow): TripDetailDto => ({
  ...toTripDto(t),
  pickups: t.pickups.map(toPickupDto),
});

/** Batas waktu klien yang masuk akal: tidak lebih dari 5 menit di depan jam server. */
function clientTime(iso: string): Date {
  const d = new Date(iso);
  if (d.getTime() > Date.now() + 5 * 60_000)
    throw new AppError('VALIDATION_ERROR', {
      fields: ['Jam di HP tidak sesuai. Periksa pengaturan tanggal & jam.'],
    });
  return d;
}

/**
 * Perjalanan & pengambilan (FR-TRIP-001..013, BR-04..08, BR-26, BR-28).
 * Semua id dibuat HP (UUIDv7), jadi setiap aksi aman dikirim ulang saat sinyal kembali.
 */
@Injectable()
export class TripsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly codes: CodeSequenceService,
    private readonly settings: SettingsService,
    private readonly media: MediaService,
    private readonly alerts: AlertsService,
    private readonly notifications: NotificationsService,
  ) {}

  // ---- baca -------------------------------------------------------------------

  async startRequirements(cashKeeperId: string) {
    const cycle = await openCycleState(this.prisma as unknown as Tx, cashKeeperId);
    return { beforePhotoRequired: (cycle?.inCashTrips ?? 0) > 0, openCycle: cycle };
  }

  async active(actor: Actor) {
    const t = await this.prisma.trip.findFirst({
      where: { tripHolderId: actor.userId, status: 'IN_PROGRESS' },
      include: detailInclude,
    });
    return t ? toDetail(t) : null;
  }

  async list(actor: Actor, q: TripQuery) {
    const where: Prisma.TripWhereInput = {
      ...(q.status ? { status: q.status } : {}),
      ...(q.holderId ? { tripHolderId: q.holderId } : {}),
      ...(q.from || q.to
        ? {
            startedAt: {
              ...(q.from ? { gte: new Date(q.from) } : {}),
              ...(q.to ? { lte: new Date(q.to) } : {}),
            },
          }
        : {}),
      ...this.visibility(actor),
    };
    const rows = await this.prisma.trip.findMany({ ...pageArgs(q, where), include: tripInclude });
    return toPage(rows.map(toTripDto), q);
  }

  async get(actor: Actor, id: string) {
    const t = await this.prisma.trip.findFirst({
      where: { id, ...this.visibility(actor) },
      include: detailInclude,
    });
    if (!t) throw new AppError('NOT_FOUND');
    return toDetail(t);
  }

  /** Tim lapangan hanya melihat perjalanan yang ia ikuti (SRS §8.2 "TL: miliknya"). */
  private visibility(actor: Actor): Prisma.TripWhereInput {
    if (effectiveRole(actor) !== 'FIELD_TEAM') return {};
    return {
      OR: [
        { tripHolderId: actor.userId },
        { cashKeeperId: actor.userId },
        { members: { some: { userId: actor.userId } } },
      ],
    };
  }

  // ---- mulai ------------------------------------------------------------------

  async start(actor: Actor, dto: StartTripDto) {
    const startedAt = clientTime(dto.startedAt);
    const memberIds = [...new Set([actor.userId, ...dto.memberIds])];
    let pushIds: string[] = [];

    const trip = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.trip.findUnique({ where: { id: dto.id }, include: detailInclude });
      if (existing) {
        if (existing.tripHolderId !== actor.userId) throw new AppError('ALREADY_EXISTS');
        return existing; // kiriman ulang dari HP
      }
      // BR-08 (dicek juga oleh indeks unik parsial trips_one_active_per_holder).
      const active = await tx.trip.findFirst({
        where: { tripHolderId: actor.userId, status: 'IN_PROGRESS' },
      });
      if (active) throw new AppError('TRIP_ALREADY_ACTIVE', { tripId: active.id, code: active.code });

      await this.assertFieldPeople(tx, [...memberIds, dto.cashKeeperId]);
      if (dto.teamId && !(await tx.team.count({ where: { id: dto.teamId, deletedAt: null } })))
        throw new AppError('VALIDATION_ERROR', { fields: ['Tim tidak ditemukan'] });

      // BR-05: dievaluasi ulang di server. Tanpa sinyal → diterima tetapi ditandai + peringatan N15.
      const cycle = await openCycleState(tx, dto.cashKeeperId);
      const required = (cycle?.inCashTrips ?? 0) > 0;
      let missingFlag = false;
      if (dto.beforePhotoMediaId) {
        await this.media.assertUsable(tx, actor, dto.beforePhotoMediaId, 'CASH_BEFORE');
      } else if (required) {
        if (!dto.createdOffline) throw new AppError('TRIP_BEFORE_PHOTO_REQUIRED');
        missingFlag = true;
      }

      const code = await this.codes.next(tx, 'PJL', startedAt);
      try {
        await tx.trip.create({
          data: {
            id: dto.id,
            code,
            teamId: dto.teamId ?? null,
            tripHolderId: actor.userId,
            cashKeeperId: dto.cashKeeperId,
            startedAt,
            startLat: dto.lat ?? null,
            startLng: dto.lng ?? null,
            beforePhotoMediaId: dto.beforePhotoMediaId ?? null,
            beforePhotoSkippedReason: !dto.beforePhotoMediaId && !required ? 'CASH_EMPTY' : null,
            beforePhotoMissingFlag: missingFlag,
            clientCreatedAt: startedAt,
            serverReceivedAt: new Date(),
            members: { create: memberIds.map((userId) => ({ userId })) },
          },
        });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
          throw new AppError('TRIP_ALREADY_ACTIVE');
        throw e;
      }
      if (missingFlag) {
        pushIds = await this.alerts.raise(tx, {
          rule: 'N15',
          entityType: 'TRIP',
          entityId: dto.id,
          subjectUserId: actor.userId,
          message: `Perjalanan ${code} dimulai tanpa foto dana sebelum, padahal kas penyimpan masih berisi.`,
        });
      }
      const created = await tx.trip.findUniqueOrThrow({ where: { id: dto.id }, include: detailInclude });
      await this.audit.log(
        actor,
        {
          action: 'TRIP_STARTED',
          entityType: 'trip',
          entityId: dto.id,
          after: {
            code,
            cashKeeperId: dto.cashKeeperId,
            memberIds,
            beforePhotoMediaId: dto.beforePhotoMediaId ?? null,
            beforePhotoMissingFlag: missingFlag,
          },
        },
        tx,
      );
      return created;
    });
    await this.notifications.push(pushIds);
    return toDetail(trip);
  }

  // ---- pengambilan ------------------------------------------------------------

  async addPickup(actor: Actor, tripId: string, dto: AddPickupDto) {
    const pickedAt = clientTime(dto.pickedAt);
    const pushIds: string[] = [];
    const pickup = await this.prisma.$transaction(async (tx) => {
      const trip = await this.lockOwnTrip(tx, actor, tripId);
      const existing = await tx.tripPickup.findUnique({
        where: { id: dto.id },
        include: detailInclude.pickups.include,
      });
      if (existing) {
        if (existing.tripId !== tripId) throw new AppError('ALREADY_EXISTS');
        return existing;
      }
      if (trip.status !== 'IN_PROGRESS') throw new AppError('TRIP_NOT_EDITABLE');

      const box = await tx.box.findUnique({
        where: { id: dto.boxId },
        select: { id: true, code: true, placements: { where: { removedAt: null }, select: { id: true } } },
      });
      if (!box) throw new AppError('NOT_FOUND', { boxId: dto.boxId });
      // BR-07 (indeks unik parsial trip_pickups_trip_box_active sebagai pengaman terakhir).
      if (await tx.tripPickup.count({ where: { tripId, boxId: dto.boxId, deletedAt: null } }))
        throw new AppError('PICKUP_DUPLICATE');

      if (dto.photoMediaId) await this.media.assertUsable(tx, actor, dto.photoMediaId, 'PICKUP');
      else if (await this.settings.get('pickup_photo_required'))
        throw new AppError('VALIDATION_ERROR', { fields: ['Foto kotak wajib diambil'] });

      // FR-TRIP-005, BR-26: jarak ke koordinat kotak dengan PostGIS.
      let distanceM: number | null = null;
      if (dto.lat !== undefined && dto.lng !== undefined) {
        const [row] = await tx.$queryRaw<{ d: number | null }[]>`
          SELECT ST_Distance(geog, ST_MakePoint(${dto.lng}, ${dto.lat})::geography) AS d FROM boxes
          WHERE id = ${dto.boxId}::uuid`;
        distanceM = row?.d ?? null;
      }
      const radius = await this.settings.get('pickup_radius_m');
      const flagged = distanceM !== null && distanceM > radius;
      const mock = !!dto.isMockLocation;

      try {
        await tx.tripPickup.create({
          data: {
            id: dto.id,
            tripId,
            boxId: dto.boxId,
            placementId: box.placements[0]?.id ?? null,
            pickedAt,
            lat: dto.lat ?? null,
            lng: dto.lng ?? null,
            accuracyM: dto.accuracyM ?? null,
            distanceM,
            isDistanceFlagged: flagged,
            isMockLocation: mock,
            condition: dto.condition,
            photoMediaId: dto.photoMediaId ?? null,
            note: dto.note ?? null,
          },
        });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
          throw new AppError('PICKUP_DUPLICATE');
        throw e;
      }
      await tx.trip.update({ where: { id: tripId }, data: { pickupCount: { increment: 1 } } });
      // F-MAP-02: warna marker dari hari sejak terakhir diambil.
      await tx.$executeRaw`
        UPDATE boxes SET last_picked_at = GREATEST(COALESCE(last_picked_at, ${pickedAt}), ${pickedAt})
        WHERE id = ${dto.boxId}::uuid`;

      if (flagged) {
        pushIds.push(
          ...(await this.alerts.raise(tx, {
            rule: 'N09',
            entityType: 'PICKUP',
            entityId: dto.id,
            subjectUserId: actor.userId,
            message: `Pengambilan kotak ${box.code} di ${trip.code} berjarak ${Math.round(distanceM!)} m dari titik kotak.`,
            data: { tripId, boxId: dto.boxId, distanceM },
          })),
        );
      }
      if (mock) {
        pushIds.push(
          ...(await this.alerts.raise(tx, {
            rule: 'N10',
            entityType: 'PICKUP',
            entityId: dto.id,
            subjectUserId: actor.userId,
            message: `Lokasi palsu terdeteksi saat mengambil kotak ${box.code} di ${trip.code}.`,
            data: { tripId, boxId: dto.boxId },
          })),
        );
      }
      await this.audit.log(
        actor,
        {
          action: 'PICKUP_ADDED',
          entityType: 'trip',
          entityId: tripId,
          after: { pickupId: dto.id, boxId: dto.boxId, condition: dto.condition, distanceM, flagged, mock },
        },
        tx,
      );
      return tx.tripPickup.findUniqueOrThrow({
        where: { id: dto.id },
        include: detailInclude.pickups.include,
      });
    });
    await this.notifications.push(pushIds);
    return toPickupDto(pickup);
  }

  /** FR-TRIP-007: hapus = soft delete dengan alasan, hanya selama IN_PROGRESS. */
  async removePickup(actor: Actor, tripId: string, pickupId: string, reason: string) {
    return this.prisma.$transaction(async (tx) => {
      const trip = await this.lockOwnTrip(tx, actor, tripId);
      const p = await tx.tripPickup.findFirst({ where: { id: pickupId, tripId } });
      if (!p) throw new AppError('NOT_FOUND');
      if (p.deletedAt) return this.getIn(tx, tripId);
      if (trip.status !== 'IN_PROGRESS') throw new AppError('TRIP_NOT_EDITABLE');
      await tx.tripPickup.update({
        where: { id: pickupId },
        data: { deletedAt: new Date(), deletedReason: reason },
      });
      await tx.trip.update({ where: { id: tripId }, data: { pickupCount: { decrement: 1 } } });
      await tx.$executeRaw`
        UPDATE boxes SET last_picked_at = (
          SELECT max(picked_at) FROM trip_pickups WHERE box_id = ${p.boxId}::uuid AND deleted_at IS NULL
        ) WHERE id = ${p.boxId}::uuid`;
      await this.audit.log(
        actor,
        { action: 'PICKUP_REMOVED', entityType: 'trip', entityId: tripId, after: { pickupId, reason } },
        tx,
      );
      return this.getIn(tx, tripId);
    });
  }

  // ---- selesai / batal --------------------------------------------------------

  async finish(actor: Actor, tripId: string, dto: FinishTripDto) {
    const endedAt = clientTime(dto.endedAt);
    let pushIds: string[] = [];
    const trip = await this.prisma.$transaction(async (tx) => {
      const trip = await this.lockOwnTrip(tx, actor, tripId);
      if (trip.status !== 'IN_PROGRESS') {
        if (trip.afterPhotoMediaId === dto.afterPhotoMediaId) return this.getIn(tx, tripId); // kiriman ulang
        throw new AppError('TRIP_NOT_EDITABLE');
      }
      if (!dto.afterPhotoMediaId) throw new AppError('TRIP_AFTER_PHOTO_REQUIRED'); // BR-06
      if (trip.pickupCount === 0)
        throw new AppError('VALIDATION_ERROR', {
          fields: ['Belum ada kotak yang dicatat. Batalkan perjalanan bila tidak jadi berangkat.'],
        });
      await this.media.assertUsable(tx, actor, dto.afterPhotoMediaId, 'CASH_AFTER');

      const otherMembers = (await tx.tripMember.findMany({ where: { tripId } })).filter(
        (m) => m.userId !== actor.userId,
      );
      const needConfirm =
        (await this.settings.get('trip_member_confirmation_enabled')) && otherMembers.length > 0;

      await tx.trip.update({
        where: { id: tripId },
        data: {
          afterPhotoMediaId: dto.afterPhotoMediaId,
          endedAt,
          endLat: dto.lat ?? null,
          endLng: dto.lng ?? null,
          status: needConfirm ? 'AWAITING_CONFIRM' : 'IN_PROGRESS',
        },
      });
      await tx.tripMember.updateMany({
        where: { tripId, userId: actor.userId },
        data: { confirmation: 'CONFIRMED', confirmedAt: new Date() },
      });
      if (needConfirm) {
        // FR-TRIP-009: setiap anggota diminta mengonfirmasi ringkasan (jumlah kotak).
        pushIds = await this.notifications.notify(
          tx,
          otherMembers.map((m) => m.userId),
          {
            type: 'TRIP_CONFIRM_REQUEST',
            title: 'Cek ringkasan perjalanan',
            body: `Perjalanan ${trip.code} selesai dengan ${trip.pickupCount} kotak. Mohon dicek dan dikonfirmasi.`,
            deepLink: `jejakamanah://trips/${tripId}`,
            data: { tripId },
          },
        );
      } else {
        await moveTripToCash(tx, trip);
        pushIds = await this.notifyKeeper(tx, trip);
      }
      await this.audit.log(
        actor,
        {
          action: 'TRIP_FINISHED',
          entityType: 'trip',
          entityId: tripId,
          after: { afterPhotoMediaId: dto.afterPhotoMediaId, pickupCount: trip.pickupCount, needConfirm },
        },
        tx,
      );
      return this.getIn(tx, tripId);
    });
    await this.notifications.push(pushIds);
    return trip;
  }

  /** FR-TRIP-011 */
  async cancel(actor: Actor, tripId: string, dto: CancelTripDto) {
    return this.prisma.$transaction(async (tx) => {
      const trip = await this.lockOwnTrip(tx, actor, tripId);
      if (trip.status === 'CANCELLED') return this.getIn(tx, tripId);
      if (trip.status !== 'IN_PROGRESS') throw new AppError('TRIP_NOT_EDITABLE');
      if (trip.pickupCount > 0) throw new AppError('TRIP_HAS_PICKUPS');
      await tx.trip.update({
        where: { id: tripId },
        data: { status: 'CANCELLED', cancelledReason: dto.reason ?? null },
      });
      await this.audit.log(
        actor,
        {
          action: 'TRIP_CANCELLED',
          entityType: 'trip',
          entityId: tripId,
          after: { reason: dto.reason ?? null },
        },
        tx,
      );
      return this.getIn(tx, tripId);
    });
  }

  // ---- konfirmasi -------------------------------------------------------------

  /** FR-TRIP-009/010: anggota mengonfirmasi atau menandai "tidak sesuai" (→ peringatan N16). Butuh sinyal. */
  async confirm(actor: Actor, tripId: string, dto: ConfirmTripDto) {
    if (dto.decision === 'DISPUTE' && !dto.note?.trim()) throw new AppError('REASON_REQUIRED');
    const pushIds: string[] = [];
    const trip = await this.prisma.$transaction(async (tx) => {
      const trip = await this.lockTrip(tx, tripId);
      const member = await tx.tripMember.findUnique({
        where: { tripId_userId: { tripId, userId: actor.userId } },
      });
      if (!member) throw new AppError('FORBIDDEN');
      if (trip.status !== 'AWAITING_CONFIRM') throw new AppError('TRIP_NOT_EDITABLE');
      if (member.confirmation !== 'PENDING') return this.getIn(tx, tripId);

      await tx.tripMember.update({
        where: { id: member.id },
        data: {
          confirmation: dto.decision === 'CONFIRM' ? 'CONFIRMED' : 'DISPUTED',
          confirmationNote: dto.note ?? null,
          confirmedAt: new Date(),
        },
      });
      if (dto.decision === 'DISPUTE') {
        pushIds.push(
          ...(await this.alerts.raise(tx, {
            rule: 'N16',
            entityType: 'TRIP',
            entityId: tripId,
            subjectUserId: actor.userId,
            message: `Anggota menandai ringkasan ${trip.code} tidak sesuai: ${dto.note}`,
          })),
        );
      }
      if (!(await tx.tripMember.count({ where: { tripId, confirmation: 'PENDING' } }))) {
        await moveTripToCash(tx, trip);
        pushIds.push(...(await this.notifyKeeper(tx, trip)));
      }
      await this.audit.log(
        actor,
        {
          action: dto.decision === 'CONFIRM' ? 'TRIP_CONFIRMED' : 'TRIP_DISPUTED',
          entityType: 'trip',
          entityId: tripId,
          after: { note: dto.note ?? null },
        },
        tx,
      );
      return this.getIn(tx, tripId);
    });
    await this.notifications.push(pushIds);
    return trip;
  }

  /** FR-CASH-003: penyimpan kas menyatakan sudah menerima kas perjalanan (tanpa nominal). */
  async keeperConfirm(actor: Actor, tripId: string) {
    return this.prisma.$transaction(async (tx) => {
      const trip = await this.lockTrip(tx, tripId);
      if (trip.cashKeeperId !== actor.userId) throw new AppError('FORBIDDEN');
      if (!['IN_CASH', 'AWAITING_CONFIRM', 'COUNTED'].includes(trip.status))
        throw new AppError('TRIP_NOT_EDITABLE');
      if (!trip.cashKeeperConfirmedAt) {
        await tx.trip.update({ where: { id: tripId }, data: { cashKeeperConfirmedAt: new Date() } });
        await this.audit.log(
          actor,
          { action: 'TRIP_CASH_RECEIVED', entityType: 'trip', entityId: tripId },
          tx,
        );
      }
      return this.getIn(tx, tripId);
    });
  }

  /**
   * FR-TRIP-009: lewat `trip_confirmation_timeout_hours`, anggota yang belum menjawab dicatat NO_RESPONSE
   * dan perjalanan masuk kas. Dipanggil worker berkala.
   */
  async expireConfirmations(now = new Date()) {
    const hours = await this.settings.get('trip_confirmation_timeout_hours');
    const due = await this.prisma.trip.findMany({
      where: { status: 'AWAITING_CONFIRM', endedAt: { lt: new Date(now.getTime() - hours * 3600_000) } },
      select: { id: true },
    });
    for (const { id } of due) {
      const pushIds = await this.prisma.$transaction(async (tx) => {
        const trip = await this.lockTrip(tx, id);
        if (trip.status !== 'AWAITING_CONFIRM') return [];
        await tx.tripMember.updateMany({
          where: { tripId: id, confirmation: 'PENDING' },
          data: { confirmation: 'NO_RESPONSE' },
        });
        await moveTripToCash(tx, trip);
        await this.audit.log(null, { action: 'TRIP_CONFIRM_TIMEOUT', entityType: 'trip', entityId: id }, tx);
        return this.notifyKeeper(tx, trip);
      });
      await this.notifications.push(pushIds);
    }
    return due.length;
  }

  // ---- bantuan ----------------------------------------------------------------

  private async lockTrip(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM trips WHERE id = ${id}::uuid FOR UPDATE`;
    if (!rows.length) throw new AppError('NOT_FOUND');
    return tx.trip.findUniqueOrThrow({ where: { id } });
  }

  /** Hanya pemegang dana perjalanan yang menulis perjalanan (SRS §11.2 butir 6). */
  private async lockOwnTrip(tx: Tx, actor: Actor, id: string) {
    const trip = await this.lockTrip(tx, id);
    if (trip.tripHolderId !== actor.userId) throw new AppError('FORBIDDEN');
    return trip;
  }

  private async getIn(tx: Tx, id: string) {
    return toDetail(await tx.trip.findUniqueOrThrow({ where: { id }, include: detailInclude }));
  }

  /** Anggota & penyimpan kas: user aktif tim lapangan atau super admin. */
  private async assertFieldPeople(tx: Tx, ids: string[]) {
    const unique = [...new Set(ids)];
    const ok = await tx.user.count({
      where: { id: { in: unique }, status: 'ACTIVE', role: { in: ['FIELD_TEAM', 'SUPER_ADMIN'] } },
    });
    if (ok !== unique.length)
      throw new AppError('VALIDATION_ERROR', {
        fields: ['Anggota dan penyimpan kas harus user aktif tim lapangan atau super admin'],
      });
  }

  /** Penyimpan kas yang bukan pemegang diberi tahu ada kas masuk (FR-CASH-003). */
  private async notifyKeeper(
    tx: Tx,
    trip: { id: string; code: string; tripHolderId: string; cashKeeperId: string },
  ) {
    if (trip.cashKeeperId === trip.tripHolderId) return [];
    return this.notifications.notify(tx, [trip.cashKeeperId], {
      type: 'CASH_TRANSFER_REQUEST',
      title: 'Kas perjalanan masuk ke kas Anda',
      body: `Dana perjalanan ${trip.code} dicatat masuk kas lapangan Anda. Konfirmasi setelah uangnya Anda terima.`,
      deepLink: `jejakamanah://trips/${trip.id}`,
      data: { tripId: trip.id },
    });
  }
}
