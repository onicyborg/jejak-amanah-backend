import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID, Length, Matches, MaxLength } from 'class-validator';
import { CursorQuery } from '../../../common/pagination/pagination';

const ROLES = ['SUPER_ADMIN', 'FIELD_TEAM', 'TREASURER'] as const;
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreateUserDto {
  @ApiProperty({ example: 'Ahmad Fauzi' })
  @Transform(trim)
  @IsString()
  @Length(2, 120)
  fullName!: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'Fauzi' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(50)
  nickname?: string | null;

  @ApiProperty({ example: '081234567890', description: 'Disimpan dalam format E.164 (+62…)' })
  @IsString()
  @Length(8, 20)
  phone!: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'fauzi' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() || null : value))
  @Matches(/^[a-z0-9._]{3,50}$/, {
    message: 'Username 3–50 karakter: huruf kecil, angka, titik, garis bawah',
  })
  username?: string | null;

  @ApiProperty({ enum: ROLES })
  @IsIn(ROLES)
  role!: (typeof ROLES)[number];

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsUUID()
  defaultAreaId?: string | null;
}

export class UpdateUserDto {
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(2, 120) fullName?: string;
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(50)
  nickname?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(8, 20) phone?: string;
  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() || null : value))
  @Matches(/^[a-z0-9._]{3,50}$/, {
    message: 'Username 3–50 karakter: huruf kecil, angka, titik, garis bawah',
  })
  username?: string | null;
  @ApiPropertyOptional({ enum: ROLES }) @IsOptional() @IsIn(ROLES) role?: (typeof ROLES)[number];
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsUUID() defaultAreaId?:
    string | null;
}

export class UserQuery extends CursorQuery {
  @ApiPropertyOptional({ enum: ROLES }) @IsOptional() @IsIn(ROLES) role?: (typeof ROLES)[number];
  @ApiPropertyOptional({ enum: ['ACTIVE', 'INACTIVE'] }) @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?:
    'ACTIVE' | 'INACTIVE';
  @ApiPropertyOptional({ description: 'Cari nama, nomor HP, atau username' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  q?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() areaId?: string;
}

export class UserAreaDto {
  @ApiProperty() id!: string;
  @ApiProperty() code!: string;
  @ApiProperty() name!: string;
}

export class UserDto {
  @ApiProperty() id!: string;
  @ApiProperty() fullName!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) nickname!: string | null;
  @ApiProperty() phone!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) username!: string | null;
  @ApiProperty({ enum: ROLES }) role!: (typeof ROLES)[number];
  @ApiProperty({ enum: ['ACTIVE', 'INACTIVE'] }) status!: 'ACTIVE' | 'INACTIVE';
  @ApiPropertyOptional({ type: UserAreaDto, nullable: true }) defaultArea!: UserAreaDto | null;
  @ApiProperty() mustChangePassword!: boolean;
  @ApiProperty() totpEnabled!: boolean;
  @ApiPropertyOptional({ type: Date, nullable: true }) lastLoginAt!: Date | null;
  @ApiProperty() createdAt!: Date;
}

export class UserResponse {
  @ApiProperty({ type: UserDto }) data!: UserDto;
}

export class UserPageResponse {
  @ApiProperty({ type: [UserDto] }) data!: UserDto[];
  @ApiPropertyOptional({ type: String, nullable: true }) nextCursor!: string | null;
}

export class UserWithPasswordDto {
  @ApiProperty({ type: UserDto }) user!: UserDto;
  @ApiProperty({
    description: 'Kata sandi sementara, ditampilkan sekali. User wajib menggantinya saat login.',
  })
  temporaryPassword!: string;
}

export class UserWithPasswordResponse {
  @ApiProperty({ type: UserWithPasswordDto }) data!: UserWithPasswordDto;
}

export class ReasonDto {
  @ApiProperty({ description: 'Alasan wajib (tercatat di audit)' })
  @Transform(trim)
  @IsString()
  @Length(3, 500)
  reason!: string;
}

export class UserDeviceDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ['ANDROID', 'WEB'] }) platform!: 'ANDROID' | 'WEB';
  @ApiPropertyOptional({ type: String, nullable: true }) model!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) appVersion!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, enum: ['FIELD_TEAM', 'TREASURER'] })
  activeMode!: 'FIELD_TEAM' | 'TREASURER' | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) lastSeenAt!: Date | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) revokedAt!: Date | null;
  @ApiProperty() createdAt!: Date;
}

export class DeviceListResponse {
  @ApiProperty({ type: [UserDeviceDto] }) data!: UserDeviceDto[];
}

export class PeopleQuery {
  @ApiPropertyOptional({
    enum: ['TRIP', 'HANDOVER'],
    description: 'TRIP: anggota/penyimpan kas (TL & SA). HANDOVER: penerima serah terima (TL, BND, SA).',
  })
  @IsOptional()
  @IsIn(['TRIP', 'HANDOVER'])
  purpose?: 'TRIP' | 'HANDOVER';
}

export class PersonDto {
  @ApiProperty() id!: string;
  @ApiProperty() fullName!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) nickname!: string | null;
  @ApiProperty({ enum: ROLES }) role!: (typeof ROLES)[number];
}

export class PersonListResponse {
  @ApiProperty({ type: [PersonDto] }) data!: PersonDto[];
}
