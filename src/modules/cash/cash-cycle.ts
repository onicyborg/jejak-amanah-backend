import type { Tx } from '../../common/prisma/prisma.service';

/**
 * Kunci siklus OPEN milik user (BR-03), atau buat baru bila belum ada. Dipakai saat perjalanan
 * masuk kas (BR-04) dan saat pindah kas. Aman dari balapan: indeks unik parsial
 * `cash_cycles(holder_id) WHERE status = 'OPEN'` + ON CONFLICT DO NOTHING lalu baca ulang dengan kunci.
 */
export async function lockOrOpenCycle(
  tx: Tx,
  holderId: string,
  at: Date,
): Promise<{ id: string; created: boolean }> {
  const existing = await lockOpenCycle(tx, holderId);
  if (existing) return { id: existing, created: false };
  const inserted = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO cash_cycles (id, holder_id, status, opened_at, updated_at)
    VALUES (uuidv7(), ${holderId}::uuid, 'OPEN', ${at}, now())
    ON CONFLICT DO NOTHING
    RETURNING id`;
  if (inserted.length) {
    await tx.cashCycleCustodyEvent.create({
      data: { cashCycleId: inserted[0].id, event: 'OPENED', toUserId: holderId },
    });
    return { id: inserted[0].id, created: true };
  }
  return { id: (await lockOpenCycle(tx, holderId))!, created: false };
}

export async function lockOpenCycle(tx: Tx, holderId: string): Promise<string | null> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM cash_cycles WHERE holder_id = ${holderId}::uuid AND status = 'OPEN' FOR UPDATE`;
  return rows[0]?.id ?? null;
}

/**
 * Perjalanan masuk kas lapangan penyimpan kas (FR-TRIP-012, BR-04): status IN_CASH, ditautkan ke
 * siklus terbuka penyimpan kas, `first_trip_at` siklus diperbarui untuk umur siklus (FR-CASH-001).
 */
export async function moveTripToCash(tx: Tx, trip: { id: string; cashKeeperId: string; startedAt: Date }) {
  const cycle = await lockOrOpenCycle(tx, trip.cashKeeperId, new Date());
  await tx.trip.update({ where: { id: trip.id }, data: { status: 'IN_CASH', cashCycleId: cycle.id } });
  await tx.$executeRaw`
    UPDATE cash_cycles SET first_trip_at = LEAST(COALESCE(first_trip_at, ${trip.startedAt}), ${trip.startedAt}),
      updated_at = now()
    WHERE id = ${cycle.id}::uuid`;
  return cycle.id;
}

/** BR-05: foto dana sebelum wajib bila siklus terbuka penyimpan kas sudah berisi ≥ 1 perjalanan IN_CASH. */
export async function openCycleState(tx: Tx, keeperId: string) {
  const cycle = await tx.cashCycle.findFirst({
    where: { holderId: keeperId, status: 'OPEN' },
    select: { id: true, firstTripAt: true, _count: { select: { trips: { where: { status: 'IN_CASH' } } } } },
  });
  return cycle ? { id: cycle.id, firstTripAt: cycle.firstTripAt, inCashTrips: cycle._count.trips } : null;
}
