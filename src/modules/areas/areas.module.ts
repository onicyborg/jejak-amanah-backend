import {
  Body,
  Controller,
  Get,
  Injectable,
  Module,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentActor, Roles } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { Area } from '../../generated/prisma/client';
import {
  AreaListResponse,
  AreaQuery,
  AreaResponse,
  CreateAreaDto,
  UpdateAreaDto,
  type AreaDto,
} from './areas.dto';

const toDto = (a: Area): AreaDto => ({
  id: a.id,
  code: a.code,
  name: a.name,
  description: a.description,
  isActive: a.isActive,
  boxSeq: a.boxSeq,
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
});

/** Area/zona (FR-MST-001). Tidak ada hapus: area dinonaktifkan saja. */
@Injectable()
export class AreasService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(q: AreaQuery) {
    const rows = await this.prisma.area.findMany({
      where: { deletedAt: null, ...(q.activeOnly ? { isActive: true } : {}) },
      orderBy: { code: 'asc' },
    });
    return rows.map(toDto);
  }

  async create(actor: Actor, dto: CreateAreaDto) {
    return this.prisma.$transaction(async (tx) => {
      const area = await tx.area.create({
        data: { code: dto.code, name: dto.name, description: dto.description ?? null },
      });
      await this.audit.log(
        actor,
        { action: 'AREA_CREATED', entityType: 'area', entityId: area.id, after: toJson(area) },
        tx,
      );
      return toDto(area);
    });
  }

  async update(actor: Actor, id: string, dto: UpdateAreaDto) {
    return this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<
        Area[]
      >`SELECT id FROM areas WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
      if (!locked) throw new AppError('NOT_FOUND');
      const before = await tx.area.findUniqueOrThrow({ where: { id } });
      // Kode yang sudah tercetak di stiker kotak tidak boleh berubah (BR-30).
      if (dto.code && dto.code !== before.code && before.boxSeq > 0) {
        throw new AppError('VALIDATION_ERROR', {
          fields: ['Kode area sudah dipakai kotak, tidak bisa diganti'],
        });
      }
      const after = await tx.area.update({ where: { id }, data: dto });
      await this.audit.log(
        actor,
        {
          action: 'AREA_UPDATED',
          entityType: 'area',
          entityId: id,
          before: toJson(before),
          after: toJson(after),
        },
        tx,
      );
      return toDto(after);
    });
  }
}

const toJson = (a: Area) => ({
  code: a.code,
  name: a.name,
  description: a.description,
  isActive: a.isActive,
});

@ApiTags('areas')
@ApiBearerAuth()
@Controller('areas')
export class AreasController {
  constructor(private readonly areas: AreasService) {}

  @Get()
  @ApiOperation({ operationId: 'areas_list', summary: 'Daftar area' })
  @ApiOkResponse({ type: AreaListResponse })
  async list(@Query() q: AreaQuery): Promise<AreaListResponse> {
    return { data: await this.areas.list(q) };
  }

  // Area dikelola SA di web dan tim lapangan di Android (SA mode Tim lapangan ikut, BR-32).
  // Tim lapangan hanya ada di Android, jadi peran saja sudah cukup membatasi platform.
  @Post()
  @Roles('SUPER_ADMIN', 'FIELD_TEAM')
  @ApiOperation({ operationId: 'areas_create', summary: 'Tambah area' })
  @ApiCreatedResponse({ type: AreaResponse })
  async create(@CurrentActor() actor: Actor, @Body() dto: CreateAreaDto): Promise<AreaResponse> {
    return { data: await this.areas.create(actor, dto) };
  }

  @Patch(':id')
  @Roles('SUPER_ADMIN', 'FIELD_TEAM')
  @ApiOperation({ operationId: 'areas_update', summary: 'Ubah atau nonaktifkan area' })
  @ApiOkResponse({ type: AreaResponse })
  async update(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAreaDto,
  ): Promise<AreaResponse> {
    return { data: await this.areas.update(actor, id, dto) };
  }
}

@Module({ controllers: [AreasController], providers: [AreasService] })
export class AreasModule {}
