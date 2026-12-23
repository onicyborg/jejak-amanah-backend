import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { CursorQuery } from '../../common/pagination/pagination';
import { UserBriefDto } from '../teams/teams.module';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export const HANDOVER_STATUSES = [
  'PENDING',
  'ACCEPTED',
  'ACCEPTED_WITH_DISCREPANCY',
  'REJECTED',
  'CANCELLED',
  'EXPIRED',
] as const;
export const HANDOVER_DECISIONS = ['ACCEPT', 'ACCEPT_WITH_DISCREPANCY', 'REJECT'] as const;

/** Lokasi saat aksi; bila kosong dipakai lokasi yang tertanam di fotonya. */
class HandoverLocation {
  @ApiPropertyOptional({ type: 'number', format: 'double' }) @IsOptional() @IsLatitude() lat?: number;
  @ApiPropertyOptional({ type: 'number', format: 'double' }) @IsOptional() @IsLongitude() lng?: number;
  @ApiPropertyOptional({ type: 'number', format: 'float' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  accuracyM?: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isMock?: boolean;
}

export class CreateHandoverDto extends HandoverLocation {
  @ApiProperty({ type: [String], description: 'Batch yang diserahkan (semua harus Anda pegang, BR-13)' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @IsUUID('all', { each: true })
  batchIds!: string[];

  @ApiProperty({ description: 'Penerima: TL/BND/SA aktif, bukan diri sendiri (BR-14)' })
  @IsUUID()
  receiverId!: string;
  @ApiProperty({ description: 'Foto penyerahan, purpose HANDOVER_GIVE' }) @IsUUID() photoMediaId!: string;
  @ApiProperty({ example: '123456' }) @IsString() @Length(6, 8) totpCode!: string;
}

export class ReceivedItemInput {
  @ApiProperty() @IsUUID() batchId!: string;
  @ApiProperty({ type: 'integer', format: 'int64', minimum: 0 }) @IsInt() @Min(0) receivedAmount!: number;
}

export class RespondHandoverDto extends HandoverLocation {
  @ApiProperty({ enum: HANDOVER_DECISIONS })
  @IsIn(HANDOVER_DECISIONS)
  decision!: (typeof HANDOVER_DECISIONS)[number];

  @ApiPropertyOptional({
    type: [ReceivedItemInput],
    description: 'Wajib untuk selisih: nominal diterima per batch (FR-HO-005)',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReceivedItemInput)
  items?: ReceivedItemInput[];

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Wajib untuk selisih dan tolak (BR-16/17)',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  reason?: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Foto penerimaan, wajib untuk terima (HANDOVER_RECEIVE)',
  })
  @IsOptional()
  @IsUUID()
  photoMediaId?: string | null;

  @ApiProperty({ example: '123456' }) @IsString() @Length(6, 8) totpCode!: string;
}

export class CancelHandoverDto {
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  reason?: string | null;
}

export class HandoverQuery extends CursorQuery {
  @ApiPropertyOptional({ enum: HANDOVER_STATUSES })
  @IsOptional()
  @IsIn(HANDOVER_STATUSES)
  status?: (typeof HANDOVER_STATUSES)[number];
  @ApiPropertyOptional({ description: 'Hanya serah terima dengan selisih' })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  discrepancy?: boolean;
}

export class HandoverItemDto {
  @ApiProperty() batchId!: string;
  @ApiProperty() batchCode!: string;
  @ApiProperty({ type: 'integer', format: 'int64' }) amountGiven!: number;
  @ApiPropertyOptional({ type: 'integer', format: 'int64', nullable: true }) amountReceived!: number | null;
}

export class HandoverDto {
  @ApiProperty() id!: string;
  @ApiProperty() code!: string;
  @ApiProperty({ enum: HANDOVER_STATUSES }) status!: (typeof HANDOVER_STATUSES)[number];
  @ApiProperty({ type: UserBriefDto }) giver!: UserBriefDto;
  @ApiProperty({ type: UserBriefDto }) receiver!: UserBriefDto;
  @ApiProperty({ type: 'integer', format: 'int64' }) totalAmount!: number;
  @ApiPropertyOptional({ type: 'integer', format: 'int64', nullable: true }) receivedTotalAmount!:
    number | null;
  @ApiProperty() givePhotoMediaId!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) receivePhotoMediaId!: string | null;
  @ApiProperty() givenAt!: Date;
  @ApiPropertyOptional({ type: Date, nullable: true }) respondedAt!: Date | null;
  @ApiProperty() expiresAt!: Date;
  @ApiPropertyOptional({ type: 'number', format: 'float', nullable: true }) distanceM!: number | null;
  @ApiProperty() isDistanceFlagged!: boolean;
  @ApiProperty() giveIsMock!: boolean;
  @ApiPropertyOptional({ type: Boolean, nullable: true }) receiveIsMock!: boolean | null;
  @ApiPropertyOptional({ type: String, nullable: true }) reason!: string | null;
  @ApiProperty({
    enum: ['NONE', 'GENERATING', 'READY'],
    description: 'Tanda terima PDF (hanya untuk yang diterima)',
  })
  receiptStatus!: 'NONE' | 'GENERATING' | 'READY';
  @ApiPropertyOptional({ type: String, nullable: true }) receiptSha256!: string | null;
  @ApiProperty({ type: [HandoverItemDto] }) items!: HandoverItemDto[];
}

export class HandoverResponse {
  @ApiProperty({ type: HandoverDto }) data!: HandoverDto;
}
export class HandoverListResponse {
  @ApiProperty({ type: [HandoverDto] }) data!: HandoverDto[];
}
export class HandoverPageResponse {
  @ApiProperty({ type: [HandoverDto] }) data!: HandoverDto[];
  @ApiPropertyOptional({ type: String, nullable: true }) nextCursor!: string | null;
}

export class ReceiptUrlDto {
  @ApiProperty() url!: string;
  @ApiProperty() expiresAt!: Date;
  @ApiProperty() sha256!: string;
}
export class ReceiptUrlResponse {
  @ApiProperty({ type: ReceiptUrlDto }) data!: ReceiptUrlDto;
}

/** Halaman publik /v/{id} (FR-HO-011): hanya kode, waktu, nominal, nama panggilan. */
export class PublicReceiptDto {
  @ApiProperty() code!: string;
  @ApiProperty({ enum: HANDOVER_STATUSES }) status!: string;
  @ApiProperty() givenAt!: Date;
  @ApiPropertyOptional({ type: Date, nullable: true }) respondedAt!: Date | null;
  @ApiProperty({ type: 'integer', format: 'int64' }) totalAmount!: number;
  @ApiPropertyOptional({ type: 'integer', format: 'int64', nullable: true }) receivedTotalAmount!:
    number | null;
  @ApiProperty() giverName!: string;
  @ApiProperty() receiverName!: string;
  @ApiProperty({ type: 'integer' }) batchCount!: number;
  @ApiPropertyOptional({ type: String, nullable: true }) receiptSha256!: string | null;
}
export class PublicReceiptResponse {
  @ApiProperty({ type: PublicReceiptDto }) data!: PublicReceiptDto;
}
