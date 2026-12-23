import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';

export const MEDIA_PURPOSES = [
  'BOX',
  'PICKUP',
  'CASH_BEFORE',
  'CASH_AFTER',
  'COUNTING',
  'HANDOVER_GIVE',
  'HANDOVER_RECEIVE',
  'CASH_TRANSFER',
  'BANK_SLIP',
  'BANK_MUTATION',
] as const;
export const MEDIA_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;

export class UploadUrlDto {
  @ApiProperty({ description: 'UUIDv7 dibuat klien (offline)' })
  @IsUUID('7')
  id!: string;

  @ApiProperty({ enum: MEDIA_PURPOSES })
  @IsIn(MEDIA_PURPOSES)
  purpose!: (typeof MEDIA_PURPOSES)[number];

  @ApiProperty({ enum: MEDIA_MIMES })
  @IsIn(MEDIA_MIMES)
  mime!: (typeof MEDIA_MIMES)[number];

  @ApiProperty({ type: 'integer', maximum: MAX_MEDIA_BYTES })
  @IsInt()
  @Min(1)
  @Max(MAX_MEDIA_BYTES)
  sizeBytes!: number;

  @ApiProperty({ description: 'SHA-256 heksadesimal, dihitung di perangkat' })
  @Matches(/^[0-9a-f]{64}$/, { message: 'sha256 harus 64 karakter heksadesimal kecil' })
  sha256!: string;

  @ApiProperty({ enum: ['CAMERA', 'GALLERY'], description: 'BR-24: GALLERY hanya untuk BANK_MUTATION' })
  @IsIn(['CAMERA', 'GALLERY'])
  source!: 'CAMERA' | 'GALLERY';

  @ApiPropertyOptional() @IsOptional() @IsDateString() capturedAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsLatitude() lat?: number;
  @ApiPropertyOptional() @IsOptional() @IsLongitude() lng?: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) accuracyM?: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isMockLocation?: boolean;
}

export class UploadUrlResultDto {
  @ApiProperty() uploadUrl!: string;
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'Header wajib saat PUT',
  })
  headers!: Record<string, string>;
  @ApiProperty() expiresAt!: Date;
  @ApiProperty({
    enum: ['PENDING_UPLOAD', 'READY', 'FAILED'],
    description: 'READY: sudah pernah selesai, tidak perlu unggah lagi',
  })
  status!: 'PENDING_UPLOAD' | 'READY' | 'FAILED';
}

export class UploadUrlResponse {
  @ApiProperty({ type: UploadUrlResultDto }) data!: UploadUrlResultDto;
}

export class MediaDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: MEDIA_PURPOSES }) purpose!: string;
  @ApiProperty({ enum: ['PENDING_UPLOAD', 'READY', 'FAILED', 'DELETED'] }) status!: string;
  @ApiProperty() mime!: string;
  @ApiProperty({ type: 'integer' }) sizeBytes!: number;
  @ApiPropertyOptional({ type: Number, nullable: true }) width!: number | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) height!: number | null;
  @ApiProperty({ enum: ['CAMERA', 'GALLERY'] }) source!: string;
  @ApiPropertyOptional({ type: Date, nullable: true }) capturedAt!: Date | null;
  @ApiProperty({ description: 'BR-28: lokasi palsu terdeteksi di perangkat' }) isMockLocation!: boolean;
  @ApiProperty() hasThumbnail!: boolean;
}

export class MediaResponse {
  @ApiProperty({ type: MediaDto }) data!: MediaDto;
}

export class MediaUrlQuery {
  @ApiPropertyOptional({ enum: ['thumb', 'full'], default: 'full' })
  @IsOptional()
  @IsIn(['thumb', 'full'])
  variant?: 'thumb' | 'full';
}

export class MediaUrlDto {
  @ApiProperty() url!: string;
  @ApiProperty() expiresAt!: Date;
}

export class MediaUrlResponse {
  @ApiProperty({ type: MediaUrlDto }) data!: MediaUrlDto;
}
