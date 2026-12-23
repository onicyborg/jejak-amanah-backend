import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
  Min,
} from 'class-validator';
import { CursorQuery } from '../../common/pagination/pagination';
import { UserBriefDto } from '../teams/teams.module';

export const TRIP_STATUSES = ['IN_PROGRESS', 'AWAITING_CONFIRM', 'IN_CASH', 'COUNTED', 'CANCELLED'] as const;
export type TripStatus = (typeof TRIP_STATUSES)[number];
export const PICKUP_CONDITIONS = ['NORMAL', 'EMPTY', 'DAMAGED', 'LOST', 'PLACE_CLOSED', 'RELOCATED'] as const;
export type PickupConditionValue = (typeof PICKUP_CONDITIONS)[number];

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Lokasi opsional yang dikirim bersama aksi lapangan. */
class LocationFields {
  @ApiPropertyOptional({ type: 'number', format: 'double' })
  @IsOptional()
  @IsLatitude()
  lat?: number;
  @ApiPropertyOptional({ type: 'number', format: 'double' })
  @IsOptional()
  @IsLongitude()
  lng?: number;
}

export class StartTripDto extends LocationFields {
  @ApiProperty({ description: 'UUIDv7 dari HP (perjalanan bisa dimulai tanpa sinyal)' })
  @IsUUID('7')
  id!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsUUID()
  teamId?: string | null;

  @ApiProperty({ type: [String], description: 'Anggota perjalanan; pencatat otomatis ikut (FR-TRIP-001)' })
  @IsArray()
  @ArrayMinSize(0)
  @ArrayMaxSize(20)
  @IsUUID('all', { each: true })
  memberIds!: string[];

  @ApiProperty({ description: 'Penyimpan kas (BR-04), default dari tim' })
  @IsUUID()
  cashKeeperId!: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Foto dana sebelum (BR-05), purpose CASH_BEFORE',
  })
  @IsOptional()
  @IsUUID()
  beforePhotoMediaId?: string | null;

  @ApiProperty({ description: 'Waktu mulai menurut HP (ISO 8601)' })
  @IsDateString()
  startedAt!: string;

  @ApiPropertyOptional({
    description: 'true bila dibuat tanpa sinyal: syarat foto sebelum ditandai, bukan ditolak (SRS §11.1)',
  })
  @IsOptional()
  @IsBoolean()
  createdOffline?: boolean;
}

export class AddPickupDto extends LocationFields {
  @ApiProperty({ description: 'UUIDv7 dari HP' }) @IsUUID('7') id!: string;
  @ApiProperty() @IsUUID() boxId!: string;
  @ApiProperty() @IsDateString() pickedAt!: string;
  @ApiPropertyOptional({ type: 'number', format: 'float' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  accuracyM?: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isMockLocation?: boolean;
  @ApiProperty({ enum: PICKUP_CONDITIONS }) @IsIn(PICKUP_CONDITIONS) condition!: PickupConditionValue;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Foto kotak, purpose PICKUP (F-TRP-07)' })
  @IsOptional()
  @IsUUID()
  photoMediaId?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  note?: string | null;
}

export class RemovePickupDto {
  @ApiProperty({ description: 'Alasan menghapus (FR-TRIP-007)' })
  @Transform(trim)
  @IsString()
  @Length(3, 300)
  reason!: string;
}

export class FinishTripDto extends LocationFields {
  @ApiProperty({ description: 'Foto dana sesudah (BR-06), purpose CASH_AFTER' })
  @IsUUID()
  afterPhotoMediaId!: string;
  @ApiProperty() @IsDateString() endedAt!: string;
}

export class CancelTripDto {
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  reason?: string | null;
}

export class ConfirmTripDto {
  @ApiProperty({ enum: ['CONFIRM', 'DISPUTE'] }) @IsIn(['CONFIRM', 'DISPUTE']) decision!:
    'CONFIRM' | 'DISPUTE';
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Wajib saat DISPUTE' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  note?: string | null;
}

export class TripQuery extends CursorQuery {
  @ApiPropertyOptional({ enum: TRIP_STATUSES }) @IsOptional() @IsIn(TRIP_STATUSES) status?: TripStatus;
  @ApiPropertyOptional({ description: 'Filter pemegang dana perjalanan' })
  @IsOptional()
  @IsUUID()
  holderId?: string;
  @ApiPropertyOptional({ description: 'Dari tanggal (ISO)' }) @IsOptional() @IsDateString() from?: string;
  @ApiPropertyOptional({ description: 'Sampai tanggal (ISO)' }) @IsOptional() @IsDateString() to?: string;
}

export class StartRequirementsQuery {
  @ApiProperty() @IsUUID() cashKeeperId!: string;
}

export class OpenCycleBriefDto {
  @ApiProperty() id!: string;
  @ApiProperty({ type: 'integer' }) inCashTrips!: number;
  @ApiPropertyOptional({ type: Date, nullable: true }) firstTripAt!: Date | null;
}

export class StartRequirementsDto {
  @ApiProperty({ description: 'BR-05: foto dana sebelum wajib' }) beforePhotoRequired!: boolean;
  @ApiPropertyOptional({ type: OpenCycleBriefDto, nullable: true }) openCycle!: OpenCycleBriefDto | null;
}

export class StartRequirementsResponse {
  @ApiProperty({ type: StartRequirementsDto }) data!: StartRequirementsDto;
}

export class TripMemberDto extends UserBriefDto {
  @ApiProperty({ enum: ['PENDING', 'CONFIRMED', 'DISPUTED', 'NO_RESPONSE'] }) confirmation!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) confirmationNote!: string | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) confirmedAt!: Date | null;
}

export class TripPickupDto {
  @ApiProperty() id!: string;
  @ApiProperty() boxId!: string;
  @ApiProperty() boxCode!: string;
  @ApiProperty() boxPlaceName!: string;
  @ApiProperty() pickedAt!: Date;
  @ApiPropertyOptional({ type: 'number', format: 'double', nullable: true }) lat!: number | null;
  @ApiPropertyOptional({ type: 'number', format: 'double', nullable: true }) lng!: number | null;
  @ApiPropertyOptional({ type: 'number', format: 'float', nullable: true }) accuracyM!: number | null;
  @ApiPropertyOptional({ type: 'number', format: 'float', nullable: true }) distanceM!: number | null;
  @ApiProperty() isDistanceFlagged!: boolean;
  @ApiProperty() isMockLocation!: boolean;
  @ApiProperty({ enum: PICKUP_CONDITIONS }) condition!: PickupConditionValue;
  @ApiPropertyOptional({ type: String, nullable: true }) photoMediaId!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) note!: string | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) deletedAt!: Date | null;
  @ApiPropertyOptional({ type: String, nullable: true }) deletedReason!: string | null;
}

export class TripTeamDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
}

export class TripDto {
  @ApiProperty() id!: string;
  @ApiProperty({ example: 'PJL-261224-01' }) code!: string;
  @ApiProperty({ enum: TRIP_STATUSES }) status!: TripStatus;
  @ApiPropertyOptional({ type: TripTeamDto, nullable: true }) team!: TripTeamDto | null;
  @ApiProperty({ type: UserBriefDto }) tripHolder!: UserBriefDto;
  @ApiProperty({ type: UserBriefDto }) cashKeeper!: UserBriefDto;
  @ApiPropertyOptional({ type: String, nullable: true }) cashCycleId!: string | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) cashKeeperConfirmedAt!: Date | null;
  @ApiProperty() startedAt!: Date;
  @ApiPropertyOptional({ type: 'number', format: 'double', nullable: true }) startLat!: number | null;
  @ApiPropertyOptional({ type: 'number', format: 'double', nullable: true }) startLng!: number | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) endedAt!: Date | null;
  @ApiPropertyOptional({ type: 'number', format: 'double', nullable: true }) endLat!: number | null;
  @ApiPropertyOptional({ type: 'number', format: 'double', nullable: true }) endLng!: number | null;
  @ApiPropertyOptional({ type: String, nullable: true }) beforePhotoMediaId!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, enum: ['CASH_EMPTY'] })
  beforePhotoSkippedReason!: 'CASH_EMPTY' | null;
  @ApiProperty() beforePhotoMissingFlag!: boolean;
  @ApiPropertyOptional({ type: String, nullable: true }) afterPhotoMediaId!: string | null;
  @ApiProperty({ type: 'integer' }) pickupCount!: number;
  @ApiPropertyOptional({ type: String, nullable: true }) cancelledReason!: string | null;
  @ApiProperty({ type: [TripMemberDto] }) members!: TripMemberDto[];
  @ApiProperty() updatedAt!: Date;
}

export class TripDetailDto extends TripDto {
  @ApiProperty({ type: [TripPickupDto] }) pickups!: TripPickupDto[];
}

export class TripResponse {
  @ApiProperty({ type: TripDetailDto }) data!: TripDetailDto;
}

export class ActiveTripResponse {
  @ApiPropertyOptional({ type: TripDetailDto, nullable: true }) data!: TripDetailDto | null;
}

export class TripPageResponse {
  @ApiProperty({ type: [TripDto] }) data!: TripDto[];
  @ApiPropertyOptional({ type: String, nullable: true }) nextCursor!: string | null;
}

export class PickupResponse {
  @ApiProperty({ type: TripPickupDto }) data!: TripPickupDto;
}
