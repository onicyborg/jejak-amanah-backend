import { CanActivate, createParamDecorator, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AppError } from '../errors/app-error';
import { type Actor, effectiveRole, type Platform, type UserRole } from './actor';

export const IS_PUBLIC = 'access:public';
export const ROLES = 'access:roles';
export const PLATFORMS = 'access:platforms';
export const ACCOUNT_SETUP = 'access:account-setup';

/** Endpoint tanpa login (mis. /app/version, /public/receipts/:id). */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Role yang boleh memanggil; untuk SA di Android dicek terhadap role modenya (BR-32). */
export const Roles = (...roles: UserRole[]) => SetMetadata(ROLES, roles);
/** Platform yang boleh memanggil. Endpoint khusus SA cukup `@Platforms('WEB')` (BR-33). */
export const Platforms = (...platforms: Platform[]) => SetMetadata(PLATFORMS, platforms);

/**
 * Endpoint yang tetap boleh dipanggil saat akun belum siap: wajib ganti kata sandi, belum setup kode
 * keamanan, atau SA di Android belum memilih mode (mis. /auth/me, /auth/mode, /auth/change-password).
 */
export const AccountSetup = () => SetMetadata(ACCOUNT_SETUP, true);

export type RequestWithActor = Request & { actor?: Actor };

export const CurrentActor = createParamDecorator((_: unknown, ctx: ExecutionContext): Actor => {
  const actor = ctx.switchToHttp().getRequest<RequestWithActor>().actor;
  if (!actor) throw new AppError('UNAUTHENTICATED');
  return actor;
});

/**
 * Guard global: semua endpoint wajib login kecuali yang diberi @Public().
 * Urutan cek: login → platform → kesiapan akun → mode SA → role. Kepemilikan data dicek di service.
 * `request.actor` diisi oleh JwtAuthGuard yang berjalan sebelum guard ini.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const actor = ctx.switchToHttp().getRequest<RequestWithActor>().actor;
    if (!actor) throw new AppError('UNAUTHENTICATED');

    const platforms = this.reflector.getAllAndOverride<Platform[] | undefined>(PLATFORMS, targets);
    if (platforms && !platforms.includes(actor.platform)) throw new AppError('PLATFORM_NOT_ALLOWED');

    if (this.reflector.getAllAndOverride<boolean>(ACCOUNT_SETUP, targets)) return true;
    if (actor.mustChangePassword) throw new AppError('PASSWORD_CHANGE_REQUIRED');
    if (actor.totpSetupRequired) throw new AppError('TOTP_SETUP_REQUIRED');

    const role = effectiveRole(actor);
    if (role === null) throw new AppError('MODE_REQUIRED');

    const roles = this.reflector.getAllAndOverride<UserRole[] | undefined>(ROLES, targets);
    if (roles && !roles.includes(role)) throw new AppError('FORBIDDEN');

    return true;
  }
}
