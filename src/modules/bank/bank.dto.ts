import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { IsRupiah } from '../../common/money/rupiah';
import { CursorQuery } from '../../common/pagination/pagination';
import { UserBriefDto } from '../teams/teams.module';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

// ---- Rekening tujuan (F-BNK-01, W15) ------------------------------------------------------

export class CreateBankAccountDto {
  @ApiProperty({ example: 'BSI' })
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(50)
  bankName!: string;
  @ApiProperty({ example: '7123456789' })
  @Transform(trim)
  @Matches(/^[0-9 .-]{5,30}$/, { message: 'Nomor rekening hanya angka' })
  accountNumber!: string;
  @ApiProperty() @Transform(trim) @IsString() @MinLength(3) @MaxLength(120) accountHolder!: string;
}

export class UpdateBankAccountDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(50)
  bankName?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @Matches(/^[0-9 .-]{5,30}$/, { message: 'Nomor rekening hanya angka' })
  accountNumber?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(120)
  accountHolder?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
}

export class BankAccountDto {
  @ApiProperty() id!: string;
  @ApiProperty() bankName!: string;
  @ApiProperty() accountNumber!: string;
  @ApiProperty() accountHolder!: string;
  @ApiProperty() isActive!: boolean;
}
export class BankAccountResponse {
  @ApiProperty({ type: BankAccountDto }) data!: BankAccountDto;
}
export class BankAccountListResponse {
  @ApiProperty({ type: [BankAccountDto] }) data!: BankAccountDto[];
}

// ---- Setoran bank (F-BNK-02..06, W10/W11/M22) --------------------------------------------

export const DEPOSIT_STATUSES = ['PENDING_VERIFICATION', 'VERIFIED', 'NEEDS_REVISION'] as const;

export class CreateBankDepositDto {
  @ApiProperty({ type: [String], description: 'Setoran (batch) yang Anda pegang (BR-18)' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  batchIds!: string[];

  @ApiProperty() @IsUUID() bankAccountId!: string;

  @ApiProperty({ example: '2026-12-23', description: 'Tanggal setor (WIB)' })
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  depositedAt!: string;

  @ApiProperty({ type: 'integer', format: 'int64', example: 4250000 }) @IsRupiah() amount!: number;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Wajib bila nominal ≠ total setoran (BR-20)',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  differenceReason?: string | null;

  @ApiProperty({ description: 'Foto bukti setor dari kamera, purpose BANK_SLIP (BR-19)' })
  @IsUUID()
  slipMediaId!: string;
  @ApiProperty({ description: 'Screenshot mutasi, purpose BANK_MUTATION, boleh dari galeri (BR-19)' })
  @IsUUID()
  mutationMediaId!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  note?: string | null;

  @ApiProperty({ example: '123456' }) @IsString() @Length(6, 8) totpCode!: string;
}

export class VerifyBankDepositDto {
  @ApiProperty({ enum: ['VERIFY', 'REVISE'] }) @IsIn(['VERIFY', 'REVISE']) decision!: 'VERIFY' | 'REVISE';
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Wajib untuk REVISE' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  reason?: string | null;
  @ApiProperty({ example: '123456' }) @IsString() @Length(6, 8) totpCode!: string;
}

export class BankDepositQuery extends CursorQuery {
  @ApiPropertyOptional({ enum: DEPOSIT_STATUSES })
  @IsOptional()
  @IsIn(DEPOSIT_STATUSES)
  status?: (typeof DEPOSIT_STATUSES)[number];
}

export class BankDepositItemDto {
  @ApiProperty() batchId!: string;
  @ApiProperty() batchCode!: string;
  @ApiProperty({ type: 'integer', format: 'int64' }) amount!: number;
}

export class BankDepositDto {
  @ApiProperty() id!: string;
  @ApiProperty() code!: string;
  @ApiProperty({ enum: DEPOSIT_STATUSES }) status!: (typeof DEPOSIT_STATUSES)[number];
  @ApiProperty({ type: BankAccountDto }) bankAccount!: BankAccountDto;
  @ApiProperty({ type: UserBriefDto }) createdBy!: UserBriefDto;
  @ApiProperty({ example: '2026-12-23' }) depositedAt!: string;
  @ApiProperty({ type: 'integer', format: 'int64' }) amount!: number;
  @ApiProperty({ type: 'integer', format: 'int64' }) batchesTotal!: number;
  @ApiPropertyOptional({ type: String, nullable: true }) differenceReason!: string | null;
  @ApiProperty() slipMediaId!: string;
  @ApiProperty() mutationMediaId!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) note!: string | null;
  @ApiPropertyOptional({ type: UserBriefDto, nullable: true }) verifiedBy!: UserBriefDto | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) verifiedAt!: Date | null;
  @ApiPropertyOptional({ type: String, nullable: true }) revisionReason!: string | null;
  @ApiProperty() createdAt!: Date;
  @ApiProperty({ type: [BankDepositItemDto] }) items!: BankDepositItemDto[];
}
export class BankDepositResponse {
  @ApiProperty({ type: BankDepositDto }) data!: BankDepositDto;
}
export class BankDepositPageResponse {
  @ApiProperty({ type: [BankDepositDto] }) data!: BankDepositDto[];
  @ApiPropertyOptional({ type: String, nullable: true }) nextCursor!: string | null;
}
