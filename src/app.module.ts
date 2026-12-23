import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { BullModule } from '@nestjs/bullmq';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { randomUUID } from 'node:crypto';
import { LoggerModule } from 'nestjs-pino';
import { AppVersionGuard } from './common/app-version/version.guard';
import { AccessGuard } from './common/auth/access';
import { JwtAuthGuard } from './common/auth/jwt-auth.guard';
import { AuditModule } from './common/audit/audit.service';
import { PrismaModule } from './common/prisma/prisma.service';
import { RedisModule } from './common/redis/redis.module';
import { CodeSequenceModule } from './common/sequences/code-sequence.service';
import { SettingsModule } from './common/settings/settings.service';
import { StorageModule } from './common/storage/storage.service';
import { TotpModule } from './common/totp/totp.service';
import { validateEnv } from './config/env';
import { AppInfoController } from './modules/app-info/app-info.controller';
import { AreasModule } from './modules/areas/areas.module';
import { AuditLogsModule } from './modules/audit-logs/audit-logs.module';
import { AuthModule } from './modules/auth/auth.module';
import { GeocodingModule } from './modules/geocoding/geocoding.module';
import { MediaModule } from './modules/media/media.module';
import { BoxesModule } from './modules/boxes/boxes.module';
import { SyncModule } from './modules/sync/sync.module';
import { SettingsApiModule } from './modules/settings/settings.module';
import { UsersModule } from './modules/users/users.module';
import { HealthController } from './modules/health/health.controller';
import { AlertsModule } from './modules/alerts/alerts.module';
import { CashModule } from './modules/cash/cash.module';
import { CountingsModule } from './modules/countings/countings.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { TeamsModule } from './modules/teams/teams.module';
import { TripsModule } from './modules/trips/trips.module';
import { BankModule } from './modules/bank/bank.module';
import { ReportsModule } from './modules/reports/reports.module';
import { StaleFundsModule } from './modules/alerts/stale-funds';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { HandoversModule } from './modules/handovers/handovers.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
      // Saat tes, env sudah disiapkan test/helpers.ts; .env tidak boleh menimpa DATABASE_URL tes.
      ignoreEnvFile: process.env.JEJAK_TEST === '1',
    }),
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        pinoHttp: {
          level: config.get<string>('LOG_LEVEL'),
          genReqId: (req, res) => {
            const id = (req.headers['x-request-id'] as string | undefined) ?? randomUUID();
            res.setHeader('X-Request-Id', id);
            return id;
          },
          // NFR-SEC-13: jangan pernah mencatat token, kata sandi, atau kode keamanan.
          redact: [
            'req.headers.authorization',
            'req.headers.cookie',
            'res.headers["set-cookie"]',
            'req.body.password',
            'req.body.totpCode',
            'req.body.backupCode',
            'req.body.refreshToken',
            'req.body.currentPassword',
            'req.body.newPassword',
          ],
          transport: config.get('NODE_ENV') === 'development' ? { target: 'pino-pretty' } : undefined,
        },
      }),
    }),
    // NFR-SEC-04: API umum 120/menit. Batas login (5/menit) dipasang di modul auth.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: Number(process.env.THROTTLE_LIMIT ?? 120) }]),
    PrismaModule,
    RedisModule,
    AuditModule,
    SettingsModule,
    CodeSequenceModule,
    TotpModule,
    JwtModule.registerAsync({
      global: true,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('JWT_SECRET'),
        signOptions: { algorithm: 'HS256' },
        verifyOptions: { algorithms: ['HS256'] },
      }),
    }),
    AuthModule,
    UsersModule,
    AreasModule,
    SettingsApiModule,
    AuditLogsModule,
    StorageModule,
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const url = new URL(config.getOrThrow<string>('REDIS_URL'));
        return {
          connection: {
            host: url.hostname,
            port: Number(url.port || 6379),
            db: Number(url.pathname.slice(1) || 0),
            ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
          },
          prefix: config.get<string>('BULL_PREFIX') ?? 'jejak',
        };
      },
    }),
    NotificationsModule,
    AlertsModule,
    MediaModule,
    GeocodingModule,
    TeamsModule,
    TripsModule,
    HandoversModule,
    BankModule,
    DashboardModule,
    StaleFundsModule,
    ReportsModule,
    CashModule,
    CountingsModule,
    BoxesModule,
    SyncModule,
  ],
  controllers: [HealthController, AppInfoController],
  providers: [
    // Urutan penting: batas laju → versi aplikasi → isi actor dari token → cek akses.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AppVersionGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: AccessGuard },
  ],
})
export class AppModule {}
