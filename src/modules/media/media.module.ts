import { BullModule, InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Module,
  OnApplicationBootstrap,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Job, Queue } from 'bullmq';
import { CurrentActor } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import { MediaResponse, MediaUrlQuery, MediaUrlResponse, UploadUrlDto, UploadUrlResponse } from './media.dto';
import { MediaService, THUMB_QUEUE } from './media.service';

@ApiTags('media')
@ApiBearerAuth()
@Controller('media')
export class MediaController {
  constructor(private readonly media: MediaService) {}

  @Post('upload-url')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'media_uploadUrl',
    summary: 'Minta URL unggah foto (presigned PUT, 10 menit)',
  })
  @ApiOkResponse({ type: UploadUrlResponse })
  async uploadUrl(@CurrentActor() actor: Actor, @Body() dto: UploadUrlDto): Promise<UploadUrlResponse> {
    return { data: await this.media.uploadUrl(actor, dto) };
  }

  @Post(':id/complete')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'media_complete',
    summary: 'Tandai unggahan selesai (server cek ukuran + SHA-256)',
  })
  @ApiOkResponse({ type: MediaResponse })
  async complete(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<MediaResponse> {
    return { data: await this.media.complete(actor, id) };
  }

  @Get(':id/url')
  @ApiOperation({ operationId: 'media_url', summary: 'URL baca foto (5 menit)' })
  @ApiOkResponse({ type: MediaUrlResponse })
  async url(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: MediaUrlQuery,
  ): Promise<MediaUrlResponse> {
    return { data: await this.media.readUrl(actor, id, q.variant ?? 'full') };
  }
}

/** Thumbnail (SRS §12) + pembersih media yatim harian (Retensi). */
@Processor(THUMB_QUEUE)
export class ThumbnailWorker extends WorkerHost implements OnApplicationBootstrap {
  constructor(
    private readonly media: MediaService,
    @InjectQueue(THUMB_QUEUE) private readonly queue: Queue,
  ) {
    super();
  }

  async onApplicationBootstrap() {
    if (process.env.JEJAK_TEST === '1') return;
    await this.queue.upsertJobScheduler('orphans', { pattern: '30 19 * * *' }, { name: 'orphans' }); // 02.30 WIB
  }

  async process(job: Job<{ mediaId?: string }>) {
    if (job.name === 'orphans') return this.media.cleanupOrphans();
    if (job.data.mediaId) await this.media.makeThumbnail(job.data.mediaId);
  }
}

@Module({
  imports: [BullModule.registerQueue({ name: THUMB_QUEUE })],
  controllers: [MediaController],
  providers: [MediaService, ThumbnailWorker],
  exports: [MediaService],
})
export class MediaModule {}
