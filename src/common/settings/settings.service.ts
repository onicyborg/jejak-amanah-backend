import { Global, Injectable, Module } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/** Kunci dan tipe pengaturan sistem (SRS §14). Default ada di prisma/seed.ts. */
export interface SettingValues {
  duplicate_radius_m: number;
  pickup_radius_m: number;
  handover_radius_m: number;
  handover_expiry_minutes: number;
  trip_member_confirmation_enabled: boolean;
  trip_confirmation_timeout_hours: number;
  pickup_photo_required: boolean;
  counting_witness_required: boolean;
  alert_cash_uncounted_days: number;
  alert_batch_field_days: number;
  alert_treasurer_undeposited_days: number;
  alert_avg_per_box_drop_pct: number;
  geocoding_daily_cap: number;
  min_app_version: string;
  latest_app_version: string;
  app_download_url: string | null;
}
export type SettingKey = keyof SettingValues;

const TTL_MS = 30_000;

/** Pengaturan dibaca dari tabel settings dengan cache singkat, jangan di-hardcode di service. */
@Injectable()
export class SettingsService {
  private cache: { at: number; values: Map<string, unknown> } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  async get<K extends SettingKey>(key: K): Promise<SettingValues[K]> {
    const values = await this.load();
    if (!values.has(key)) throw new Error(`Pengaturan "${key}" belum ada. Jalankan pnpm db:seed.`);
    return values.get(key) as SettingValues[K];
  }

  /** Dipanggil setelah pengaturan diubah agar nilai baru langsung dipakai. */
  invalidate() {
    this.cache = null;
  }

  private async load() {
    if (this.cache && Date.now() - this.cache.at < TTL_MS) return this.cache.values;
    const rows = await this.prisma.setting.findMany();
    this.cache = { at: Date.now(), values: new Map(rows.map((r) => [r.key, r.value])) };
    return this.cache.values;
  }
}

@Global()
@Module({ providers: [SettingsService], exports: [SettingsService] })
export class SettingsModule {}
