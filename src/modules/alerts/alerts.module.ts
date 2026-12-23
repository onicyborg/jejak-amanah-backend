import {
  Body,
  Controller,
  Get,
  Global,
  HttpCode,
  Injectable,
  Module,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentActor, Roles } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { CursorQuery, pageArgs, toPage } from '../../common/pagination/pagination';
import { PrismaService, type Tx } from '../../common/prisma/prisma.service';
import type { Prisma } from '../../generated/prisma/client';
import { NotificationsService } from '../notifications/notifications.module';

/**
 * Aturan peringatan berbasis kejadian yang dipakai Fase 2a (PRD §12).
 * N15/N16 ditambahkan untuk SRS §11.1 dan FR-TRIP-010.
 */
export const ALERT_RULES = {
  N09: { severity: 'MEDIUM', push: false }, // pengambilan jauh dari kotak (BR-26)
  N10: { severity: 'HIGH', push: true, title: 'Lokasi palsu terdeteksi' }, // lokasi palsu (BR-28)
  N15: { severity: 'MEDIUM', push: false }, // foto dana sebelum tidak ada (dibuat tanpa sinyal)
  N16: { severity: 'MEDIUM', push: false }, // anggota menandai ringkasan perjalanan tidak sesuai
  N07: {
    severity: 'HIGH',
    push: true,
    to: ['TREASURER', 'SUPER_ADMIN'],
    title: 'Serah terima dengan selisih',
  }, // serah terima dengan selisih (BR-16)
  N08: { severity: 'MEDIUM', push: false }, // jarak pemberi–penerima > handover_radius_m (BR-27)
  // Dana mengendap (FR-ALR-001, D3): pemegang ikut diberi tahu.
  N04: {
    severity: 'HIGH',
    push: true,
    to: ['TREASURER', 'SUPER_ADMIN'],
    subject: true,
    title: 'Kas lapangan belum dihitung',
  },
  N05: {
    severity: 'HIGH',
    push: true,
    to: ['TREASURER', 'SUPER_ADMIN'],
    subject: true,
    title: 'Dana terlalu lama di lapangan',
  },
  N06: {
    severity: 'HIGH',
    push: true,
    to: ['TREASURER', 'SUPER_ADMIN'],
    subject: true,
    title: 'Dana belum disetor ke bank',
  },
} as const satisfies Record<string, RuleConfig>;

interface RuleConfig {
  severity: string;
  push: boolean;
  to?: readonly ('SUPER_ADMIN' | 'TREASURER')[];
  subject?: boolean;
  title?: string;
}
export type AlertRule = keyof typeof ALERT_RULES;

export interface NewAlert {
  rule: AlertRule;
  entityType: 'TRIP' | 'PICKUP' | 'BATCH' | 'CASH_CYCLE' | 'USER' | 'HANDOVER' | 'BANK_DEPOSIT';
  entityId: string;
  subjectUserId?: string | null;
  message: string;
  data?: Prisma.InputJsonValue;
  deepLink?: string;
}

export class AlertDto {
  @ApiProperty() id!: string;
  @ApiProperty() ruleCode!: string;
  @ApiProperty({ enum: ['LOW', 'MEDIUM', 'HIGH'] }) severity!: string;
  @ApiProperty() entityType!: string;
  @ApiProperty() entityId!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) subjectUserId!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) subjectUserName!: string | null;
  @ApiProperty() message!: string;
  @ApiProperty({ enum: ['OPEN', 'ACKNOWLEDGED', 'RESOLVED'] }) status!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) acknowledgedNote!: string | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) resolvedAt!: Date | null;
  @ApiProperty() createdAt!: Date;
}

export class AlertPageResponse {
  @ApiProperty({ type: [AlertDto] }) data!: AlertDto[];
  @ApiPropertyOptional({ type: String, nullable: true }) nextCursor!: string | null;
}

export class AlertQuery extends CursorQuery {
  @ApiPropertyOptional({ enum: ['OPEN', 'ACKNOWLEDGED', 'RESOLVED'] })
  @IsOptional()
  @IsIn(['OPEN', 'ACKNOWLEDGED', 'RESOLVED'])
  status?: 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED';

  @ApiPropertyOptional({ enum: ['LOW', 'MEDIUM', 'HIGH'] })
  @IsOptional()
  @IsIn(['LOW', 'MEDIUM', 'HIGH'])
  severity?: 'LOW' | 'MEDIUM' | 'HIGH';
}

export class AlertCountsDto {
  @ApiProperty({ description: 'Belum ditangani (OPEN)' }) open!: number;
  @ApiProperty() openHigh!: number;
  @ApiProperty() openMedium!: number;
  @ApiProperty() openLow!: number;
  @ApiProperty() acknowledged!: number;
}

export class AlertCountsResponse {
  @ApiProperty({ type: AlertCountsDto }) data!: AlertCountsDto;
}

export class AcknowledgeAlertDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) note?: string;
}

@Injectable()
export class AlertsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Simpan peringatan (FR-ALR-002). Peringatan yang sama untuk entitas yang sama tidak dibuat ganda
   * selama masih OPEN (FR-ALR-003, indeks unik parsial). Mengembalikan id notifikasi untuk di-push.
   */
  async raise(tx: Tx, a: NewAlert): Promise<string[]> {
    const rule: RuleConfig = ALERT_RULES[a.rule];
    const inserted = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO alerts (id, rule_code, severity, entity_type, entity_id, subject_user_id, message, data)
      VALUES (uuidv7(), ${a.rule}, ${rule.severity}::alert_severity, ${a.entityType}, ${a.entityId}::uuid,
              ${a.subjectUserId ?? null}::uuid, ${a.message}, ${JSON.stringify(a.data ?? {})}::jsonb)
      ON CONFLICT DO NOTHING
      RETURNING id`;
    if (!inserted.length || !rule.push) return [];
    const admins = await this.notifications.usersWithRole(tx, [...(rule.to ?? ['SUPER_ADMIN'])]);
    const subject = rule.subject && a.subjectUserId ? [a.subjectUserId] : [];
    return this.notifications.notify(tx, [...subject, ...admins], {
      type: 'ALERT',
      title: rule.title ?? `Peringatan ${a.rule}`,
      body: a.message,
      deepLink: a.deepLink,
      data: { alertId: inserted[0].id, rule: a.rule },
      highPriority: true,
    });
  }

  async list(q: AlertQuery) {
    const rows = await this.prisma.alert.findMany({
      ...pageArgs(q, {
        ...(q.status ? { status: q.status } : {}),
        ...(q.severity ? { severity: q.severity } : {}),
      }),
      include: { subjectUser: { select: { fullName: true } } },
    });
    return toPage(
      rows.map((r) => ({
        id: r.id,
        ruleCode: r.ruleCode,
        severity: r.severity,
        entityType: r.entityType,
        entityId: r.entityId,
        subjectUserId: r.subjectUserId,
        subjectUserName: r.subjectUser?.fullName ?? null,
        message: r.message,
        status: r.status,
        acknowledgedNote: r.acknowledgedNote,
        resolvedAt: r.resolvedAt,
        createdAt: r.createdAt,
      })),
      q,
    );
  }

  /** Jumlah per tab di W13. */
  async counts(): Promise<AlertCountsDto> {
    const rows = await this.prisma.alert.groupBy({
      by: ['status', 'severity'],
      where: { status: { in: ['OPEN', 'ACKNOWLEDGED'] } },
      _count: { _all: true },
    });
    const n = (status: string, severity?: string) =>
      rows
        .filter((r) => r.status === status && (!severity || r.severity === severity))
        .reduce((a, r) => a + r._count._all, 0);
    return {
      open: n('OPEN'),
      openHigh: n('OPEN', 'HIGH'),
      openMedium: n('OPEN', 'MEDIUM'),
      openLow: n('OPEN', 'LOW'),
      acknowledged: n('ACKNOWLEDGED'),
    };
  }

  /** FR-ALR-005 */
  async acknowledge(actor: Actor, id: string, note: string | undefined) {
    await this.prisma.$transaction(async (tx) => {
      const alert = await tx.alert.findUnique({ where: { id } });
      if (!alert) throw new AppError('NOT_FOUND');
      if (alert.status !== 'OPEN') return;
      await tx.alert.update({
        where: { id },
        data: { status: 'ACKNOWLEDGED', acknowledgedBy: actor.userId, acknowledgedNote: note ?? null },
      });
      await this.audit.log(
        actor,
        { action: 'ALERT_ACKNOWLEDGED', entityType: 'alert', entityId: id, after: { note: note ?? null } },
        tx,
      );
    });
  }
}

@ApiTags('alerts')
@ApiBearerAuth()
@Controller('alerts')
@Roles('SUPER_ADMIN', 'TREASURER')
export class AlertsController {
  constructor(private readonly alerts: AlertsService) {}

  @Get()
  @ApiOperation({ operationId: 'alerts_list', summary: 'Daftar peringatan' })
  @ApiOkResponse({ type: AlertPageResponse })
  list(@Query() q: AlertQuery): Promise<AlertPageResponse> {
    return this.alerts.list(q);
  }

  @Get('counts')
  @ApiOperation({ operationId: 'alerts_counts', summary: 'Jumlah peringatan per status/tingkat' })
  @ApiOkResponse({ type: AlertCountsResponse })
  async counts(): Promise<AlertCountsResponse> {
    return { data: await this.alerts.counts() };
  }

  @Post(':id/acknowledge')
  @HttpCode(204)
  @ApiOperation({ operationId: 'alerts_acknowledge', summary: 'Tandai peringatan sudah ditangani' })
  async acknowledge(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AcknowledgeAlertDto,
  ) {
    await this.alerts.acknowledge(actor, id, dto.note);
  }
}

@Global()
@Module({ controllers: [AlertsController], providers: [AlertsService], exports: [AlertsService] })
export class AlertsModule {}
