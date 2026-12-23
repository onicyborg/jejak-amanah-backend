import { Global, Inject, Injectable, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { verify as argonVerify } from '@node-rs/argon2';
import { Redis } from 'ioredis';
import type { Actor } from '../auth/actor';
import { AuditService } from '../audit/audit.service';
import { AppError } from '../errors/app-error';
import { PrismaService, type Tx } from '../prisma/prisma.service';
import { REDIS } from '../redis/redis.module';
import { NotificationsService } from '../../modules/notifications/notifications.module';
import { decryptSecret, loadTotpKeys, matchStep, normalizeBackupCode, type TotpKeys } from './totp';

const MAX_FAILS = 5; // FR-AUTH-010
const WINDOW_SECONDS = 15 * 60;
const LOCK_MS = 15 * 60 * 1000;

/**
 * Satu-satunya pintu verifikasi kode keamanan di server (BR-11/12, FR-AUTH-008..010, FR-AUTH-015).
 * Panggil di dalam transaksi aksi yang dilindungi: langkah yang dipakai ikut tersimpan bersama aksinya.
 */
@Injectable()
export class TotpService {
  readonly keys: TotpKeys;

  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly notifications: NotificationsService,
  ) {
    this.keys = loadTotpKeys({
      TOTP_ENC_KEY: config.get('TOTP_ENC_KEY'),
      TOTP_ENC_KEY_VERSION: config.get('TOTP_ENC_KEY_VERSION'),
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^TOTP_ENC_KEY_V\d+$/.test(k))),
    });
  }

  /**
   * Verifikasi kode 6 digit, atau kode cadangan 8 karakter bila `allowBackup`.
   * Melempar TOTP_INVALID / TOTP_REPLAYED / TOTP_LOCKED / TOTP_SETUP_REQUIRED.
   */
  async verify(tx: Tx, actor: Actor | null, userId: string, code: string, allowBackup = true): Promise<void> {
    const [user] = await tx.$queryRaw<
      {
        totp_secret_enc: Uint8Array | null;
        totp_enabled_at: Date | null;
        totp_last_used_step: bigint | null;
        totp_locked_until: Date | null;
      }[]
    >`SELECT totp_secret_enc, totp_enabled_at, totp_last_used_step, totp_locked_until
      FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    if (!user?.totp_secret_enc || !user.totp_enabled_at) throw new AppError('TOTP_SETUP_REQUIRED');
    if (user.totp_locked_until && user.totp_locked_until > new Date()) {
      throw new AppError('TOTP_LOCKED', { lockedUntil: user.totp_locked_until.toISOString() });
    }

    const step = matchStep(decryptSecret(user.totp_secret_enc, this.keys), code.trim());
    if (step !== null) {
      if (user.totp_last_used_step !== null && BigInt(step) <= user.totp_last_used_step) {
        throw new AppError('TOTP_REPLAYED');
      }
      await tx.user.update({
        where: { id: userId },
        data: { totpLastUsedStep: BigInt(step), totpFailedCount: 0 },
      });
      await this.redis.del(this.failKey(userId));
      return;
    }

    if (allowBackup && (await this.useBackupCode(tx, actor, userId, code))) return;
    await this.registerFailure(actor, userId);
  }

  private async useBackupCode(tx: Tx, actor: Actor | null, userId: string, raw: string): Promise<boolean> {
    const code = normalizeBackupCode(raw);
    if (!/^[A-Z0-9]{8}$/.test(code)) return false;
    const candidates = await tx.userBackupCode.findMany({ where: { userId, usedAt: null } });
    for (const c of candidates) {
      if (await argonVerify(c.codeHash, code)) {
        await tx.userBackupCode.update({ where: { id: c.id }, data: { usedAt: new Date() } });
        // FR-AUTH-015: dicatat di audit dan SA diberi tahu.
        await this.audit.log(actor, { action: 'BACKUP_CODE_USED', entityType: 'user', entityId: userId }, tx);
        const ids = await this.notifyAdmins(tx, userId, 'BACKUP_CODE_USED', 'Kode cadangan dipakai');
        await this.notifications.push(ids);
        return true;
      }
    }
    return false;
  }

  /** Dicatat di luar transaksi pemanggil, supaya tidak ikut dibatalkan saat error dilempar. */
  private async registerFailure(actor: Actor | null, userId: string): Promise<never> {
    const key = this.failKey(userId);
    const fails = await this.redis.incr(key);
    if (fails === 1) await this.redis.expire(key, WINDOW_SECONDS);

    if (fails >= MAX_FAILS) {
      const lockedUntil = new Date(Date.now() + LOCK_MS);
      await this.prisma.user.update({
        where: { id: userId },
        data: { totpLockedUntil: lockedUntil, totpFailedCount: 0 },
      });
      await this.redis.del(key);
      // FR-AUTH-010: dicatat di audit dan SA diberi notifikasi.
      await this.audit.log(actor, { action: 'TOTP_LOCKED', entityType: 'user', entityId: userId });
      const ids = await this.prisma.$transaction((tx) =>
        this.notifyAdmins(tx, userId, 'TOTP_LOCKED', 'Kode keamanan terkunci 15 menit'),
      );
      await this.notifications.push(ids);
      throw new AppError('TOTP_LOCKED', { lockedUntil: lockedUntil.toISOString() });
    }
    await this.prisma.user.update({ where: { id: userId }, data: { totpFailedCount: fails } });
    throw new AppError('TOTP_INVALID', { attemptsLeft: MAX_FAILS - fails });
  }

  private async notifyAdmins(
    tx: Tx,
    userId: string,
    type: 'BACKUP_CODE_USED' | 'TOTP_LOCKED',
    title: string,
  ) {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { fullName: true } });
    const admins = await this.notifications.usersWithRole(tx, ['SUPER_ADMIN']);
    return this.notifications.notify(tx, admins, {
      type,
      title,
      body:
        type === 'TOTP_LOCKED'
          ? `${user?.fullName ?? 'Seorang user'} salah memasukkan kode keamanan 5 kali.`
          : `${user?.fullName ?? 'Seorang user'} memakai kode cadangan untuk masuk atau aksi keuangan.`,
      data: { userId },
    });
  }

  private failKey(userId: string) {
    return `totp-fail:${userId}`;
  }
}

@Global()
@Module({ providers: [TotpService], exports: [TotpService] })
export class TotpModule {}
