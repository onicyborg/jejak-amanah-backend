import { SkipVersionCheck } from '../../common/app-version/version.guard';
import { Controller, Get, HttpCode, Inject, ServiceUnavailableException } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Redis } from 'ioredis';
import { Public } from '../../common/auth/access';
import { PrismaService } from '../../common/prisma/prisma.service';
import { REDIS } from '../../common/redis/redis.module';

class HealthDto {
  @ApiProperty({ example: 'ok' }) status!: 'ok';
}

class ReadyDto extends HealthDto {
  @ApiProperty({ example: { database: 'ok', redis: 'ok' } })
  checks!: Record<string, 'ok' | 'error'>;
}

/** NFR-MNT-02. Di luar prefix /api/v1 supaya mudah dipakai monitoring. */
@ApiTags('health')
@Public()
@SkipVersionCheck()
@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  @Get()
  @ApiOperation({ operationId: 'health_live', summary: 'Liveness' })
  @ApiOkResponse({ type: HealthDto })
  live(): HealthDto {
    return { status: 'ok' };
  }

  @Get('ready')
  @HttpCode(200)
  @ApiOperation({ operationId: 'health_ready', summary: 'Readiness: database dan Redis' })
  @ApiOkResponse({ type: ReadyDto })
  async ready(): Promise<ReadyDto> {
    const [database, redis] = await Promise.all([
      this.prisma.$queryRaw`SELECT 1`.then(
        () => 'ok' as const,
        () => 'error' as const,
      ),
      this.redis.ping().then(
        () => 'ok' as const,
        () => 'error' as const,
      ),
    ]);
    const checks = { database, redis };
    if (database !== 'ok' || redis !== 'ok') throw new ServiceUnavailableException({ checks });
    return { status: 'ok', checks };
  }
}
