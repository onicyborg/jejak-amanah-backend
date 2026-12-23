export type UserRole = 'SUPER_ADMIN' | 'FIELD_TEAM' | 'TREASURER';
export type Platform = 'ANDROID' | 'WEB';
export type RoleMode = 'FIELD_TEAM' | 'TREASURER';

/**
 * Siapa yang memanggil API. Diisi oleh guard autentikasi (Fase 1) dan diteruskan ke service;
 * service tidak membaca request mentah.
 */
export interface Actor {
  userId: string;
  role: UserRole;
  platform: Platform;
  deviceId: string | null;
  /** Mode peran SA di Android (BR-32); null untuk web dan untuk role lain. */
  activeMode: RoleMode | null;
  ip: string | null;
  userAgent: string | null;
  /** FR-AUTH-003: hanya endpoint @AccountSetup() yang boleh dipanggil sampai kata sandi diganti. */
  mustChangePassword?: boolean;
  /** D1/FR-AUTH-011: SA & bendahara di web wajib punya kode keamanan aktif. */
  totpSetupRequired?: boolean;
}

/**
 * Role yang dipakai untuk izin. SA di Android memakai izin role modenya (BR-32);
 * SA di Android tanpa mode mengembalikan null (harus ditolak dengan MODE_REQUIRED).
 */
export function effectiveRole(actor: Pick<Actor, 'role' | 'platform' | 'activeMode'>): UserRole | null {
  if (actor.role === 'SUPER_ADMIN' && actor.platform === 'ANDROID') return actor.activeMode;
  return actor.role;
}

/** Nilai audit_logs.acting_mode (FR-AUD-002): hanya diisi untuk SA. */
export function actingMode(actor: Pick<Actor, 'role' | 'platform' | 'activeMode'>): 'WEB' | RoleMode | null {
  if (actor.role !== 'SUPER_ADMIN') return null;
  return actor.platform === 'WEB' ? 'WEB' : actor.activeMode;
}
