import { Controller, Get, Injectable, Module, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { IsDateString, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { Platforms, Roles } from '../../common/auth/access';
import { CursorQuery, pageArgs, toPage } from '../../common/pagination/pagination';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { Prisma } from '../../generated/prisma/client';

const MODES = ['WEB', 'FIELD_TEAM', 'TREASURER'] as const;

export class AuditLogQuery extends CursorQuery {
  @ApiPropertyOptional() @IsOptional() @IsUUID() actorId?: string;
  @ApiPropertyOptional({ example: 'box' }) @IsOptional() @IsString() @MaxLength(40) entityType?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() entityId?: string;
  @ApiPropertyOptional({ example: 'MODE_CHANGED' }) @IsOptional() @IsString() @MaxLength(60) action?: string;
  @ApiPropertyOptional({ enum: MODES }) @IsOptional() @IsIn(MODES) actingMode?: (typeof MODES)[number];
  @ApiPropertyOptional({ description: 'ISO 8601' }) @IsOptional() @IsDateString() from?: string;
  @ApiPropertyOptional({ description: 'ISO 8601 (eksklusif)' }) @IsOptional() @IsDateString() to?: string;
}

export class AuditActorDto {
  @ApiProperty() id!: string;
  @ApiProperty() fullName!: string;
  @ApiProperty({ enum: ['SUPER_ADMIN', 'FIELD_TEAM', 'TREASURER'] }) role!: string;
}

export class AuditLogDto {
  @ApiProperty() id!: string;
  @ApiPropertyOptional({ type: AuditActorDto, nullable: true }) actor!: AuditActorDto | null;
  @ApiProperty() action!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) entityType!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) entityId!: string | null;
  @ApiPropertyOptional({ nullable: true }) before!: unknown;
  @ApiPropertyOptional({ nullable: true }) after!: unknown;
  @ApiPropertyOptional({ type: String, nullable: true }) ip!: string | null;
  @ApiPropertyOptional({ enum: MODES, nullable: true }) actingMode!: (typeof MODES)[number] | null;
  @ApiProperty() createdAt!: Date;
}

export class AuditLogPageResponse {
  @ApiProperty({ type: [AuditLogDto] }) data!: AuditLogDto[];
  @ApiPropertyOptional({ type: String, nullable: true }) nextCursor!: string | null;
}

@Injectable()
export class AuditLogsService {
  constructor(private readonly prisma: PrismaService) {}

  /** FR-AUD-004: filter aktor, entitas, aksi, mode, rentang waktu. */
  async list(q: AuditLogQuery): Promise<AuditLogPageResponse> {
    const where: Prisma.AuditLogWhereInput = {
      ...(q.actorId ? { actorId: q.actorId } : {}),
      ...(q.entityType ? { entityType: q.entityType } : {}),
      ...(q.entityId ? { entityId: q.entityId } : {}),
      ...(q.action ? { action: q.action } : {}),
      ...(q.actingMode ? { actingMode: q.actingMode } : {}),
      ...(q.from || q.to
        ? {
            createdAt: {
              ...(q.from ? { gte: new Date(q.from) } : {}),
              ...(q.to ? { lt: new Date(q.to) } : {}),
            },
          }
        : {}),
    };
    const rows = await this.prisma.auditLog.findMany(pageArgs(q, where));
    const page = toPage(rows, q);
    const actorIds = [...new Set(page.data.map((r) => r.actorId).filter((id): id is string => !!id))];
    const actors = new Map(
      (
        await this.prisma.user.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, fullName: true, role: true },
        })
      ).map((u) => [u.id, u]),
    );
    return {
      data: page.data.map((r) => ({
        id: r.id,
        actor: r.actorId ? (actors.get(r.actorId) ?? null) : null,
        action: r.action,
        entityType: r.entityType,
        entityId: r.entityId,
        before: r.before,
        after: r.after,
        ip: r.ip,
        actingMode: r.actingMode,
        createdAt: r.createdAt,
      })),
      nextCursor: page.nextCursor,
    };
  }
}

/** Log audit (W17): SA penuh, bendahara baca, hanya di web. */
@ApiTags('audit')
@ApiBearerAuth()
@Roles('SUPER_ADMIN', 'TREASURER')
@Platforms('WEB')
@Controller('audit-logs')
export class AuditLogsController {
  constructor(private readonly svc: AuditLogsService) {}

  @Get()
  @ApiOperation({ operationId: 'auditLogs_list', summary: 'Telusuri log audit' })
  @ApiOkResponse({ type: AuditLogPageResponse })
  list(@Query() q: AuditLogQuery) {
    return this.svc.list(q);
  }
}

@Module({ controllers: [AuditLogsController], providers: [AuditLogsService] })
export class AuditLogsModule {}
