import { InjectQueue, BullModule, Processor, WorkerHost } from '@nestjs/bullmq';
import {
  Body,
  Controller,
  Get,
  Global,
  HttpCode,
  Injectable,
  Logger,
  Module,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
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
import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import type { Job, Queue } from 'bullmq';
import { AccountSetup, CurrentActor } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import { AppError } from '../../common/errors/app-error';
import { CursorQuery, pageArgs, toPage } from '../../common/pagination/pagination';
import { PrismaService, type Tx } from '../../common/prisma/prisma.service';
import type { Prisma } from '../../generated/prisma/client';
import { FcmSender } from './fcm.sender';

export const PUSH_QUEUE = 'push';

/** Jenis notifikasi; judul/isi ditulis pemanggil dalam bahasa sehari-hari (Brand §7). */
export type NotificationType =
  | 'TRIP_CONFIRM_REQUEST'
  | 'TRIP_DISPUTED'
  | 'CASH_TRANSFER_REQUEST'
  | 'CASH_TRANSFER_RESULT'
  | 'COUNTING_WITNESS_REQUEST'
  | 'BATCH_CREATED'
  | 'HANDOVER_INCOMING'
  | 'HANDOVER_RESULT'
  | 'HANDOVER_EXPIRED'
  | 'DEPOSIT_CREATED'
  | 'DEPOSIT_RESULT'
  | 'TOTP_RESET'
  | 'TOTP_LOCKED'
  | 'BACKUP_CODE_USED'
  | 'ALERT';

export interface NewNotification {
  type: NotificationType;
  title: string;
  body?: string;
  /** Rute di aplikasi, mis. `jejakamanah://trips/{id}` */
  deepLink?: string;
  data?: Record<string, string>;
  highPriority?: boolean;
}

export class NotificationDto {
  @ApiProperty() id!: string;
  @ApiProperty() type!: string;
  @ApiProperty() title!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) body!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) deepLink!: string | null;
  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' }, nullable: true })
  data!: Record<string, string> | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) readAt!: Date | null;
  @ApiProperty() createdAt!: Date;
}

export class NotificationPageResponse {
  @ApiProperty({ type: [NotificationDto] }) data!: NotificationDto[];
  @ApiPropertyOptional({ type: String, nullable: true }) nextCursor!: string | null;
  @ApiProperty({ type: 'integer', description: 'Jumlah belum dibaca' }) unread!: number;
}

export class NotificationQuery extends CursorQuery {
  @ApiPropertyOptional({ description: 'true: hanya yang belum dibaca' })
  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  unreadOnly?: boolean;
}

export class FcmTokenDto {
  @ApiPropertyOptional({ type: String, nullable: true, description: 'null untuk menghapus token' })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  token!: string | null;
}

const toDto = (n: {
  id: string;
  type: string;
  title: string;
  body: string | null;
  deepLink: string | null;
  data: Prisma.JsonValue;
  readAt: Date | null;
  createdAt: Date;
}): NotificationDto => ({
  id: n.id,
  type: n.type,
  title: n.title,
  body: n.body,
  deepLink: n.deepLink,
  data: (n.data as Record<string, string> | null) ?? null,
  readAt: n.readAt,
  createdAt: n.createdAt,
});

/**
 * Inbox notifikasi + push (FR-NTF-001..003). `notify` dipanggil di dalam transaksi aksi bisnis;
 * push dikirim lewat antrean setelah transaksi selesai, supaya kegagalan FCM tidak membatalkan aksi.
 */
@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(PUSH_QUEUE) private readonly queue: Queue,
  ) {}

  async notify(tx: Tx, userIds: string[], n: NewNotification): Promise<string[]> {
    const ids: string[] = [];
    for (const userId of new Set(userIds)) {
      const row = await tx.notification.create({
        data: {
          userId,
          type: n.type,
          title: n.title,
          body: n.body ?? null,
          deepLink: n.deepLink ?? null,
          data: { ...(n.data ?? {}), ...(n.highPriority ? { priority: 'high' } : {}) },
        },
      });
      ids.push(row.id);
    }
    return ids;
  }

  /** Antrekan push untuk notifikasi yang baru dibuat. Panggil setelah transaksi berhasil. */
  async push(ids: string[]) {
    // Jeda singkat: bila dipanggil dari dalam transaksi, baris notifikasi sudah tersimpan saat worker membacanya.
    for (const id of ids)
      await this.queue.add('send', { id }, { jobId: id, delay: 1500, removeOnComplete: true, attempts: 3 });
  }

  /** User aktif dengan role tertentu (mis. semua SA untuk peringatan). */
  async usersWithRole(tx: Tx, roles: ('SUPER_ADMIN' | 'TREASURER' | 'FIELD_TEAM')[]) {
    const rows = await tx.user.findMany({
      where: { role: { in: roles }, status: 'ACTIVE' },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  async list(actor: Actor, q: NotificationQuery) {
    const where = { userId: actor.userId, ...(q.unreadOnly ? { readAt: null } : {}) };
    const [rows, unread] = await Promise.all([
      this.prisma.notification.findMany(pageArgs(q, where)),
      this.prisma.notification.count({ where: { userId: actor.userId, readAt: null } }),
    ]);
    return { ...toPage(rows.map(toDto), q), unread };
  }

  async read(actor: Actor, id: string) {
    const res = await this.prisma.notification.updateMany({
      where: { id, userId: actor.userId, readAt: null },
      data: { readAt: new Date() },
    });
    if (!res.count && !(await this.prisma.notification.count({ where: { id, userId: actor.userId } })))
      throw new AppError('NOT_FOUND');
  }

  async readAll(actor: Actor) {
    await this.prisma.notification.updateMany({
      where: { userId: actor.userId, readAt: null },
      data: { readAt: new Date() },
    });
  }

  async setFcmToken(actor: Actor, token: string | null) {
    if (!actor.deviceId) throw new AppError('FORBIDDEN');
    await this.prisma.userDevice.update({ where: { id: actor.deviceId }, data: { fcmToken: token } });
  }
}

@Processor(PUSH_QUEUE)
export class PushWorker extends WorkerHost {
  private readonly logger = new Logger(PushWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fcm: FcmSender,
  ) {
    super();
  }

  async process(job: Job<{ id: string }>) {
    if (!this.fcm.enabled) return;
    const n = await this.prisma.notification.findUnique({ where: { id: job.data.id } });
    if (!n || n.sentAt) return;
    const devices = await this.prisma.userDevice.findMany({
      where: { userId: n.userId, revokedAt: null, platform: 'ANDROID', fcmToken: { not: null } },
      select: { fcmToken: true },
    });
    const data = (n.data as Record<string, string> | null) ?? {};
    let messageId: string | null = null;
    for (const d of devices) {
      messageId =
        (await this.fcm.send({
          token: d.fcmToken!,
          title: n.title,
          body: n.body,
          data: { ...data, notificationId: n.id, type: n.type, deepLink: n.deepLink ?? '' },
          highPriority: data.priority === 'high',
        })) ?? messageId;
    }
    await this.prisma.notification.update({
      where: { id: n.id },
      data: { sentAt: new Date(), fcmMessageId: messageId },
    });
    this.logger.debug(`push ${n.id} → ${devices.length} perangkat`);
  }
}

@ApiTags('notifications')
@ApiBearerAuth()
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  @ApiOperation({ operationId: 'notifications_list', summary: 'Inbox notifikasi saya' })
  @ApiOkResponse({ type: NotificationPageResponse })
  list(@CurrentActor() actor: Actor, @Query() q: NotificationQuery): Promise<NotificationPageResponse> {
    return this.notifications.list(actor, q);
  }

  @Post('read-all')
  @HttpCode(204)
  @ApiOperation({ operationId: 'notifications_readAll', summary: 'Tandai semua sudah dibaca' })
  async readAll(@CurrentActor() actor: Actor) {
    await this.notifications.readAll(actor);
  }

  @Post(':id/read')
  @HttpCode(204)
  @ApiOperation({ operationId: 'notifications_read', summary: 'Tandai sudah dibaca' })
  async read(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string) {
    await this.notifications.read(actor, id);
  }
}

@ApiTags('auth')
@ApiBearerAuth()
@Controller('auth/devices')
export class FcmTokenController {
  constructor(private readonly notifications: NotificationsService) {}

  @Put('fcm-token')
  @AccountSetup()
  @HttpCode(204)
  @ApiOperation({
    operationId: 'auth_setFcmToken',
    summary: 'Daftarkan token FCM perangkat ini (FR-NTF-001)',
  })
  async set(@CurrentActor() actor: Actor, @Body() dto: FcmTokenDto) {
    await this.notifications.setFcmToken(actor, dto.token ?? null);
  }
}

@Global()
@Module({
  imports: [BullModule.registerQueue({ name: PUSH_QUEUE })],
  controllers: [NotificationsController, FcmTokenController],
  providers: [NotificationsService, PushWorker, FcmSender],
  exports: [NotificationsService],
})
export class NotificationsModule {}
