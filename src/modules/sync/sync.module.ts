import { Body, Controller, Get, HttpCode, Inject, Injectable, Module, Post, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { plainToInstance, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  ValidateNested,
  validate,
} from 'class-validator';
import { Redis } from 'ioredis';
import { CurrentActor, Platforms, Roles } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import { AppError } from '../../common/errors/app-error';
import { toErrorResponse } from '../../common/errors/all-exceptions.filter';
import { PrismaService } from '../../common/prisma/prisma.service';
import { REDIS } from '../../common/redis/redis.module';
import { MediaModule } from '../media/media.module';
import { BoxesModule } from '../boxes/boxes.module';
import { BoxesService, toBoxDto } from '../boxes/boxes.service';
import { AddPhotoDto, BoxDto, ChangeStatusDto, CreateBoxDto, UpdateBoxDto } from '../boxes/dto/boxes.dto';
import { AreaDto } from '../areas/areas.dto';

const ACTIONS = ['create', 'update', 'status', 'photo'] as const;
const OP_TTL_SECONDS = 7 * 24 * 60 * 60;
const PULL_LIMIT = 500;

export class SyncOpDto {
  @ApiProperty({ description: 'UUID unik per operasi; kirim ulang dengan opId sama = aman' })
  @IsUUID()
  opId!: string;
  @ApiProperty({ enum: ['box'] }) @IsIn(['box']) entity!: 'box';
  @ApiProperty({ enum: ACTIONS }) @IsIn(ACTIONS) action!: (typeof ACTIONS)[number];
  @ApiPropertyOptional({ description: 'Wajib untuk update/status/photo' })
  @IsOptional()
  @IsUUID()
  entityId?: string;
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: 'Isi sama dengan endpoint /boxes terkait',
  })
  @IsObject()
  payload!: Record<string, unknown>;
}

export class SyncPushDto {
  @ApiProperty({ type: [SyncOpDto] })
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => SyncOpDto)
  ops!: SyncOpDto[];
}

export class SyncOpErrorDto {
  @ApiProperty() code!: string;
  @ApiProperty() message!: string;
  @ApiProperty({ type: 'object', additionalProperties: true }) details!: Record<string, unknown>;
}

export class SyncOpResultDto {
  @ApiProperty() opId!: string;
  @ApiProperty({ enum: ['OK', 'ERROR'] }) status!: 'OK' | 'ERROR';
  @ApiPropertyOptional({ description: 'true: gagal sementara (server/jaringan), boleh dicoba lagi' })
  retryable!: boolean;
  @ApiPropertyOptional({ type: BoxDto, nullable: true }) box!: BoxDto | null;
  @ApiPropertyOptional({ type: SyncOpErrorDto, nullable: true }) error!: SyncOpErrorDto | null;
}

export class SyncPushResponse {
  @ApiProperty({ type: [SyncOpResultDto] }) data!: SyncOpResultDto[];
}

export class SyncPullQuery {
  @ApiPropertyOptional({ description: 'nextCursor dari tarikan sebelumnya; kosong = semua' })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z_[0-9a-f-]{36}$/, { message: 'cursor tidak valid' })
  since?: string;
}

export class SyncPullDto {
  @ApiProperty({ type: [BoxDto] }) boxes!: BoxDto[];
  @ApiProperty({ type: [AreaDto] }) areas!: AreaDto[];
  @ApiPropertyOptional({ type: String, nullable: true }) nextCursor!: string | null;
  @ApiProperty({ description: 'true: masih ada data, tarik lagi dengan nextCursor' }) hasMore!: boolean;
}

export class SyncPullResponse {
  @ApiProperty({ type: SyncPullDto }) data!: SyncPullDto;
}

/** Sinkron offline kotak (SRS §11.2). Operasi diproses berurutan; hasil per operasi. */
@Injectable()
export class SyncService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly boxes: BoxesService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async push(actor: Actor, ops: SyncOpDto[]): Promise<SyncOpResultDto[]> {
    const results: SyncOpResultDto[] = [];
    for (const op of ops) {
      const key = `sync-op:${actor.userId}:${op.opId}`;
      const done = await this.redis.get(key);
      if (done) {
        results.push(JSON.parse(done) as SyncOpResultDto);
        continue;
      }
      let result: SyncOpResultDto;
      try {
        const box = await this.apply(actor, op);
        result = { opId: op.opId, status: 'OK', retryable: false, box, error: null };
      } catch (e) {
        const { status, body } = toErrorResponse(e);
        result = {
          opId: op.opId,
          status: 'ERROR',
          retryable: status >= 500 || status === 429,
          box: null,
          error: body.error,
        };
      }
      if (!result.retryable) await this.redis.set(key, JSON.stringify(result), 'EX', OP_TTL_SECONDS);
      results.push(result);
    }
    return results;
  }

  private async apply(actor: Actor, op: SyncOpDto): Promise<BoxDto> {
    if (op.action !== 'create' && !op.entityId)
      throw new AppError('VALIDATION_ERROR', { fields: ['entityId wajib'] });
    switch (op.action) {
      case 'create':
        return (await this.boxes.create(actor, await parse(CreateBoxDto, op.payload))).box;
      case 'update':
        return this.boxes.update(actor, op.entityId!, await parse(UpdateBoxDto, op.payload));
      case 'status': {
        const dto = await parse(ChangeStatusDto, op.payload);
        return this.boxes.changeStatus(actor, op.entityId!, dto.status, dto.note);
      }
      case 'photo':
        return this.boxes.addPhoto(actor, op.entityId!, await parse(AddPhotoDto, op.payload));
    }
  }

  /** Perubahan kotak sejak kursor (urut updated_at, id) + semua area. */
  async pull(since?: string): Promise<SyncPullDto> {
    let where = {};
    if (since) {
      const [at, id] = since.split('_');
      const t = new Date(at);
      where = { OR: [{ updatedAt: { gt: t } }, { updatedAt: t, id: { gt: id } }] };
    }
    const rows = await this.prisma.box.findMany({
      where,
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: PULL_LIMIT + 1,
      include: {
        area: { select: { id: true, code: true, name: true } },
        creator: { select: { id: true, fullName: true } },
        verifier: { select: { id: true, fullName: true } },
        photos: { where: { isActive: true }, orderBy: { createdAt: 'asc' } },
      },
    });
    const page = rows.slice(0, PULL_LIMIT);
    const last = page[page.length - 1];
    const areas = await this.prisma.area.findMany({ where: { deletedAt: null }, orderBy: { code: 'asc' } });
    return {
      boxes: page.map(toBoxDto),
      areas: areas.map((a) => ({
        id: a.id,
        code: a.code,
        name: a.name,
        description: a.description,
        isActive: a.isActive,
        boxSeq: a.boxSeq,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      })),
      nextCursor: last ? `${last.updatedAt.toISOString()}_${last.id}` : (since ?? null),
      hasMore: rows.length > PULL_LIMIT,
    };
  }
}

async function parse<T extends object>(cls: new () => T, payload: Record<string, unknown>): Promise<T> {
  const dto = plainToInstance(cls, payload);
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
  if (errors.length) {
    const fields = errors.flatMap((e) =>
      Object.values(e.constraints ?? { [e.property]: `${e.property} tidak valid` }),
    );
    throw new AppError('VALIDATION_ERROR', { fields });
  }
  return dto;
}

@ApiTags('sync')
@ApiBearerAuth()
@Platforms('ANDROID')
@Controller('sync')
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  @Post('push')
  @HttpCode(200)
  @Roles('SUPER_ADMIN', 'FIELD_TEAM')
  @ApiOperation({ operationId: 'sync_push', summary: 'Kirim antrean operasi offline (kotak)' })
  @ApiOkResponse({ type: SyncPushResponse })
  async push(@CurrentActor() actor: Actor, @Body() dto: SyncPushDto): Promise<SyncPushResponse> {
    return { data: await this.sync.push(actor, dto.ops) };
  }

  @Get('pull')
  @ApiOperation({ operationId: 'sync_pull', summary: 'Tarik perubahan kotak & area sejak kursor' })
  @ApiOkResponse({ type: SyncPullResponse })
  async pull(@Query() q: SyncPullQuery): Promise<SyncPullResponse> {
    return { data: await this.sync.pull(q.since) };
  }
}

@Module({ imports: [MediaModule, BoxesModule], controllers: [SyncController], providers: [SyncService] })
export class SyncModule {}
