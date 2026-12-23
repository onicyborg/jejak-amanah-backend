import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { AppError } from '../errors/app-error';
import { PrismaService } from '../prisma/prisma.service';
import { IS_PUBLIC, type RequestWithActor } from './access';
import type { Actor } from './actor';

export interface AccessTokenPayload {
  sub: string; // user id
  did: string; // user_devices.id
}

/**
 * Mengisi `request.actor` dari access token. Perangkat & user dibaca ulang setiap request supaya
 * pencabutan perangkat, penonaktifan user, dan ganti mode SA langsung berlaku (tanpa menunggu token habis).
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()])) return true;

    const req = ctx.switchToHttp().getRequest<RequestWithActor>();
    const token = /^Bearer (.+)$/.exec(req.header('authorization') ?? '')?.[1];
    if (!token) throw new AppError('UNAUTHENTICATED');

    let payload: AccessTokenPayload;
    try {
      payload = await this.jwt.verifyAsync<AccessTokenPayload>(token);
    } catch {
      throw new AppError('UNAUTHENTICATED');
    }

    const device = await this.prisma.userDevice.findUnique({
      where: { id: payload.did },
      include: {
        user: { select: { role: true, status: true, mustChangePassword: true, totpEnabledAt: true } },
      },
    });
    if (!device || device.revokedAt || device.userId !== payload.sub || device.user.status !== 'ACTIVE') {
      throw new AppError('UNAUTHENTICATED');
    }

    const actor: Actor = {
      userId: device.userId,
      role: device.user.role,
      platform: device.platform,
      deviceId: device.id,
      activeMode:
        device.user.role === 'SUPER_ADMIN' && device.platform === 'ANDROID' ? device.activeMode : null,
      ip: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
      mustChangePassword: device.user.mustChangePassword,
      totpSetupRequired:
        device.platform === 'WEB' && device.user.role !== 'FIELD_TEAM' && !device.user.totpEnabledAt,
    };
    req.actor = actor;
    return true;
  }
}
