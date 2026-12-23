import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { Actor } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { PrismaService, type Tx } from '../../common/prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import type { Media, MediaPurpose } from '../../generated/prisma/client';
import type { MediaDto, UploadUrlDto } from './media.dto';

export const THUMB_QUEUE = 'media-thumbnails';
const ORPHAN_DAYS = 7; // SRS §12 Retensi
const UPLOAD_TTL_SECONDS = 10 * 60; // SRS §12
const READ_TTL_SECONDS = 5 * 60; // NFR-SEC-07
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

export const toMediaDto = (m: Media): MediaDto => ({
  id: m.id,
  purpose: m.purpose,
  status: m.status,
  mime: m.mime,
  sizeBytes: m.sizeBytes,
  width: m.width,
  height: m.height,
  source: m.source,
  capturedAt: m.capturedAt,
  isMockLocation: m.isMockLocation,
  hasThumbnail: !!m.thumbKey,
});

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    @InjectQueue(THUMB_QUEUE) private readonly thumbs: Queue,
  ) {}

  /** Langkah 1: catat metadata + URL PUT. Aman diulang untuk id yang sama (sinkron offline). */
  async uploadUrl(actor: Actor, dto: UploadUrlDto) {
    // BR-24: bukti dari kamera aplikasi, kecuali screenshot mutasi bank.
    if (dto.source === 'GALLERY' && dto.purpose !== 'BANK_MUTATION')
      throw new AppError('MEDIA_SOURCE_INVALID');

    let media = await this.prisma.media.findUnique({ where: { id: dto.id } });
    if (media && media.uploadedBy !== actor.userId) throw new AppError('FORBIDDEN');
    if (media && (media.sha256 !== dto.sha256 || media.sizeBytes !== dto.sizeBytes)) {
      throw new AppError('IDEMPOTENCY_KEY_REUSED');
    }
    if (!media) {
      const now = new Date();
      const key = `media/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${dto.id}.${EXT[dto.mime]}`;
      media = await this.prisma.media.create({
        data: {
          id: dto.id,
          r2Key: key,
          mime: dto.mime,
          sizeBytes: dto.sizeBytes,
          sha256: dto.sha256,
          source: dto.source,
          purpose: dto.purpose,
          capturedAt: dto.capturedAt ? new Date(dto.capturedAt) : null,
          lat: dto.lat ?? null,
          lng: dto.lng ?? null,
          accuracyM: dto.accuracyM ?? null,
          isMockLocation: dto.isMockLocation ?? false, // BR-28: diterima, ditandai
          deviceId: actor.deviceId,
          uploadedBy: actor.userId,
        },
      });
    }
    // Media yang sudah dibersihkan tidak bisa dihidupkan lagi; klien membuat foto (id) baru.
    if (media.status === 'DELETED') throw new AppError('NOT_FOUND');
    const signed =
      media.status === 'READY'
        ? { url: '', headers: {} }
        : await this.storage.presignPut(media.r2Key, media.mime, media.sizeBytes, UPLOAD_TTL_SECONDS);
    return {
      uploadUrl: signed.url,
      headers: signed.headers,
      expiresAt: new Date(Date.now() + UPLOAD_TTL_SECONDS * 1000),
      status: media.status as 'PENDING_UPLOAD' | 'READY' | 'FAILED',
    };
  }

  /** Langkah 2: server membaca objek, mencocokkan ukuran + SHA-256 → READY, lalu antre thumbnail. */
  async complete(actor: Actor, id: string): Promise<MediaDto> {
    const media = await this.prisma.media.findUnique({ where: { id } });
    if (!media) throw new AppError('NOT_FOUND');
    if (media.uploadedBy !== actor.userId) throw new AppError('FORBIDDEN');
    if (media.status === 'READY') return toMediaDto(media);
    if (media.status === 'DELETED') throw new AppError('NOT_FOUND');

    const size = await this.storage.size(media.r2Key);
    if (size === null) throw new AppError('MEDIA_NOT_READY');
    const body = await this.storage.get(media.r2Key);
    const sha = createHash('sha256').update(body).digest('hex');
    if (body.length !== media.sizeBytes || sha !== media.sha256) {
      // Tetap PENDING_UPLOAD: klien cukup mengunggah ulang ke URL baru.
      throw new AppError('MEDIA_HASH_MISMATCH');
    }
    const meta = await sharp(body)
      .metadata()
      .catch(() => null);
    if (!meta?.width) throw new AppError('MEDIA_HASH_MISMATCH', { reason: 'Berkas bukan gambar yang valid' });

    const ready = await this.prisma.media.update({
      where: { id },
      data: { status: 'READY', width: meta.width, height: meta.height ?? null },
    });
    await this.thumbs.add(
      'thumb',
      { mediaId: id },
      { jobId: id, attempts: 5, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true },
    );
    return toMediaDto(ready);
  }

  /** Dipanggil worker: thumbnail 320 px (SRS §12). Idempoten. */
  async makeThumbnail(mediaId: string) {
    const media = await this.prisma.media.findUnique({ where: { id: mediaId } });
    if (!media || media.status !== 'READY' || media.thumbKey) return;
    const body = await this.storage.get(media.r2Key);
    const thumb = await sharp(body)
      .rotate()
      .resize(320, 320, { fit: 'inside' })
      .jpeg({ quality: 75 })
      .toBuffer();
    const key = media.r2Key.replace(/\.\w+$/, '_thumb.jpg');
    await this.storage.put(key, thumb, 'image/jpeg');
    await this.prisma.media.update({ where: { id: mediaId }, data: { thumbKey: key } });
    this.logger.debug(`thumbnail ${mediaId}`);
  }

  /** URL baca 5 menit setelah cek akses (NFR-SEC-07). */
  async readUrl(actor: Actor, id: string, variant: 'thumb' | 'full') {
    const media = await this.prisma.media.findUnique({ where: { id } });
    if (!media || media.status !== 'READY') throw new AppError('NOT_FOUND');
    if (!(await this.canRead(actor, media))) throw new AppError('FORBIDDEN');
    const key = variant === 'thumb' && media.thumbKey ? media.thumbKey : media.r2Key;
    return {
      url: await this.storage.presignGet(key, READ_TTL_SECONDS),
      expiresAt: new Date(Date.now() + READ_TTL_SECONDS * 1000),
    };
  }

  /**
   * Foto kotak bisa dilihat semua user yang login (kotak terlihat oleh semua role, SRS §8.2).
   * Foto bukti dana: pengunggah, SA, bendahara, dan tim lapangan yang terlibat di perjalanan / kas / batch-nya.
   */
  private async canRead(actor: Actor, media: Media) {
    if (media.purpose === 'BOX') return true;
    if (media.uploadedBy === actor.userId || actor.role !== 'FIELD_TEAM') return true;
    const me = actor.userId;
    const inTrip = {
      OR: [{ tripHolderId: me }, { cashKeeperId: me }, { members: { some: { userId: me } } }],
    };
    const party = { OR: [{ giverId: me }, { receiverId: me }] };
    const [trips, pickups, cash, batches, handovers] = await Promise.all([
      this.prisma.trip.count({
        where: { AND: [{ OR: [{ beforePhotoMediaId: media.id }, { afterPhotoMediaId: media.id }] }, inTrip] },
      }),
      this.prisma.tripPickup.count({ where: { photoMediaId: media.id, trip: inTrip } }),
      this.prisma.cashCycleCustodyEvent.count({
        where: { photoMediaId: media.id, OR: [{ fromUserId: me }, { toUserId: me }] },
      }),
      this.prisma.batch.count({
        where: {
          countingPhotoMediaId: media.id,
          OR: [{ holderId: me }, { countedBy: me }, { witnessId: me }],
        },
      }),
      this.prisma.handover.count({
        where: {
          AND: [
            {
              OR: [
                { givePhotoMediaId: media.id },
                { receivePhotoMediaId: media.id },
                { receiptMediaId: media.id },
              ],
            },
            party,
          ],
        },
      }),
    ]);
    return trips + pickups + cash + batches + handovers > 0;
  }

  /**
   * Dipakai modul bisnis (BR-24): media harus milik pemanggil, READY, dengan purpose yang benar,
   * dan belum dipakai di tempat lain. Panggil di dalam transaksi aksi bisnisnya.
   */
  async assertUsable(tx: Tx, actor: Actor, mediaId: string, purpose: MediaPurpose) {
    const media = await tx.media.findUnique({
      where: { id: mediaId },
      include: {
        boxPhotos: { select: { id: true } },
        tripsBefore: { select: { id: true } },
        tripsAfter: { select: { id: true } },
        pickups: { select: { id: true } },
        cashEvents: { select: { id: true } },
        batchesCounted: { select: { id: true } },
        handoversGive: { select: { id: true } },
        handoversRecv: { select: { id: true } },
        depositSlips: { select: { id: true } },
        depositMutasi: { select: { id: true } },
      },
    });
    if (!media) throw new AppError('MEDIA_NOT_READY', { mediaId });
    if (media.uploadedBy !== actor.userId) throw new AppError('FORBIDDEN', { mediaId });
    if (media.status !== 'READY') throw new AppError('MEDIA_NOT_READY', { mediaId });
    if (media.purpose !== purpose)
      throw new AppError('VALIDATION_ERROR', { fields: [`Foto ${mediaId} bukan untuk ${purpose}`] });
    if (media.source !== 'CAMERA' && purpose !== 'BANK_MUTATION') throw new AppError('MEDIA_SOURCE_INVALID');
    const uses =
      media.boxPhotos.length +
      media.tripsBefore.length +
      media.tripsAfter.length +
      media.pickups.length +
      media.cashEvents.length +
      media.batchesCounted.length +
      media.handoversGive.length +
      media.handoversRecv.length +
      media.depositSlips.length +
      media.depositMutasi.length;
    if (uses) throw new AppError('MEDIA_ALREADY_USED', { mediaId });
    return media;
  }

  /**
   * SRS §12 Retensi: media yang tidak pernah dipakai data mana pun lebih dari 7 hari → file dihapus dari
   * penyimpanan, baris ditandai DELETED (tanpa hapus permanen). Media sistem (tanda terima, laporan) tidak disentuh.
   */
  async cleanupOrphans(now = new Date()) {
    const cutoff = new Date(now.getTime() - ORPHAN_DAYS * 86_400_000);
    let cleaned = 0;
    for (;;) {
      const rows = await this.prisma.$queryRaw<{ id: string; r2_key: string; thumb_key: string | null }[]>`
        SELECT m.id, m.r2_key, m.thumb_key FROM media m
        WHERE m.created_at < ${cutoff} AND m.status <> 'DELETED' AND m.source <> 'SYSTEM'
          AND NOT EXISTS (SELECT 1 FROM box_photos x WHERE x.media_id = m.id)
          AND NOT EXISTS (SELECT 1 FROM trips x WHERE m.id IN (x.before_photo_media_id, x.after_photo_media_id))
          AND NOT EXISTS (SELECT 1 FROM trip_pickups x WHERE x.photo_media_id = m.id)
          AND NOT EXISTS (SELECT 1 FROM cash_cycle_custody_events x WHERE x.photo_media_id = m.id)
          AND NOT EXISTS (SELECT 1 FROM batches x WHERE x.counting_photo_media_id = m.id)
          AND NOT EXISTS (SELECT 1 FROM handovers x
                          WHERE m.id IN (x.give_photo_media_id, x.receive_photo_media_id, x.receipt_media_id))
          AND NOT EXISTS (SELECT 1 FROM bank_deposits x WHERE m.id IN (x.slip_media_id, x.mutation_media_id))
          AND NOT EXISTS (SELECT 1 FROM report_jobs x WHERE x.result_media_id = m.id)
        ORDER BY m.created_at
        LIMIT 200`;
      if (!rows.length) break;
      for (const r of rows) {
        await this.storage.removeObject(r.r2_key);
        if (r.thumb_key) await this.storage.removeObject(r.thumb_key);
      }
      await this.prisma.media.updateMany({
        where: { id: { in: rows.map((r) => r.id) }, status: { not: 'DELETED' } },
        data: { status: 'DELETED' },
      });
      cleaned += rows.length;
    }
    if (cleaned) {
      this.logger.log(`media yatim dibersihkan: ${cleaned}`);
      await this.audit.log(null, {
        action: 'MEDIA_ORPHANS_CLEANED',
        entityType: 'media',
        after: { count: cleaned, olderThanDays: ORPHAN_DAYS },
      });
    }
    return cleaned;
  }
}
