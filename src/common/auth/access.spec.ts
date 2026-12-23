import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError } from '../errors/app-error';
import { ACCOUNT_SETUP, AccessGuard, IS_PUBLIC, PLATFORMS, ROLES } from './access';
import { permissionsFor } from './permissions';
import { type Actor, actingMode, effectiveRole } from './actor';

const actor = (over: Partial<Actor>): Actor => ({
  userId: 'u1',
  role: 'FIELD_TEAM',
  platform: 'ANDROID',
  deviceId: null,
  activeMode: null,
  ip: null,
  userAgent: null,
  ...over,
});

function run(meta: Record<string, unknown>, a?: Actor) {
  const reflector = { getAllAndOverride: (key: string) => meta[key] } as unknown as Reflector;
  const ctx = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => ({ actor: a }) }),
  } as unknown as ExecutionContext;
  return () => new AccessGuard(reflector).canActivate(ctx);
}

const codeOf = (fn: () => unknown) => {
  try {
    fn();
    return 'OK';
  } catch (e) {
    return (e as AppError).code;
  }
};

describe('effectiveRole / actingMode (BR-32, FR-AUD-002)', () => {
  it('SA di Android memakai role mode peran', () => {
    expect(effectiveRole(actor({ role: 'SUPER_ADMIN', activeMode: 'TREASURER' }))).toBe('TREASURER');
    expect(effectiveRole(actor({ role: 'SUPER_ADMIN', activeMode: null }))).toBeNull();
  });
  it('SA di web tetap SUPER_ADMIN, mode diabaikan', () => {
    expect(effectiveRole(actor({ role: 'SUPER_ADMIN', platform: 'WEB', activeMode: 'FIELD_TEAM' }))).toBe(
      'SUPER_ADMIN',
    );
  });
  it('acting_mode hanya diisi untuk SA', () => {
    expect(actingMode(actor({ role: 'SUPER_ADMIN', platform: 'WEB' }))).toBe('WEB');
    expect(actingMode(actor({ role: 'SUPER_ADMIN', activeMode: 'FIELD_TEAM' }))).toBe('FIELD_TEAM');
    expect(actingMode(actor({ role: 'TREASURER', activeMode: 'FIELD_TEAM' }))).toBeNull();
  });
});

describe('AccessGuard', () => {
  it('endpoint publik lolos tanpa login', () => {
    expect(codeOf(run({ [IS_PUBLIC]: true }))).toBe('OK');
  });
  it('tanpa actor → UNAUTHENTICATED', () => {
    expect(codeOf(run({}))).toBe('UNAUTHENTICATED');
  });
  it('platform salah → PLATFORM_NOT_ALLOWED (BR-33: fitur SA hanya web)', () => {
    const a = actor({ role: 'SUPER_ADMIN', activeMode: 'TREASURER' });
    expect(codeOf(run({ [PLATFORMS]: ['WEB'], [ROLES]: ['SUPER_ADMIN'] }, a))).toBe('PLATFORM_NOT_ALLOWED');
  });
  it('SA di Android tanpa mode → MODE_REQUIRED', () => {
    expect(codeOf(run({ [ROLES]: ['FIELD_TEAM'] }, actor({ role: 'SUPER_ADMIN' })))).toBe('MODE_REQUIRED');
  });
  it('SA mode Tim lapangan diperlakukan seperti TL, bukan bendahara', () => {
    const a = actor({ role: 'SUPER_ADMIN', activeMode: 'FIELD_TEAM' });
    expect(codeOf(run({ [ROLES]: ['FIELD_TEAM'] }, a))).toBe('OK');
    expect(codeOf(run({ [ROLES]: ['TREASURER'] }, a))).toBe('FORBIDDEN');
    expect(codeOf(run({ [ROLES]: ['SUPER_ADMIN'] }, a))).toBe('FORBIDDEN');
  });
  it('role tidak cocok → FORBIDDEN', () => {
    expect(codeOf(run({ [ROLES]: ['TREASURER'] }, actor({})))).toBe('FORBIDDEN');
  });
});

describe('Kesiapan akun (FR-AUTH-003, D1)', () => {
  it('wajib ganti kata sandi / setup kode keamanan, kecuali endpoint @AccountSetup', () => {
    const mcp = actor({ mustChangePassword: true });
    expect(codeOf(run({}, mcp))).toBe('PASSWORD_CHANGE_REQUIRED');
    expect(codeOf(run({ [ACCOUNT_SETUP]: true }, mcp))).toBe('OK');
    const web = actor({ role: 'TREASURER', platform: 'WEB', totpSetupRequired: true });
    expect(codeOf(run({}, web))).toBe('TOTP_SETUP_REQUIRED');
  });

  it('SA tanpa mode tetap boleh membuka /auth/me dan /auth/mode', () => {
    expect(codeOf(run({ [ACCOUNT_SETUP]: true }, actor({ role: 'SUPER_ADMIN' })))).toBe('OK');
  });
});

describe('Izin efektif (FR-AUTH-021, BR-33)', () => {
  it('fitur khusus SA tidak pernah muncul di Android', () => {
    for (const role of ['FIELD_TEAM', 'TREASURER'] as const) {
      const p = permissionsFor('ANDROID', role);
      for (const saOnly of ['user.manage', 'settings.manage', 'box.verify', 'bank.verify'])
        expect(p).not.toContain(saOnly);
    }
  });

  it('bendahara web tanpa kelola kotak dan verifikasi setoran bank (PRD §7.1)', () => {
    const p = permissionsFor('WEB', 'TREASURER');
    expect(p).toContain('bank.create');
    expect(p).not.toContain('bank.verify');
    expect(p).not.toContain('box.list');
    expect(permissionsFor('WEB', 'FIELD_TEAM')).toEqual([]);
  });
});
