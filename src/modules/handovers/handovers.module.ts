import { createHash } from 'node:crypto';
import { BullModule, InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Logger,
  Module,
  OnApplicationBootstrap,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Job, Queue } from 'bullmq';
import sharp from 'sharp';
import { CurrentActor, Public, Roles } from '../../common/auth/access';
import { type Actor, effectiveRole } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { uuidv7 } from '../../common/ids/uuidv7';
import { Idempotent } from '../../common/idempotency/idempotency.interceptor';
import { toApiAmount } from '../../common/money/rupiah';
import { pageArgs, toPage } from '../../common/pagination/pagination';
import { PrismaService, type Tx } from '../../common/prisma/prisma.service';
import { CodeSequenceService } from '../../common/sequences/code-sequence.service';
import { SettingsService } from '../../common/settings/settings.service';
import { StorageModule, StorageService } from '../../common/storage/storage.service';
import { TotpService } from '../../common/totp/totp.service';
import type { Prisma } from '../../generated/prisma/client';
import { AlertsService } from '../alerts/alerts.module';
import { MediaModule } from '../media/media.module';
import { MediaService } from '../media/media.service';
import { NotificationsService } from '../notifications/notifications.module';
import {
  CancelHandoverDto,
  CreateHandoverDto,
  type HandoverDto,
  HandoverListResponse,
  HandoverPageResponse,
  HandoverQuery,
  HandoverResponse,
  PublicReceiptResponse,
  ReceiptUrlResponse,
  RespondHandoverDto,
} from './handovers.dto';
import { receiptPdf, rupiah } from './receipt-pdf';

export const HANDOVERS_QUEUE = 'handovers';
const RECEIPT_URL_TTL_SECONDS = 300;
const ACCEPTED = ['ACCEPTED', 'ACCEPTED_WITH_DISCREPANCY'] as const;

const brief = { select: { id: true, fullName: true, nickname: true, role: true } } as const;
const handoverInclude = {
  giver: brief,
  receiver: brief,
  items: { include: { batch: { select: { code: true } } }, orderBy: { id: 'asc' } },
} as const;
type HandoverRow = Prisma.HandoverGetPayload<{ include: typeof handoverInclude }>;

const toDto = (h: HandoverRow): HandoverDto => ({
  id: h.id,
  code: h.code,
  status: h.status,
  giver: h.giver,
  receiver: h.receiver,
  totalAmount: toApiAmount(h.totalAmount),
  receivedTotalAmount: h.receivedTotalAmount === null ? null : toApiAmount(h.receivedTotalAmount),
  givePhotoMediaId: h.givePhotoMediaId,
  receivePhotoMediaId: h.receivePhotoMediaId,
  givenAt: h.givenAt,
  respondedAt: h.respondedAt,
  expiresAt: h.expiresAt,
  distanceM: h.giverReceiverDistanceM,
  isDistanceFlagged: h.isDistanceFlagged,
  giveIsMock: h.giveIsMock,
  receiveIsMock: h.receiveIsMock,
  reason: h.reason,
  receiptStatus: h.receiptMediaId
    ? 'READY'
    : (ACCEPTED as readonly string[]).includes(h.status)
      ? 'GENERATING'
      : 'NONE',
  receiptSha256: h.receiptSha256,
  items: h.items.map((i) => ({
    batchId: i.batchId,
    batchCode: i.batch.code,
    amountGiven: toApiAmount(i.amountGiven),
    amountReceived: i.amountReceived === null ? null : toApiAmount(i.amountReceived),
  })),
});

interface LockedBatch {
  id: string;
  code: string;
  holder_id: string;
  status: string;
  current_amount: bigint;
}

/** Nama panggilan (atau nama depan) untuk halaman publik FR-HO-011. */
const shortName = (u: { fullName: string; nickname: string | null }) =>
  u.nickname ?? u.fullName.split(' ')[0];

/**
 * Serah terima batch antar pemegang (SRS §5.4, FR-HO-001..011, BR-11..17, BR-27).
 * Semua perubahan pemegang/status batch terjadi di satu transaksi dengan kunci baris (BR-13).
 */
@Injectable()
export class HandoversService {
  private readonly logger = new Logger(HandoversService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly codes: CodeSequenceService,
    private readonly settings: SettingsService,
    private readonly totp: TotpService,
    private readonly media: MediaService,
    private readonly storage: StorageService,
    private readonly notifications: NotificationsService,
    private readonly alerts: AlertsService,
    private readonly config: ConfigService,
    @InjectQueue(HANDOVERS_QUEUE) private readonly queue: Queue,
  ) {}

  // ---- Buat (FR-HO-001/002) ----------------------------------------------------------------

  async create(actor: Actor, dto: CreateHandoverDto) {
    if (dto.receiverId === actor.userId) throw new AppError('HANDOVER_INVALID_RECEIVER'); // BR-14
    const batchIds = [...new Set(dto.batchIds)].sort();
    const expiryMinutes = await this.settings.get('handover_expiry_minutes');
    const id = uuidv7();
    let pushIds: string[] = [];

    await this.prisma.$transaction(
      async (tx) => {
        const batches = await this.lockBatches(tx, batchIds);
        if (batches.length !== batchIds.length) throw new AppError('NOT_FOUND', { entity: 'batch' });
        for (const b of batches) {
          if (b.holder_id !== actor.userId) throw new AppError('HANDOVER_NOT_HOLDER', { batchId: b.id }); // BR-13
          if (b.status === 'IN_HANDOVER') throw new AppError('BATCH_IN_HANDOVER', { batchId: b.id });
          if (b.status !== 'HELD')
            throw new AppError('VALIDATION_ERROR', { fields: [`Setoran ${b.code} sudah disetor ke bank`] });
        }
        const receiver = await tx.user.findFirst({
          where: {
            id: dto.receiverId,
            status: 'ACTIVE',
            role: { in: ['FIELD_TEAM', 'TREASURER', 'SUPER_ADMIN'] },
          },
          select: { id: true },
        });
        if (!receiver) throw new AppError('HANDOVER_INVALID_RECEIVER'); // BR-14
        const photo = await this.media.assertUsable(tx, actor, dto.photoMediaId, 'HANDOVER_GIVE');
        await this.totp.verify(tx, actor, actor.userId, dto.totpCode); // BR-11/12

        const now = new Date();
        const total = batches.reduce((s, b) => s + b.current_amount, 0n);
        const code = await this.codes.next(tx, 'SRT', now);
        const isMock = dto.isMock ?? photo.isMockLocation;
        await tx.handover.create({
          data: {
            id,
            code,
            giverId: actor.userId,
            receiverId: receiver.id,
            totalAmount: total,
            givePhotoMediaId: photo.id,
            giveLat: dto.lat ?? photo.lat,
            giveLng: dto.lng ?? photo.lng,
            giveAccuracyM: dto.accuracyM ?? photo.accuracyM,
            giveIsMock: isMock,
            givenAt: now,
            giverTotpVerifiedAt: now,
            expiresAt: new Date(now.getTime() + expiryMinutes * 60_000), // BR-15
            items: { create: batches.map((b) => ({ batchId: b.id, amountGiven: b.current_amount })) },
          },
        });
        // Indeks unik parsial handover_items(batch_id) WHERE is_pending menjaga BR-13 bila dua permintaan lolos bersamaan.
        await tx.batch.updateMany({ where: { id: { in: batchIds } }, data: { status: 'IN_HANDOVER' } });
        await this.audit.log(
          actor,
          {
            action: 'HANDOVER_CREATED',
            entityType: 'handover',
            entityId: id,
            after: { code, receiverId: receiver.id, batchIds, totalAmount: total.toString() },
          },
          tx,
        );
        pushIds = await this.notifications.notify(tx, [receiver.id], {
          type: 'HANDOVER_INCOMING',
          title: 'Ada serah terima dana untuk Anda',
          body: `${code} · ${rupiah(total)}. Periksa uangnya lalu konfirmasi dengan kode keamanan.`,
          deepLink: `jejakamanah://handovers/${id}`,
          data: { handoverId: id },
          highPriority: true,
        }); // N01
        if (isMock)
          pushIds.push(
            ...(await this.alerts.raise(tx, {
              rule: 'N10',
              entityType: 'HANDOVER',
              entityId: id,
              subjectUserId: actor.userId,
              message: `Lokasi palsu terdeteksi saat menyerahkan ${code}.`,
            })),
          );
      },
      { timeout: 15_000 },
    );
    await this.notifications.push(pushIds);
    return this.get(actor, id);
  }

  // ---- Respons penerima (FR-HO-004..006, 009) ----------------------------------------------

  async respond(actor: Actor, id: string, dto: RespondHandoverDto) {
    const accepting = dto.decision !== 'REJECT';
    const reason = dto.reason?.trim() || null;
    if (dto.decision !== 'ACCEPT' && !reason) throw new AppError('REASON_REQUIRED'); // BR-16/17
    if (accepting && !dto.photoMediaId)
      throw new AppError('VALIDATION_ERROR', { fields: ['Foto penerimaan wajib untuk menerima dana'] });
    const radius = await this.settings.get('handover_radius_m');
    let pushIds: string[] = [];
    let accepted = false;

    await this.prisma.$transaction(
      async (tx) => {
        const h = await this.lockHandover(tx, id);
        if (h.receiverId !== actor.userId) throw new AppError('FORBIDDEN');
        this.assertPending(h);
        const items = await tx.handoverItem.findMany({
          where: { handoverId: id },
          orderBy: { batchId: 'asc' },
        });
        const received = this.receivedAmounts(dto, items);

        const photo = dto.photoMediaId
          ? await this.media.assertUsable(tx, actor, dto.photoMediaId, 'HANDOVER_RECEIVE')
          : null;
        await this.totp.verify(tx, actor, actor.userId, dto.totpCode); // BR-11/12

        const lat = dto.lat ?? photo?.lat ?? null;
        const lng = dto.lng ?? photo?.lng ?? null;
        const isMock = dto.isMock ?? photo?.isMockLocation ?? false;
        const distanceM = await this.distance(tx, h.giveLat, h.giveLng, lat, lng);
        const flagged = distanceM !== null && distanceM > radius; // BR-27
        const now = new Date();
        const status =
          dto.decision === 'REJECT'
            ? 'REJECTED'
            : dto.decision === 'ACCEPT'
              ? 'ACCEPTED'
              : 'ACCEPTED_WITH_DISCREPANCY';
        const receivedTotal = accepting ? [...received.values()].reduce((s, v) => s + v, 0n) : null;

        const batches = await this.lockBatches(
          tx,
          items.map((i) => i.batchId),
        );
        for (const it of items) {
          const amount = received.get(it.batchId) ?? null;
          await tx.handoverItem.update({
            where: { id: it.id },
            data: { amountReceived: amount, isPending: false },
          });
          if (!accepting) continue;
          const b = batches.find((x) => x.id === it.batchId)!;
          const after = amount!;
          await tx.batch.update({
            where: { id: b.id },
            data: {
              holderId: actor.userId,
              holderSince: now,
              status: 'HELD',
              currentAmount: after, // BR-16: counted_amount tidak pernah berubah
              ...(after !== b.current_amount ? { hasDiscrepancy: true } : {}),
            },
          });
          await tx.batchCustodyEvent.create({
            data: {
              batchId: b.id,
              event: 'HANDOVER_ACCEPTED',
              fromUserId: h.giverId,
              toUserId: actor.userId,
              amountBefore: b.current_amount,
              amountAfter: after,
              handoverId: id,
            },
          }); // BR-02
        }
        if (!accepting)
          await tx.batch.updateMany({
            where: { id: { in: items.map((i) => i.batchId) } },
            data: { status: 'HELD' },
          }); // BR-17

        await tx.handover.update({
          where: { id },
          data: {
            status,
            receivedTotalAmount: receivedTotal,
            receivePhotoMediaId: photo?.id ?? null,
            receiveLat: lat,
            receiveLng: lng,
            receiveAccuracyM: dto.accuracyM ?? photo?.accuracyM ?? null,
            receiveIsMock: isMock,
            respondedAt: now,
            receiverTotpVerifiedAt: now,
            giverReceiverDistanceM: distanceM,
            isDistanceFlagged: flagged,
            reason,
          },
        });
        await this.audit.log(
          actor,
          {
            action: accepting ? 'HANDOVER_ACCEPTED' : 'HANDOVER_REJECTED',
            entityType: 'handover',
            entityId: id,
            before: { status: 'PENDING' },
            after: {
              status,
              receivedTotalAmount: receivedTotal?.toString() ?? null,
              reason,
              distanceM,
              flagged,
            },
          },
          tx,
        );

        // N02 ke pemberi + BND + SA
        const title =
          status === 'ACCEPTED'
            ? `${h.code} sudah diterima`
            : status === 'REJECTED'
              ? `${h.code} ditolak penerima`
              : `${h.code} diterima dengan selisih`;
        const body =
          status === 'ACCEPTED'
            ? `${rupiah(h.totalAmount)} sudah berpindah ke penerima.`
            : status === 'REJECTED'
              ? `Dana tetap di pemberi. Alasan: ${reason}`
              : `Diserahkan ${rupiah(h.totalAmount)}, diterima ${rupiah(receivedTotal!)}. Alasan: ${reason}`;
        const watchers = await this.notifications.usersWithRole(tx, ['TREASURER', 'SUPER_ADMIN']);
        pushIds = await this.notifications.notify(
          tx,
          [h.giverId, ...watchers].filter((u) => u !== actor.userId),
          {
            type: 'HANDOVER_RESULT',
            title,
            body,
            deepLink: `jejakamanah://handovers/${id}`,
            data: { handoverId: id },
          },
        );
        if (status === 'ACCEPTED_WITH_DISCREPANCY')
          pushIds.push(
            ...(await this.alerts.raise(tx, {
              rule: 'N07',
              entityType: 'HANDOVER',
              entityId: id,
              subjectUserId: h.giverId,
              message: `Selisih ${rupiah(h.totalAmount - receivedTotal! < 0n ? receivedTotal! - h.totalAmount : h.totalAmount - receivedTotal!)} pada ${h.code}.`,
              data: { given: h.totalAmount.toString(), received: receivedTotal!.toString() },
            })),
          );
        if (flagged)
          await this.alerts.raise(tx, {
            rule: 'N08',
            entityType: 'HANDOVER',
            entityId: id,
            subjectUserId: h.giverId,
            message: `Pemberi dan penerima ${h.code} berjarak ${Math.round(distanceM!)} m.`,
            data: { distanceM: Math.round(distanceM!), radius },
          });
        if (isMock)
          pushIds.push(
            ...(await this.alerts.raise(tx, {
              rule: 'N10',
              entityType: 'HANDOVER',
              entityId: id,
              subjectUserId: actor.userId,
              message: `Lokasi palsu terdeteksi saat menerima ${h.code}.`,
            })),
          );
        accepted = accepting;
      },
      { timeout: 15_000 },
    );
    await this.notifications.push(pushIds);
    if (accepted)
      await this.queue.add(
        'receipt',
        { handoverId: id },
        { jobId: `receipt-${id}`, attempts: 5, backoff: { type: 'exponential', delay: 5_000 } },
      );
    return this.get(actor, id);
  }

  /** Nominal diterima per batch. Terima = sama dengan diserahkan; selisih = wajib per batch (FR-HO-005). */
  private receivedAmounts(dto: RespondHandoverDto, items: { batchId: string; amountGiven: bigint }[]) {
    const out = new Map<string, bigint>();
    if (dto.decision === 'REJECT') return out;
    if (dto.decision === 'ACCEPT') {
      for (const i of items) out.set(i.batchId, i.amountGiven);
      return out;
    }
    const given = new Map((dto.items ?? []).map((i) => [i.batchId, i.receivedAmount]));
    if (given.size !== items.length || items.some((i) => !given.has(i.batchId)))
      throw new AppError('VALIDATION_ERROR', { fields: ['Isi nominal yang diterima untuk setiap setoran'] });
    for (const i of items) out.set(i.batchId, BigInt(given.get(i.batchId)!));
    if (items.every((i) => out.get(i.batchId) === i.amountGiven))
      throw new AppError('VALIDATION_ERROR', {
        fields: ['Nominal sama dengan yang diserahkan. Pilih "Terima" saja.'],
      });
    return out;
  }

  // ---- Batal (pemberi) & kedaluwarsa (FR-HO-007/008) ----------------------------------------

  async cancel(actor: Actor, id: string, dto: CancelHandoverDto) {
    let pushIds: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      const h = await this.lockHandover(tx, id);
      if (h.giverId !== actor.userId) throw new AppError('FORBIDDEN');
      this.assertPending(h);
      await this.close(tx, h.id, 'CANCELLED', dto.reason?.trim() || null);
      await this.audit.log(
        actor,
        {
          action: 'HANDOVER_CANCELLED',
          entityType: 'handover',
          entityId: id,
          before: { status: 'PENDING' },
          after: { status: 'CANCELLED' },
        },
        tx,
      );
      pushIds = await this.notifications.notify(tx, [h.receiverId], {
        type: 'HANDOVER_RESULT',
        title: `${h.code} dibatalkan pemberi`,
        body: 'Tidak perlu dikonfirmasi lagi.',
        deepLink: `jejakamanah://handovers/${id}`,
        data: { handoverId: id },
      });
    });
    await this.notifications.push(pushIds);
    return this.get(actor, id);
  }

  /** Dipanggil worker tiap menit (FR-HO-008, BR-15). Aman diulang. */
  async expireDue(now = new Date()) {
    const due = await this.prisma.handover.findMany({
      where: { status: 'PENDING', expiresAt: { lte: now } },
      select: { id: true },
      take: 200,
    });
    for (const { id } of due) {
      let pushIds: string[] = [];
      await this.prisma.$transaction(async (tx) => {
        const h = await this.lockHandover(tx, id);
        if (h.status !== 'PENDING' || h.expiresAt > now) return;
        await this.close(tx, id, 'EXPIRED', null);
        await this.audit.log(
          null,
          {
            action: 'HANDOVER_EXPIRED',
            entityType: 'handover',
            entityId: id,
            before: { status: 'PENDING' },
            after: { status: 'EXPIRED' },
          },
          tx,
        );
        pushIds = await this.notifications.notify(tx, [h.giverId], {
          type: 'HANDOVER_EXPIRED',
          title: `${h.code} kedaluwarsa`,
          body: 'Penerima belum mengonfirmasi. Dana tetap tercatat di Anda; buat serah terima baru bila perlu.',
          deepLink: `jejakamanah://handovers/${id}`,
          data: { handoverId: id },
        }); // N03
      });
      await this.notifications.push(pushIds);
    }
    return due.length;
  }

  private async close(tx: Tx, id: string, status: 'CANCELLED' | 'EXPIRED', reason: string | null) {
    const items = await tx.handoverItem.findMany({ where: { handoverId: id }, select: { batchId: true } });
    await this.lockBatches(tx, items.map((i) => i.batchId).sort());
    await tx.handoverItem.updateMany({ where: { handoverId: id }, data: { isPending: false } });
    await tx.batch.updateMany({
      where: { id: { in: items.map((i) => i.batchId) } },
      data: { status: 'HELD' },
    });
    await tx.handover.update({ where: { id }, data: { status, reason, respondedAt: new Date() } });
  }

  // ---- Baca ---------------------------------------------------------------------------------

  private visibility(actor: Actor): Prisma.HandoverWhereInput {
    if (effectiveRole(actor) !== 'FIELD_TEAM') return {};
    return { OR: [{ giverId: actor.userId }, { receiverId: actor.userId }] };
  }

  async get(actor: Actor, id: string): Promise<HandoverDto> {
    const h = await this.prisma.handover.findFirst({
      where: { id, ...this.visibility(actor) },
      include: handoverInclude,
    });
    if (!h) throw new AppError('NOT_FOUND');
    return toDto(h);
  }

  /** Serah terima menunggu konfirmasi saya (M05/M20). */
  async incoming(actor: Actor) {
    const rows = await this.prisma.handover.findMany({
      where: { receiverId: actor.userId, status: 'PENDING', expiresAt: { gt: new Date() } },
      include: handoverInclude,
      orderBy: { givenAt: 'desc' },
    });
    return rows.map(toDto);
  }

  async list(actor: Actor, q: HandoverQuery) {
    const where: Prisma.HandoverWhereInput = {
      ...this.visibility(actor),
      ...(q.status ? { status: q.status } : {}),
      ...(q.discrepancy ? { status: 'ACCEPTED_WITH_DISCREPANCY' } : {}),
    };
    const rows = await this.prisma.handover.findMany({ ...pageArgs(q, where), include: handoverInclude });
    return toPage(rows.map(toDto), q);
  }

  // ---- Tanda terima (FR-HO-010/011) ---------------------------------------------------------

  async receiptUrl(actor: Actor, id: string) {
    await this.get(actor, id); // cek akses
    let h = await this.prisma.handover.findUniqueOrThrow({ where: { id }, include: { receipt: true } });
    if (!(ACCEPTED as readonly string[]).includes(h.status))
      throw new AppError('VALIDATION_ERROR', {
        fields: ['Tanda terima hanya ada untuk serah terima yang diterima'],
      });
    if (!h.receipt) {
      await this.ensureReceipt(id);
      h = await this.prisma.handover.findUniqueOrThrow({ where: { id }, include: { receipt: true } });
    }
    return {
      url: await this.storage.presignGet(h.receipt!.r2Key, RECEIPT_URL_TTL_SECONDS),
      expiresAt: new Date(Date.now() + RECEIPT_URL_TTL_SECONDS * 1000),
      sha256: h.receiptSha256!,
    };
  }

  async publicReceipt(id: string) {
    const h = await this.prisma.handover.findUnique({
      where: { id },
      include: {
        giver: { select: { fullName: true, nickname: true } },
        receiver: { select: { fullName: true, nickname: true } },
        _count: { select: { items: true } },
      },
    });
    if (!h) throw new AppError('NOT_FOUND');
    return {
      code: h.code,
      status: h.status,
      givenAt: h.givenAt,
      respondedAt: h.respondedAt,
      totalAmount: toApiAmount(h.totalAmount),
      receivedTotalAmount: h.receivedTotalAmount === null ? null : toApiAmount(h.receivedTotalAmount),
      giverName: shortName(h.giver),
      receiverName: shortName(h.receiver),
      batchCount: h._count.items,
      receiptSha256: h.receiptSha256,
    };
  }

  /** Buat PDF tanda terima sekali saja (worker atau permintaan pertama). Aman dipanggil bersamaan. */
  async ensureReceipt(id: string) {
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM handovers WHERE id = ${id}::uuid FOR UPDATE`;
        const h = await tx.handover.findUniqueOrThrow({
          where: { id },
          include: {
            giver: { select: { fullName: true, role: true } },
            receiver: { select: { fullName: true, role: true } },
            items: { include: { batch: { select: { code: true } } }, orderBy: { id: 'asc' } },
            givePhoto: true,
            receivePhoto: true,
          },
        });
        if (h.receiptMediaId || !(ACCEPTED as readonly string[]).includes(h.status)) return;
        const photo = async (m: { r2Key: string } | null) => {
          if (!m) return null;
          try {
            const raw = await this.storage.get(m.r2Key);
            return await sharp(raw)
              .rotate()
              .resize(800, 800, { fit: 'inside' })
              .jpeg({ quality: 75 })
              .toBuffer();
          } catch (e) {
            this.logger.warn(`foto tanda terima ${id} tidak terbaca: ${(e as Error).message}`);
            return null;
          }
        };
        const loc = (lat: number | null, lng: number | null, acc: number | null) =>
          lat === null || lng === null
            ? null
            : `${lat.toFixed(6)}, ${lng.toFixed(6)}${acc ? ` (±${Math.round(acc)} m)` : ''}`;
        const base = (this.config.get<string>('PUBLIC_WEB_URL') ?? 'http://localhost:3001').replace(
          /\/$/,
          '',
        );
        const pdf = await receiptPdf({
          id,
          code: h.code,
          status: h.status,
          givenAt: h.givenAt,
          respondedAt: h.respondedAt!,
          giver: { name: h.giver.fullName, role: h.giver.role },
          receiver: { name: h.receiver.fullName, role: h.receiver.role },
          items: h.items.map((i) => ({
            code: i.batch.code,
            given: i.amountGiven,
            received: i.amountReceived ?? i.amountGiven,
          })),
          totalGiven: h.totalAmount,
          totalReceived: h.receivedTotalAmount ?? h.totalAmount,
          reason: h.reason,
          giveLocation: loc(h.giveLat, h.giveLng, h.giveAccuracyM),
          receiveLocation: loc(h.receiveLat, h.receiveLng, h.receiveAccuracyM),
          distanceM: h.giverReceiverDistanceM,
          distanceFlagged: h.isDistanceFlagged,
          givePhoto: await photo(h.givePhoto),
          receivePhoto: await photo(h.receivePhoto),
          verifyUrl: `${base}/v/${id}`,
        });
        const sha256 = createHash('sha256').update(pdf).digest('hex');
        const mediaId = uuidv7();
        const at = h.respondedAt!;
        const key = `receipts/${at.getUTCFullYear()}/${String(at.getUTCMonth() + 1).padStart(2, '0')}/${h.code}-${mediaId}.pdf`;
        await this.storage.put(key, pdf, 'application/pdf');
        await tx.media.create({
          data: {
            id: mediaId,
            r2Key: key,
            mime: 'application/pdf',
            sizeBytes: pdf.length,
            sha256,
            source: 'SYSTEM',
            purpose: 'RECEIPT',
            status: 'READY',
            uploadedBy: h.receiverId,
            capturedAt: at,
          },
        });
        await tx.handover.update({ where: { id }, data: { receiptMediaId: mediaId, receiptSha256: sha256 } });
        await this.audit.log(
          null,
          {
            action: 'HANDOVER_RECEIPT_CREATED',
            entityType: 'handover',
            entityId: id,
            after: { receiptSha256: sha256 },
          },
          tx,
        );
      },
      { timeout: 60_000 },
    );
  }

  // ---- Bantuan ------------------------------------------------------------------------------

  private assertPending(h: { status: string; expiresAt: Date }) {
    if (h.status === 'EXPIRED' || (h.status === 'PENDING' && h.expiresAt <= new Date()))
      throw new AppError('HANDOVER_EXPIRED');
    if (h.status !== 'PENDING') throw new AppError('HANDOVER_ALREADY_RESPONDED');
  }

  private async lockHandover(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM handovers WHERE id = ${id}::uuid FOR UPDATE`;
    if (!rows.length) throw new AppError('NOT_FOUND');
    return tx.handover.findUniqueOrThrow({ where: { id } });
  }

  /** Kunci baris batch berurutan id agar dua transaksi tidak saling tunggu (deadlock). */
  private lockBatches(tx: Tx, ids: string[]) {
    return tx.$queryRaw<LockedBatch[]>`
      SELECT id, code, holder_id, status::text AS status, current_amount FROM batches
      WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
  }

  private async distance(
    tx: Tx,
    aLat: number | null,
    aLng: number | null,
    bLat: number | null,
    bLng: number | null,
  ) {
    if (aLat === null || aLng === null || bLat === null || bLng === null) return null;
    const [row] = await tx.$queryRaw<{ d: number }[]>`
      SELECT ST_Distance(ST_MakePoint(${aLng}, ${aLat})::geography, ST_MakePoint(${bLng}, ${bLat})::geography) AS d`;
    return row.d;
  }
}

@ApiTags('Serah terima')
@ApiBearerAuth()
@Controller('handovers')
export class HandoversController {
  constructor(private readonly handovers: HandoversService) {}

  @Post()
  @HttpCode(200)
  @Roles('FIELD_TEAM', 'TREASURER', 'SUPER_ADMIN')
  @Idempotent()
  @ApiOperation({
    operationId: 'handovers_create',
    summary: 'Buat serah terima (pemegang, butuh kode keamanan)',
  })
  @ApiOkResponse({ type: HandoverResponse })
  async create(@CurrentActor() actor: Actor, @Body() dto: CreateHandoverDto): Promise<HandoverResponse> {
    return { data: await this.handovers.create(actor, dto) };
  }

  @Get()
  @ApiOperation({ operationId: 'handovers_list', summary: 'Riwayat serah terima' })
  @ApiOkResponse({ type: HandoverPageResponse })
  async list(@CurrentActor() actor: Actor, @Query() q: HandoverQuery): Promise<HandoverPageResponse> {
    return this.handovers.list(actor, q);
  }

  @Get('incoming')
  @ApiOperation({ operationId: 'handovers_incoming', summary: 'Serah terima yang menunggu konfirmasi saya' })
  @ApiOkResponse({ type: HandoverListResponse })
  async incoming(@CurrentActor() actor: Actor): Promise<HandoverListResponse> {
    return { data: await this.handovers.incoming(actor) };
  }

  @Get(':id')
  @ApiOperation({ operationId: 'handovers_get', summary: 'Detail serah terima' })
  @ApiOkResponse({ type: HandoverResponse })
  async get(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string): Promise<HandoverResponse> {
    return { data: await this.handovers.get(actor, id) };
  }

  @Post(':id/respond')
  @HttpCode(200)
  @Roles('FIELD_TEAM', 'TREASURER', 'SUPER_ADMIN')
  @Idempotent()
  @ApiOperation({
    operationId: 'handovers_respond',
    summary: 'Penerima: terima / terima dengan selisih / tolak',
  })
  @ApiOkResponse({ type: HandoverResponse })
  async respond(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RespondHandoverDto,
  ): Promise<HandoverResponse> {
    return { data: await this.handovers.respond(actor, id, dto) };
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @Roles('FIELD_TEAM', 'TREASURER', 'SUPER_ADMIN')
  @ApiOperation({
    operationId: 'handovers_cancel',
    summary: 'Pemberi membatalkan serah terima yang belum dijawab',
  })
  @ApiOkResponse({ type: HandoverResponse })
  async cancel(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelHandoverDto,
  ): Promise<HandoverResponse> {
    return { data: await this.handovers.cancel(actor, id, dto) };
  }

  @Get(':id/receipt')
  @ApiOperation({ operationId: 'handovers_receipt', summary: 'URL unduh PDF tanda terima (5 menit)' })
  @ApiOkResponse({ type: ReceiptUrlResponse })
  async receipt(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ReceiptUrlResponse> {
    return { data: await this.handovers.receiptUrl(actor, id) };
  }
}

/** Cek keaslian tanda terima tanpa login (FR-HO-011): data minimal saja. */
@ApiTags('Publik')
@Controller('public/receipts')
export class PublicReceiptsController {
  constructor(private readonly handovers: HandoversService) {}

  @Get(':id')
  @Public()
  @ApiOperation({ operationId: 'public_receipt', summary: 'Cek keaslian tanda terima serah terima' })
  @ApiOkResponse({ type: PublicReceiptResponse })
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<PublicReceiptResponse> {
    return { data: await this.handovers.publicReceipt(id) };
  }
}

/** Kedaluwarsa tiap menit (FR-HO-008) + pembuatan tanda terima (FR-HO-006/010). */
@Processor(HANDOVERS_QUEUE)
export class HandoversWorker extends WorkerHost implements OnApplicationBootstrap {
  constructor(
    private readonly handovers: HandoversService,
    @InjectQueue(HANDOVERS_QUEUE) private readonly queue: Queue,
  ) {
    super();
  }

  async onApplicationBootstrap() {
    if (process.env.JEJAK_TEST === '1') return;
    await this.queue.upsertJobScheduler('expire', { every: 60_000 }, { name: 'expire' });
  }

  async process(job: Job<{ handoverId?: string }>) {
    if (job.name === 'receipt' && job.data.handoverId)
      return this.handovers.ensureReceipt(job.data.handoverId);
    if (job.name === 'expire') return this.handovers.expireDue();
  }
}

@Module({
  imports: [MediaModule, StorageModule, BullModule.registerQueue({ name: HANDOVERS_QUEUE })],
  controllers: [HandoversController, PublicReceiptsController],
  providers: [HandoversService, HandoversWorker],
  exports: [HandoversService],
})
export class HandoversModule {}
