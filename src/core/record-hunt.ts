import {
  isCarMaintenanceDue,
  type Car,
  type Driver,
  type Track,
  type TrackRecord,
} from './garage-types';
import { LANE_IDS, type LaneId } from './sensor-port';

export type MagnetFilter = 'all' | 'yes' | 'no';

export interface RecordHuntFilter {
  category?: string;
  brand?: string;
  hasMagnet?: MagnetFilter;
  maintenanceNeededOnly?: boolean;
}

export interface RecordHuntRow {
  readonly position: number;
  readonly record: TrackRecord;
  readonly car: Car;
  readonly driver: Driver | null;
  readonly bestLapMs: number;
  readonly gapToFastestMs: number;
  readonly realSpeedKmh: number;
  readonly scaleSpeedKmh: number;
  readonly maintenanceDue: boolean;
}

export interface ActiveLaneLiveInput {
  readonly car: Car;
  readonly driver: Driver | null;
  readonly sessionBestLapMs: number | null;
}

export interface LiveRecordHuntEntry {
  readonly position: number;
  readonly car: Car;
  readonly driver: Driver | null;
  readonly bestLapMs: number;
  readonly gapToFastestMs: number;
  readonly scaleSpeedKmh: number;
  readonly activeLanes: readonly LaneId[];
  readonly isImprovedInSession: boolean;
  readonly isSessionOnly: boolean;
}

export function computeRealSpeedKmh(lengthMeters: number, lapTimeMs: number): number {
  if (
    !Number.isFinite(lengthMeters) ||
    !Number.isFinite(lapTimeMs) ||
    lengthMeters <= 0 ||
    lapTimeMs <= 0
  ) {
    return 0;
  }
  return (lengthMeters / (lapTimeMs / 1000)) * 3.6;
}

export function computeScaleSpeedKmh(
  lengthMeters: number,
  lapTimeMs: number,
  scaleFactor: number
): number {
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
    return 0;
  }
  return computeRealSpeedKmh(lengthMeters, lapTimeMs) * scaleFactor;
}

export function extractUniqueCategories(cars: readonly Car[]): string[] {
  const seen = new Map<string, string>();
  for (const car of cars) {
    for (const cat of car.categories) {
      const key = cat.toLowerCase();
      if (!seen.has(key)) {
        seen.set(key, cat);
      }
    }
  }
  return Array.from(seen.values()).sort((a, b) => a.localeCompare(b, 'es'));
}

export function extractUniqueBrands(cars: readonly Car[]): string[] {
  const seen = new Map<string, string>();
  for (const car of cars) {
    const cleaned = car.brand.trim();
    if (!cleaned) {
      continue;
    }
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, cleaned);
    }
  }
  return Array.from(seen.values()).sort((a, b) => a.localeCompare(b, 'es'));
}

function matchesFilter(car: Car, filter: RecordHuntFilter | undefined): boolean {
  if (!filter) {
    return true;
  }

  if (filter.category && filter.category.trim().length > 0) {
    const target = filter.category.trim().toLowerCase();
    const hasCategory = car.categories.some((cat) => cat.toLowerCase() === target);
    if (!hasCategory) {
      return false;
    }
  }

  if (filter.brand && filter.brand.trim().length > 0) {
    const targetBrand = filter.brand.trim().toLowerCase();
    if (car.brand.trim().toLowerCase() !== targetBrand) {
      return false;
    }
  }

  if (filter.hasMagnet === 'yes' && !car.hasMagnet) {
    return false;
  }
  if (filter.hasMagnet === 'no' && car.hasMagnet) {
    return false;
  }

  if (filter.maintenanceNeededOnly && !isCarMaintenanceDue(car)) {
    return false;
  }

  return true;
}

export function buildRecordHuntTable(params: {
  track: Track;
  records: readonly TrackRecord[];
  cars: readonly Car[];
  drivers: readonly Driver[];
  filter?: RecordHuntFilter;
}): RecordHuntRow[] {
  const { track, records, cars, drivers, filter } = params;
  const carsById = new Map<string, Car>(cars.map((car) => [car.id, car]));
  const driversById = new Map<string, Driver>(drivers.map((driver) => [driver.id, driver]));

  const matched: Array<{
    record: TrackRecord;
    car: Car;
    driver: Driver | null;
  }> = [];

  for (const record of records) {
    if (record.trackId !== track.id) {
      continue;
    }
    if (!Number.isFinite(record.bestLapMs) || record.bestLapMs <= 0) {
      continue;
    }
    const car = carsById.get(record.carId);
    if (!car) {
      continue;
    }
    if (!matchesFilter(car, filter)) {
      continue;
    }
    matched.push({
      record,
      car,
      driver: driversById.get(record.driverId) ?? null,
    });
  }

  matched.sort((a, b) => {
    if (a.record.bestLapMs !== b.record.bestLapMs) {
      return a.record.bestLapMs - b.record.bestLapMs;
    }
    if (a.record.achievedAt !== b.record.achievedAt) {
      return a.record.achievedAt - b.record.achievedAt;
    }
    return a.car.name.localeCompare(b.car.name, 'es');
  });

  const fastestMs = matched.length > 0 ? matched[0].record.bestLapMs : 0;

  return matched.map((item, idx) => {
    const realSpeedKmh = computeRealSpeedKmh(track.lengthMeters, item.record.bestLapMs);
    const scaleSpeedKmh = computeScaleSpeedKmh(
      track.lengthMeters,
      item.record.bestLapMs,
      track.scaleFactor
    );
    return {
      position: idx + 1,
      record: item.record,
      car: item.car,
      driver: item.driver,
      bestLapMs: item.record.bestLapMs,
      gapToFastestMs: idx === 0 ? 0 : Math.max(0, item.record.bestLapMs - fastestMs),
      realSpeedKmh,
      scaleSpeedKmh,
      maintenanceDue: isCarMaintenanceDue(item.car),
    };
  });
}

/**
 * Proyecta en vivo el ranking histórico de la pista combinándolo con las mejores
 * vueltas actuales de Carril 1 y Carril 2 para destacar en qué posición están
 * rodando ahora mismo.
 */
export function evaluateLiveRecordHunt(params: {
  track: Track;
  ranking: readonly RecordHuntRow[];
  activeLanes: Partial<Record<LaneId, ActiveLaneLiveInput>>;
  limit?: number;
}): LiveRecordHuntEntry[] {
  const { track, ranking, activeLanes, limit = 5 } = params;

  interface MutableCandidate {
    car: Car;
    driver: Driver | null;
    bestLapMs: number;
    activeLanes: LaneId[];
    isImprovedInSession: boolean;
    isSessionOnly: boolean;
  }

  const byCarId = new Map<string, MutableCandidate>();

  for (const row of ranking) {
    byCarId.set(row.car.id, {
      car: row.car,
      driver: row.driver,
      bestLapMs: row.bestLapMs,
      activeLanes: [],
      isImprovedInSession: false,
      isSessionOnly: false,
    });
  }

  for (const laneId of LANE_IDS) {
    const active = activeLanes[laneId];
    if (!active) {
      continue;
    }

    const existing = byCarId.get(active.car.id);
    const sessionLap =
      active.sessionBestLapMs !== null &&
      Number.isFinite(active.sessionBestLapMs) &&
      active.sessionBestLapMs > 0
        ? active.sessionBestLapMs
        : null;

    if (existing) {
      if (!existing.activeLanes.includes(laneId)) {
        existing.activeLanes.push(laneId);
      }
      if (sessionLap !== null && sessionLap < existing.bestLapMs) {
        existing.bestLapMs = sessionLap;
        existing.driver = active.driver;
        existing.isImprovedInSession = true;
      } else if (sessionLap !== null && sessionLap === existing.bestLapMs) {
        existing.isImprovedInSession = true;
      }
    } else if (sessionLap !== null) {
      byCarId.set(active.car.id, {
        car: active.car,
        driver: active.driver,
        bestLapMs: sessionLap,
        activeLanes: [laneId],
        isImprovedInSession: true,
        isSessionOnly: true,
      });
    }
  }

  const sorted = Array.from(byCarId.values()).sort((a, b) => {
    if (a.bestLapMs !== b.bestLapMs) {
      return a.bestLapMs - b.bestLapMs;
    }
    return a.car.name.localeCompare(b.car.name, 'es');
  });

  const fastestMs = sorted.length > 0 ? sorted[0].bestLapMs : 0;

  const fullEntries: LiveRecordHuntEntry[] = sorted.map((item, idx) => ({
    position: idx + 1,
    car: item.car,
    driver: item.driver,
    bestLapMs: item.bestLapMs,
    gapToFastestMs: idx === 0 ? 0 : Math.max(0, item.bestLapMs - fastestMs),
    scaleSpeedKmh: computeScaleSpeedKmh(track.lengthMeters, item.bestLapMs, track.scaleFactor),
    activeLanes: item.activeLanes,
    isImprovedInSession: item.isImprovedInSession,
    isSessionOnly: item.isSessionOnly,
  }));

  if (limit <= 0 || fullEntries.length <= limit) {
    return fullEntries;
  }

  const top = fullEntries.slice(0, limit);
  const includedIds = new Set(top.map((entry) => entry.car.id));
  for (const entry of fullEntries.slice(limit)) {
    if (entry.activeLanes.length > 0 && !includedIds.has(entry.car.id)) {
      top.push(entry);
      includedIds.add(entry.car.id);
    }
  }
  return top;
}
