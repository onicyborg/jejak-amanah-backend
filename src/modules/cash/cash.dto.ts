import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsLatitude, IsLongitude, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { CursorQuery } from '../../common/pagination/pagination';
import { UserBriefDto } from '../teams/teams.module';
import { TripDto } from '../trips/trips.dto';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CashTransferDto {
  @ApiProperty() eventId!: string;
  @ApiProperty() cashCycleId!: string;
  @ApiProperty({ type: UserBriefDto }) fromUser!: UserBriefDto;
  @ApiProperty({ type: UserBriefDto }) toUser!: UserBriefDto;
  @ApiPropertyOptional({ type: String, nullable: true }) note!: string | null;
  @ApiProperty() requestedAt!: Date;
  @ApiProperty({ type: 'integer' }) tripCount!: number;
}

export class CashEventDto {
  @ApiProperty() id!: string;
  @ApiProperty({
    enum: ['OPENED', 'TRANSFER_REQUESTED', 'TRANSFERRED', 'TRANSFER_REJECTED', 'MERGED', 'COUNTED'],
  })
  event!: string;
  @ApiPropertyOptional({ type: UserBriefDto, nullable: true }) fromUser!: UserBriefDto | null;
  @ApiPropertyOptional({ type: UserBriefDto, nullable: true }) toUser!: UserBriefDto | null;
  @ApiPropertyOptional({ type: String, nullable: true }) photoMediaId!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) note!: string | null;
  @ApiProperty() createdAt!: Date;
}

export class CashCycleDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ['OPEN', 'COUNTED', 'MERGED'] }) status!: 'OPEN' | 'COUNTED' | 'MERGED';
  @ApiProperty({ type: UserBriefDto }) holder!: UserBriefDto;
  @ApiProperty() openedAt!: Date;
  @ApiPropertyOptional({ type: Date, nullable: true }) firstTripAt!: Date | null;
  @ApiPropertyOptional({
    type: 'integer',
    nullable: true,
    description: 'Hari sejak perjalanan pertama (FR-CASH-001)',
  })
  ageDays!: number | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) countedAt!: Date | null;
  @ApiPropertyOptional({ type: String, nullable: true }) batchId!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) batchCode!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) mergedIntoId!: string | null;
  @ApiProperty({ type: 'integer' }) tripCount!: number;
  @ApiProperty({ type: 'integer', description: 'Total kotak diambil di siklus ini' }) boxCount!: number;
}

export class CashCycleDetailDto extends CashCycleDto {
  @ApiProperty({ type: [TripDto] }) trips!: TripDto[];
  @ApiProperty({ type: [CashEventDto] }) events!: CashEventDto[];
  @ApiPropertyOptional({ type: CashTransferDto, nullable: true }) pendingTransfer!: CashTransferDto | null;
  @ApiProperty({
    type: 'integer',
    description: 'Perjalanan berjalan / menunggu konfirmasi yang akan masuk siklus ini (FR-CNT-001)',
  })
  activeTripCount!: number;
  @ApiProperty({ description: 'Siklus boleh dihitung sekarang (FR-CNT-001)' }) canCount!: boolean;
}

export class CashMeDto {
  @ApiPropertyOptional({ type: CashCycleDetailDto, nullable: true }) cycle!: CashCycleDetailDto | null;
  @ApiProperty({ type: [CashTransferDto], description: 'Pemindahan kas yang menunggu konfirmasi saya' })
  incomingTransfers!: CashTransferDto[];
}

export class CashMeResponse {
  @ApiProperty({ type: CashMeDto }) data!: CashMeDto;
}
export class CashCycleResponse {
  @ApiProperty({ type: CashCycleDetailDto }) data!: CashCycleDetailDto;
}
export class CashCyclePageResponse {
  @ApiProperty({ type: [CashCycleDto] }) data!: CashCycleDto[];
  @ApiPropertyOptional({ type: String, nullable: true }) nextCursor!: string | null;
}

export class GalleryItemDto {
  @ApiProperty() tripId!: string;
  @ApiProperty() tripCode!: string;
  @ApiProperty({ enum: ['BEFORE', 'AFTER'] }) kind!: 'BEFORE' | 'AFTER';
  @ApiPropertyOptional({ type: String, nullable: true, description: 'null bila foto sebelum dilewati' })
  mediaId!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, enum: ['CASH_EMPTY', 'MISSING'] })
  note!: 'CASH_EMPTY' | 'MISSING' | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) at!: Date | null;
}
export class GalleryResponse {
  @ApiProperty({ type: [GalleryItemDto] }) data!: GalleryItemDto[];
}

export class CashCycleQuery extends CursorQuery {
  @ApiPropertyOptional({ enum: ['OPEN', 'COUNTED', 'MERGED'] })
  @IsOptional()
  @IsIn(['OPEN', 'COUNTED', 'MERGED'])
  status?: 'OPEN' | 'COUNTED' | 'MERGED';
}

export class RequestTransferDto {
  @ApiProperty({ description: 'Penerima kas (tim lapangan / super admin aktif)' })
  @IsUUID()
  toUserId!: string;
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  note?: string | null;
}

export class RespondTransferDto {
  @ApiProperty({ enum: ['ACCEPT', 'REJECT'] }) @IsIn(['ACCEPT', 'REJECT']) decision!: 'ACCEPT' | 'REJECT';
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Wajib saat ACCEPT, purpose CASH_TRANSFER',
  })
  @IsOptional()
  @IsUUID()
  photoMediaId?: string | null;
  @ApiPropertyOptional({ type: 'number', format: 'double' }) @IsOptional() @IsLatitude() lat?: number;
  @ApiPropertyOptional({ type: 'number', format: 'double' }) @IsOptional() @IsLongitude() lng?: number;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Wajib saat REJECT' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  note?: string | null;
}
