import { Controller, Get, Inject, Injectable, Logger, Module, Query } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsLatitude, IsLongitude } from 'class-validator';
import { Redis } from 'ioredis';
import { CurrentActor, Roles } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import { AppError } from '../../common/errors/app-error';
import { REDIS } from '../../common/redis/redis.module';
import { wibDateParts } from '../../common/sequences/code-sequence.service';
import { SettingsService } from '../../common/settings/settings.service';

export class ReverseQuery {
  @ApiProperty({ example: -1.2654 }) @Type(() => Number) @IsLatitude() lat!: number;
  @ApiProperty({ example: 116.8312 }) @Type(() => Number) @IsLongitude() lng!: number;
}

export class GeocodeDto {
  @ApiProperty({ example: 'Jl. Jend. Sudirman No. 1, Klandasan Ilir, Balikpapan Kota, Balikpapan' })
  address!: string;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Kelurahan' }) village!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Kecamatan' }) district!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) city!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) placeId!: string | null;
}

export class GeocodeResponse {
  @ApiProperty({ type: GeocodeDto }) data!: GeocodeDto;
}

interface NominatimResult {
  error?: string;
  osm_type?: 'node' | 'way' | 'relation';
  osm_id?: number;
  display_name?: string;
  address?: Record<string, string | undefined>;
}

const PER_USER_PER_MINUTE = 30; // FR-GEO-003
const CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;
const DEFAULT_URL = 'https://nominatim.openstreetmap.org';
const DEFAULT_PHOTON_URL = 'https://photon.komoot.io';
// Kebijakan Nominatim publik: maksimal 1 permintaan per detik untuk seluruh aplikasi.
const MIN_INTERVAL_MS = 1100;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Satu-satunya pemanggil layanan alamat OpenStreetMap/Nominatim (FR-GEO-001).
 * Gagal, kuota habis atau layanan dimatikan (GEOCODING_URL kosong) → klien isi alamat manual (FR-GEO-004).
 */
@Injectable()
export class GeocodingService {
  private readonly logger = new Logger(GeocodingService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly settings: SettingsService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async reverse(actor: Actor, lat: number, lng: number): Promise<GeocodeDto> {
    const rate = `geo-rate:${actor.userId}`;
    const n = await this.redis.incr(rate);
    if (n === 1) await this.redis.expire(rate, 60);
    if (n > PER_USER_PER_MINUTE) throw new AppError('RATE_LIMITED');

    // ±1 m: lokasi yang sama tidak memanggil layanan dua kali.
    const cacheKey = `geo:${lat.toFixed(5)},${lng.toFixed(5)}`;
    const cached = await this.redis.get(cacheKey);
    if (cached) return JSON.parse(cached) as GeocodeDto;

    const base = this.config.get<string>('GEOCODING_URL') ?? DEFAULT_URL;
    if (!base) throw new AppError('GEOCODING_UNAVAILABLE');

    const { yy, mm, dd } = wibDateParts(new Date());
    const daily = `geo-daily:${yy}${mm}${dd}`;
    const used = await this.redis.incr(daily);
    if (used === 1) await this.redis.expire(daily, 48 * 60 * 60);
    if (used > (await this.settings.get('geocoding_daily_cap')))
      throw new AppError('GEOCODING_UNAVAILABLE', { reason: 'Kuota harian habis' });

    await this.waitTurn();
    const url = new URL('/reverse', base);
    url.search = new URLSearchParams({
      format: 'jsonv2',
      lat: String(lat),
      lon: String(lng),
      zoom: '18',
      addressdetails: '1',
      'accept-language': 'id',
    }).toString();
    let body: NominatimResult;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': this.config.get<string>('GEOCODING_USER_AGENT') ?? 'JejakAmanah/1.0' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      body = (await res.json()) as NominatimResult;
    } catch (e) {
      this.logger.warn(`Geocoding gagal: ${(e as Error).message}`);
      throw new AppError('GEOCODING_UNAVAILABLE');
    }
    if (body.error || !body.display_name) throw new AppError('GEOCODING_UNAVAILABLE');

    const a = body.address ?? {};
    let address = body.display_name.replace(/,\s*Indonesia$/, '');
    // Di banyak daerah jalan terdekat di OSM tidak bernama; ambil jalan bernama terdekat dari Photon.
    if (!a.road) {
      const road = await this.nearestRoad(lat, lng);
      if (road && !address.includes(road)) address = `${road}, ${address}`;
    }
    const result: GeocodeDto = {
      address,
      village: a.village ?? a.hamlet ?? null,
      district: a.city_district ?? a.suburb ?? a.municipality ?? a.district ?? null,
      city: a.city ?? a.town ?? a.county ?? a.regency ?? null,
      // Rujukan OSM yang stabil, mis. "W373555679" (place_id Nominatim bisa berubah).
      placeId: body.osm_type && body.osm_id ? `${body.osm_type[0].toUpperCase()}${body.osm_id}` : null,
    };
    await this.redis.set(cacheKey, JSON.stringify(result), 'EX', CACHE_TTL_SECONDS);
    return result;
  }

  /** Nama jalan terdekat dari Photon (OSM). Gagal = null; alamat tetap dari Nominatim. */
  private async nearestRoad(lat: number, lng: number): Promise<string | null> {
    const base = this.config.get<string>('PHOTON_URL') ?? DEFAULT_PHOTON_URL;
    if (!base) return null;
    const url = new URL('/reverse', base);
    url.search = new URLSearchParams({
      lat: String(lat),
      lon: String(lng),
      limit: '5',
      radius: '0.5', // km
    }).toString();
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': this.config.get<string>('GEOCODING_USER_AGENT') ?? 'JejakAmanah/1.0' },
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as {
        features?: { properties?: { type?: string; name?: string; street?: string } }[];
      };
      for (const f of body.features ?? []) {
        const p = f.properties ?? {};
        const name = p.type === 'street' ? p.name : p.street;
        if (name) return name;
      }
    } catch (e) {
      this.logger.warn(`Photon gagal: ${(e as Error).message}`);
    }
    return null;
  }

  /** Antre giliran 1 permintaan/detik bersama semua instance; tunggu paling lama ~3 detik. */
  private async waitTurn() {
    for (let i = 0; i < 3; i++) {
      if (await this.redis.set('geo-turn', '1', 'PX', MIN_INTERVAL_MS, 'NX')) return;
      await sleep(MIN_INTERVAL_MS);
    }
    throw new AppError('GEOCODING_UNAVAILABLE', { reason: 'Layanan alamat sedang sibuk' });
  }
}

@ApiTags('geocoding')
@ApiBearerAuth()
@Roles('SUPER_ADMIN', 'FIELD_TEAM')
@Controller('geocoding')
export class GeocodingController {
  constructor(private readonly geo: GeocodingService) {}

  @Get('reverse')
  @ApiOperation({
    operationId: 'geocoding_reverse',
    summary: 'Alamat dari koordinat (OpenStreetMap/Nominatim, lewat backend)',
  })
  @ApiOkResponse({ type: GeocodeResponse })
  async reverse(@CurrentActor() actor: Actor, @Query() q: ReverseQuery): Promise<GeocodeResponse> {
    return { data: await this.geo.reverse(actor, q.lat, q.lng) };
  }
}

@Module({ controllers: [GeocodingController], providers: [GeocodingService] })
export class GeocodingModule {}
