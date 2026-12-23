import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AppError } from '../errors/app-error';
import { SettingsService } from '../settings/settings.service';

export const SKIP_VERSION_CHECK = 'app-version:skip';
/** Endpoint yang tetap terbuka untuk aplikasi versi lama (cek versi, health). */
export const SkipVersionCheck = () => SetMetadata(SKIP_VERSION_CHECK, true);

/** `1.2.10` > `1.2.9`. Bagian yang tidak ada dianggap 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

/**
 * NFR-MNT-03 / D6: aplikasi Android mengirim `X-App-Version`; di bawah `min_app_version` → 426.
 * Web tidak mengirim header ini, jadi tidak terkena.
 */
@Injectable()
export class AppVersionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly settings: SettingsService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(SKIP_VERSION_CHECK, [ctx.getHandler(), ctx.getClass()]))
      return true;
    const version = ctx.switchToHttp().getRequest<Request>().header('x-app-version');
    if (!version) return true;
    const min = await this.settings.get('min_app_version');
    if (compareVersions(version, min) < 0) {
      throw new AppError('UPGRADE_REQUIRED', {
        minVersion: min,
        downloadUrl: await this.settings.get('app_download_url'),
      });
    }
    return true;
  }
}
