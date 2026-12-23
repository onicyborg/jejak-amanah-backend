import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsObject, IsOptional, IsString, IsUUID, Length, MaxLength } from 'class-validator';
import { CursorQuery } from '../../common/pagination/pagination';
import { IsRupiah } from '../../common/money/rupiah';
import { UserBriefDto } from '../teams/teams.module';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Pecahan uang kertas yang dikenali; `coins` berisi total rupiah uang logam. */
export const NOTE_DENOMINATIONS = ['100000', '50000', '20000', '10000', '5000', '2000', '1000'] as const;

export class CreateCountingDto {
  @ApiProperty() @IsUUID() cashCycleId!: string;

  @ApiProperty({
    type: 'integer',
    format: 'int64',
    example: 4250000,
    description: 'Nominal bersih rupiah (BR-10)',
  })
  @IsRupiah()
  countedAmount!: number;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'integer', format: 'int64' },
    nullable: true,
    example: { '100000': 30, '50000': 20, coins: 12500 },
    description: 'Jumlah lembar per pecahan + total uang logam (FR-CNT-002/003)',
  })
  @IsOptional()
  @IsObject()
  denominations?: Record<string, number> | null;

  @ApiProperty({ description: 'Foto uang hasil hitung, purpose COUNTING' }) @IsUUID() photoMediaId!: string;

  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsUUID() witnessId?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  note?: string | null;

  @ApiProperty({ description: 'Kode keamanan 6 digit atau kode cadangan (BR-11)' })
  @IsString()
  @Length(6, 9)
  totpCode!: string;
}

export class WitnessConfirmDto {
  @ApiProperty() @IsString() @Length(6, 9) totpCode!: string;
}

export class BatchQuery extends CursorQuery {
  @ApiPropertyOptional({ enum: ['HELD', 'IN_HANDOVER', 'DEPOSITED', 'VERIFIED'] })
  @IsOptional()
  @IsIn(['HELD', 'IN_HANDOVER', 'DEPOSITED', 'VERIFIED'])
  status?: 'HELD' | 'IN_HANDOVER' | 'DEPOSITED' | 'VERIFIED';
  @ApiPropertyOptional() @IsOptional() @IsUUID() holderId?: string;
}

export class BatchDto {
  @ApiProperty() id!: string;
  @ApiProperty({ example: 'STR-2612-0001' }) code!: string;
  @ApiProperty({ enum: ['HELD', 'IN_HANDOVER', 'DEPOSITED', 'VERIFIED'] }) status!: string;
  @ApiProperty({ type: 'integer', format: 'int64' }) countedAmount!: number;
  @ApiProperty({ type: 'integer', format: 'int64' }) currentAmount!: number;
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'integer', format: 'int64' },
    nullable: true,
  })
  denominations!: Record<string, number> | null;
  @ApiProperty({ type: 'integer' }) boxCount!: number;
  @ApiPropertyOptional({ type: 'integer', format: 'int64', nullable: true }) avgPerBox!: number | null;
  @ApiProperty() countingPhotoMediaId!: string;
  @ApiProperty({ type: UserBriefDto }) countedBy!: UserBriefDto;
  @ApiPropertyOptional({ type: UserBriefDto, nullable: true }) witness!: UserBriefDto | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) witnessVerifiedAt!: Date | null;
  @ApiProperty() countedAt!: Date;
  @ApiProperty({ type: UserBriefDto }) holder!: UserBriefDto;
  @ApiProperty() holderSince!: Date;
  @ApiProperty() hasDiscrepancy!: boolean;
  @ApiPropertyOptional({ type: String, nullable: true }) note!: string | null;
  @ApiProperty() cashCycleId!: string;
  @ApiProperty({ type: 'integer' }) tripCount!: number;
}

export class BatchTripDto {
  @ApiProperty() id!: string;
  @ApiProperty() code!: string;
  @ApiProperty() startedAt!: Date;
  @ApiPropertyOptional({ type: Date, nullable: true }) endedAt!: Date | null;
  @ApiProperty({ type: 'integer' }) pickupCount!: number;
  @ApiProperty({ type: UserBriefDto }) tripHolder!: UserBriefDto;
  @ApiPropertyOptional({ type: String, nullable: true }) beforePhotoMediaId!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) afterPhotoMediaId!: string | null;
}

export class BatchEventDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ['CREATED', 'HANDOVER_ACCEPTED', 'BANK_DEPOSITED', 'BANK_VERIFIED', 'BANK_REVISION'] })
  event!: string;
  @ApiPropertyOptional({ type: UserBriefDto, nullable: true }) fromUser!: UserBriefDto | null;
  @ApiPropertyOptional({ type: UserBriefDto, nullable: true }) toUser!: UserBriefDto | null;
  @ApiPropertyOptional({ type: 'integer', format: 'int64', nullable: true }) amountBefore!: number | null;
  @ApiPropertyOptional({ type: 'integer', format: 'int64', nullable: true }) amountAfter!: number | null;
  @ApiPropertyOptional({ type: String, nullable: true }) handoverId!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) bankDepositId!: string | null;
  @ApiProperty() createdAt!: Date;
}

/** Serah terima yang pernah memuat batch ini, apa pun hasilnya (FR-DSB-003). */
export class BatchHandoverDto {
  @ApiProperty() id!: string;
  @ApiProperty() code!: string;
  @ApiProperty({
    enum: ['PENDING', 'ACCEPTED', 'ACCEPTED_WITH_DISCREPANCY', 'REJECTED', 'CANCELLED', 'EXPIRED'],
  })
  status!: string;
  @ApiProperty({ type: UserBriefDto }) giver!: UserBriefDto;
  @ApiProperty({ type: UserBriefDto }) receiver!: UserBriefDto;
  @ApiProperty({ type: 'integer', format: 'int64' }) amountGiven!: number;
  @ApiPropertyOptional({ type: 'integer', format: 'int64', nullable: true }) amountReceived!: number | null;
  @ApiProperty() givenAt!: Date;
  @ApiPropertyOptional({ type: Date, nullable: true }) respondedAt!: Date | null;
  @ApiPropertyOptional({ type: String, nullable: true }) reason!: string | null;
  @ApiProperty() isDistanceFlagged!: boolean;
}

export class BatchDepositDto {
  @ApiProperty() id!: string;
  @ApiProperty() code!: string;
  @ApiProperty({ enum: ['PENDING_VERIFICATION', 'VERIFIED', 'NEEDS_REVISION'] }) status!: string;
  @ApiProperty() bankName!: string;
  @ApiProperty({ type: 'integer', format: 'int64' }) amount!: number;
  @ApiProperty({ example: '2026-12-23' }) depositedAt!: string;
  @ApiProperty() createdAt!: Date;
  @ApiProperty({ type: UserBriefDto }) createdBy!: UserBriefDto;
  @ApiPropertyOptional({ type: UserBriefDto, nullable: true }) verifiedBy!: UserBriefDto | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) verifiedAt!: Date | null;
  @ApiPropertyOptional({ type: String, nullable: true }) revisionReason!: string | null;
}

export class BatchDetailDto extends BatchDto {
  @ApiProperty({ type: [BatchTripDto] }) trips!: BatchTripDto[];
  @ApiProperty({ type: [BatchEventDto] }) events!: BatchEventDto[];
  @ApiProperty({ type: [BatchHandoverDto] }) handovers!: BatchHandoverDto[];
  @ApiProperty({ type: [BatchDepositDto] }) deposits!: BatchDepositDto[];
}

export class BatchResponse {
  @ApiProperty({ type: BatchDetailDto }) data!: BatchDetailDto;
}
export class BatchListResponse {
  @ApiProperty({ type: [BatchDto] }) data!: BatchDto[];
}
export class BatchPageResponse {
  @ApiProperty({ type: [BatchDto] }) data!: BatchDto[];
  @ApiPropertyOptional({ type: String, nullable: true }) nextCursor!: string | null;
}

export class CountingResultDto {
  @ApiProperty({ description: 'Id penghitungan = id batch yang terbentuk' }) id!: string;
  @ApiProperty({ enum: ['AWAITING_WITNESS', 'DONE', 'EXPIRED'] }) status!:
    'AWAITING_WITNESS' | 'DONE' | 'EXPIRED';
  @ApiPropertyOptional({ type: Date, nullable: true, description: 'Batas konfirmasi saksi (30 menit)' })
  witnessDeadline!: Date | null;
  @ApiPropertyOptional({ type: UserBriefDto, nullable: true }) witness!: UserBriefDto | null;
  @ApiPropertyOptional({ type: 'integer', format: 'int64', nullable: true }) countedAmount!: number | null;
  @ApiPropertyOptional({ type: BatchDetailDto, nullable: true }) batch!: BatchDetailDto | null;
}

export class CountingResultResponse {
  @ApiProperty({ type: CountingResultDto }) data!: CountingResultDto;
}
