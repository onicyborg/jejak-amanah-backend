import {
  Body,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Module,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentActor, Platforms, Roles } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { uuidv7 } from '../../common/ids/uuidv7';
import { Idempotent } from '../../common/idempotency/idempotency.interceptor';
import { fromApiAmount, toApiAmount } from '../../common/money/rupiah';
import { pageArgs, toPage } from '../../common/pagination/pagination';
import { PrismaService, type Tx } from '../../common/prisma/prisma.service';
import { CodeSequenceService } from '../../common/sequences/code-sequence.service';
import { TotpService } from '../../common/totp/totp.service';
import type { Prisma } from '../../generated/prisma/client';
import { rupiah } from '../handovers/receipt-pdf';
import { MediaModule } from '../media/media.module';
import { MediaService } from '../media/media.service';
import { NotificationsService } from '../notifications/notifications.module';
import {
  BankAccountListResponse,
  BankAccountResponse,
  type BankDepositDto,
  BankDepositPageResponse,
  BankDepositQuery,
  BankDepositResponse,
  CreateBankAccountDto,
  CreateBankDepositDto,
  UpdateBankAccountDto,
  VerifyBankDepositDto,
} from './bank.dto';

const brief = { select: { id: true, fullName: true, nickname: true, role: true } } as const;
const accountSelect = {
  id: true,
  bankName: true,
  accountNumber: true,
  accountHolder: true,
  isActive: true,
} as const;
const depositInclude = {
  bankAccount: { select: accountSelect },
  creator: brief,
  verifier: brief,
  items: { include: { batch: { select: { code: true } } }, orderBy: { id: 'asc' } },
} as const;
type DepositRow = Prisma.BankDepositGetPayload<{ include: typeof depositInclude }>;

const toDepositDto = (d: DepositRow): BankDepositDto => ({
  id: d.id,
  code: d.code,
  status: d.status,
  bankAccount: d.bankAccount,
  createdBy: d.creator,
  depositedAt: d.depositedAt.toISOString().slice(0, 10),
  amount: toApiAmount(d.amount),
  batchesTotal: toApiAmount(d.batchesTotal),
  differenceReason: d.differenceReason,
  slipMediaId: d.slipMediaId,
  mutationMediaId: d.mutationMediaId,
  note: d.note,
  verifiedBy: d.verifier,
  verifiedAt: d.verifiedAt,
  revisionReason: d.revisionReason,
  createdAt: d.createdAt,
  items: d.items.map((i) => ({ batchId: i.batchId, batchCode: i.batch.code, amount: toApiAmount(i.amount) })),
});

/** Master rekening tujuan (F-BNK-01, FR-MST). */
@Injectable()
export class BankAccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  list(includeInactive: boolean) {
    return this.prisma.bankAccount.findMany({
      where: includeInactive ? {} : { isActive: true },
      select: accountSelect,
      orderBy: [{ isActive: 'desc' }, { bankName: 'asc' }],
    });
  }

  async create(actor: Actor, dto: CreateBankAccountDto) {
    return this.prisma.$transaction(async (tx) => {
      const a = await tx.bankAccount.create({
        data: { ...dto, accountNumber: dto.accountNumber.replace(/[ .-]/g, '') },
        select: accountSelect,
      });
      await this.audit.log(
        actor,
        { action: 'BANK_ACCOUNT_CREATED', entityType: 'bank_account', entityId: a.id, after: a },
        tx,
      );
      return a;
    });
  }

  async update(actor: Actor, id: string, dto: UpdateBankAccountDto) {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.bankAccount.findUnique({ where: { id }, select: accountSelect });
      if (!before) throw new AppError('NOT_FOUND');
      const a = await tx.bankAccount.update({
        where: { id },
        data: {
          ...dto,
          ...(dto.accountNumber ? { accountNumber: dto.accountNumber.replace(/[ .-]/g, '') } : {}),
        },
        select: accountSelect,
      });
      await this.audit.log(
        actor,
        { action: 'BANK_ACCOUNT_UPDATED', entityType: 'bank_account', entityId: id, before, after: a },
        tx,
      );
      return a;
    });
  }
}

interface LockedBatch {
  id: string;
  code: string;
  holder_id: string;
  status: string;
  current_amount: bigint;
}

/** Setoran bank dan verifikasinya (SRS §5.5, FR-BNK-001..003, BR-18..21). */
@Injectable()
export class BankDepositsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly codes: CodeSequenceService,
    private readonly totp: TotpService,
    private readonly media: MediaService,
    private readonly notifications: NotificationsService,
  ) {}

  async create(actor: Actor, dto: CreateBankDepositDto) {
    const batchIds = [...new Set(dto.batchIds)].sort();
    const amount = fromApiAmount(dto.amount);
    const id = uuidv7();
    let pushIds: string[] = [];

    await this.prisma.$transaction(
      async (tx) => {
        const batches = await this.lockBatches(tx, batchIds);
        if (batches.length !== batchIds.length) throw new AppError('NOT_FOUND', { entity: 'batch' });
        for (const b of batches) {
          if (b.holder_id !== actor.userId) throw new AppError('HANDOVER_NOT_HOLDER', { batchId: b.id }); // BR-18
          if (b.status === 'IN_HANDOVER') throw new AppError('BATCH_IN_HANDOVER', { batchId: b.id });
          if (b.status !== 'HELD')
            throw new AppError('VALIDATION_ERROR', { fields: [`Setoran ${b.code} sudah disetor ke bank`] });
        }
        const account = await tx.bankAccount.findFirst({ where: { id: dto.bankAccountId, isActive: true } });
        if (!account) throw new AppError('VALIDATION_ERROR', { fields: ['Rekening tujuan tidak aktif'] });

        const total = batches.reduce((s, b) => s + b.current_amount, 0n);
        const reason = dto.differenceReason?.trim() || null;
        if (amount !== total && !reason)
          throw new AppError('REASON_REQUIRED', { batchesTotal: toApiAmount(total) }); // BR-20

        await this.media.assertUsable(tx, actor, dto.slipMediaId, 'BANK_SLIP'); // BR-19, kamera
        await this.media.assertUsable(tx, actor, dto.mutationMediaId, 'BANK_MUTATION'); // BR-19, galeri boleh
        await this.totp.verify(tx, actor, actor.userId, dto.totpCode); // BR-11/12

        const now = new Date();
        const code = await this.codes.next(tx, 'BNK', now);
        await tx.bankDeposit.create({
          data: {
            id,
            code,
            bankAccountId: account.id,
            createdBy: actor.userId,
            depositedAt: new Date(`${dto.depositedAt}T00:00:00Z`),
            amount,
            batchesTotal: total,
            differenceReason: amount === total ? null : reason,
            slipMediaId: dto.slipMediaId,
            mutationMediaId: dto.mutationMediaId,
            creatorTotpVerifiedAt: now,
            note: dto.note?.trim() || null,
            items: { create: batches.map((b) => ({ batchId: b.id, amount: b.current_amount })) },
          },
        });
        await tx.batch.updateMany({ where: { id: { in: batchIds } }, data: { status: 'DEPOSITED' } }); // FR-BNK-002
        await tx.batchCustodyEvent.createMany({
          data: batches.map((b) => ({
            batchId: b.id,
            event: 'BANK_DEPOSITED' as const,
            fromUserId: actor.userId,
            amountBefore: b.current_amount,
            amountAfter: b.current_amount,
            bankDepositId: id,
          })),
        });
        await this.audit.log(
          actor,
          {
            action: 'BANK_DEPOSIT_CREATED',
            entityType: 'bank_deposit',
            entityId: id,
            after: {
              code,
              amount: amount.toString(),
              batchesTotal: total.toString(),
              batchIds,
              bankAccountId: account.id,
            },
          },
          tx,
        );
        const admins = await this.notifications.usersWithRole(tx, ['SUPER_ADMIN']);
        pushIds = await this.notifications.notify(
          tx,
          admins.filter((u) => u !== actor.userId),
          {
            type: 'DEPOSIT_CREATED',
            title: `Setoran bank ${code} menunggu verifikasi`,
            body: `${rupiah(amount)} ke ${account.bankName}. Cocokkan dengan mutasi rekening.`,
            deepLink: `/setoran-bank/${id}`,
            data: { bankDepositId: id },
          },
        );
      },
      { timeout: 15_000 },
    );
    await this.notifications.push(pushIds);
    return this.get(id);
  }

  async verify(actor: Actor, id: string, dto: VerifyBankDepositDto) {
    const reason = dto.reason?.trim() || null;
    if (dto.decision === 'REVISE' && !reason) throw new AppError('REASON_REQUIRED');
    let pushIds: string[] = [];

    await this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM bank_deposits WHERE id = ${id}::uuid FOR UPDATE`;
        if (!rows.length) throw new AppError('NOT_FOUND');
        const d = await tx.bankDeposit.findUniqueOrThrow({ where: { id }, include: { items: true } });
        if (d.createdBy === actor.userId) throw new AppError('SELF_VERIFICATION_FORBIDDEN'); // BR-21
        if (d.status !== 'PENDING_VERIFICATION') throw new AppError('DEPOSIT_ALREADY_VERIFIED');
        await this.totp.verify(tx, actor, actor.userId, dto.totpCode); // BR-11/12

        const now = new Date();
        const batchIds = d.items.map((i) => i.batchId).sort();
        const batches = await this.lockBatches(tx, batchIds);
        const verified = dto.decision === 'VERIFY';
        await tx.bankDeposit.update({
          where: { id },
          data: verified
            ? { status: 'VERIFIED', verifiedBy: actor.userId, verifiedAt: now, verifierTotpVerifiedAt: now }
            : {
                status: 'NEEDS_REVISION',
                verifiedBy: actor.userId,
                verifiedAt: now,
                verifierTotpVerifiedAt: now,
                revisionReason: reason,
              },
        });
        // FR-BNK-003: terverifikasi → VERIFIED; perlu perbaikan → kembali HELD di pembuat.
        await tx.batch.updateMany({
          where: { id: { in: batchIds } },
          data: verified
            ? { status: 'VERIFIED' }
            : { status: 'HELD', holderId: d.createdBy, holderSince: now },
        });
        await tx.batchCustodyEvent.createMany({
          data: batches.map((b) => ({
            batchId: b.id,
            event: verified ? ('BANK_VERIFIED' as const) : ('BANK_REVISION' as const),
            fromUserId: actor.userId,
            toUserId: verified ? null : d.createdBy,
            amountBefore: b.current_amount,
            amountAfter: b.current_amount,
            bankDepositId: id,
          })),
        });
        await this.audit.log(
          actor,
          {
            action: verified ? 'BANK_DEPOSIT_VERIFIED' : 'BANK_DEPOSIT_REVISION',
            entityType: 'bank_deposit',
            entityId: id,
            before: { status: 'PENDING_VERIFICATION' },
            after: { status: verified ? 'VERIFIED' : 'NEEDS_REVISION', reason },
          },
          tx,
        );
        pushIds = await this.notifications.notify(tx, [d.createdBy], {
          type: 'DEPOSIT_RESULT',
          title: verified ? `Setoran ${d.code} sudah terverifikasi` : `Setoran ${d.code} perlu diperbaiki`,
          body: verified
            ? 'Jazakallahu khairan. Dana sudah sampai di rekening.'
            : `Setoran dikembalikan ke Anda. Buat setoran baru. Catatan: ${reason}`,
          deepLink: `jejakamanah://bank-deposits/${id}`,
          data: { bankDepositId: id },
          highPriority: !verified, // N13
        });
      },
      { timeout: 15_000 },
    );
    await this.notifications.push(pushIds);
    return this.get(id);
  }

  async get(id: string) {
    const d = await this.prisma.bankDeposit.findUnique({ where: { id }, include: depositInclude });
    if (!d) throw new AppError('NOT_FOUND');
    return toDepositDto(d);
  }

  async list(q: BankDepositQuery) {
    const where: Prisma.BankDepositWhereInput = q.status ? { status: q.status } : {};
    const rows = await this.prisma.bankDeposit.findMany({ ...pageArgs(q, where), include: depositInclude });
    return toPage(rows.map(toDepositDto), q);
  }

  private lockBatches(tx: Tx, ids: string[]) {
    return tx.$queryRaw<LockedBatch[]>`
      SELECT id, code, holder_id, status::text AS status, current_amount FROM batches
      WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
  }
}

@ApiTags('Setoran bank')
@ApiBearerAuth()
@Controller('bank-accounts')
export class BankAccountsController {
  constructor(private readonly accounts: BankAccountsService) {}

  @Get()
  @Roles('TREASURER', 'SUPER_ADMIN')
  @ApiOperation({
    operationId: 'bankAccounts_list',
    summary: 'Rekening tujuan (yang aktif; SA bisa minta semua)',
  })
  @ApiOkResponse({ type: BankAccountListResponse })
  async list(@CurrentActor() actor: Actor, @Query('all') all?: string): Promise<BankAccountListResponse> {
    return { data: await this.accounts.list(all === 'true' && actor.role === 'SUPER_ADMIN') };
  }

  @Post()
  @HttpCode(200)
  @Roles('SUPER_ADMIN')
  @Platforms('WEB')
  @ApiOperation({ operationId: 'bankAccounts_create', summary: 'Tambah rekening tujuan' })
  @ApiOkResponse({ type: BankAccountResponse })
  async create(
    @CurrentActor() actor: Actor,
    @Body() dto: CreateBankAccountDto,
  ): Promise<BankAccountResponse> {
    return { data: await this.accounts.create(actor, dto) };
  }

  @Patch(':id')
  @Roles('SUPER_ADMIN')
  @Platforms('WEB')
  @ApiOperation({ operationId: 'bankAccounts_update', summary: 'Ubah / nonaktifkan rekening tujuan' })
  @ApiOkResponse({ type: BankAccountResponse })
  async update(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateBankAccountDto,
  ): Promise<BankAccountResponse> {
    return { data: await this.accounts.update(actor, id, dto) };
  }
}

@ApiTags('Setoran bank')
@ApiBearerAuth()
@Controller('bank-deposits')
export class BankDepositsController {
  constructor(private readonly deposits: BankDepositsService) {}

  @Post()
  @HttpCode(200)
  @Roles('TREASURER', 'SUPER_ADMIN')
  @Idempotent()
  @ApiOperation({ operationId: 'bankDeposits_create', summary: 'Catat setoran bank (butuh kode keamanan)' })
  @ApiOkResponse({ type: BankDepositResponse })
  async create(
    @CurrentActor() actor: Actor,
    @Body() dto: CreateBankDepositDto,
  ): Promise<BankDepositResponse> {
    return { data: await this.deposits.create(actor, dto) };
  }

  @Get()
  @Roles('TREASURER', 'SUPER_ADMIN')
  @ApiOperation({ operationId: 'bankDeposits_list', summary: 'Daftar setoran bank' })
  @ApiOkResponse({ type: BankDepositPageResponse })
  async list(@Query() q: BankDepositQuery): Promise<BankDepositPageResponse> {
    return this.deposits.list(q);
  }

  @Get(':id')
  @Roles('TREASURER', 'SUPER_ADMIN')
  @ApiOperation({ operationId: 'bankDeposits_get', summary: 'Detail setoran bank' })
  @ApiOkResponse({ type: BankDepositResponse })
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<BankDepositResponse> {
    return { data: await this.deposits.get(id) };
  }

  @Post(':id/verify')
  @HttpCode(200)
  @Roles('SUPER_ADMIN')
  @Platforms('WEB')
  @Idempotent()
  @ApiOperation({
    operationId: 'bankDeposits_verify',
    summary: 'Verifikasi setoran: terverifikasi / perlu perbaikan (SA)',
  })
  @ApiOkResponse({ type: BankDepositResponse })
  async verify(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VerifyBankDepositDto,
  ): Promise<BankDepositResponse> {
    return { data: await this.deposits.verify(actor, id, dto) };
  }
}

@Module({
  imports: [MediaModule],
  controllers: [BankAccountsController, BankDepositsController],
  providers: [BankAccountsService, BankDepositsService],
})
export class BankModule {}
