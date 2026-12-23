import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { CursorQuery } from '../../../common/pagination/pagination';
import { AddPickupDto } from '../../trips/trips.dto';

/** ACTIVE = terpasang; STORED = di gudang/belum dipasang. ACTIVE hanya lewat pasang (bukan ubah status). */
export const BOX_STATUSES = ['ACTIVE', 'DAMAGED', 'LOST', 'STORED', 'INACTIVE'] as const;
export const MANUAL_STATUSES = ['DAMAGED', 'LOST', 'STORED', 'INACTIVE'] as const;
export const BOX_TYPES = ['SMALL', 'MEDIUM', 'LARGE', 'OTHER'] as const;
export const PHOTO_KINDS = ['POSITION', 'STOREFRONT', 'CLOSEUP', 'LANDMARK'] as const;
export type BoxStatusValue = (typeof BOX_STATUSES)[number];
export type PhotoKindValue = (typeof PHOTO_KINDS)[number];

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() || null : value);

export class BoxPhotoInput {
  @ApiProperty({ enum: PHOTO_KINDS }) @IsIn(PHOTO_KINDS) kind!: PhotoKindValue;
  @ApiProperty({ description: 'Media READY dengan purpose BOX' }) @IsUUID() mediaId!: string;
}

/** Field penempatan (lokasi titipan). Disalin ke kotak selama penempatan aktif. */
export class PlacementFieldsDto {
  @ApiPropertyOptional({ example: 'Masjid Al-Ikhlas' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(2, 150)
  placeName?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() areaId?: string;
  @ApiPropertyOptional({ example: -1.2654 }) @IsOptional() @IsLatitude() lat?: number;
  @ApiPropertyOptional({ example: 116.8312 }) @IsOptional() @IsLongitude() lng?: number;
  @ApiPropertyOptional({ type: Number, nullable: true }) @IsOptional() @IsNumber() @Min(0) gpsAccuracyM?:
    number | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  address?: string | null;
  @ApiPropertyOptional({ enum: ['GOOGLE', 'MANUAL'] })
  @IsOptional()
  @IsIn(['GOOGLE', 'MANUAL'])
  addressSource?: 'GOOGLE' | 'MANUAL';
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  googlePlaceId?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Kelurahan' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  village?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Kecamatan' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  district?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  city?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Patokan' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  landmark?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Kontak di tempat titipan' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  contactName?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(20)
  contactPhone?: string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: '2026-12-01',
    description: 'Tanggal dipasang',
  })
  @IsOptional()
  @IsDateString()
  installedAt?: string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Wajib bila ada kotak terpasang lain dalam radius duplikat (BR-25)',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  duplicateOverrideReason?: string | null;
}

/** Field milik kotak (benda fisik). */
export class BoxFieldsDto extends PlacementFieldsDto {
  @ApiPropertyOptional({ type: String, nullable: true, description: 'PIC kotak: akun aplikasi role apa pun' })
  @IsOptional()
  @IsUUID()
  picUserId?: string | null;
  @ApiPropertyOptional({ enum: BOX_TYPES, nullable: true })
  @IsOptional()
  @IsIn([...BOX_TYPES, null])
  boxType?: (typeof BOX_TYPES)[number] | null;
  @ApiPropertyOptional({
    type: 'integer',
    nullable: true,
    description: 'Target frekuensi pengambilan (hari)',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  targetIntervalDays?: number | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

const CODE_RULE = /^[A-Z0-9][A-Z0-9-]{1,29}$/;
const CODE_MSG = 'Kode kotak 2–30 karakter: huruf, angka, tanda minus';

/**
 * Tambah kotak. Dengan lokasi (lat/lng, nama tempat, area, foto) kotak langsung terpasang; tanpa lokasi
 * kotak masuk gudang (STORED) dan area boleh kosong, tetapi kode wajib diisi.
 */
export class CreateBoxDto extends BoxFieldsDto {
  @ApiProperty({ description: 'UUIDv7 dibuat klien (offline, FR-BOX-002)' }) @IsUUID('7') id!: string;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Kode di stiker; kosong = otomatis JA-{AREA}-{NNNN} (butuh area)',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() || null : value))
  @Matches(CODE_RULE, { message: CODE_MSG })
  code?: string | null;
  @ApiPropertyOptional({
    type: [BoxPhotoInput],
    description: 'Hanya bila langsung dipasang: wajib POSITION + STOREFRONT; maks. 5 (FR-BOX-009)',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => BoxPhotoInput)
  photos?: BoxPhotoInput[];
  @ApiPropertyOptional({ description: 'Waktu dibuat di perangkat' })
  @IsOptional()
  @IsDateString()
  clientCreatedAt?: string;
}

export class UpdateBoxDto extends BoxFieldsDto {
  @ApiPropertyOptional({ description: 'Hanya SA; kode yang sudah tercetak di stiker sebaiknya tidak diubah' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @Matches(CODE_RULE, { message: CODE_MSG })
  code?: string;
}

/** Pasang kotak dari gudang di tempat titipan (tim lapangan). */
export class PlaceBoxDto extends PlacementFieldsDto {
  @ApiProperty({ description: 'UUIDv7 penempatan dari klien (idempoten)' }) @IsUUID('7') placementId!: string;
  @ApiProperty({ example: 'Masjid Al-Ikhlas' })
  @Transform(trim)
  @IsString()
  @Length(2, 150)
  declare placeName: string;
  @ApiProperty() @IsUUID() declare areaId: string;
  @ApiProperty() @IsLatitude() declare lat: number;
  @ApiProperty() @IsLongitude() declare lng: number;
  @ApiProperty({ type: [BoxPhotoInput], description: 'Wajib POSITION + STOREFRONT; maks. 5 (FR-BOX-009)' })
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => BoxPhotoInput)
  photos!: BoxPhotoInput[];
}

/** Pengambilan isi kotak saat ditarik; masuk ke perjalanan aktif penarik. */
export class WithdrawPickupDto extends OmitType(AddPickupDto, ['boxId'] as const) {}

export class WithdrawBoxDto {
  @ApiProperty({ description: 'Alasan kotak ditarik dari tempat' })
  @Transform(trim)
  @IsString()
  @Length(3, 500)
  reason!: string;
  @ApiPropertyOptional({
    type: WithdrawPickupDto,
    description: 'Wajib bila kotak belum diambil di perjalanan aktif ini; isinya ikut perjalanan',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => WithdrawPickupDto)
  pickup?: WithdrawPickupDto;
}

/** Pindah = tarik dari tempat lama + pasang di tempat baru dalam satu langkah. */
export class MoveBoxDto extends PlaceBoxDto {
  @ApiProperty({ description: 'Alasan kotak dipindah' })
  @Transform(trim)
  @IsString()
  @Length(3, 500)
  reason!: string;
  @ApiPropertyOptional({ type: WithdrawPickupDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => WithdrawPickupDto)
  pickup?: WithdrawPickupDto;
}

export class ChangeStatusDto {
  @ApiProperty({ enum: MANUAL_STATUSES, description: 'Hanya untuk kotak yang tidak terpasang' })
  @IsIn(MANUAL_STATUSES)
  status!: (typeof MANUAL_STATUSES)[number];
  @ApiProperty({ description: 'Wajib (FR-BOX-008)' })
  @Transform(trim)
  @IsString()
  @Length(3, 500)
  note!: string;
}

export class AddPhotoDto extends BoxPhotoInput {}

export class BoxQuery extends CursorQuery {
  @ApiPropertyOptional() @IsOptional() @IsUUID() areaId?: string;
  @ApiPropertyOptional({ enum: BOX_STATUSES }) @IsOptional() @IsIn(BOX_STATUSES) status?: BoxStatusValue;
  @ApiPropertyOptional({ description: 'Kotak dengan PIC ini' }) @IsOptional() @IsUUID() picUserId?: string;
  @ApiPropertyOptional({
    type: 'integer',
    description: 'Belum diambil lebih dari X hari (termasuk belum pernah)',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  notPickedDays?: number;
  @ApiPropertyOptional({ description: 'Cari kode, nama tempat, alamat, patokan' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}

export class MapQuery {
  @ApiPropertyOptional({ example: '116.7,-1.4,117.0,-1.1', description: 'minLng,minLat,maxLng,maxLat' })
  @IsOptional()
  @Matches(/^-?\d+(\.\d+)?(,-?\d+(\.\d+)?){3}$/, { message: 'bbox: minLng,minLat,maxLng,maxLat' })
  bbox?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() areaId?: string;
  @ApiPropertyOptional({ type: 'integer' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  notPickedDays?: number;
}

export class DuplicateQuery {
  @ApiProperty() @Type(() => Number) @IsLatitude() lat!: number;
  @ApiProperty() @Type(() => Number) @IsLongitude() lng!: number;
  @ApiPropertyOptional() @IsOptional() @IsUUID() excludeId?: string;
}

export class QrSheetDto {
  @ApiPropertyOptional({ type: [String], description: 'Kosong = pakai filter area' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  boxIds?: string[];
  @ApiPropertyOptional() @IsOptional() @IsUUID() areaId?: string;
}

// ---- Respons ----

export class BoxAreaDto {
  @ApiProperty() id!: string;
  @ApiProperty() code!: string;
  @ApiProperty() name!: string;
}

export class BoxPersonDto {
  @ApiProperty() id!: string;
  @ApiProperty() fullName!: string;
}

export class BoxPhotoDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: PHOTO_KINDS }) kind!: string;
  @ApiProperty() mediaId!: string;
  @ApiProperty() isActive!: boolean;
  @ApiProperty() createdAt!: Date;
}

export class BoxPlacementRefDto {
  @ApiProperty() id!: string;
  @ApiProperty() placedAt!: Date;
  @ApiProperty({ type: BoxPersonDto }) placedBy!: BoxPersonDto;
}

export class BoxDto {
  @ApiProperty() id!: string;
  @ApiProperty({ example: 'JA-BPP-0012' }) code!: string;
  @ApiProperty({ enum: BOX_STATUSES, description: 'ACTIVE = terpasang, STORED = di gudang' }) status!: string;
  @ApiPropertyOptional({ type: BoxPersonDto, nullable: true, description: 'PIC kotak' })
  pic!: BoxPersonDto | null;
  @ApiPropertyOptional({ enum: BOX_TYPES, nullable: true }) boxType!: string | null;
  @ApiPropertyOptional({ type: 'integer', nullable: true }) targetIntervalDays!: number | null;
  @ApiPropertyOptional({ type: String, nullable: true }) notes!: string | null;
  @ApiPropertyOptional({ type: BoxAreaDto, nullable: true, description: 'Area penempatan aktif / terakhir' })
  area!: BoxAreaDto | null;
  @ApiPropertyOptional({
    type: BoxPlacementRefDto,
    nullable: true,
    description: 'Penempatan aktif; null = di gudang',
  })
  placement!: BoxPlacementRefDto | null;
  @ApiPropertyOptional({ type: String, nullable: true }) placeName!: string | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) lat!: number | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) lng!: number | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) gpsAccuracyM!: number | null;
  @ApiPropertyOptional({ type: String, nullable: true }) address!: string | null;
  @ApiProperty({ enum: ['GOOGLE', 'MANUAL'] }) addressSource!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) googlePlaceId!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) village!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) district!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) city!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) landmark!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Kontak di tempat titipan' })
  contactName!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) contactPhone!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, example: '2026-12-01' }) installedAt!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) duplicateOverrideReason!: string | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) lastPickedAt!: Date | null;
  @ApiProperty({ type: BoxPersonDto }) createdBy!: BoxPersonDto;
  @ApiProperty({ type: [BoxPhotoDto], description: 'Foto aktif (penempatan aktif)' }) photos!: BoxPhotoDto[];
  @ApiPropertyOptional({ type: Date, nullable: true }) clientCreatedAt!: Date | null;
  @ApiProperty() createdAt!: Date;
  @ApiProperty() updatedAt!: Date;
}

/** Satu penempatan (aktif atau riwayat). */
export class BoxPlacementDto {
  @ApiProperty() id!: string;
  @ApiProperty({ type: BoxAreaDto }) area!: BoxAreaDto;
  @ApiProperty() placeName!: string;
  @ApiProperty() lat!: number;
  @ApiProperty() lng!: number;
  @ApiPropertyOptional({ type: String, nullable: true }) address!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) landmark!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) contactName!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) contactPhone!: string | null;
  @ApiProperty() placedAt!: Date;
  @ApiProperty({ type: BoxPersonDto }) placedBy!: BoxPersonDto;
  @ApiPropertyOptional({ type: Date, nullable: true }) removedAt!: Date | null;
  @ApiPropertyOptional({ type: BoxPersonDto, nullable: true }) removedBy!: BoxPersonDto | null;
  @ApiPropertyOptional({ type: String, nullable: true }) removedReason!: string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Perjalanan tempat isi kotak dicatat saat ditarik',
  })
  removedTripId!: string | null;
  @ApiProperty({ type: 'integer', description: 'Jumlah pengambilan selama penempatan ini' })
  pickupCount!: number;
  @ApiProperty({ type: [BoxPhotoDto] }) photos!: BoxPhotoDto[];
}

export class BoxPlacementListResponse {
  @ApiProperty({ type: [BoxPlacementDto] }) data!: BoxPlacementDto[];
}

export class BoxResponse {
  @ApiProperty({ type: BoxDto }) data!: BoxDto;
}

export class BoxPageResponse {
  @ApiProperty({ type: [BoxDto] }) data!: BoxDto[];
  @ApiPropertyOptional({ type: String, nullable: true }) nextCursor!: string | null;
}

export class MapBoxDto {
  @ApiProperty() id!: string;
  @ApiProperty() code!: string;
  @ApiProperty() placeName!: string;
  @ApiProperty() lat!: number;
  @ApiProperty() lng!: number;
  @ApiProperty({ enum: BOX_STATUSES }) status!: string;
  @ApiPropertyOptional({ type: Date, nullable: true }) lastPickedAt!: Date | null;
  @ApiPropertyOptional({
    type: 'integer',
    nullable: true,
    description: 'Target hari antar-pengambilan (F-MAP-02)',
  })
  targetIntervalDays!: number | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Media foto POSITION untuk thumbnail' })
  thumbMediaId!: string | null;
}

export class MapResponse {
  @ApiProperty({ type: [MapBoxDto] }) data!: MapBoxDto[];
  @ApiProperty({ description: 'true bila hasil dipotong (perbesar peta)' }) truncated!: boolean;
}

export class DuplicateDto {
  @ApiProperty() id!: string;
  @ApiProperty() code!: string;
  @ApiProperty() placeName!: string;
  @ApiProperty({ description: 'Jarak (meter)' }) distanceM!: number;
}

export class DuplicateResponse {
  @ApiProperty({ type: [DuplicateDto] }) data!: DuplicateDto[];
  @ApiProperty({ type: 'integer', description: 'Radius yang dipakai (meter)' }) radiusM!: number;
}

export class BoxHistoryDto {
  @ApiProperty() id!: string;
  @ApiProperty({
    enum: [
      'CREATED',
      'UPDATED',
      'LOCATION_CHANGED',
      'STATUS_CHANGED',
      'PHOTO_ADDED',
      'PHOTO_REPLACED',
      'VERIFIED',
      'PLACED',
      'REMOVED',
    ],
  })
  changeType!: string;
  @ApiPropertyOptional({ nullable: true }) before!: unknown;
  @ApiPropertyOptional({ nullable: true }) after!: unknown;
  @ApiPropertyOptional({ type: String, nullable: true }) note!: string | null;
  @ApiProperty({ type: BoxPersonDto }) actor!: BoxPersonDto;
  @ApiProperty() createdAt!: Date;
}

export class BoxHistoryResponse {
  @ApiProperty({ type: [BoxHistoryDto] }) data!: BoxHistoryDto[];
}

export class BoxStatsDto {
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer', description: 'Terpasang' }) active!: number;
  @ApiProperty({ type: 'integer', description: 'Di gudang' }) stored!: number;
  @ApiProperty({ type: 'integer', description: 'Didata hari ini (WIB)' }) addedToday!: number;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'integer' } }) byStatus!: Record<
    string,
    number
  >;
  @ApiProperty({ type: [Object], description: '[{ areaId, code, name, count }]' })
  byArea!: { areaId: string; code: string; name: string; count: number }[];
}

export class BoxStatsResponse {
  @ApiProperty({ type: BoxStatsDto }) data!: BoxStatsDto;
}
