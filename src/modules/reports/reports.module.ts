import { BullModule, InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import {
  Body,
  Controller,
  Get,
  Injectable,
  Logger,
  Module,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsOptional, IsUUID, Matches, ValidateIf } from 'class-validator';
import type { Job, Queue } from 'bullmq';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { uuidv7 } from '../../common/ids/uuidv7';
import { CurrentActor, Roles } from '../../common/auth/access';
import { type Actor, actingMode } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { Idempotent } from '../../common/idempotency/idempotency.interceptor';
import { formatRupiah as rupiah } from '../../common/money/rupiah';
import { CursorQuery, pageArgs, toPage } from '../../common/pagination/pagination';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import type { ReportJob } from '../../generated/prisma/client';
import { DashboardModule, DashboardService } from '../dashboard/dashboard.module';
import {
  type ChainData,
  type MonthlyData,
  chainPdf,
  monthLabel,
  monthlyPdf,
  monthlyXlsx,
  roleLabel,
  wibDate,
} from './report-render';

export const REPORTS_QUEUE = 'reports';
const DOWNLOAD_TTL_SECONDS = 15 * 60; // FR-RPT-002

/** Laporan yang tersedia di Fase 2c (PRD §15 v1.0: laporan bulanan dasar). R03–R07 menyusul di Fase 3. */
const SUPPORTED: Record<string, readonly ('PDF' | 'XLSX')[]> = { R01: ['PDF', 'XLSX'], R02: ['PDF'] };

// ---------------------------------------------------------------------------
// DTO
// ---------------------------------------------------------------------------

export class CreateReportDto {
  @ApiProperty({ enum: ['R01', 'R02'] }) @IsIn(['R01', 'R02']) type!: 'R01' | 'R02';
  @ApiProperty({ enum: ['PDF', 'XLSX'] }) @IsIn(['PDF', 'XLSX']) format!: 'PDF' | 'XLSX';
  @ApiPropertyOptional({ description: 'R01: bulan laporan, format YYYY-MM', example: '2026-12' })
  @ValidateIf((o: CreateReportDto) => o.type === 'R01')
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'Bulan harus berformat YYYY-MM' })
  month?: string;
  @ApiPropertyOptional({ description: 'R02: id batch' })
  @ValidateIf((o: CreateReportDto) => o.type === 'R02')
  @IsUUID()
  batchId?: string;
}

export class ReportJobDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ['R01', 'R02', 'R03', 'R04', 'R05', 'R06', 'R07'] }) type!: string;
  @ApiProperty({ enum: ['PDF', 'XLSX'] }) format!: string;
  @ApiProperty({ description: 'Judul laporan untuk ditampilkan' }) title!: string;
  @ApiProperty({ enum: ['QUEUED', 'PROCESSING', 'DONE', 'FAILED'] }) status!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) errorMessage!: string | null;
  @ApiProperty() createdAt!: Date;
  @ApiPropertyOptional({ type: Date, nullable: true }) finishedAt!: Date | null;
}

export class ReportJobResponse {
  @ApiProperty({ type: ReportJobDto }) data!: ReportJobDto;
}

export class ReportJobPageResponse {
  @ApiProperty({ type: [ReportJobDto] }) data!: ReportJobDto[];
  @ApiPropertyOptional({ type: String, nullable: true }) nextCursor!: string | null;
}

export class ReportDownloadDto {
  @ApiProperty() url!: string;
  @ApiProperty() expiresAt!: Date;
  @ApiProperty() fileName!: string;
}

export class ReportDownloadResponse {
  @ApiProperty({ type: ReportDownloadDto }) data!: ReportDownloadDto;
}

export class ReportQuery extends CursorQuery {
  @ApiPropertyOptional({ enum: ['R01', 'R02'] }) @IsOptional() @IsIn(['R01', 'R02']) type?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() @Type(() => String) batchId?: string;
}

type Params = { month?: string; batchId?: string; batchCode?: string };

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

const wibStart = (d: string) => new Date(`${d}T00:00:00+07:00`);
const brief = { select: { fullName: true, role: true } } as const;

@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly dashboard: DashboardService,
    private readonly config: ConfigService,
    @InjectQueue(REPORTS_QUEUE) private readonly queue: Queue,
  ) {}

  private title(j: Pick<ReportJob, 'type' | 'params'>) {
    const p = j.params as Params;
    if (j.type === 'R01') return `Laporan bulanan ${monthLabel(p.month!)}`;
    if (j.type === 'R02') return `Rantai serah terima ${p.batchCode ?? ''}`.trim();
    return j.type;
  }

  private fileName(j: Pick<ReportJob, 'type' | 'params' | 'format'>) {
    const p = j.params as Params;
    const ext = j.format === 'PDF' ? 'pdf' : 'xlsx';
    if (j.type === 'R01') return `laporan-bulanan-${p.month}.${ext}`;
    return `rantai-serah-terima-${p.batchCode}.${ext}`;
  }

  private dto(j: ReportJob): ReportJobDto {
    return {
      id: j.id,
      type: j.type,
      format: j.format,
      title: this.title(j),
      status: j.status,
      errorMessage: j.errorMessage,
      createdAt: j.createdAt,
      finishedAt: j.finishedAt,
    };
  }

  /** FR-RPT-001/002: catat permintaan lalu kerjakan di antrean. */
  async create(actor: Actor, dto: CreateReportDto) {
    if (!SUPPORTED[dto.type].includes(dto.format))
      throw new AppError('VALIDATION_ERROR', { fields: ['Laporan ini hanya tersedia dalam PDF'] });
    let params: Params;
    if (dto.type === 'R01') {
      const today = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 7);
      if (dto.month! > today)
        throw new AppError('VALIDATION_ERROR', { fields: ['Bulan laporan belum berjalan'] });
      params = { month: dto.month };
    } else {
      const b = await this.prisma.batch.findUnique({ where: { id: dto.batchId }, select: { code: true } });
      if (!b) throw new AppError('NOT_FOUND');
      params = { batchId: dto.batchId, batchCode: b.code };
    }
    const job = await this.prisma.$transaction(async (tx) => {
      const j = await tx.reportJob.create({
        data: {
          type: dto.type,
          format: dto.format,
          params,
          requestedBy: actor.userId,
          actingMode: actingMode(actor),
        },
      });
      await this.audit.log(
        actor,
        {
          action: 'REPORT_REQUESTED',
          entityType: 'report_job',
          entityId: j.id,
          after: { type: j.type, format: j.format, params },
        },
        tx,
      );
      return j;
    });
    await this.queue.add(
      'generate',
      { id: job.id },
      { jobId: `report-${job.id}`, attempts: 3, backoff: { type: 'exponential', delay: 5_000 } },
    );
    return this.dto(job);
  }

  /** Riwayat laporan milik pemohon (FR-RPT-002). */
  async list(actor: Actor, q: ReportQuery) {
    const where = {
      requestedBy: actor.userId,
      ...(q.type ? { type: q.type as 'R01' | 'R02' } : {}),
      ...(q.batchId ? { params: { path: ['batchId'], equals: q.batchId } } : {}),
    };
    const rows = await this.prisma.reportJob.findMany(pageArgs(q, where));
    return toPage(
      rows.map((r) => this.dto(r)),
      q,
    );
  }

  async get(actor: Actor, id: string) {
    return this.dto(await this.own(actor, id));
  }

  /** Tautan unduh berlaku 15 menit dan dicatat di audit (FR-RPT-002, FR-AUD-001). */
  async download(actor: Actor, id: string) {
    const j = await this.own(actor, id);
    if (j.status !== 'DONE' || !j.resultMediaId) throw new AppError('REPORT_NOT_READY');
    const media = await this.prisma.media.findUniqueOrThrow({ where: { id: j.resultMediaId } });
    const fileName = this.fileName(j);
    await this.audit.log(actor, {
      action: 'REPORT_DOWNLOADED',
      entityType: 'report_job',
      entityId: id,
      after: { type: j.type, format: j.format, sha256: media.sha256 },
    });
    return {
      url: await this.storage.presignGet(media.r2Key, DOWNLOAD_TTL_SECONDS, fileName),
      expiresAt: new Date(Date.now() + DOWNLOAD_TTL_SECONDS * 1000),
      fileName,
    };
  }

  private async own(actor: Actor, id: string) {
    const j = await this.prisma.reportJob.findUnique({ where: { id } });
    // Laporan orang lain diperlakukan tidak ada, supaya id tidak bisa ditebak-tebak.
    if (!j || j.requestedBy !== actor.userId) throw new AppError('NOT_FOUND');
    return j;
  }

  /** Dikerjakan worker. Aman diulang: laporan yang sudah DONE tidak dibuat lagi. */
  async process(id: string) {
    const claimed = await this.prisma.reportJob.updateMany({
      where: {
        id,
        OR: [
          { status: { in: ['QUEUED', 'FAILED'] } },
          // Worker yang mati di tengah jalan: ambil alih setelah 5 menit.
          { status: 'PROCESSING', startedAt: { lt: new Date(Date.now() - 5 * 60_000) } },
        ],
      },
      data: { status: 'PROCESSING', startedAt: new Date(), errorMessage: null },
    });
    if (!claimed.count) return;
    const j = await this.prisma.reportJob.findUniqueOrThrow({ where: { id } });
    try {
      const p = j.params as Params;
      const at = new Date();
      let file: Buffer;
      if (j.type === 'R01') {
        const data = await this.monthly(p.month!, at);
        file = j.format === 'PDF' ? await monthlyPdf(data) : await monthlyXlsx(data);
      } else {
        file = await chainPdf(await this.chain(p.batchId!, at));
      }
      const sha256 = createHash('sha256').update(file).digest('hex');
      const mediaId = uuidv7();
      const mime =
        j.format === 'PDF'
          ? 'application/pdf'
          : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      const key = `reports/${at.getUTCFullYear()}/${String(at.getUTCMonth() + 1).padStart(2, '0')}/${j.type}-${mediaId}.${j.format === 'PDF' ? 'pdf' : 'xlsx'}`;
      await this.storage.put(key, file, mime);
      await this.prisma.$transaction(async (tx) => {
        await tx.media.create({
          data: {
            id: mediaId,
            r2Key: key,
            mime,
            sizeBytes: file.length,
            sha256,
            source: 'SYSTEM',
            purpose: 'REPORT',
            status: 'READY',
            uploadedBy: j.requestedBy,
            capturedAt: at,
          },
        });
        await tx.reportJob.update({
          where: { id },
          data: { status: 'DONE', resultMediaId: mediaId, finishedAt: new Date() },
        });
      });
    } catch (e) {
      this.logger.error(`laporan ${id} gagal: ${(e as Error).message}`);
      await this.prisma.reportJob.update({
        where: { id },
        data: {
          status: 'FAILED',
          errorMessage: 'Laporan gagal dibuat. Coba buat ulang.',
          finishedAt: new Date(),
        },
      });
      throw e;
    }
  }

  /** R01 (FR-RPT-005): angka ringkasan sama dengan dashboard untuk rentang bulan itu. */
  async monthly(month: string, generatedAt: Date): Promise<MonthlyData> {
    const from = `${month}-01`;
    const [y, m] = month.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const to = `${month}-${String(last).padStart(2, '0')}`;
    const start = wibStart(from);
    const end = new Date(wibStart(to).getTime() + 86_400_000);
    const s = await this.dashboard.summary({ from, to });
    const big = (n: number) => BigInt(n);

    const batches = await this.prisma.batch.findMany({
      where: { countedAt: { gte: start, lt: end } },
      orderBy: { countedAt: 'asc' },
      select: {
        code: true,
        countedAt: true,
        boxCount: true,
        countedAmount: true,
        currentAmount: true,
        status: true,
        holder: brief,
        depositItems: {
          where: { bankDeposit: { status: { not: 'NEEDS_REVISION' } } },
          select: { bankDeposit: { select: { code: true, bankAccount: { select: { bankName: true } } } } },
          take: 1,
        },
      },
    });
    const discrepancies = await this.prisma.handover.findMany({
      where: { status: 'ACCEPTED_WITH_DISCREPANCY', respondedAt: { gte: start, lt: end } },
      orderBy: { respondedAt: 'asc' },
      select: {
        code: true,
        respondedAt: true,
        totalAmount: true,
        receivedTotalAmount: true,
        reason: true,
        giver: brief,
        receiver: brief,
      },
    });

    return {
      month,
      generatedAt,
      summary: {
        tripCount: s.tripCount,
        pickupCount: s.pickupCount,
        counted: big(s.countedTotal),
        received: big(s.receivedTotal),
        deposited: big(s.depositedTotal),
        verified: big(s.verifiedTotal),
        discrepancy: big(s.discrepancyTotal),
        inTransit: big(s.inTransitTotal),
      },
      batches: batches.map((b) => {
        const d = b.depositItems[0]?.bankDeposit;
        return {
          code: b.code,
          countedAt: b.countedAt,
          boxCount: b.boxCount,
          counted: b.countedAmount,
          current: b.currentAmount,
          holder: b.holder.fullName,
          holderRole: b.holder.role,
          status: b.status,
          deposit: d ? `${d.code} · ${d.bankAccount.bankName}` : null,
        };
      }),
      discrepancies: discrepancies.map((h) => ({
        code: h.code,
        at: h.respondedAt!,
        giver: h.giver.fullName,
        receiver: h.receiver.fullName,
        given: h.totalAmount,
        received: h.receivedTotalAmount ?? h.totalAmount,
        reason: h.reason,
      })),
    };
  }

  /** R02: timeline lengkap + foto + tanda terima untuk satu batch. */
  async chain(batchId: string, generatedAt: Date): Promise<ChainData> {
    const b = await this.prisma.batch.findUniqueOrThrow({
      where: { id: batchId },
      include: {
        holder: brief,
        counter: brief,
        witness: brief,
        countingPhoto: true,
        trips: { include: { trip: { include: { tripHolder: brief } } } },
        handoverItems: {
          include: {
            handover: { include: { giver: brief, receiver: brief, givePhoto: true, receivePhoto: true } },
          },
        },
        depositItems: {
          include: {
            bankDeposit: { include: { bankAccount: true, creator: brief, verifier: brief, slip: true } },
          },
        },
      },
    });
    const photo = async (m: { r2Key: string } | null | undefined) => {
      if (!m) return [];
      try {
        const raw = await this.storage.get(m.r2Key);
        return [
          await sharp(raw).rotate().resize(480, 480, { fit: 'inside' }).jpeg({ quality: 70 }).toBuffer(),
        ];
      } catch (e) {
        this.logger.warn(`foto laporan tidak terbaca: ${(e as Error).message}`);
        return [];
      }
    };
    const who = (u: { fullName: string; role: string }) => `${u.fullName} (${roleLabel(u.role)})`;
    const web = (this.config.get<string>('PUBLIC_WEB_URL') ?? 'http://localhost:3001').replace(/\/$/, '');
    const events: ChainData['events'] = [];

    for (const { trip: t } of b.trips) {
      if (!t.endedAt) continue;
      events.push({
        at: t.endedAt,
        title: `Perjalanan ${t.code} selesai`,
        lines: [`${t.tripHolder.fullName} · ${t.pickupCount} kotak`],
        photos: [],
      });
    }
    events.push({
      at: b.countedAt,
      title: `Dihitung ${rupiah(b.countedAmount)}`,
      lines: [
        `Oleh ${who(b.counter)} · ${b.boxCount} kotak`,
        ...(b.witness ? [`Disaksikan ${who(b.witness)}`] : []),
      ],
      photos: await photo(b.countingPhoto),
    });

    const handovers = b.handoverItems
      .map((i) => ({ ...i.handover, given: i.amountGiven, received: i.amountReceived }))
      .filter((h) => ['ACCEPTED', 'ACCEPTED_WITH_DISCREPANCY', 'REJECTED'].includes(h.status));
    for (const h of handovers) {
      const rejected = h.status === 'REJECTED';
      const discrepancy = h.status === 'ACCEPTED_WITH_DISCREPANCY';
      events.push({
        at: h.respondedAt ?? h.givenAt,
        warn: rejected || discrepancy || h.isDistanceFlagged,
        title: rejected ? `Serah terima ditolak · ${h.code}` : `Diserahkan · ${h.code}`,
        lines: [
          `Dari ${who(h.giver)} ke ${who(h.receiver)}`,
          rejected
            ? `Nominal ${rupiah(h.given)} · dana tetap di pemberi`
            : discrepancy
              ? `Diserahkan ${rupiah(h.given)} · diterima ${rupiah(h.received ?? h.given)}`
              : `Nominal ${rupiah(h.given)} · diterima sesuai`,
          ...(h.reason ? [`Alasan: ${h.reason}`] : []),
          ...(h.giverReceiverDistanceM !== null
            ? [
                `Jarak pemberi–penerima ${Math.round(h.giverReceiverDistanceM)} m${h.isDistanceFlagged ? ' (melebihi batas)' : ''}`,
              ]
            : []),
          'Kode keamanan diverifikasi kedua pihak',
          ...(h.receiptSha256 ? [`Tanda terima: ${web}/v/${h.id}`, `SHA-256 ${h.receiptSha256}`] : []),
        ],
        photos: [...(await photo(h.givePhoto)), ...(await photo(h.receivePhoto))],
      });
    }

    for (const { bankDeposit: d, amount } of b.depositItems) {
      events.push({
        at: d.createdAt,
        title: `Disetor ke ${d.bankAccount.bankName} · ${d.code}`,
        lines: [
          `Oleh ${who(d.creator)} · ${rupiah(amount)} untuk setoran ini (total slip ${rupiah(d.amount)})`,
          `Tanggal setor ${wibDate(d.depositedAt)} · rekening ${d.bankAccount.accountNumber}`,
          ...(d.differenceReason ? [`Alasan selisih: ${d.differenceReason}`] : []),
        ],
        photos: await photo(d.slip),
      });
      if (d.status === 'VERIFIED' && d.verifiedAt && d.verifier)
        events.push({
          at: d.verifiedAt,
          title: 'Setoran terverifikasi',
          lines: [`Oleh ${who(d.verifier)}`],
          photos: [],
        });
      if (d.status === 'NEEDS_REVISION' && d.verifiedAt)
        events.push({
          at: d.verifiedAt,
          warn: true,
          title: 'Setoran perlu perbaikan',
          lines: [
            ...(d.verifier ? [`Oleh ${who(d.verifier)}`] : []),
            ...(d.revisionReason ? [`Alasan: ${d.revisionReason}`] : []),
          ],
          photos: [],
        });
    }
    events.sort((a, c) => a.at.getTime() - c.at.getTime());

    return {
      generatedAt,
      code: b.code,
      status: b.status,
      counted: b.countedAmount,
      current: b.currentAmount,
      holder: b.holder.fullName,
      holderRole: b.holder.role,
      events,
    };
  }
}

// ---------------------------------------------------------------------------
// HTTP + worker
// ---------------------------------------------------------------------------

@ApiTags('reports')
@ApiBearerAuth()
@Controller('reports')
@Roles('SUPER_ADMIN', 'TREASURER')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Post()
  @Idempotent()
  @ApiOperation({ operationId: 'reports_create', summary: 'Minta laporan (dibuat di antrean)' })
  @ApiOkResponse({ type: ReportJobResponse })
  async create(@CurrentActor() actor: Actor, @Body() dto: CreateReportDto): Promise<ReportJobResponse> {
    return { data: await this.reports.create(actor, dto) };
  }

  @Get()
  @ApiOperation({ operationId: 'reports_list', summary: 'Riwayat laporan saya' })
  @ApiOkResponse({ type: ReportJobPageResponse })
  list(@CurrentActor() actor: Actor, @Query() q: ReportQuery): Promise<ReportJobPageResponse> {
    return this.reports.list(actor, q);
  }

  @Get(':id')
  @ApiOperation({ operationId: 'reports_get', summary: 'Status laporan' })
  @ApiOkResponse({ type: ReportJobResponse })
  async get(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ReportJobResponse> {
    return { data: await this.reports.get(actor, id) };
  }

  @Post(':id/download')
  @ApiOperation({ operationId: 'reports_download', summary: 'Tautan unduh laporan (15 menit)' })
  @ApiOkResponse({ type: ReportDownloadResponse })
  async download(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ReportDownloadResponse> {
    return { data: await this.reports.download(actor, id) };
  }
}

@Processor(REPORTS_QUEUE)
export class ReportsWorker extends WorkerHost {
  constructor(private readonly reports: ReportsService) {
    super();
  }

  async process(job: Job<{ id: string }>) {
    if (job.name === 'generate') return this.reports.process(job.data.id);
  }
}

@Module({
  imports: [DashboardModule, BullModule.registerQueue({ name: REPORTS_QUEUE })],
  controllers: [ReportsController],
  providers: [ReportsService, ReportsWorker],
  exports: [ReportsService],
})
export class ReportsModule {}
