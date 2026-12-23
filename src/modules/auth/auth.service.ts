import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Redis } from 'ioredis';
import { toDataURL } from 'qrcode';
import { type Actor, effectiveRole } from '../../common/auth/actor';
import type { AccessTokenPayload } from '../../common/auth/jwt-auth.guard';
import { permissionsFor } from '../../common/auth/permissions';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { normalizePhone } from '../../common/phone/phone';
import { PrismaService } from '../../common/prisma/prisma.service';
import { REDIS } from '../../common/redis/redis.module';
import {
  base32Encode,
  encryptSecret,
  generateBackupCodes,
  generateSecret,
  matchStep,
  otpauthUrl,
  decryptSecret,
} from '../../common/totp/totp';
import { TotpService } from '../../common/totp/totp.service';
import type { User, UserDevice } from '../../generated/prisma/client';
import type { DeviceDto, LoginResultDto, MeDto, SessionDto } from './dto/auth.dto';

const ACCESS_TTL_SECONDS = 15 * 60; // FR-AUTH-004
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_SECONDS = 5 * 60;
const LOGIN_LIMIT_PER_MINUTE = 5; // NFR-SEC-04

interface Challenge {
  userId: string;
  device: DeviceDto;
}

type ClientInfo = { ip: string | null; userAgent: string | null };

@Injectable()
export class AuthService {
  // Hash pembanding asli agar waktu respons sama saat identifier tidak ditemukan.
  private readonly dummyHash = argonHash(randomBytes(16).toString('hex'));

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly audit: AuditService,
    private readonly totp: TotpService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /** FR-AUTH-001, 011, 012, 016. */
  async login(
    identifier: string,
    password: string,
    device: DeviceDto,
    client: ClientInfo,
  ): Promise<LoginResultDto> {
    await this.rateLimit(client.ip, identifier);
    const id = identifier.trim();
    const user = await this.prisma.user.findFirst({
      where: { OR: [{ phone: normalizePhone(id) ?? id }, { username: id.toLowerCase() }] },
    });
    const ok = await argonVerify(user?.passwordHash ?? (await this.dummyHash), password).catch(() => false);
    if (!user || !ok || user.status !== 'ACTIVE') {
      await this.audit.log(null, { action: 'LOGIN_FAILED', after: { identifier: id } });
      throw new AppError('INVALID_CREDENTIALS');
    }
    if (device.platform === 'WEB' && user.role === 'FIELD_TEAM') throw new AppError('WEB_ROLE_NOT_ALLOWED'); // BR-31

    const known = await this.prisma.userDevice.findUnique({ where: { deviceUid: device.deviceUid } });
    const isNewDevice = !known || known.userId !== user.id || !!known.revokedAt;
    const needsTotp =
      !!user.totpEnabledAt &&
      ((device.platform === 'WEB' && user.role !== 'FIELD_TEAM') ||
        (device.platform === 'ANDROID' && isNewDevice));

    if (needsTotp) {
      const challengeId = randomBytes(24).toString('base64url');
      const challenge: Challenge = { userId: user.id, device };
      await this.redis.set(
        this.challengeKey(challengeId),
        JSON.stringify(challenge),
        'EX',
        CHALLENGE_TTL_SECONDS,
      );
      return { totpRequired: true, challengeId, session: null };
    }
    return { totpRequired: false, challengeId: null, session: await this.openSession(user, device, client) };
  }

  /** Langkah kedua login: kode keamanan atau kode cadangan (FR-AUTH-011/015). */
  async loginTotp(challengeId: string, code: string, client: ClientInfo): Promise<SessionDto> {
    const raw = await this.redis.get(this.challengeKey(challengeId));
    if (!raw) throw new AppError('UNAUTHENTICATED');
    const { userId, device } = JSON.parse(raw) as Challenge;
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.status !== 'ACTIVE') throw new AppError('INVALID_CREDENTIALS');
    const auditActor = this.systemActor(userId, device.platform, client, null, user.role);

    await this.prisma.$transaction((tx) => this.totp.verify(tx, auditActor, userId, code));
    // Satu tantangan hanya untuk satu sesi: hapus atomik, yang kalah balapan ditolak.
    if ((await this.redis.del(this.challengeKey(challengeId))) === 0) throw new AppError('UNAUTHENTICATED');
    return this.openSession(user, device, client);
  }

  /** Rotasi refresh token; token lama yang dipakai ulang mencabut seluruh sesi perangkat (FR-AUTH-004). */
  async refresh(refreshToken: string, client: ClientInfo): Promise<SessionDto> {
    const [deviceId, expRaw] = refreshToken.split('.');
    if (!deviceId || !/^[0-9a-f-]{36}$/.test(deviceId) || Number(expRaw) < Date.now()) {
      throw new AppError('UNAUTHENTICATED');
    }

    return this.prisma
      .$transaction(async (tx) => {
        const [device] = await tx.$queryRaw<
          UserDevice[]
        >`SELECT id FROM user_devices WHERE id = ${deviceId}::uuid FOR UPDATE`;
        if (!device) throw new AppError('UNAUTHENTICATED');
        const d = await tx.userDevice.findUniqueOrThrow({ where: { id: deviceId }, include: { user: true } });
        if (d.revokedAt || !d.refreshTokenHash || d.user.status !== 'ACTIVE')
          throw new AppError('UNAUTHENTICATED');

        if (!safeEqual(sha256(refreshToken), d.refreshTokenHash)) {
          await tx.userDevice.update({
            where: { id: d.id },
            data: { revokedAt: new Date(), refreshTokenHash: null },
          });
          await this.audit.log(
            this.systemActor(d.userId, d.platform, client, d.id, d.user.role, d.activeMode),
            { action: 'REFRESH_TOKEN_REUSED', entityType: 'user_device', entityId: d.id },
            tx,
          );
          return null;
        }

        const next = this.newRefreshToken(d.id);
        await tx.userDevice.update({
          where: { id: d.id },
          data: { refreshTokenHash: sha256(next), lastSeenAt: new Date() },
        });
        return {
          accessToken: await this.accessToken(d.userId, d.id),
          refreshToken: next,
          expiresIn: ACCESS_TTL_SECONDS,
        };
      })
      .then((session) => {
        // Pencabutan harus tetap tersimpan, jadi error dilempar setelah transaksi selesai.
        if (!session) throw new AppError('UNAUTHENTICATED');
        return session;
      });
  }

  async logout(actor: Actor) {
    await this.prisma.userDevice.update({
      where: { id: actor.deviceId! },
      data: { revokedAt: new Date(), refreshTokenHash: null, fcmToken: null },
    });
    await this.audit.log(actor, { action: 'LOGOUT', entityType: 'user_device', entityId: actor.deviceId! });
  }

  async logoutAll(actor: Actor) {
    await this.prisma.userDevice.updateMany({
      where: { userId: actor.userId, revokedAt: null },
      data: { revokedAt: new Date(), refreshTokenHash: null, fcmToken: null },
    });
    await this.audit.log(actor, { action: 'LOGOUT_ALL', entityType: 'user', entityId: actor.userId });
  }

  /** FR-AUTH-002/003. Perangkat lain dicabut agar sesi lama tidak bisa dipakai lagi. */
  async changePassword(actor: Actor, currentPassword: string, newPassword: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.userId } });
    if (!(await argonVerify(user.passwordHash, currentPassword))) {
      throw new AppError('VALIDATION_ERROR', { fields: ['Kata sandi saat ini salah'] });
    }
    if (currentPassword === newPassword) {
      throw new AppError('VALIDATION_ERROR', { fields: ['Kata sandi baru harus berbeda dari yang lama'] });
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash: await hashPassword(newPassword), mustChangePassword: false },
      });
      await tx.userDevice.updateMany({
        where: { userId: user.id, revokedAt: null, id: { not: actor.deviceId! } },
        data: { revokedAt: new Date(), refreshTokenHash: null },
      });
      await this.audit.log(actor, { action: 'PASSWORD_CHANGED', entityType: 'user', entityId: user.id }, tx);
    });
  }

  /** FR-AUTH-006: secret baru disimpan terenkripsi, belum aktif sampai satu kode valid dimasukkan. */
  async totpSetup(actor: Actor) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.userId } });
    if (user.totpEnabledAt) throw new AppError('TOTP_ALREADY_ACTIVE');
    const secret = generateSecret();
    await this.prisma.user.update({
      where: { id: user.id },
      data: { totpSecretEnc: new Uint8Array(encryptSecret(secret, this.totp.keys)), totpLastUsedStep: null },
    });
    const url = otpauthUrl(secret, user.phone);
    const dataUrl = await toDataURL(url, { margin: 1, width: 240 });
    return {
      otpauthUrl: url,
      qrPngBase64: dataUrl.replace(/^data:image\/png;base64,/, ''),
      secret: base32Encode(secret),
    };
  }

  /** FR-AUTH-006/007: aktifkan + 10 kode cadangan baru (yang lama ditandai terpakai). */
  async totpActivate(actor: Actor, code: string): Promise<string[]> {
    const codes = generateBackupCodes();
    const hashes = await Promise.all(codes.map((c) => hashPassword(c)));
    await this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<
        { totp_secret_enc: Uint8Array | null; totp_enabled_at: Date | null }[]
      >`SELECT totp_secret_enc, totp_enabled_at FROM users WHERE id = ${actor.userId}::uuid FOR UPDATE`;
      if (user.totp_enabled_at) throw new AppError('TOTP_ALREADY_ACTIVE');
      if (!user.totp_secret_enc) throw new AppError('TOTP_SETUP_REQUIRED');
      const step = matchStep(decryptSecret(user.totp_secret_enc, this.totp.keys), code);
      if (step === null) throw new AppError('TOTP_INVALID');

      await tx.user.update({
        where: { id: actor.userId },
        data: { totpEnabledAt: new Date(), totpLastUsedStep: BigInt(step), totpFailedCount: 0 },
      });
      await tx.userBackupCode.updateMany({
        where: { userId: actor.userId, usedAt: null },
        data: { usedAt: new Date() },
      });
      await tx.userBackupCode.createMany({
        data: hashes.map((codeHash) => ({ userId: actor.userId, codeHash })),
      });
      await this.audit.log(
        actor,
        { action: 'TOTP_ACTIVATED', entityType: 'user', entityId: actor.userId },
        tx,
      );
    });
    return codes;
  }

  async me(actor: Actor): Promise<MeDto> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.userId } });
    const modeRequired = user.role === 'SUPER_ADMIN' && actor.platform === 'ANDROID' && !actor.activeMode;
    return {
      id: user.id,
      fullName: user.fullName,
      nickname: user.nickname,
      phone: user.phone,
      username: user.username,
      role: user.role,
      platform: actor.platform,
      activeMode: actor.activeMode,
      mustChangePassword: user.mustChangePassword,
      totpEnabled: !!user.totpEnabledAt,
      totpSetupRequired: !!actor.totpSetupRequired,
      modeRequired,
      permissions: permissionsFor(actor.platform, effectiveRole(actor)),
    };
  }

  /** FR-AUTH-018: SA di Android mengganti mode perangkat ini. Tidak butuh kode keamanan. */
  async setMode(actor: Actor, mode: 'FIELD_TEAM' | 'TREASURER'): Promise<MeDto> {
    if (actor.role !== 'SUPER_ADMIN') throw new AppError('FORBIDDEN');
    if (actor.activeMode !== mode) {
      await this.prisma.$transaction(async (tx) => {
        await tx.userDevice.update({
          where: { id: actor.deviceId! },
          data: { activeMode: mode, activeModeChangedAt: new Date() },
        });
        await this.audit.log(
          { ...actor, activeMode: mode }, // dicatat dengan mode baru; mode lama ada di `before`
          {
            action: 'MODE_CHANGED',
            entityType: 'user_device',
            entityId: actor.deviceId!,
            before: { mode: actor.activeMode },
            after: { mode },
          },
          tx,
        );
      });
    }
    return this.me({ ...actor, activeMode: mode });
  }

  // ---------------------------------------------------------------------------

  private async openSession(user: User, device: DeviceDto, client: ClientInfo): Promise<SessionDto> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.userDevice.findUnique({ where: { deviceUid: device.deviceUid } });
      const sameOwner = existing?.userId === user.id;
      const data = {
        userId: user.id,
        platform: device.platform,
        model: device.model ?? null,
        appVersion: device.appVersion ?? null,
        tokenFamilyId: randomUUID(),
        revokedAt: null,
        lastSeenAt: new Date(),
        // Mode diingat per perangkat untuk SA yang sama; perangkat yang berpindah tangan mulai dari nol.
        ...(sameOwner ? {} : { activeMode: null, activeModeChangedAt: null, fcmToken: null }),
      };
      const d = existing
        ? await tx.userDevice.update({ where: { id: existing.id }, data })
        : await tx.userDevice.create({ data: { ...data, deviceUid: device.deviceUid } });

      const refreshToken = this.newRefreshToken(d.id);
      await tx.userDevice.update({ where: { id: d.id }, data: { refreshTokenHash: sha256(refreshToken) } });
      await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
      await this.audit.log(
        this.systemActor(user.id, device.platform, client, d.id, user.role, d.activeMode),
        { action: 'LOGIN', entityType: 'user_device', entityId: d.id },
        tx,
      );
      return {
        accessToken: await this.accessToken(user.id, d.id),
        refreshToken,
        expiresIn: ACCESS_TTL_SECONDS,
      };
    });
  }

  private accessToken(userId: string, deviceId: string) {
    const payload: AccessTokenPayload = { sub: userId, did: deviceId };
    return this.jwt.signAsync(payload, { expiresIn: ACCESS_TTL_SECONDS });
  }

  /** `<deviceId>.<kedaluwarsa epoch ms>.<acak>`; hanya hash-nya yang disimpan. */
  private newRefreshToken(deviceId: string) {
    return `${deviceId}.${Date.now() + REFRESH_TTL_MS}.${randomBytes(32).toString('base64url')}`;
  }

  private async rateLimit(ip: string | null, identifier: string) {
    const key = `login-rate:${ip ?? 'unknown'}:${identifier.trim().toLowerCase()}`;
    const count = await this.redis.incr(key);
    if (count === 1) await this.redis.expire(key, 60);
    if (count > LOGIN_LIMIT_PER_MINUTE) throw new AppError('RATE_LIMITED');
  }

  private challengeKey(id: string) {
    return `login-challenge:${id}`;
  }

  /** Actor untuk audit sebelum sesi ada (login, verifikasi tahap kedua). */
  private systemActor(
    userId: string,
    platform: 'ANDROID' | 'WEB',
    client: ClientInfo,
    deviceId: string | null,
    role: Actor['role'],
    activeMode: Actor['activeMode'] = null,
  ): Actor {
    return { userId, role, platform, deviceId, activeMode, ...client };
  }
}

export function hashPassword(password: string) {
  return argonHash(password); // Argon2id, parameter bawaan @node-rs/argon2 (FR-AUTH-002)
}

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function safeEqual(a: string, b: string) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
