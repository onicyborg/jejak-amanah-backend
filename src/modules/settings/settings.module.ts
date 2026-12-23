import { Body, Controller, Get, Injectable, Module, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { IsObject } from 'class-validator';
import { CurrentActor, Platforms, Roles } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { PrismaService } from '../../common/prisma/prisma.service';
import { type SettingKey, SettingsService } from '../../common/settings/settings.service';
import type { Prisma } from '../../generated/prisma/client';

const int = (min: number, max: number) => (v: unknown) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const bool = (v: unknown) => typeof v === 'boolean';
const version = (v: unknown) => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v);

/** Aturan nilai per kunci (SRS §14). Kunci di luar daftar ini ditolak. */
const RULES: Record<SettingKey, { valid: (v: unknown) => boolean; hint: string }> = {
  duplicate_radius_m: { valid: int(5, 500), hint: 'angka 5–500 (meter)' },
  pickup_radius_m: { valid: int(10, 1000), hint: 'angka 10–1000 (meter)' },
  handover_radius_m: { valid: int(10, 1000), hint: 'angka 10–1000 (meter)' },
  handover_expiry_minutes: { valid: int(5, 1440), hint: 'angka 5–1440 (menit)' },
  trip_member_confirmation_enabled: { valid: bool, hint: 'ya/tidak' },
  trip_confirmation_timeout_hours: { valid: int(1, 168), hint: 'angka 1–168 (jam)' },
  pickup_photo_required: { valid: bool, hint: 'ya/tidak' },
  counting_witness_required: { valid: bool, hint: 'ya/tidak' },
  alert_cash_uncounted_days: { valid: int(1, 60), hint: 'angka 1–60 (hari)' },
  alert_batch_field_days: { valid: int(1, 60), hint: 'angka 1–60 (hari)' },
  alert_treasurer_undeposited_days: { valid: int(1, 60), hint: 'angka 1–60 (hari)' },
  alert_avg_per_box_drop_pct: { valid: int(1, 100), hint: 'angka 1–100 (persen)' },
  geocoding_daily_cap: { valid: int(0, 100_000), hint: 'angka 0–100000' },
  min_app_version: { valid: version, hint: 'format versi, mis. 1.0.0' },
  latest_app_version: { valid: version, hint: 'format versi, mis. 1.0.0' },
  app_download_url: {
    valid: (v) => v === null || (typeof v === 'string' && /^https?:\/\/\S+$/.test(v)),
    hint: 'tautan http(s) atau kosong',
  },
};

export class SettingDto {
  @ApiProperty() key!: string;
  @ApiProperty({ description: 'Angka, ya/tidak, teks, atau null sesuai kunci' }) value!: unknown;
  @ApiProperty() updatedAt!: Date;
}

export class SettingListResponse {
  @ApiProperty({ type: [SettingDto] }) data!: SettingDto[];
}

export class UpdateSettingsDto {
  @ApiProperty({ example: { duplicate_radius_m: 25 }, description: 'Hanya kunci yang diubah' })
  @IsObject()
  values!: Record<string, unknown>;
}

@Injectable()
export class SettingsAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  async list() {
    const rows = await this.prisma.setting.findMany({ orderBy: { key: 'asc' } });
    return rows.map((r) => ({ key: r.key, value: r.value, updatedAt: r.updatedAt }));
  }

  async update(actor: Actor, values: Record<string, unknown>) {
    const fields: string[] = [];
    for (const [key, value] of Object.entries(values)) {
      const rule = RULES[key as SettingKey];
      if (!rule) fields.push(`${key}: pengaturan tidak dikenal`);
      else if (!rule.valid(value)) fields.push(`${key}: isi dengan ${rule.hint}`);
    }
    if (fields.length || !Object.keys(values).length) throw new AppError('VALIDATION_ERROR', { fields });

    await this.prisma.$transaction(async (tx) => {
      const before = await tx.setting.findMany({ where: { key: { in: Object.keys(values) } } });
      for (const [key, value] of Object.entries(values)) {
        const json = value as Prisma.InputJsonValue;
        await tx.setting.upsert({
          where: { key },
          create: { key, value: json, updatedBy: actor.userId },
          update: { value: json, updatedBy: actor.userId },
        });
      }
      await this.audit.log(
        actor,
        {
          action: 'SETTINGS_UPDATED',
          entityType: 'setting',
          before: Object.fromEntries(before.map((r) => [r.key, r.value])) as Prisma.InputJsonValue,
          after: values as Prisma.InputJsonValue,
        },
        tx,
      );
    });
    this.settings.invalidate();
    return this.list();
  }
}

/** Pengaturan sistem: khusus SA di web (W16). */
@ApiTags('settings')
@ApiBearerAuth()
@Roles('SUPER_ADMIN')
@Platforms('WEB')
@Controller('settings')
export class SettingsController {
  constructor(private readonly svc: SettingsAdminService) {}

  @Get()
  @ApiOperation({ operationId: 'settings_list', summary: 'Semua pengaturan' })
  @ApiOkResponse({ type: SettingListResponse })
  async list(): Promise<SettingListResponse> {
    return { data: await this.svc.list() };
  }

  @Put()
  @ApiOperation({ operationId: 'settings_update', summary: 'Ubah sebagian pengaturan' })
  @ApiOkResponse({ type: SettingListResponse })
  async update(@CurrentActor() actor: Actor, @Body() dto: UpdateSettingsDto): Promise<SettingListResponse> {
    return { data: await this.svc.update(actor, dto.values) };
  }
}

@Module({ controllers: [SettingsController], providers: [SettingsAdminService] })
export class SettingsApiModule {}
