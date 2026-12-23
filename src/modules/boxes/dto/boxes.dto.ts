import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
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

export const BOX_STATUSES = ['ACTIVE', 'DAMAGED', 'LOST', 'WITHDRAWN', 'INACTIVE'] as const;
export const BOX_TYPES = ['SMALL', 'MEDIUM', 'LARGE', 'OTHER'] as const;
export const PHOTO_KINDS = ['POSITION', 'STOREFRONT', 'CLOSEUP', 'LANDMARK'] as const;
export type BoxStatusValue = (typeof BOX_STATUSES)[number];
export type PhotoKindValue = (typeof PHOTO_KINDS)[number];

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() || null : value);

export class BoxPhotoInput {
  @ApiProperty({ enum: PHOTO_KINDS }) @IsIn(PHOTO_KINDS) kind!: PhotoKindValue;
  @ApiProperty({ description: 'Media READY dengan purpose BOX' }) @IsUUID() mediaId!: string;
}

/** Field kotak yang bisa diisi saat tambah dan ubah (SRS §7 tabel boxes). */
export class BoxFieldsDto {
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
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  picName?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(20)
  picPhone?: string | null;
  @ApiPropertyOptional({ enum: BOX_TYPES, nullable: true })
  @IsOptional()
  @IsIn([...BOX_TYPES, null])
  boxType?: (typeof BOX_TYPES)[number] | null;
  @ApiPropertyOptional({ type: String, nullable: true, example: '2026-12-01' })
  @IsOptional()
  @IsDateString()
  installedAt?: string | null;
  @ApiPropertyOptional({ type: 'integer', nullable: true, description: 'Target frekuensi pengambilan (hari)' })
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
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Wajib bila ada kotak aktif lain dalam radius duplikat (BR-25)',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  duplicateOverrideReason?: string | null;
}

export class CreateBoxDto extends BoxFieldsDto {
  @ApiProperty({ description: 'UUIDv7 dibuat klien (offline, FR-BOX-002)' }) @IsUUID('7') id!: string;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Kode lama dari catatan kertas; kosong = otomatis JA-{AREA}-{NNNN}',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() || null : value))
  @Matches(/^[A-Z0-9][A-Z0-9-]{1,29}$/, { message: 'Kode kotak 2–30 karakter: huruf, angka, tanda minus' })
  code?: string | null;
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
  @ApiPropertyOptional({ description: 'Waktu dibuat di perangkat' })
  @IsOptional()
  @IsDateString()
  clientCreatedAt?: string;
}

export class UpdateBoxDto extends BoxFieldsDto {
  @ApiPropertyOptional({ description: 'Hanya SA; kode yang sudah tercetak di stiker sebaiknya tidak diubah' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @Matches(/^[A-Z0-9][A-Z0-9-]{1,29}$/, { message: 'Kode kotak 2–30 karakter: huruf, angka, tanda minus' })
  code?: string;
}

export class ChangeStatusDto {
  @ApiProperty({ enum: BOX_STATUSES }) @IsIn(BOX_STATUSES) status!: BoxStatusValue;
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
  @ApiPropertyOptional({ enum: ['DRAFT', 'VERIFIED'] })
  @IsOptional()
  @IsIn(['DRAFT', 'VERIFIED'])
  dataStatus?: 'DRAFT' | 'VERIFIED';
  @ApiPropertyOptional({ type: 'integer', description: 'Belum diambil lebih dari X hari (termasuk belum pernah)' })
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
  @ApiPropertyOptional({ enum: BOX_STATUSES }) @IsOptional() @IsIn(BOX_STATUSES) status?: BoxStatusValue;
  @ApiPropertyOptional({ type: 'integer' }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) notPickedDays?: number;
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

export class BoxDto {
  @ApiProperty() id!: string;
  @ApiProperty({ example: 'JA-BPP-0012' }) code!: string;
  @ApiProperty() placeName!: string;
  @ApiProperty({ type: BoxAreaDto }) area!: BoxAreaDto;
  @ApiProperty() lat!: number;
  @ApiProperty() lng!: number;
  @ApiPropertyOptional({ type: Number, nullable: true }) gpsAccuracyM!: number | null;
  @ApiPropertyOptional({ type: String, nullable: true }) address!: string | null;
  @ApiProperty({ enum: ['GOOGLE', 'MANUAL'] }) addressSource!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) googlePlaceId!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) village!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) district!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) city!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) landmark!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) picName!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) picPhone!: string | null;
  @ApiPropertyOptional({ enum: BOX_TYPES, nullable: true }) boxType!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, example: '2026-12-01' }) installedAt!: string | null;
  @ApiPropertyOptional({ type: 'integer', nullable: true }) targetIntervalDays!: number | null;
  @ApiProperty({ enum: BOX_STATUSES }) status!: string;
  @ApiProperty({ enum: ['DRAFT', 'VERIFIED'] }) dataStatus!: string;
  @ApiPropertyOptional({ type: BoxPersonDto, nullable: true }) verifiedBy!: BoxPersonDto | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) verifiedAt!: Date | null;
  @ApiPropertyOptional({ type: String, nullable: true }) duplicateOverrideReason!: string | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) lastPickedAt!: Date | null;
  @ApiPropertyOptional({ type: String, nullable: true }) notes!: string | null;
  @ApiProperty({ type: BoxPersonDto }) createdBy!: BoxPersonDto;
  @ApiProperty({ type: [BoxPhotoDto], description: 'Foto aktif' }) photos!: BoxPhotoDto[];
  @ApiPropertyOptional({ type: Date, nullable: true }) clientCreatedAt!: Date | null;
  @ApiProperty() createdAt!: Date;
  @ApiProperty() updatedAt!: Date;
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
  @ApiProperty({ enum: ['DRAFT', 'VERIFIED'] }) dataStatus!: string;
  @ApiPropertyOptional({ type: Date, nullable: true }) lastPickedAt!: Date | null;
  @ApiPropertyOptional({ type: 'integer', nullable: true, description: 'Target hari antar-pengambilan (F-MAP-02)' })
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
  @ApiProperty({ type: 'integer' }) active!: number;
  @ApiProperty({ type: 'integer' }) verified!: number;
  @ApiProperty({ type: 'integer' }) draft!: number;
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
