import { Injectable } from '@nestjs/common';
import type { Actor } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { pageArgs, toPage } from '../../common/pagination/pagination';
import { PrismaService, type Tx } from '../../common/prisma/prisma.service';
import { wibDateParts } from '../../common/sequences/code-sequence.service';
import { SettingsService } from '../../common/settings/settings.service';
import { Prisma, type BoxChangeType } from '../../generated/prisma/client';
import { MediaService } from '../media/media.service';
import type {
  BoxDto,
  BoxFieldsDto,
  BoxPhotoInput,
  BoxQuery,
  BoxStatusValue,
  CreateBoxDto,
  DuplicateDto,
  MapQuery,
  PhotoKindValue,
  UpdateBoxDto,
} from './dto/boxes.dto';

const include = {
  area: { select: { id: true, code: true, name: true } },
  creator: { select: { id: true, fullName: true } },
  verifier: { select: { id: true, fullName: true } },
  photos: { where: { isActive: true }, orderBy: { createdAt: 'asc' as const } },
} satisfies Prisma.BoxInclude;
type BoxRow = Prisma.BoxGetPayload<{ include: typeof include }>;

const REQUIRED_KINDS: PhotoKindValue[] = ['POSITION', 'STOREFRONT'];
const MAX_ACTIVE_PHOTOS = 5; // FR-BOX-009
const MAP_LIMIT = 3000;

/** Field yang dibandingkan untuk riwayat & dicatat sebagai snapshot (FR-BOX-007). */
const FIELDS = [
  'code',
  'placeName',
  'areaId',
  'lat',
  'lng',
  'gpsAccuracyM',
  'address',
  'addressSource',
  'googlePlaceId',
  'village',
  'district',
  'city',
  'landmark',
  'picName',
  'picPhone',
  'boxType',
  'installedAt',
  'targetIntervalDays',
  'notes',
  'duplicateOverrideReason',
] as const;
type Field = (typeof FIELDS)[number];

const dateOnly = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

export function toBoxDto(b: BoxRow): BoxDto {
  return {
    id: b.id,
    code: b.code,
    placeName: b.placeName,
    area: b.area,
    lat: b.lat,
    lng: b.lng,
    gpsAccuracyM: b.gpsAccuracyM,
    address: b.address,
    addressSource: b.addressSource,
    googlePlaceId: b.googlePlaceId,
    village: b.village,
    district: b.district,
    city: b.city,
    landmark: b.landmark,
    picName: b.picName,
    picPhone: b.picPhone,
    boxType: b.boxType,
    installedAt: dateOnly(b.installedAt),
    targetIntervalDays: b.targetIntervalDays,
    status: b.status,
    dataStatus: b.dataStatus,
    verifiedBy: b.verifier,
    verifiedAt: b.verifiedAt,
    duplicateOverrideReason: b.duplicateOverrideReason,
    lastPickedAt: b.lastPickedAt,
    notes: b.notes,
    createdBy: b.creator,
    photos: b.photos.map((p) => ({
      id: p.id,
      kind: p.kind,
      mediaId: p.mediaId,
      isActive: p.isActive,
      createdAt: p.createdAt,
    })),
    clientCreatedAt: b.clientCreatedAt,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
  };
}

function snapshot(b: Pick<BoxRow, Field | 'status' | 'dataStatus'>) {
  const out: Record<string, unknown> = {};
  for (const f of FIELDS) out[f] = f === 'installedAt' ? dateOnly(b.installedAt) : b[f];
  out.status = b.status;
  out.dataStatus = b.dataStatus;
  return out;
}

/** Ubah DTO (string tanggal) menjadi data Prisma. Hanya field yang dikirim. */
function fieldData(dto: BoxFieldsDto & { code?: string | null }) {
  const data: Record<string, unknown> = {};
  for (const f of FIELDS) {
    const v = (dto as Record<string, unknown>)[f];
    if (v === undefined) continue;
    data[f] = f === 'installedAt' && typeof v === 'string' ? new Date(`${v.slice(0, 10)}T00:00:00Z`) : v;
  }
  return data;
}

@Injectable()
export class BoxesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly media: MediaService,
  ) {}

  // ---------------------------------------------------------------- baca

  async list(q: BoxQuery) {
    const rows = await this.prisma.box.findMany({ ...pageArgs(q, this.where(q)), include });
    const page = toPage(rows, q);
    return { data: page.data.map(toBoxDto), nextCursor: page.nextCursor };
  }

  async get(id: string) {
    const b = await this.prisma.box.findUnique({ where: { id }, include });
    if (!b) throw new AppError('NOT_FOUND');
    return toBoxDto(b);
  }

  /** FR-BOX-012: data ringan untuk peta, bisa dibatasi bounding box. */
  async map(q: MapQuery) {
    const where: Prisma.BoxWhereInput = this.where(q);
    if (q.bbox) {
      const [minLng, minLat, maxLng, maxLat] = q.bbox.split(',').map(Number);
      where.lat = { gte: minLat, lte: maxLat };
      where.lng = { gte: minLng, lte: maxLng };
    }
    const rows = await this.prisma.box.findMany({
      where,
      take: MAP_LIMIT + 1,
      orderBy: { id: 'asc' },
      select: {
        id: true,
        code: true,
        placeName: true,
        lat: true,
        lng: true,
        status: true,
        dataStatus: true,
        lastPickedAt: true,
        targetIntervalDays: true,
        photos: { where: { isActive: true, kind: 'POSITION' }, select: { mediaId: true }, take: 1 },
      },
    });
    return {
      data: rows
        .slice(0, MAP_LIMIT)
        .map(({ photos, ...b }) => ({ ...b, thumbMediaId: photos[0]?.mediaId ?? null })),
      truncated: rows.length > MAP_LIMIT,
    };
  }

  /** FR-BOX-004 / BR-25: kotak ACTIVE dalam radius `duplicate_radius_m`. */
  async duplicates(lat: number, lng: number, excludeId?: string, tx?: Tx): Promise<DuplicateDto[]> {
    const radius = await this.settings.get('duplicate_radius_m');
    const rows = await (tx ?? this.prisma).$queryRaw<
      { id: string; code: string; place_name: string; distance_m: number }[]
    >`
      SELECT id, code, place_name, ST_Distance(geog, ST_MakePoint(${lng}, ${lat})::geography) AS distance_m
      FROM boxes
      WHERE status = 'ACTIVE'
        AND ST_DWithin(geog, ST_MakePoint(${lng}, ${lat})::geography, ${radius})
        AND (${excludeId ?? null}::uuid IS NULL OR id <> ${excludeId ?? null}::uuid)
      ORDER BY distance_m
      LIMIT 10`;
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      placeName: r.place_name,
      distanceM: Math.round(r.distance_m * 10) / 10,
    }));
  }

  async duplicateCheck(lat: number, lng: number, excludeId?: string) {
    return {
      data: await this.duplicates(lat, lng, excludeId),
      radiusM: await this.settings.get('duplicate_radius_m'),
    };
  }

  async history(id: string) {
    await this.get(id);
    const rows = await this.prisma.boxHistory.findMany({
      where: { boxId: id },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { actor: { select: { id: true, fullName: true } } },
    });
    return rows.map((h) => ({
      id: h.id,
      changeType: h.changeType,
      before: h.before,
      after: h.after,
      note: h.note,
      actor: h.actor,
      createdAt: h.createdAt,
    }));
  }

  /** F-MAP-06: progres pendataan. */
  async stats() {
    const { yy, mm, dd } = wibDateParts(new Date());
    const startWib = new Date(`20${yy}-${mm}-${dd}T00:00:00+07:00`);
    const [byStatus, byData, today, byArea, areas] = await Promise.all([
      this.prisma.box.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.box.groupBy({ by: ['dataStatus'], _count: { _all: true } }),
      this.prisma.box.count({ where: { createdAt: { gte: startWib } } }),
      this.prisma.box.groupBy({ by: ['areaId'], _count: { _all: true } }),
      this.prisma.area.findMany({ select: { id: true, code: true, name: true } }),
    ]);
    const status = Object.fromEntries(byStatus.map((r) => [r.status, r._count._all]));
    const data = Object.fromEntries(byData.map((r) => [r.dataStatus, r._count._all]));
    const areaById = new Map(areas.map((a) => [a.id, a]));
    return {
      total: byStatus.reduce((n, r) => n + r._count._all, 0),
      active: status.ACTIVE ?? 0,
      verified: data.VERIFIED ?? 0,
      draft: data.DRAFT ?? 0,
      addedToday: today,
      byStatus: status,
      byArea: byArea
        .map((r) => ({
          areaId: r.areaId,
          code: areaById.get(r.areaId)?.code ?? '',
          name: areaById.get(r.areaId)?.name ?? '',
          count: r._count._all,
        }))
        .sort((a, b) => b.count - a.count),
    };
  }

  /** Untuk stiker QR & export: urut kode. */
  forSheet(boxIds?: string[], areaId?: string) {
    return this.prisma.box.findMany({
      where: boxIds?.length
        ? { id: { in: boxIds } }
        : { status: { not: 'INACTIVE' }, ...(areaId ? { areaId } : {}) },
      orderBy: { code: 'asc' },
      take: 2000,
      include,
    });
  }

  // ---------------------------------------------------------------- tulis

  /**
   * FR-BOX-001..005, 009. Idempoten per `id` dari klien: kirim ulang dari antrean sinkron
   * mengembalikan kotak yang sama, bukan membuat dobel.
   */
  async create(actor: Actor, dto: CreateBoxDto): Promise<{ box: BoxDto; created: boolean }> {
    const existing = await this.prisma.box.findUnique({ where: { id: dto.id }, include });
    if (existing) {
      if (existing.createdBy !== actor.userId) throw new AppError('ALREADY_EXISTS', { fields: ['id'] });
      return { box: toBoxDto(existing), created: false };
    }
    this.assertPhotoSet(dto.photos);

    try {
      const box = await this.prisma.$transaction(async (tx) => {
        await this.assertArea(tx, dto.areaId);
        await this.assertNoDuplicate(tx, dto.lat, dto.lng, undefined, dto.duplicateOverrideReason);
        for (const p of dto.photos) await this.media.assertUsable(tx, actor, p.mediaId, 'BOX');

        const code = dto.code ?? (await this.nextCode(tx, dto.areaId));
        const { id, clientCreatedAt } = dto;
        await tx.box.create({
          data: {
            ...(fieldData(dto) as Prisma.BoxUncheckedCreateInput),
            id,
            code,
            placeName: dto.placeName,
            areaId: dto.areaId,
            lat: dto.lat,
            lng: dto.lng,
            createdBy: actor.userId,
            clientCreatedAt: clientCreatedAt ? new Date(clientCreatedAt) : null,
            serverReceivedAt: new Date(),
          },
        });
        await tx.boxPhoto.createMany({
          data: dto.photos.map((p) => ({
            boxId: id,
            kind: p.kind,
            mediaId: p.mediaId,
            createdBy: actor.userId,
          })),
        });
        const full = await tx.box.findUniqueOrThrow({ where: { id }, include });
        await this.record(tx, actor, full.id, 'CREATED', null, snapshot(full), null);
        return full;
      });
      return { box: toBoxDto(box), created: true };
    } catch (e) {
      // Kiriman ganda bersamaan dengan id yang sama: yang kalah mengembalikan hasil yang menang.
      if (isUnique(e, 'id')) {
        const again = await this.prisma.box.findUnique({ where: { id: dto.id }, include });
        if (again?.createdBy === actor.userId) return { box: toBoxDto(again), created: false };
      }
      throw e;
    }
  }

  /** FR-BOX-007: perubahan data/lokasi, last-write-wins per field (SRS §11.2). */
  async update(actor: Actor, id: string, dto: UpdateBoxDto) {
    if (dto.code !== undefined && !(actor.role === 'SUPER_ADMIN' && actor.platform === 'WEB')) {
      throw new AppError('FORBIDDEN', { reason: 'Kode kotak hanya bisa diubah super admin di web' });
    }
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, id);
      const data = fieldData(dto);
      const changed = Object.keys(data).filter((k) => {
        const old = k === 'installedAt' ? dateOnly(before.installedAt) : before[k as Field];
        const neu = k === 'installedAt' ? dateOnly(data[k] as Date | null) : data[k];
        return old !== neu;
      });
      if (!changed.length) return toBoxDto(before);

      if (data.areaId && data.areaId !== before.areaId) await this.assertArea(tx, data.areaId as string);
      const moved = changed.includes('lat') || changed.includes('lng');
      if (moved && before.status === 'ACTIVE') {
        await this.assertNoDuplicate(
          tx,
          (data.lat as number) ?? before.lat,
          (data.lng as number) ?? before.lng,
          id,
          dto.duplicateOverrideReason,
        );
      }
      await tx.box.update({ where: { id }, data: Object.fromEntries(changed.map((k) => [k, data[k]])) });
      const after = await tx.box.findUniqueOrThrow({ where: { id }, include });
      await this.record(
        tx,
        actor,
        id,
        moved ? 'LOCATION_CHANGED' : 'UPDATED',
        pick(snapshot(before), changed),
        pick(snapshot(after), changed),
        null,
      );
      return toBoxDto(after);
    });
  }

  /** FR-BOX-008: status dengan catatan wajib. BR-23: "hapus" kotak = status INACTIVE. */
  async changeStatus(actor: Actor, id: string, status: BoxStatusValue, note: string) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, id);
      if (before.status === status) return toBoxDto(before);
      const after = await tx.box.update({ where: { id }, data: { status }, include });
      await this.record(tx, actor, id, 'STATUS_CHANGED', { status: before.status }, { status }, note);
      return toBoxDto(after);
    });
  }

  /** FR-BOX-010: SA menandai data kotak sudah benar (web). */
  async verify(actor: Actor, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, id);
      if (before.dataStatus === 'VERIFIED') return toBoxDto(before);
      const kinds = new Set(before.photos.map((p) => p.kind));
      if (!REQUIRED_KINDS.every((k) => kinds.has(k))) {
        throw new AppError('VALIDATION_ERROR', { fields: ['Foto posisi kotak dan tampak depan wajib ada'] });
      }
      const after = await tx.box.update({
        where: { id },
        data: { dataStatus: 'VERIFIED', verifiedBy: actor.userId, verifiedAt: new Date() },
        include,
      });
      await this.record(tx, actor, id, 'VERIFIED', { dataStatus: 'DRAFT' }, { dataStatus: 'VERIFIED' }, null);
      return toBoxDto(after);
    });
  }

  /** FR-BOX-009: foto wajib diganti (yang lama dinonaktifkan, tidak dihapus), foto opsional ditambah. */
  async addPhoto(actor: Actor, id: string, photo: BoxPhotoInput) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, id);
      if (before.photos.some((p) => p.mediaId === photo.mediaId)) return toBoxDto(before); // kiriman ulang
      await this.media.assertUsable(tx, actor, photo.mediaId, 'BOX');
      const old = REQUIRED_KINDS.includes(photo.kind)
        ? before.photos.find((p) => p.kind === photo.kind)
        : undefined;
      if (!old && before.photos.length >= MAX_ACTIVE_PHOTOS) {
        throw new AppError('VALIDATION_ERROR', {
          fields: [`Maksimal ${MAX_ACTIVE_PHOTOS} foto aktif. Nonaktifkan foto lain dulu.`],
        });
      }
      if (old) await tx.boxPhoto.update({ where: { id: old.id }, data: { isActive: false } });
      await tx.boxPhoto.create({
        data: { boxId: id, kind: photo.kind, mediaId: photo.mediaId, createdBy: actor.userId },
      });
      const after = await tx.box.update({ where: { id }, data: { updatedAt: new Date() }, include });
      await this.record(
        tx,
        actor,
        id,
        old ? 'PHOTO_REPLACED' : 'PHOTO_ADDED',
        old ? { kind: old.kind, mediaId: old.mediaId } : null,
        { kind: photo.kind, mediaId: photo.mediaId },
        null,
      );
      return toBoxDto(after);
    });
  }

  /** Menonaktifkan foto opsional. Foto wajib hanya bisa diganti, bukan dilepas. */
  async deactivatePhoto(actor: Actor, id: string, photoId: string) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, id);
      const photo = before.photos.find((p) => p.id === photoId);
      if (!photo) throw new AppError('NOT_FOUND');
      if (REQUIRED_KINDS.includes(photo.kind)) {
        throw new AppError('VALIDATION_ERROR', {
          fields: ['Foto wajib tidak bisa dilepas, ganti dengan foto baru'],
        });
      }
      await tx.boxPhoto.update({ where: { id: photoId }, data: { isActive: false } });
      const after = await tx.box.update({ where: { id }, data: { updatedAt: new Date() }, include });
      await this.record(
        tx,
        actor,
        id,
        'PHOTO_REPLACED',
        { kind: photo.kind, mediaId: photo.mediaId },
        null,
        'Foto dinonaktifkan',
      );
      return toBoxDto(after);
    });
  }

  // ---------------------------------------------------------------- bantuan

  private where(q: {
    areaId?: string;
    status?: BoxStatusValue;
    dataStatus?: 'DRAFT' | 'VERIFIED';
    notPickedDays?: number;
    q?: string;
  }) {
    const where: Prisma.BoxWhereInput = {
      ...(q.areaId ? { areaId: q.areaId } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.dataStatus ? { dataStatus: q.dataStatus } : {}),
    };
    if (q.notPickedDays) {
      const since = new Date(Date.now() - q.notPickedDays * 86_400_000);
      where.OR = [{ lastPickedAt: null }, { lastPickedAt: { lt: since } }];
    }
    if (q.q) {
      const term = { contains: q.q, mode: 'insensitive' as const };
      where.AND = [{ OR: [{ code: term }, { placeName: term }, { address: term }, { landmark: term }] }];
    }
    return where;
  }

  private assertPhotoSet(photos: BoxPhotoInput[]) {
    const fields: string[] = [];
    for (const k of REQUIRED_KINDS) {
      const n = photos.filter((p) => p.kind === k).length;
      if (n !== 1)
        fields.push(
          k === 'POSITION' ? 'Foto posisi kotak wajib satu' : 'Foto tampak depan tempat wajib satu',
        );
    }
    if (new Set(photos.map((p) => p.mediaId)).size !== photos.length)
      fields.push('Satu foto tidak boleh dipakai dua kali');
    if (fields.length) throw new AppError('VALIDATION_ERROR', { fields });
  }

  private async assertArea(tx: Tx, areaId: string) {
    const area = await tx.area.findFirst({ where: { id: areaId, isActive: true, deletedAt: null } });
    if (!area)
      throw new AppError('VALIDATION_ERROR', { fields: ['Area tidak ditemukan atau sudah nonaktif'] });
  }

  private async assertNoDuplicate(
    tx: Tx,
    lat: number,
    lng: number,
    excludeId: string | undefined,
    reason?: string | null,
  ) {
    const dups = await this.duplicates(lat, lng, excludeId, tx);
    if (dups.length && !reason) {
      throw new AppError('DUPLICATE_REASON_REQUIRED', {
        duplicates: dups,
        radiusM: await this.settings.get('duplicate_radius_m'),
      });
    }
  }

  /** BR-30 / FR-BOX-003: `JA-{KODE_AREA}-{NNNN}` dari urutan per area, atomik dalam transaksi. */
  private async nextCode(tx: Tx, areaId: string) {
    for (let i = 0; i < 50; i++) {
      const [row] = await tx.$queryRaw<{ code: string; box_seq: number }[]>`
        UPDATE areas SET box_seq = box_seq + 1, updated_at = now() WHERE id = ${areaId}::uuid RETURNING code, box_seq`;
      const code = `JA-${row.code}-${String(row.box_seq).padStart(4, '0')}`;
      // Lewati nomor yang sudah dipakai kode lama yang diketik manual.
      if (!(await tx.box.findUnique({ where: { code }, select: { id: true } }))) return code;
    }
    throw new Error('Gagal membuat kode kotak');
  }

  private async lock(tx: Tx, id: string): Promise<BoxRow> {
    const [row] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM boxes WHERE id = ${id}::uuid FOR UPDATE`;
    if (!row) throw new AppError('NOT_FOUND');
    return tx.box.findUniqueOrThrow({ where: { id }, include });
  }

  private async record(
    tx: Tx,
    actor: Actor,
    boxId: string,
    changeType: BoxChangeType,
    before: Record<string, unknown> | null,
    after: Record<string, unknown> | null,
    note: string | null,
  ) {
    const json = (v: Record<string, unknown> | null) =>
      v === null ? Prisma.DbNull : (v as Prisma.InputJsonValue);
    await tx.boxHistory.create({
      data: { boxId, changeType, before: json(before), after: json(after), note, actorId: actor.userId },
    });
    await this.audit.log(
      actor,
      {
        action: `BOX_${changeType}`,
        entityType: 'box',
        entityId: boxId,
        ...(before ? { before: before as Prisma.InputJsonValue } : {}),
        ...(after ? { after: { ...after, ...(note ? { note } : {}) } as Prisma.InputJsonValue } : {}),
      },
      tx,
    );
  }
}

function pick(o: Record<string, unknown>, keys: string[]) {
  return Object.fromEntries(keys.map((k) => [k, o[k]]));
}

function isUnique(e: unknown, field: string) {
  const err = e as { code?: string; meta?: { target?: unknown } };
  return err?.code === 'P2002' && (!Array.isArray(err.meta?.target) || err.meta.target.includes(field));
}
