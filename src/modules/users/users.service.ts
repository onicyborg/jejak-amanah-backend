import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Actor } from '../../common/auth/actor';
import { AuditService } from '../../common/audit/audit.service';
import { AppError } from '../../common/errors/app-error';
import { pageArgs, toPage } from '../../common/pagination/pagination';
import { normalizePhone } from '../../common/phone/phone';
import { PrismaService, type Tx } from '../../common/prisma/prisma.service';
import type { Prisma } from '../../generated/prisma/client';
import { hashPassword } from '../auth/auth.service';
import { NotificationsService } from '../notifications/notifications.module';
import type { CreateUserDto, PeopleQuery, UpdateUserDto, UserDto, UserQuery } from './dto/users.dto';

const include = { defaultArea: { select: { id: true, code: true, name: true } } } as const;
type UserRow = Prisma.UserGetPayload<{ include: typeof include }>;

const toDto = (u: UserRow): UserDto => ({
  id: u.id,
  fullName: u.fullName,
  nickname: u.nickname,
  phone: u.phone,
  username: u.username,
  role: u.role,
  status: u.status,
  defaultArea: u.defaultArea,
  mustChangePassword: u.mustChangePassword,
  totpEnabled: !!u.totpEnabledAt,
  lastLoginAt: u.lastLoginAt,
  createdAt: u.createdAt,
});

/** Data yang dicatat di audit; tanpa hash kata sandi atau secret apa pun. */
const snapshot = (u: UserRow) => ({
  fullName: u.fullName,
  nickname: u.nickname,
  phone: u.phone,
  username: u.username,
  role: u.role,
  status: u.status,
  defaultAreaId: u.defaultAreaId,
});

const PASSWORD_ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Kata sandi sementara 12 karakter, tanpa huruf yang mirip (FR-USR-002). */
export function temporaryPassword(): string {
  return Array.from(randomBytes(12), (b) => PASSWORD_ALPHABET[b % PASSWORD_ALPHABET.length]).join('');
}

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  async list(q: UserQuery) {
    const phone = q.q ? normalizePhone(q.q) : null;
    const where: Prisma.UserWhereInput = {
      ...(q.role ? { role: q.role } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.areaId ? { defaultAreaId: q.areaId } : {}),
      ...(q.q
        ? {
            OR: [
              { fullName: { contains: q.q, mode: 'insensitive' } },
              { nickname: { contains: q.q, mode: 'insensitive' } },
              { username: { contains: q.q.toLowerCase() } },
              { phone: { contains: phone ?? (q.q.replace(/\D/g, '') || q.q) } },
            ],
          }
        : {}),
    };
    const rows = await this.prisma.user.findMany({ ...pageArgs(q, where), include });
    const page = toPage(rows, q);
    return { data: page.data.map(toDto), nextCursor: page.nextCursor };
  }

  async get(id: string) {
    const u = await this.prisma.user.findUnique({ where: { id }, include });
    if (!u) throw new AppError('NOT_FOUND');
    return toDto(u);
  }

  /** FR-USR-001/002. */
  async create(actor: Actor, dto: CreateUserDto) {
    const phone = this.phone(dto.phone);
    await this.assertArea(dto.defaultAreaId);
    const password = temporaryPassword();
    const passwordHash = await hashPassword(password);
    const user = await this.prisma.$transaction(async (tx) => {
      const u = await tx.user.create({
        data: {
          fullName: dto.fullName,
          nickname: dto.nickname || null,
          phone,
          username: dto.username || null,
          role: dto.role,
          defaultAreaId: dto.defaultAreaId ?? null,
          passwordHash,
          mustChangePassword: true,
        },
        include,
      });
      await this.audit.log(
        actor,
        { action: 'USER_CREATED', entityType: 'user', entityId: u.id, after: snapshot(u) },
        tx,
      );
      return u;
    });
    return { user: toDto(user), temporaryPassword: password };
  }

  /** FR-USR-003: perubahan role ikut tercatat lewat before/after. */
  async update(actor: Actor, id: string, dto: UpdateUserDto) {
    const phone = dto.phone !== undefined ? this.phone(dto.phone) : undefined;
    await this.assertArea(dto.defaultAreaId);
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, id);
      if (dto.role && dto.role !== before.role && before.role === 'SUPER_ADMIN') {
        await this.assertNotLastAdmin(tx, id);
      }
      const after = await tx.user.update({
        where: { id },
        data: {
          ...(dto.fullName !== undefined ? { fullName: dto.fullName } : {}),
          ...(dto.nickname !== undefined ? { nickname: dto.nickname || null } : {}),
          ...(phone !== undefined ? { phone } : {}),
          ...(dto.username !== undefined ? { username: dto.username || null } : {}),
          ...(dto.role !== undefined ? { role: dto.role } : {}),
          ...(dto.defaultAreaId !== undefined ? { defaultAreaId: dto.defaultAreaId } : {}),
        },
        include,
      });
      // Ganti role mengubah izin: sesi lama dicabut agar login ulang dengan role baru.
      if (dto.role && dto.role !== before.role) await this.revokeSessions(tx, id);
      await this.audit.log(
        actor,
        {
          action: dto.role && dto.role !== before.role ? 'USER_ROLE_CHANGED' : 'USER_UPDATED',
          entityType: 'user',
          entityId: id,
          before: snapshot(before),
          after: snapshot(after),
        },
        tx,
      );
      return toDto(after);
    });
  }

  /**
   * FR-USR-004. BR-22: tidak bisa menonaktifkan diri sendiri, SA aktif terakhir, atau user yang masih
   * memegang batch / siklus kas terbuka / perjalanan berjalan (USER_HOLDS_FUNDS).
   */
  async deactivate(actor: Actor, id: string) {
    if (id === actor.userId)
      throw new AppError('FORBIDDEN', { reason: 'Tidak bisa menonaktifkan akun sendiri' });
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, id);
      if (before.status === 'INACTIVE') return toDto(before);
      if (before.role === 'SUPER_ADMIN') await this.assertNotLastAdmin(tx, id);
      await this.assertHoldsNoFunds(tx, id);
      const after = await tx.user.update({ where: { id }, data: { status: 'INACTIVE' }, include });
      await this.revokeSessions(tx, id);
      await this.audit.log(
        actor,
        {
          action: 'USER_DEACTIVATED',
          entityType: 'user',
          entityId: id,
          before: snapshot(before),
          after: snapshot(after),
        },
        tx,
      );
      return toDto(after);
    });
  }

  async activate(actor: Actor, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, id);
      if (before.status === 'ACTIVE') return toDto(before);
      const after = await tx.user.update({ where: { id }, data: { status: 'ACTIVE' }, include });
      await this.audit.log(
        actor,
        {
          action: 'USER_ACTIVATED',
          entityType: 'user',
          entityId: id,
          before: snapshot(before),
          after: snapshot(after),
        },
        tx,
      );
      return toDto(after);
    });
  }

  /** FR-USR-005: kata sandi sementara baru, semua sesi user dicabut. */
  async resetPassword(actor: Actor, id: string) {
    const password = temporaryPassword();
    const passwordHash = await hashPassword(password);
    const user = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, id);
      const u = await tx.user.update({
        where: { id },
        data: { passwordHash, mustChangePassword: true },
        include,
      });
      await this.revokeSessions(tx, id);
      await this.audit.log(actor, { action: 'USER_PASSWORD_RESET', entityType: 'user', entityId: id }, tx);
      return u;
    });
    return { user: toDto(user), temporaryPassword: password };
  }

  /**
   * F-USR-04: reset kode keamanan dengan alasan. Secret & kode cadangan dihapus, semua sesi dicabut,
   * user dan semua SA diberi notifikasi (N14). User wajib setup ulang sebelum aksi keuangan (FR-AUTH-014).
   */
  async resetTotp(actor: Actor, id: string, reason: string) {
    let pushIds: string[] = [];
    const user = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, id);
      const u = await tx.user.update({
        where: { id },
        data: {
          totpSecretEnc: null,
          totpEnabledAt: null,
          totpLastUsedStep: null,
          totpFailedCount: 0,
          totpLockedUntil: null,
        },
        include,
      });
      await tx.userBackupCode.updateMany({
        where: { userId: id, usedAt: null },
        data: { usedAt: new Date() },
      });
      await this.revokeSessions(tx, id);
      await this.audit.log(
        actor,
        { action: 'USER_TOTP_RESET', entityType: 'user', entityId: id, after: { reason } },
        tx,
      );
      const admins = await this.notifications.usersWithRole(tx, ['SUPER_ADMIN']);
      pushIds = await this.notifications.notify(tx, [id, ...admins], {
        type: 'TOTP_RESET',
        title: 'Kode keamanan direset',
        body: `Kode keamanan ${u.fullName} direset oleh super admin. Pasang ulang Google Authenticator saat masuk.`,
        data: { userId: id },
        highPriority: true,
      });
      return u;
    });
    await this.notifications.push(pushIds);
    return toDto(user);
  }

  /** F-USR-05 */
  async devices(id: string) {
    await this.get(id);
    const rows = await this.prisma.userDevice.findMany({
      where: { userId: id },
      orderBy: { lastSeenAt: 'desc' },
    });
    return rows.map((d) => ({
      id: d.id,
      platform: d.platform,
      model: d.model,
      appVersion: d.appVersion,
      activeMode: d.activeMode,
      lastSeenAt: d.lastSeenAt,
      revokedAt: d.revokedAt,
      createdAt: d.createdAt,
    }));
  }

  /** Cabut satu perangkat: sesi di perangkat itu berakhir, login berikutnya butuh kode keamanan. */
  async revokeDevice(actor: Actor, userId: string, deviceId: string) {
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.userDevice.updateMany({
        where: { id: deviceId, userId, revokedAt: null },
        data: { revokedAt: new Date(), refreshTokenHash: null, fcmToken: null },
      });
      if (!res.count && !(await tx.userDevice.count({ where: { id: deviceId, userId } })))
        throw new AppError('NOT_FOUND');
      await this.audit.log(
        actor,
        { action: 'USER_DEVICE_REVOKED', entityType: 'user', entityId: userId, after: { deviceId } },
        tx,
      );
    });
  }

  /** Pilihan orang untuk anggota perjalanan / penyimpan kas / penerima serah terima (BR-14). */
  async people(actor: Actor, q: PeopleQuery) {
    const roles =
      q.purpose === 'HANDOVER'
        ? (['FIELD_TEAM', 'TREASURER', 'SUPER_ADMIN'] as const)
        : (['FIELD_TEAM', 'SUPER_ADMIN'] as const);
    const rows = await this.prisma.user.findMany({
      where: {
        status: 'ACTIVE',
        role: { in: [...roles] },
        ...(q.purpose === 'HANDOVER' ? { id: { not: actor.userId } } : {}),
      },
      select: { id: true, fullName: true, nickname: true, role: true },
      orderBy: { fullName: 'asc' },
    });
    return rows;
  }

  // ---------------------------------------------------------------------------

  private async assertHoldsNoFunds(tx: Tx, id: string) {
    const [batches, cycles, trips, incomingHandovers] = await Promise.all([
      tx.batch.count({ where: { holderId: id, status: { in: ['HELD', 'IN_HANDOVER'] } } }),
      tx.cashCycle.count({ where: { holderId: id, status: 'OPEN' } }),
      tx.trip.count({ where: { tripHolderId: id, status: 'IN_PROGRESS' } }),
      // BR-22: serah terima yang sedang menunggu orang ini juga dihitung (dana akan berpindah kepadanya).
      tx.handover.count({ where: { receiverId: id, status: 'PENDING' } }),
    ]);
    if (batches || cycles || trips || incomingHandovers)
      throw new AppError('USER_HOLDS_FUNDS', { batches, cycles, trips, incomingHandovers });
  }

  private phone(raw: string) {
    const phone = normalizePhone(raw);
    if (!phone)
      throw new AppError('VALIDATION_ERROR', { fields: ['Nomor HP tidak valid. Contoh: 081234567890'] });
    return phone;
  }

  private async assertArea(areaId: string | null | undefined) {
    if (!areaId) return;
    const area = await this.prisma.area.findFirst({ where: { id: areaId, deletedAt: null, isActive: true } });
    if (!area)
      throw new AppError('VALIDATION_ERROR', { fields: ['Area tidak ditemukan atau sudah nonaktif'] });
  }

  private async lock(tx: Tx, id: string): Promise<UserRow> {
    const [row] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM users WHERE id = ${id}::uuid FOR UPDATE`;
    if (!row) throw new AppError('NOT_FOUND');
    return tx.user.findUniqueOrThrow({ where: { id }, include });
  }

  /** Selalu harus ada minimal satu SA aktif, supaya sistem tidak terkunci. */
  private async assertNotLastAdmin(tx: Tx, id: string) {
    const others = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM (
        SELECT id FROM users WHERE role = 'SUPER_ADMIN' AND status = 'ACTIVE' AND id <> ${id}::uuid FOR UPDATE
      ) s`;
    if (others[0].n === 0n)
      throw new AppError('FORBIDDEN', { reason: 'Harus ada minimal satu super admin aktif' });
  }

  private revokeSessions(tx: Tx, userId: string) {
    return tx.userDevice.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date(), refreshTokenHash: null, fcmToken: null },
    });
  }
}
