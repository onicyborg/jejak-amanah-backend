import { BullModule, InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Module, OnApplicationBootstrap } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { formatRupiah as rupiah } from '../../common/money/rupiah';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SettingsService } from '../../common/settings/settings.service';
import { NotificationsService } from '../notifications/notifications.module';
import { AlertsService, type AlertRule } from './alerts.module';

export const ALERTS_QUEUE = 'alerts';
const DAY = 86_400_000;

interface Candidate {
  rule: Extract<AlertRule, 'N04' | 'N05' | 'N06'>;
  entityType: 'CASH_CYCLE' | 'BATCH';
  entityId: string;
  subjectUserId: string;
  message: string;
  deepLink: string;
  data: Record<string, string | number>;
}

/**
 * Peringatan dana mengendap N04–N06 (FR-ALR-001, D3), dievaluasi tiap 15 menit.
 * - N04: kas lapangan belum dihitung > `alert_cash_uncounted_days` sejak perjalanan tertua selesai.
 * - N05: batch di tangan tim lapangan > `alert_batch_field_days` sejak mulai dipegang.
 * - N06: batch di bendahara/SA belum disetor bank > `alert_treasurer_undeposited_days`.
 * Tidak ganda selama belum RESOLVED (FR-ALR-003) dan otomatis RESOLVED saat kondisinya hilang (FR-ALR-004).
 */
@Injectable()
export class StaleFundsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly alerts: AlertsService,
    private readonly notifications: NotificationsService,
  ) {}

  async evaluate(now = new Date()) {
    const found = await this.candidates(now);
    const key = (rule: string, id: string) => `${rule}:${id}`;
    const live = await this.prisma.alert.findMany({
      where: { ruleCode: { in: ['N04', 'N05', 'N06'] }, status: { not: 'RESOLVED' } },
      select: { id: true, ruleCode: true, entityId: true },
    });
    const liveKeys = new Set(live.map((a) => key(a.ruleCode, a.entityId)));
    const foundKeys = new Set(found.map((c) => key(c.rule, c.entityId)));

    const gone = live.filter((a) => !foundKeys.has(key(a.ruleCode, a.entityId))).map((a) => a.id);
    if (gone.length) {
      await this.prisma.alert.updateMany({
        where: { id: { in: gone }, status: { not: 'RESOLVED' } },
        data: { status: 'RESOLVED', resolvedAt: now },
      });
    }

    let raised = 0;
    for (const c of found.filter((f) => !liveKeys.has(key(f.rule, f.entityId)))) {
      const pushIds = await this.prisma.$transaction((tx) =>
        this.alerts.raise(tx, {
          rule: c.rule,
          entityType: c.entityType,
          entityId: c.entityId,
          subjectUserId: c.subjectUserId,
          message: c.message,
          data: c.data,
          deepLink: c.deepLink,
        }),
      );
      await this.notifications.push(pushIds);
      raised++;
    }
    return { raised, resolved: gone.length };
  }

  private async candidates(now: Date): Promise<Candidate[]> {
    const [cashDays, fieldDays, bankDays] = await Promise.all([
      this.settings.get('alert_cash_uncounted_days'),
      this.settings.get('alert_batch_field_days'),
      this.settings.get('alert_treasurer_undeposited_days'),
    ]);
    const days = (since: Date) => Math.floor((now.getTime() - since.getTime()) / DAY);
    const out: Candidate[] = [];

    const cycles = await this.prisma.$queryRaw<
      { cycle_id: string; holder_id: string; full_name: string; box_count: number; since: Date }[]
    >`
      SELECT c.id AS cycle_id, c.holder_id, u.full_name, count(p.id)::int AS box_count, min(t.ended_at) AS since
      FROM cash_cycles c
      JOIN users u ON u.id = c.holder_id
      JOIN trips t ON t.cash_cycle_id = c.id AND t.status IN ('AWAITING_CONFIRM', 'IN_CASH')
      LEFT JOIN trip_pickups p ON p.trip_id = t.id AND p.deleted_at IS NULL
      WHERE c.status = 'OPEN'
      GROUP BY c.id, u.full_name
      HAVING min(t.ended_at) <= ${new Date(now.getTime() - cashDays * DAY)}`;
    for (const c of cycles) {
      const d = days(c.since);
      out.push({
        rule: 'N04',
        entityType: 'CASH_CYCLE',
        entityId: c.cycle_id,
        subjectUserId: c.holder_id,
        message: `Kas lapangan ${c.full_name} (${c.box_count} kotak) belum dihitung ${d} hari.`,
        deepLink: 'jejakamanah://cash',
        data: { days: d, boxCount: c.box_count },
      });
    }

    const batches = await this.prisma.batch.findMany({
      where: {
        status: 'HELD',
        holderSince: { lte: new Date(now.getTime() - Math.min(fieldDays, bankDays) * DAY) },
      },
      select: {
        id: true,
        code: true,
        currentAmount: true,
        holderSince: true,
        holderId: true,
        holder: { select: { fullName: true, role: true } },
      },
    });
    for (const b of batches) {
      const field = b.holder.role === 'FIELD_TEAM';
      const d = days(b.holderSince);
      if (d < (field ? fieldDays : bankDays)) continue;
      out.push({
        rule: field ? 'N05' : 'N06',
        entityType: 'BATCH',
        entityId: b.id,
        subjectUserId: b.holderId,
        message: field
          ? `Setoran ${b.code} (${rupiah(b.currentAmount)}) dipegang ${b.holder.fullName} di lapangan ${d} hari. Segera serahkan ke bendahara.`
          : `Setoran ${b.code} (${rupiah(b.currentAmount)}) di ${b.holder.fullName} belum disetor ke bank ${d} hari.`,
        deepLink: `jejakamanah://batches/${b.id}`,
        data: { days: d, code: b.code },
      });
    }
    return out;
  }
}

@Processor(ALERTS_QUEUE)
export class AlertsWorker extends WorkerHost implements OnApplicationBootstrap {
  constructor(
    private readonly staleFunds: StaleFundsService,
    @InjectQueue(ALERTS_QUEUE) private readonly queue: Queue,
  ) {
    super();
  }

  async onApplicationBootstrap() {
    if (process.env.JEJAK_TEST === '1') return;
    await this.queue.upsertJobScheduler('stale-funds', { every: 15 * 60_000 }, { name: 'stale-funds' });
  }

  async process(job: Job) {
    if (job.name === 'stale-funds') return this.staleFunds.evaluate();
  }
}

@Module({
  imports: [BullModule.registerQueue({ name: ALERTS_QUEUE })],
  providers: [StaleFundsService, AlertsWorker],
  exports: [StaleFundsService],
})
export class StaleFundsModule {}
