import type { Platform, UserRole } from './actor';

/**
 * Izin efektif untuk menu web & navigasi Android (FR-AUTH-021, PRD §7.1). Hanya untuk tampilan;
 * backend tetap menegakkan akses di setiap endpoint (NFR-SEC-02).
 */
export const PERMISSIONS = [
  'dashboard.view',
  'map.view',
  'box.list',
  'box.create',
  'box.edit',
  'box.place',
  'trip.view',
  'trip.run',
  'cash.view',
  'batch.view',
  'handover.view',
  'handover.create',
  'bank.view',
  'bank.create',
  'bank.verify',
  'report.view',
  'alert.view',
  'user.manage',
  'master.manage',
  'area.manage',
  'settings.manage',
  'audit.view',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const WEB: Partial<Record<UserRole, readonly Permission[]>> = {
  // Pasang / tarik / pindah kotak hanya di lapangan (Android, sambil perjalanan).
  SUPER_ADMIN: PERMISSIONS.filter((p) => p !== 'box.place'),
  // Bendahara di web: kotak hanya lewat peta, setoran bank tanpa verifikasi, audit baca (PRD §7.1).
  TREASURER: [
    'dashboard.view',
    'map.view',
    'trip.view',
    'cash.view',
    'batch.view',
    'handover.view',
    'bank.view',
    'bank.create',
    'report.view',
    'alert.view',
    'audit.view',
  ],
};

// Android memakai role efektif (SA → mode peran, BR-32). Fitur khusus SA tidak pernah ada di Android (BR-33).
const ANDROID: Partial<Record<UserRole, readonly Permission[]>> = {
  FIELD_TEAM: [
    'dashboard.view',
    'map.view',
    'box.list',
    'box.create',
    'box.edit',
    'box.place',
    'area.manage',
    'trip.view',
    'trip.run',
    'cash.view',
    'handover.view',
    'handover.create',
  ],
  TREASURER: [
    'dashboard.view',
    'map.view',
    'batch.view',
    'handover.view',
    'handover.create',
    'bank.view',
    'bank.create',
  ],
};

export function permissionsFor(platform: Platform, effectiveRole: UserRole | null): Permission[] {
  if (!effectiveRole) return [];
  return [...((platform === 'WEB' ? WEB : ANDROID)[effectiveRole] ?? [])];
}
