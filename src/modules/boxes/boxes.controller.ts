import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentActor, Platforms, Roles } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import { BoxesService } from './boxes.service';
import {
  AddPhotoDto,
  BoxHistoryResponse,
  BoxPageResponse,
  BoxQuery,
  BoxResponse,
  BoxStatsResponse,
  ChangeStatusDto,
  CreateBoxDto,
  DuplicateQuery,
  DuplicateResponse,
  MapQuery,
  MapResponse,
  QrSheetDto,
  UpdateBoxDto,
} from './dto/boxes.dto';
import { qrSheetPdf } from './qr-sheet';

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  // Cegah formula injection saat dibuka di Excel.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n;]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

@ApiTags('boxes')
@ApiBearerAuth()
@Controller('boxes')
export class BoxesController {
  constructor(private readonly boxes: BoxesService) {}

  @Get()
  @ApiOperation({ operationId: 'boxes_list', summary: 'Daftar kotak (filter + kursor)' })
  @ApiOkResponse({ type: BoxPageResponse })
  list(@Query() q: BoxQuery): Promise<BoxPageResponse> {
    return this.boxes.list(q);
  }

  @Get('map')
  @ApiOperation({ operationId: 'boxes_map', summary: 'Titik kotak untuk peta' })
  @ApiOkResponse({ type: MapResponse })
  map(@Query() q: MapQuery): Promise<MapResponse> {
    return this.boxes.map(q);
  }

  @Get('stats')
  @ApiOperation({ operationId: 'boxes_stats', summary: 'Progres pendataan kotak' })
  @ApiOkResponse({ type: BoxStatsResponse })
  async stats(): Promise<BoxStatsResponse> {
    return { data: await this.boxes.stats() };
  }

  @Get('duplicates')
  @Roles('SUPER_ADMIN', 'FIELD_TEAM')
  @ApiOperation({ operationId: 'boxes_duplicates', summary: 'Kotak aktif di sekitar titik (cek duplikat)' })
  @ApiOkResponse({ type: DuplicateResponse })
  async duplicates(@Query() q: DuplicateQuery): Promise<DuplicateResponse> {
    return this.boxes.duplicateCheck(q.lat, q.lng, q.excludeId);
  }

  @Get('export.csv')
  @Roles('SUPER_ADMIN')
  @Platforms('WEB')
  @ApiOperation({ operationId: 'boxes_exportCsv', summary: 'Export daftar kotak (CSV)' })
  @ApiProduces('text/csv')
  async exportCsv(@Query() q: BoxQuery, @Res() res: Response) {
    const rows = (await this.boxes.forSheet(undefined, q.areaId)).filter(
      (b) => !q.status || b.status === q.status,
    );
    const head = [
      'kode',
      'nama_tempat',
      'area',
      'status',
      'status_data',
      'lat',
      'lng',
      'alamat',
      'kelurahan',
      'kecamatan',
      'kota',
      'patokan',
      'pic',
      'hp_pic',
      'didata_oleh',
      'dibuat',
    ];
    const lines = rows.map((b) =>
      [
        b.code,
        b.placeName,
        b.area.code,
        b.status,
        b.dataStatus,
        b.lat,
        b.lng,
        b.address,
        b.village,
        b.district,
        b.city,
        b.landmark,
        b.picName,
        b.picPhone,
        b.creator.fullName,
        b.createdAt.toISOString(),
      ]
        .map(csvCell)
        .join(','),
    );
    res
      .type('text/csv; charset=utf-8')
      .attachment('kotak-amal.csv')
      .send(`\uFEFF${[head.join(','), ...lines].join('\r\n')}\r\n`);
  }

  @Post('qr-sheet')
  @HttpCode(200)
  @Roles('SUPER_ADMIN')
  @Platforms('WEB')
  @ApiOperation({ operationId: 'boxes_qrSheet', summary: 'PDF stiker QR (3 × 7 per A4)' })
  @ApiProduces('application/pdf')
  async qrSheet(@Body() dto: QrSheetDto, @Res() res: Response) {
    const boxes = await this.boxes.forSheet(dto.boxIds, dto.areaId);
    res
      .type('application/pdf')
      .attachment('stiker-qr-kotak.pdf')
      .send(await qrSheetPdf(boxes));
  }

  @Post()
  @Roles('SUPER_ADMIN', 'FIELD_TEAM')
  @ApiOperation({ operationId: 'boxes_create', summary: 'Tambah kotak (id dari klien, idempoten)' })
  @ApiOkResponse({ type: BoxResponse, description: '201 baru dibuat, 200 bila id yang sama dikirim ulang' })
  async create(
    @CurrentActor() actor: Actor,
    @Body() dto: CreateBoxDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BoxResponse> {
    const { box, created } = await this.boxes.create(actor, dto);
    res.status(created ? 201 : 200);
    return { data: box };
  }

  @Get(':id')
  @ApiOperation({ operationId: 'boxes_get', summary: 'Detail kotak' })
  @ApiOkResponse({ type: BoxResponse })
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<BoxResponse> {
    return { data: await this.boxes.get(id) };
  }

  @Patch(':id')
  @Roles('SUPER_ADMIN', 'FIELD_TEAM')
  @ApiOperation({ operationId: 'boxes_update', summary: 'Ubah data / lokasi kotak' })
  @ApiOkResponse({ type: BoxResponse })
  async update(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateBoxDto,
  ): Promise<BoxResponse> {
    return { data: await this.boxes.update(actor, id, dto) };
  }

  @Post(':id/status')
  @HttpCode(200)
  @Roles('SUPER_ADMIN', 'FIELD_TEAM')
  @ApiOperation({ operationId: 'boxes_changeStatus', summary: 'Ubah status kotak (catatan wajib)' })
  @ApiOkResponse({ type: BoxResponse })
  async changeStatus(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeStatusDto,
  ): Promise<BoxResponse> {
    return { data: await this.boxes.changeStatus(actor, id, dto.status, dto.note) };
  }

  @Post(':id/verify')
  @HttpCode(200)
  @Roles('SUPER_ADMIN')
  @Platforms('WEB')
  @ApiOperation({ operationId: 'boxes_verify', summary: 'Tandai data kotak terverifikasi' })
  @ApiOkResponse({ type: BoxResponse })
  async verify(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string): Promise<BoxResponse> {
    return { data: await this.boxes.verify(actor, id) };
  }

  @Post(':id/photos')
  @HttpCode(200)
  @Roles('SUPER_ADMIN', 'FIELD_TEAM')
  @ApiOperation({ operationId: 'boxes_addPhoto', summary: 'Tambah / ganti foto kotak' })
  @ApiOkResponse({ type: BoxResponse })
  async addPhoto(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddPhotoDto,
  ): Promise<BoxResponse> {
    return { data: await this.boxes.addPhoto(actor, id, dto) };
  }

  @Delete(':id/photos/:photoId')
  @Roles('SUPER_ADMIN', 'FIELD_TEAM')
  @ApiOperation({
    operationId: 'boxes_deactivatePhoto',
    summary: 'Nonaktifkan foto opsional (tidak dihapus)',
  })
  @ApiOkResponse({ type: BoxResponse })
  async deactivatePhoto(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('photoId', ParseUUIDPipe) photoId: string,
  ): Promise<BoxResponse> {
    return { data: await this.boxes.deactivatePhoto(actor, id, photoId) };
  }

  @Get(':id/history')
  @ApiOperation({ operationId: 'boxes_history', summary: 'Riwayat perubahan kotak' })
  @ApiOkResponse({ type: BoxHistoryResponse })
  async history(@Param('id', ParseUUIDPipe) id: string): Promise<BoxHistoryResponse> {
    return { data: await this.boxes.history(id) };
  }
}
