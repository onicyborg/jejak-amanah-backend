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
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
  PartialType,
} from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  ValidateNested,
} from 'class-validator';
import { CurrentActor, Roles } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { PrismaService, type Tx } from '../../common/prisma/prisma.service';

export class UserBriefDto {
  @ApiProperty() id!: string;
  @ApiProperty() fullName!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) nickname!: string | null;
  @ApiProperty({ enum: ['SUPER_ADMIN', 'FIELD_TEAM', 'TREASURER'] }) role!:
    'SUPER_ADMIN' | 'FIELD_TEAM' | 'TREASURER';
}

export class TeamMemberInput {
  @ApiProperty() @IsUUID() userId!: string;
  @ApiPropertyOptional({ description: 'Pemegang dana perjalanan default (maks. satu per tim)' })
  @IsOptional()
  @IsBoolean()
  isDefaultTripHolder?: boolean;
}

export class CreateTeamDto {
  @ApiProperty({ example: 'Tim Balikpapan Utara' }) @IsString() @Length(2, 100) name!: string;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Penyimpan kas default (BR-04)' })
  @IsOptional()
  @IsUUID()
  defaultCashKeeperId?: string | null;
  @ApiProperty({ type: [TeamMemberInput] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => TeamMemberInput)
  members!: TeamMemberInput[];
}

export class UpdateTeamDto extends PartialType(CreateTeamDto) {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
}

export class TeamQuery {
  @ApiPropertyOptional({ description: 'true: hanya tim yang saya ikuti' })
  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  mine?: boolean;
}

export class TeamMemberDto extends UserBriefDto {
  @ApiProperty() isDefaultTripHolder!: boolean;
}

export class TeamDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() isActive!: boolean;
  @ApiPropertyOptional({ type: UserBriefDto, nullable: true }) defaultCashKeeper!: UserBriefDto | null;
  @ApiProperty({ type: [TeamMemberDto] }) members!: TeamMemberDto[];
}

export class TeamResponse {
  @ApiProperty({ type: TeamDto }) data!: TeamDto;
}
export class TeamListResponse {
  @ApiProperty({ type: [TeamDto] }) data!: TeamDto[];
}

const brief = { select: { id: true, fullName: true, nickname: true, role: true } } as const;
const include = {
  defaultCashKeeper: brief,
  members: { where: { deletedAt: null }, include: { user: brief }, orderBy: { createdAt: 'asc' as const } },
} as const;

type TeamRow = {
  id: string;
  name: string;
  isActive: boolean;
  defaultCashKeeper: UserBriefDto | null;
  members: { isDefaultTripHolder: boolean; user: UserBriefDto }[];
};

const toDto = (t: TeamRow): TeamDto => ({
  id: t.id,
  name: t.name,
  isActive: t.isActive,
  defaultCashKeeper: t.defaultCashKeeper,
  members: t.members.map((m) => ({ ...m.user, isDefaultTripHolder: m.isDefaultTripHolder })),
});

/** Master tim (W15, F-TRP-01). Tidak ada hapus: tim dinonaktifkan saja. */
@Injectable()
export class TeamsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(actor: Actor, q: TeamQuery) {
    const rows = await this.prisma.team.findMany({
      where: {
        deletedAt: null,
        ...(q.mine ? { isActive: true, members: { some: { userId: actor.userId, deletedAt: null } } } : {}),
      },
      include,
      orderBy: { name: 'asc' },
    });
    return rows.map(toDto);
  }

  async create(actor: Actor, dto: CreateTeamDto) {
    return this.prisma.$transaction(async (tx) => {
      await this.assertPeople(tx, dto.members, dto.defaultCashKeeperId);
      const team = await tx.team.create({
        data: {
          name: dto.name.trim(),
          defaultCashKeeperId: dto.defaultCashKeeperId ?? null,
          members: {
            create: dto.members.map((m) => ({
              userId: m.userId,
              isDefaultTripHolder: !!m.isDefaultTripHolder,
            })),
          },
        },
        include,
      });
      await this.audit.log(
        actor,
        { action: 'TEAM_CREATED', entityType: 'team', entityId: team.id, after: snapshot(team) },
        tx,
      );
      return toDto(team);
    });
  }

  async update(actor: Actor, id: string, dto: UpdateTeamDto) {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.team.findFirst({ where: { id, deletedAt: null }, include });
      if (!before) throw new AppError('NOT_FOUND');
      if (dto.members) await this.assertPeople(tx, dto.members, dto.defaultCashKeeperId);
      else if (dto.defaultCashKeeperId) await this.assertPeople(tx, [], dto.defaultCashKeeperId);

      if (dto.members) await this.replaceMembers(tx, id, dto.members);
      const after = await tx.team.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.defaultCashKeeperId !== undefined ? { defaultCashKeeperId: dto.defaultCashKeeperId } : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        },
        include,
      });
      await this.audit.log(
        actor,
        {
          action: 'TEAM_UPDATED',
          entityType: 'team',
          entityId: id,
          before: snapshot(before),
          after: snapshot(after),
        },
        tx,
      );
      return toDto(after);
    });
  }

  /** Anggota & penyimpan kas: user aktif ber-role tim lapangan atau super admin. */
  private async assertPeople(tx: Tx, members: TeamMemberInput[], keeperId?: string | null) {
    const ids = [...new Set([...members.map((m) => m.userId), ...(keeperId ? [keeperId] : [])])];
    if (members.length && new Set(members.map((m) => m.userId)).size !== members.length)
      throw new AppError('VALIDATION_ERROR', { fields: ['Anggota tim tidak boleh dobel'] });
    if (members.filter((m) => m.isDefaultTripHolder).length > 1)
      throw new AppError('VALIDATION_ERROR', { fields: ['Pemegang dana default hanya boleh satu orang'] });
    const ok = await tx.user.count({
      where: { id: { in: ids }, status: 'ACTIVE', role: { in: ['FIELD_TEAM', 'SUPER_ADMIN'] } },
    });
    if (ok !== ids.length)
      throw new AppError('VALIDATION_ERROR', {
        fields: ['Anggota harus user aktif tim lapangan atau super admin'],
      });
  }

  private async replaceMembers(tx: Tx, teamId: string, members: TeamMemberInput[]) {
    const wanted = new Map(members.map((m) => [m.userId, !!m.isDefaultTripHolder]));
    // Lepas flag default dulu supaya indeks unik "satu pemegang default" tidak bentrok saat pindah orang.
    await tx.teamMember.updateMany({ where: { teamId }, data: { isDefaultTripHolder: false } });
    // Anggota yang tidak dipilih lagi ditandai keluar (C-10: tidak ada hard delete).
    await tx.teamMember.updateMany({
      where: { teamId, deletedAt: null, userId: { notIn: [...wanted.keys()] } },
      data: { deletedAt: new Date() },
    });
    for (const [userId, isDefault] of wanted) {
      await tx.teamMember.upsert({
        where: { teamId_userId: { teamId, userId } },
        create: { teamId, userId, isDefaultTripHolder: isDefault },
        update: { isDefaultTripHolder: isDefault, deletedAt: null },
      });
    }
  }
}

const snapshot = (t: TeamRow) => ({
  name: t.name,
  isActive: t.isActive,
  defaultCashKeeperId: t.defaultCashKeeper?.id ?? null,
  members: t.members.map((m) => ({ userId: m.user.id, isDefaultTripHolder: m.isDefaultTripHolder })),
});

@ApiTags('teams')
@ApiBearerAuth()
@Controller('teams')
export class TeamsController {
  constructor(private readonly teams: TeamsService) {}

  @Get()
  @ApiOperation({ operationId: 'teams_list', summary: 'Daftar tim' })
  @ApiOkResponse({ type: TeamListResponse })
  async list(@CurrentActor() actor: Actor, @Query() q: TeamQuery): Promise<TeamListResponse> {
    return { data: await this.teams.list(actor, q) };
  }

  @Post()
  @Roles('SUPER_ADMIN', 'FIELD_TEAM')
  @ApiOperation({ operationId: 'teams_create', summary: 'Buat tim' })
  @ApiCreatedResponse({ type: TeamResponse })
  async create(@CurrentActor() actor: Actor, @Body() dto: CreateTeamDto): Promise<TeamResponse> {
    return { data: await this.teams.create(actor, dto) };
  }

  @Patch(':id')
  @Roles('SUPER_ADMIN', 'FIELD_TEAM')
  @ApiOperation({ operationId: 'teams_update', summary: 'Ubah tim' })
  @ApiOkResponse({ type: TeamResponse })
  async update(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateTeamDto,
  ): Promise<TeamResponse> {
    return { data: await this.teams.update(actor, id, dto) };
  }
}

@Module({ controllers: [TeamsController], providers: [TeamsService] })
export class TeamsModule {}
