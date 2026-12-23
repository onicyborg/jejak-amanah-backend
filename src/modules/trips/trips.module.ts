import { BullModule, InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import {
  Body,
  Controller,
  Delete,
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
import type { Queue } from 'bullmq';
import { CurrentActor, Roles } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import { Idempotent } from '../../common/idempotency/idempotency.interceptor';
import { MediaModule } from '../media/media.module';
import {
  ActiveTripResponse,
  AddPickupDto,
  CancelTripDto,
  ConfirmTripDto,
  FinishTripDto,
  PickupResponse,
  RemovePickupDto,
  StartRequirementsQuery,
  StartRequirementsResponse,
  StartTripDto,
  TripPageResponse,
  TripQuery,
  TripResponse,
} from './trips.dto';
import { TripsService } from './trips.service';

const TRIPS_QUEUE = 'trips';

@ApiTags('trips')
@ApiBearerAuth()
@Controller('trips')
export class TripsController {
  constructor(private readonly trips: TripsService) {}

  @Get()
  @ApiOperation({ operationId: 'trips_list', summary: 'Daftar perjalanan (tim lapangan: yang diikuti)' })
  @ApiOkResponse({ type: TripPageResponse })
  list(@CurrentActor() actor: Actor, @Query() q: TripQuery): Promise<TripPageResponse> {
    return this.trips.list(actor, q);
  }

  @Get('active')
  @Roles('FIELD_TEAM')
  @ApiOperation({ operationId: 'trips_active', summary: 'Perjalanan saya yang sedang berjalan' })
  @ApiOkResponse({ type: ActiveTripResponse })
  async active(@CurrentActor() actor: Actor): Promise<ActiveTripResponse> {
    return { data: await this.trips.active(actor) };
  }

  @Get('start-requirements')
  @Roles('FIELD_TEAM')
  @ApiOperation({ operationId: 'trips_startRequirements', summary: 'Apakah foto dana sebelum wajib (BR-05)' })
  @ApiOkResponse({ type: StartRequirementsResponse })
  async startRequirements(@Query() q: StartRequirementsQuery): Promise<StartRequirementsResponse> {
    return { data: await this.trips.startRequirements(q.cashKeeperId) };
  }

  @Get(':id')
  @ApiOperation({ operationId: 'trips_get', summary: 'Detail perjalanan + pengambilan' })
  @ApiOkResponse({ type: TripResponse })
  async get(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string): Promise<TripResponse> {
    return { data: await this.trips.get(actor, id) };
  }

  @Post()
  @HttpCode(200)
  @Roles('FIELD_TEAM')
  @Idempotent()
  @ApiOperation({ operationId: 'trips_start', summary: 'Mulai perjalanan (id dari HP, aman dikirim ulang)' })
  @ApiOkResponse({ type: TripResponse })
  async start(@CurrentActor() actor: Actor, @Body() dto: StartTripDto): Promise<TripResponse> {
    return { data: await this.trips.start(actor, dto) };
  }

  @Post(':id/pickups')
  @HttpCode(200)
  @Roles('FIELD_TEAM')
  @ApiOperation({ operationId: 'trips_addPickup', summary: 'Catat pengambilan kotak' })
  @ApiOkResponse({ type: PickupResponse })
  async addPickup(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddPickupDto,
  ): Promise<PickupResponse> {
    return { data: await this.trips.addPickup(actor, id, dto) };
  }

  @Delete(':id/pickups/:pickupId')
  @Roles('FIELD_TEAM')
  @ApiOperation({ operationId: 'trips_removePickup', summary: 'Hapus pengambilan (alasan wajib)' })
  @ApiOkResponse({ type: TripResponse })
  async removePickup(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('pickupId', ParseUUIDPipe) pickupId: string,
    @Body() dto: RemovePickupDto,
  ): Promise<TripResponse> {
    return { data: await this.trips.removePickup(actor, id, pickupId, dto.reason) };
  }

  @Post(':id/finish')
  @HttpCode(200)
  @Roles('FIELD_TEAM')
  @ApiOperation({ operationId: 'trips_finish', summary: 'Selesaikan perjalanan (foto dana sesudah wajib)' })
  @ApiOkResponse({ type: TripResponse })
  async finish(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FinishTripDto,
  ): Promise<TripResponse> {
    return { data: await this.trips.finish(actor, id, dto) };
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @Roles('FIELD_TEAM')
  @ApiOperation({ operationId: 'trips_cancel', summary: 'Batalkan perjalanan tanpa pengambilan' })
  @ApiOkResponse({ type: TripResponse })
  async cancel(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelTripDto,
  ): Promise<TripResponse> {
    return { data: await this.trips.cancel(actor, id, dto) };
  }

  @Post(':id/confirm')
  @HttpCode(200)
  @Roles('FIELD_TEAM')
  @ApiOperation({ operationId: 'trips_confirm', summary: 'Anggota mengonfirmasi ringkasan perjalanan' })
  @ApiOkResponse({ type: TripResponse })
  async confirm(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConfirmTripDto,
  ): Promise<TripResponse> {
    return { data: await this.trips.confirm(actor, id, dto) };
  }

  @Post(':id/keeper-confirm')
  @HttpCode(200)
  @Roles('FIELD_TEAM')
  @ApiOperation({
    operationId: 'trips_keeperConfirm',
    summary: 'Penyimpan kas menyatakan kas sudah diterima',
  })
  @ApiOkResponse({ type: TripResponse })
  async keeperConfirm(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<TripResponse> {
    return { data: await this.trips.keeperConfirm(actor, id) };
  }
}

/** Pekerjaan berkala: batas waktu konfirmasi anggota (FR-TRIP-009). */
@Processor(TRIPS_QUEUE)
export class TripsWorker extends WorkerHost implements OnApplicationBootstrap {
  constructor(
    private readonly trips: TripsService,
    @InjectQueue(TRIPS_QUEUE) private readonly queue: Queue,
  ) {
    super();
  }

  async onApplicationBootstrap() {
    if (process.env.JEJAK_TEST === '1') return;
    await this.queue.upsertJobScheduler(
      'confirm-timeout',
      { every: 15 * 60_000 },
      { name: 'confirm-timeout' },
    );
  }

  async process() {
    await this.trips.expireConfirmations();
  }
}

@Module({
  imports: [MediaModule, BullModule.registerQueue({ name: TRIPS_QUEUE })],
  controllers: [TripsController],
  providers: [TripsService, TripsWorker],
  exports: [TripsService],
})
export class TripsModule {}
