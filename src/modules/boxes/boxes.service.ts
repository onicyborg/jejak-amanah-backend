import { Injectable } from '@nestjs/common';
import type { Actor } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { pageArgs, toPage } from '../../common/pagination/pagination';
import { PrismaService, type Tx } from '../../common/prisma/prisma.service';
import { wibDateParts } from '../../common/sequences/code-sequence.service';
import { SettingsService } from '../../common/settings/settings.service';
import { Prisma, type BoxChangeType } from '../../generated/prisma/client';
import { uuidv7 } from '../../common/ids/uuidv7';
import { MediaService } from '../media/media.service';
import { TripsService } from '../trips/trips.service';
import type {
  BoxDto,
  BoxPhotoInput,
  BoxPlacementDto,
  BoxQuery,
  BoxStatusValue,
  CreateBoxDto,
  DuplicateDto,
  MapQuery,
  MoveBoxDto,
  PhotoKindValue,
  PlaceBoxDto,
  UpdateBoxDto,
  WithdrawBoxDto,
} from './dto/boxes.dto';

const person = { select: { id: true, fullName: true } } as const;

export const boxInclude = {
  area: { select: { id: true, code: true, name: true } },
  creator: person,
  pic: person,
  placements: { where: { removedAt: null }, take: 1, include: { placer: person } },
  photos: { where: { isActive: true }, orderBy: { createdAt: 'asc' as const } },
} satisfies Prisma.BoxInclude;
const include = boxInclude;
type BoxRow = Prisma.BoxGetPayload<{ include: typeof include }>;

const REQUIRED_KINDS: PhotoKindValue[] = ['POSITION', 'STOREFRONT'];
const MAX_ACTIVE_PHOTOS = 5; // FR-BOX-009
const MAP_LIMIT = 3000;

/** Field milik penempatan; di kotak berupa salinan penempatan aktif. */
const PLACEMENT_FIELDS = [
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
  'contactName',
  'contactPhone',
  'installedAt',
  'duplicateOverrideReason',
] as const;
/** Field milik kotak (benda fisik). */
const BOX_FIELDS = ['code', 'picUserId', 'boxType', 'targetIntervalDays', 'notes'] as const;
const FIELDS = [...BOX_FIELDS, ...PLACEMENT_FIELDS] as const;
type Field = (typeof FIELDS)[number];
type PlacementField = (typeof PLACEMENT_FIELDS)[number];

const dateOnly = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const todayWib = () => {
  const { yy, mm, dd } = wibDateParts(new Date());
  return new Date(`20${yy}-${mm}-${dd}T00:00:00Z`);
};

export function toBoxDto(b: BoxRow): BoxDto {
  const p = b.placements[0];
  return {
    id: b.id,
    code: b.code,
    status: b.status,
    pic: b.pic,
    boxType: b.boxType,
    targetIntervalDays: b.targetIntervalDays,
    notes: b.notes,
    area: b.area,
    placement: p ? { id: p.id, placedAt: p.placedAt, placedBy: p.placer } : null,
    placeName: b.placeName,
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
    contactName: b.contactName,
    contactPhone: b.contactPhone,
    installedAt: dateOnly(b.installedAt),
    duplicateOverrideReason: b.duplicateOverrideReason,
    lastPickedAt: b.lastPickedAt,
    createdBy: b.creator,
    photos: b.photos.map(photoDto),
    clientCreatedAt: b.clientCreatedAt,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
  };
}

const photoDto = (p: { id: string; kind: string; mediaId: string; isActive: boolean; createdAt: Date }) => ({
  id: p.id,
  kind: p.kind,
  mediaId: p.mediaId,
  isActive: p.isActive,
  createdAt: p.createdAt,
});

function snapshot(b: Pick<BoxRow, Field | 'status'>) {
  const out: Record<string, unknown> = {};
  for (const f of FIELDS) out[f] = f === 'installedAt' ? dateOnly(b.installedAt) : b[f];
  out.status = b.status;
  return out;
}

/** Ubah DTO (string tanggal) menjadi data Prisma. Hanya field yang dikirim. */
function fieldData(dto: object, fields: readonly Field[] = FIELDS) {
  const data: Record<string, unknown> = {};
  for (const f of fields) {
    const v = (dto as Record<string, unknown>)[f];
    if (v === undefined) continue;
    data[f] = f === 'installedAt' && typeof v === 'string' ? new Date(`${v.slice(0, 10)}T00:00:00Z`) : v;
  }
  return data;
}

/** Kolom lokasi kotak yang dikosongkan saat kotak tidak terpasang. */
const CLEARED_LOCATION = {
  placeName: null,
  lat: null,
  lng: null,
  gpsAccuracyM: null,
  address: null,
  addressSource: 'MANUAL' as const,
  googlePlaceId: null,
  village: null,
  district: null,
  city: null,
  landmark: null,
  contactName: null,
  contactPhone: null,
  installedAt: null,
  duplicateOverrideReason: null,
};

@Injectable()
export class BoxesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly media: MediaService,
    private readonly trips: TripsService,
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
    // Peta hanya menampilkan kotak yang terpasang.
    const where: Prisma.BoxWhereInput = { ...this.where(q), status: 'ACTIVE' };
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
        lastPickedAt: true,
        targetIntervalDays: true,
        photos: { where: { isActive: true, kind: 'POSITION' }, select: { mediaId: true }, take: 1 },
      },
    });
    return {
      data: rows.slice(0, MAP_LIMIT).map(({ photos, ...b }) => ({
        ...b,
        placeName: b.placeName ?? '',
        lat: b.lat ?? 0,
        lng: b.lng ?? 0,
        thumbMediaId: photos[0]?.mediaId ?? null,
      })),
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
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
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

  /** Riwayat penempatan kotak, terbaru dulu. */
  async placements(id: string): Promise<BoxPlacementDto[]> {
    await this.get(id);
    const rows = await this.prisma.boxPlacement.findMany({
      where: { boxId: id },
      orderBy: { placedAt: 'desc' },
      include: {
        area: { select: { id: true, code: true, name: true } },
        placer: person,
        remover: person,
        removedPickup: { select: { tripId: true } },
        photos: { orderBy: { createdAt: 'asc' } },
        _count: { select: { pickups: { where: { deletedAt: null } } } },
      },
    });
    return rows.map((p) => ({
      id: p.id,
      area: p.area,
      placeName: p.placeName,
      lat: p.lat,
      lng: p.lng,
      address: p.address,
      landmark: p.landmark,
      contactName: p.contactName,
      contactPhone: p.contactPhone,
      placedAt: p.placedAt,
      placedBy: p.placer,
      removedAt: p.removedAt,
      removedBy: p.remover,
      removedReason: p.removedReason,
      removedTripId: p.removedPickup?.tripId ?? null,
      pickupCount: p._count.pickups,
      photos: p.photos.map(photoDto),
    }));
  }

  /** F-MAP-06: progres pendataan. */
  async stats() {
    const { yy, mm, dd } = wibDateParts(new Date());
    const startWib = new Date(`20${yy}-${mm}-${dd}T00:00:00+07:00`);
    const [byStatus, today, byArea, areas] = await Promise.all([
      this.prisma.box.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.box.count({ where: { createdAt: { gte: startWib } } }),
      this.prisma.box.groupBy({ by: ['areaId'], where: { areaId: { not: null } }, _count: { _all: true } }),
      this.prisma.area.findMany({ select: { id: true, code: true, name: true } }),
    ]);
    const status = Object.fromEntries(byStatus.map((r) => [r.status, r._count._all]));
    const areaById = new Map(areas.map((a) => [a.id, a]));
    return {
      total: byStatus.reduce((n, r) => n + r._count._all, 0),
      active: status.ACTIVE ?? 0,
      stored: status.STORED ?? 0,
      addedToday: today,
      byStatus: status,
      byArea: byArea
        .map((r) => ({
          areaId: r.areaId!,
          code: areaById.get(r.areaId!)?.code ?? '',
          name: areaById.get(r.areaId!)?.name ?? '',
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
   * FR-BOX-001..005, 009. Dengan lokasi kotak langsung terpasang; tanpa lokasi masuk gudang (STORED).
   * Idempoten per `id` dari klien: kiriman ulang dari antrean sinkron mengembalikan kotak yang sama.
   */
  async create(actor: Actor, dto: CreateBoxDto): Promise<{ box: BoxDto; created: boolean }> {
    const existing = await this.prisma.box.findUnique({ where: { id: dto.id }, include });
    if (existing) {
      if (existing.createdBy !== actor.userId) throw new AppError('ALREADY_EXISTS', { fields: ['id'] });
      return { box: toBoxDto(existing), created: false };
    }
    // Klien Android mengirim null untuk field kosong: null = tidak diisi.
    const placing = dto.lat != null || dto.lng != null || !!dto.photos?.length;
    if (placing) this.assertPlacementInput(dto, dto.photos ?? []);
    else if (!dto.code && !dto.areaId) {
      throw new AppError('VALIDATION_ERROR', { fields: ['Kode kotak wajib diisi bila area dikosongkan'] });
    }

    try {
      const box = await this.prisma.$transaction(async (tx) => {
        if (dto.areaId) await this.assertArea(tx, dto.areaId);
        await this.assertPic(tx, dto.picUserId);
        const code = dto.code ?? (await this.nextCode(tx, dto.areaId!));
        const { id, clientCreatedAt } = dto;
        await tx.box.create({
          data: {
            ...(fieldData(dto, BOX_FIELDS) as Prisma.BoxUncheckedCreateInput),
            id,
            code,
            areaId: dto.areaId ?? null,
            status: 'STORED',
            createdBy: actor.userId,
            clientCreatedAt: clientCreatedAt ? new Date(clientCreatedAt) : null,
            serverReceivedAt: new Date(),
          },
        });
        const stored = await tx.box.findUniqueOrThrow({ where: { id }, include });
        await this.record(tx, actor, id, 'CREATED', null, snapshot(stored), null);
        if (!placing) return stored;
        await this.placeIn(tx, actor, id, uuidv7(), dto, dto.photos!);
        return tx.box.findUniqueOrThrow({ where: { id }, include });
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

  /**
   * FR-BOX-007: perubahan data kotak, atau koreksi lokasi penempatan aktif (bukan pindah tempat).
   * Last-write-wins per field (SRS §11.2).
   */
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

      const placed = before.placements[0];
      const placementChanged = changed.filter((k) => (PLACEMENT_FIELDS as readonly string[]).includes(k));
      // Kotak di gudang hanya boleh diberi area (untuk kode); lokasi lain lewat "pasang".
      if (!placed && placementChanged.some((k) => k !== 'areaId')) {
        throw new AppError('BOX_NOT_PLACED');
      }
      if (data.areaId !== undefined && data.areaId !== before.areaId) {
        if (data.areaId === null && placed)
          throw new AppError('VALIDATION_ERROR', { fields: ['Area wajib diisi'] });
        if (data.areaId) await this.assertArea(tx, data.areaId as string);
      }
      if (changed.includes('picUserId')) await this.assertPic(tx, data.picUserId as string | null);
      const moved = changed.includes('lat') || changed.includes('lng');
      if (moved) {
        await this.assertNoDuplicate(
          tx,
          (data.lat as number) ?? before.lat!,
          (data.lng as number) ?? before.lng!,
          id,
          dto.duplicateOverrideReason,
        );
      }
      await tx.box.update({ where: { id }, data: Object.fromEntries(changed.map((k) => [k, data[k]])) });
      if (placed && placementChanged.length) {
        const pData = Object.fromEntries(
          placementChanged.filter((k) => k !== 'installedAt').map((k) => [k, data[k]]),
        );
        if (Object.keys(pData).length)
          await tx.boxPlacement.update({ where: { id: placed.id }, data: pData });
      }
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

  /**
   * FR-BOX-008: status dengan catatan wajib, hanya untuk kotak yang tidak terpasang. Kotak terpasang
   * dilepas lewat "tarik" di perjalanan agar isinya tercatat. BR-23: "hapus" kotak = INACTIVE.
   */
  async changeStatus(actor: Actor, id: string, status: BoxStatusValue, note: string) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, id);
      if (before.status === status) return toBoxDto(before);
      if (before.status === 'ACTIVE' || status === 'ACTIVE') throw new AppError('BOX_ALREADY_PLACED');
      const after = await tx.box.update({ where: { id }, data: { status }, include });
      await this.record(tx, actor, id, 'STATUS_CHANGED', { status: before.status }, { status }, note);
      return toBoxDto(after);
    });
  }

  /** Pasang kotak yang tidak terpasang di tempat titipan. Idempoten per `placementId`. */
  async place(actor: Actor, id: string, dto: PlaceBoxDto) {
    this.assertPlacementInput(dto, dto.photos);
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, id);
      if (before.placements[0]?.id === dto.placementId) return toBoxDto(before); // kiriman ulang
      if (before.status === 'ACTIVE') throw new AppError('BOX_ALREADY_PLACED');
      await this.placeIn(tx, actor, id, dto.placementId, dto, dto.photos);
      return toBoxDto(await tx.box.findUniqueOrThrow({ where: { id }, include }));
    });
  }

  /**
   * Tarik kotak dari tempatnya (hanya tim lapangan, saat perjalanan berjalan). Isi kotak dicatat sebagai
   * pengambilan di perjalanan aktif penarik, lalu penempatan ditutup dan kotak kembali ke gudang.
   */
  async withdraw(actor: Actor, id: string, dto: WithdrawBoxDto) {
    if (await this.withdrawnByMe(this.prisma, actor, id)) return this.get(id); // kiriman ulang dari HP
    const pickupId = await this.pickupForRemoval(actor, id, dto);
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, id);
      if (before.status !== 'ACTIVE') {
        if (await this.withdrawnByMe(tx, actor, id)) return toBoxDto(before);
        throw new AppError('BOX_NOT_PLACED');
      }
      await this.removeIn(tx, actor, before, dto.reason, pickupId);
      return toBoxDto(await tx.box.findUniqueOrThrow({ where: { id }, include }));
    });
  }

  /** Pindah = tarik dari tempat lama + pasang di tempat baru, satu transaksi setelah isi dicatat. */
  async move(actor: Actor, id: string, dto: MoveBoxDto) {
    this.assertPlacementInput(dto, dto.photos);
    // Cek lebih dulu supaya isi kotak tidak tercatat bila tempat baru ternyata ditolak.
    await this.prisma.$transaction(async (tx) => {
      await this.assertArea(tx, dto.areaId);
      await this.assertNoDuplicate(tx, dto.lat, dto.lng, id, dto.duplicateOverrideReason);
    });
    const pickupId = await this.pickupForRemoval(actor, id, dto);
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, id);
      if (before.placements[0]?.id === dto.placementId) return toBoxDto(before); // kiriman ulang
      if (before.status !== 'ACTIVE') throw new AppError('BOX_NOT_PLACED');
      await this.removeIn(tx, actor, before, dto.reason, pickupId);
      await this.placeIn(tx, actor, id, dto.placementId, dto, dto.photos);
      return toBoxDto(await tx.box.findUniqueOrThrow({ where: { id }, include }));
    });
  }

  /** FR-BOX-009: foto wajib diganti (yang lama dinonaktifkan, tidak dihapus), foto opsional ditambah. */
  async addPhoto(actor: Actor, id: string, photo: BoxPhotoInput) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, id);
      if (before.photos.some((p) => p.mediaId === photo.mediaId)) return toBoxDto(before); // kiriman ulang
      const placed = before.placements[0];
      if (!placed) throw new AppError('BOX_NOT_PLACED');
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
        data: {
          boxId: id,
          placementId: placed.id,
          kind: photo.kind,
          mediaId: photo.mediaId,
          createdBy: actor.userId,
        },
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
    picUserId?: string;
    notPickedDays?: number;
    q?: string;
  }) {
    const where: Prisma.BoxWhereInput = {
      ...(q.areaId ? { areaId: q.areaId } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.picUserId ? { picUserId: q.picUserId } : {}),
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

  private async assertPic(tx: Tx, picUserId?: string | null) {
    if (!picUserId) return;
    const u = await tx.user.findFirst({ where: { id: picUserId, status: 'ACTIVE' }, select: { id: true } });
    if (!u) throw new AppError('VALIDATION_ERROR', { fields: ['PIC tidak ditemukan atau sudah nonaktif'] });
  }

  /** Lokasi + foto wajib untuk memasang kotak. */
  private assertPlacementInput(dto: PlacementFields, photos: BoxPhotoInput[]) {
    const missing: string[] = [];
    if (!dto.placeName) missing.push('Nama tempat wajib diisi');
    if (!dto.areaId) missing.push('Area wajib dipilih');
    if (dto.lat == null || dto.lng == null) missing.push('Titik lokasi wajib diambil');
    if (missing.length) throw new AppError('VALIDATION_ERROR', { fields: missing });
    this.assertPhotoSet(photos);
  }

  /** Buat penempatan aktif + foto, salin lokasinya ke kotak, status ACTIVE (dalam transaksi pemanggil). */
  private async placeIn(
    tx: Tx,
    actor: Actor,
    boxId: string,
    placementId: string,
    dto: PlacementFields,
    photos: BoxPhotoInput[],
  ) {
    await this.assertArea(tx, dto.areaId!);
    await this.assertNoDuplicate(tx, dto.lat!, dto.lng!, boxId, dto.duplicateOverrideReason);
    for (const p of photos) await this.media.assertUsable(tx, actor, p.mediaId, 'BOX');
    const loc = fieldData(dto, PLACEMENT_FIELDS) as Record<PlacementField, unknown>;
    const installedAt = (loc.installedAt as Date | undefined) ?? todayWib();
    const { installedAt: _drop, ...placementData } = loc;
    void _drop;
    await tx.boxPlacement.create({
      data: {
        ...(placementData as Omit<
          Prisma.BoxPlacementUncheckedCreateInput,
          'id' | 'boxId' | 'placedAt' | 'placedBy'
        >),
        id: placementId,
        boxId,
        placedAt: new Date(),
        placedBy: actor.userId,
      },
    });
    await tx.box.update({
      where: { id: boxId },
      data: {
        ...CLEARED_LOCATION,
        ...placementData,
        installedAt,
        status: 'ACTIVE',
      } as Prisma.BoxUncheckedUpdateInput,
    });
    await tx.boxPhoto.createMany({
      data: photos.map((p) => ({
        boxId,
        placementId,
        kind: p.kind,
        mediaId: p.mediaId,
        createdBy: actor.userId,
      })),
    });
    await this.record(
      tx,
      actor,
      boxId,
      'PLACED',
      null,
      { placementId, ...placementData, installedAt: dateOnly(installedAt) },
      null,
    );
  }

  /** Tutup penempatan aktif, nonaktifkan fotonya, kosongkan lokasi kotak, status STORED. */
  private async removeIn(tx: Tx, actor: Actor, before: BoxRow, reason: string, pickupId: string) {
    const placed = before.placements[0];
    await tx.boxPlacement.update({
      where: { id: placed.id },
      data: {
        removedAt: new Date(),
        removedBy: actor.userId,
        removedReason: reason,
        removedPickupId: pickupId,
      },
    });
    await tx.boxPhoto.updateMany({ where: { boxId: before.id, isActive: true }, data: { isActive: false } });
    await tx.box.update({ where: { id: before.id }, data: { ...CLEARED_LOCATION, status: 'STORED' } });
    await this.record(
      tx,
      actor,
      before.id,
      'REMOVED',
      { placementId: placed.id, placeName: before.placeName, areaId: before.areaId },
      { status: 'STORED', pickupId },
      reason,
    );
  }

  /**
   * Isi kotak yang ditarik masuk ke perjalanan aktif penarik: pakai pengambilan yang sudah ada di perjalanan
   * itu, atau catat pengambilan baru dari `dto.pickup`.
   */
  /**
   * Kiriman ulang "tarik" (mis. jawaban server tidak sampai ke HP): kotak sudah di gudang dan
   * penempatan terakhirnya ditutup oleh orang yang sama di perjalanan yang masih berjalan.
   */
  private async withdrawnByMe(db: Tx | PrismaService, actor: Actor, boxId: string) {
    const box = await db.box.findUnique({ where: { id: boxId }, select: { status: true } });
    if (!box || box.status === 'ACTIVE') return false;
    const last = await db.boxPlacement.findFirst({
      where: { boxId, removedAt: { not: null } },
      orderBy: { removedAt: 'desc' },
      select: {
        removedBy: true,
        removedPickup: { select: { trip: { select: { tripHolderId: true, status: true } } } },
      },
    });
    const trip = last?.removedPickup?.trip;
    return (
      last?.removedBy === actor.userId && trip?.tripHolderId === actor.userId && trip.status === 'IN_PROGRESS'
    );
  }

  private async pickupForRemoval(actor: Actor, boxId: string, dto: Pick<WithdrawBoxDto, 'pickup'>) {
    const trip = await this.prisma.trip.findFirst({
      where: { tripHolderId: actor.userId, status: 'IN_PROGRESS' },
      select: { id: true },
    });
    if (!trip) throw new AppError('ACTIVE_TRIP_REQUIRED');
    const box = await this.prisma.box.findUnique({ where: { id: boxId }, select: { status: true } });
    if (!box) throw new AppError('NOT_FOUND');
    if (box.status !== 'ACTIVE') throw new AppError('BOX_NOT_PLACED');
    const existing = await this.prisma.tripPickup.findFirst({
      where: { tripId: trip.id, boxId, deletedAt: null },
      select: { id: true },
    });
    if (existing) return existing.id;
    if (!dto.pickup) {
      throw new AppError('VALIDATION_ERROR', { fields: ['Catat pengambilan isi kotak sebelum ditarik'] });
    }
    return (await this.trips.addPickup(actor, trip.id, { ...dto.pickup, boxId })).id;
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

type PlacementFields = Partial<Record<PlacementField, unknown>> & {
  placeName?: string;
  areaId?: string;
  lat?: number;
  lng?: number;
  duplicateOverrideReason?: string | null;
};

function pick(o: Record<string, unknown>, keys: string[]) {
  return Object.fromEntries(keys.map((k) => [k, o[k]]));
}

function isUnique(e: unknown, field: string) {
  const err = e as { code?: string; meta?: { target?: unknown } };
  return err?.code === 'P2002' && (!Array.isArray(err.meta?.target) || err.meta.target.includes(field));
}
