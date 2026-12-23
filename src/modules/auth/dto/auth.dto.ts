import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { PERMISSIONS } from '../../../common/auth/permissions';

export class DeviceDto {
  @ApiProperty({ description: 'ID unik per instalasi aplikasi / browser', example: '0193f6e1-…' })
  @IsString()
  @Length(8, 100)
  deviceUid!: string;

  @ApiProperty({ enum: ['ANDROID', 'WEB'] })
  @IsIn(['ANDROID', 'WEB'])
  platform!: 'ANDROID' | 'WEB';

  @ApiPropertyOptional({ example: 'Redmi Note 13' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  model?: string;

  @ApiPropertyOptional({ example: '1.0.0' })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  appVersion?: string;
}

export class LoginDto {
  @ApiProperty({ description: 'Nomor HP atau username', example: '081234567890' })
  @IsString()
  @Length(3, 50)
  identifier!: string;

  @ApiProperty()
  @IsString()
  @Length(1, 128)
  password!: string;

  @ApiProperty({ type: DeviceDto })
  @ValidateNested()
  @Type(() => DeviceDto)
  device!: DeviceDto;
}

export class LoginTotpDto {
  @ApiProperty()
  @IsString()
  @Length(16, 64)
  challengeId!: string;

  @ApiProperty({ description: 'Kode 6 digit dari Google Authenticator, atau kode cadangan 8 karakter' })
  @IsString()
  @Length(6, 12)
  totpCode!: string;
}

export class RefreshDto {
  @ApiProperty()
  @IsString()
  @Length(20, 300)
  refreshToken!: string;
}

export class ChangePasswordDto {
  @ApiProperty()
  @IsString()
  @Length(1, 128)
  currentPassword!: string;

  @ApiProperty({ minLength: 8, description: 'Minimal 8 karakter (FR-AUTH-002)' })
  @IsString()
  @MinLength(8, { message: 'Kata sandi baru minimal 8 karakter' })
  @MaxLength(128)
  newPassword!: string;
}

export class TotpCodeDto {
  @ApiProperty({ example: '123456' })
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Kode keamanan berisi 6 angka' })
  totpCode!: string;
}

export class SetModeDto {
  @ApiProperty({ enum: ['FIELD_TEAM', 'TREASURER'] })
  @IsIn(['FIELD_TEAM', 'TREASURER'])
  mode!: 'FIELD_TEAM' | 'TREASURER';
}

export class SessionDto {
  @ApiProperty() accessToken!: string;
  @ApiProperty() refreshToken!: string;
  @ApiProperty({ type: 'integer', example: 900, description: 'Masa berlaku access token (detik)' })
  expiresIn!: number;
}

export class LoginResultDto {
  @ApiProperty({ description: 'true → kirim kode keamanan ke POST /auth/login/totp' }) totpRequired!: boolean;
  @ApiPropertyOptional({ type: String, nullable: true }) challengeId!: string | null;
  @ApiPropertyOptional({ type: SessionDto, nullable: true }) session!: SessionDto | null;
}

export class LoginResultResponse {
  @ApiProperty({ type: LoginResultDto }) data!: LoginResultDto;
}

export class SessionResponse {
  @ApiProperty({ type: SessionDto }) data!: SessionDto;
}

export class MeDto {
  @ApiProperty() id!: string;
  @ApiProperty() fullName!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) nickname!: string | null;
  @ApiProperty() phone!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) username!: string | null;
  @ApiProperty({ enum: ['SUPER_ADMIN', 'FIELD_TEAM', 'TREASURER'] }) role!:
    'SUPER_ADMIN' | 'FIELD_TEAM' | 'TREASURER';
  @ApiProperty({ enum: ['ANDROID', 'WEB'] }) platform!: 'ANDROID' | 'WEB';
  @ApiPropertyOptional({
    enum: ['FIELD_TEAM', 'TREASURER'],
    nullable: true,
    description: 'Mode peran SA di Android',
  })
  activeMode!: 'FIELD_TEAM' | 'TREASURER' | null;
  @ApiProperty() mustChangePassword!: boolean;
  @ApiProperty() totpEnabled!: boolean;
  @ApiProperty({ description: 'SA/BND di web wajib setup kode keamanan dulu' }) totpSetupRequired!: boolean;
  @ApiProperty({ description: 'SA di Android wajib memilih mode dulu (M26)' }) modeRequired!: boolean;
  @ApiProperty({ enum: PERMISSIONS, isArray: true }) permissions!: string[];
}

export class MeResponse {
  @ApiProperty({ type: MeDto }) data!: MeDto;
}

export class TotpSetupDto {
  @ApiProperty() otpauthUrl!: string;
  @ApiProperty({ description: 'Gambar QR (PNG base64) untuk dipindai Google Authenticator' })
  qrPngBase64!: string;
  @ApiProperty({ description: 'Kunci untuk diketik manual bila QR tidak bisa dipindai' }) secret!: string;
}

export class TotpSetupResponse {
  @ApiProperty({ type: TotpSetupDto }) data!: TotpSetupDto;
}

export class BackupCodesDto {
  @ApiProperty({ type: [String], description: 'Ditampilkan sekali saja (FR-AUTH-007)' })
  backupCodes!: string[];
}

export class BackupCodesResponse {
  @ApiProperty({ type: BackupCodesDto }) data!: BackupCodesDto;
}
