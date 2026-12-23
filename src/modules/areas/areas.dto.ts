import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';

export class CreateAreaDto {
  @ApiProperty({
    example: 'BPP',
    description: '2–6 huruf, dipakai di kode kotak JA-{KODE}-{NNNN} (FR-MST-001)',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @Matches(/^[A-Z]{2,6}$/, { message: 'Kode area berisi 2–6 huruf' })
  code!: string;

  @ApiProperty({ example: 'Balikpapan Kota' })
  @IsString()
  @Length(2, 100)
  name!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string | null;
}

export class UpdateAreaDto extends PartialType(CreateAreaDto) {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class AreaQuery {
  @ApiPropertyOptional({ description: 'true: hanya area aktif' })
  @IsOptional()
  @Type(() => String)
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  activeOnly?: boolean;
}

export class AreaDto {
  @ApiProperty() id!: string;
  @ApiProperty() code!: string;
  @ApiProperty() name!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) description!: string | null;
  @ApiProperty() isActive!: boolean;
  @ApiProperty({
    type: 'integer',
    description: 'Jumlah kotak yang sudah memakai kode area ini; kode terkunci bila > 0',
  })
  boxSeq!: number;
  @ApiProperty() createdAt!: Date;
  @ApiProperty() updatedAt!: Date;
}

export class AreaResponse {
  @ApiProperty({ type: AreaDto }) data!: AreaDto;
}

export class AreaListResponse {
  @ApiProperty({ type: [AreaDto] }) data!: AreaDto[];
}
