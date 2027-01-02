import {
  addRaceToChampionship,
  removeRaceFromChampionship,
  resolveChampionshipStatus,
  sanitizePointsTable,
} from './championship-engine';
import {
  DEFAULT_FASTEST_LAP_BONUS,
  type Championship,
  type ChampionshipInput,
  type SavedLapEntry,
  type SavedRaceParticipant,
  type SavedRaceRecord,
} from './championship-types';
import type { GarageStoragePort } from './garage-storage-port';
import {
  DEFAULT_DRIVER_BADGE_BG,
  DEFAULT_DRIVER_BADGE_TEXT,
  DEFAULT_MAINTENANCE_INTERVAL_LAPS,
  DEFAULT_TRACK_LENGTH_M,
  DEFAULT_TRACK_SCALE_FACTOR,
  isCarMaintenanceDue,
  normalizeCategories,
  sanitizeDriverNumber,
  sanitizeHexColor,
  sanitizeMaintenanceInterval,
  sanitizeScaleFactor,
  sanitizeShortCode,
  sanitizeTrackLength,
  type Car,
  type CarInput,
  type CarScale,
  type Driver,
  type DriverInput,
  type GarageSnapshot,
  type LaneAssignment,
  type LaneAssignments,
  type LapAttributionResult,
  type RecordLapParams,
  type Track,
  type TrackInput,
  type TrackRecord,
} from './garage-types';
import {
  buildRecordHuntTable,
  type RecordHuntFilter,
  type RecordHuntRow,
} from './record-hunt';
import type { LaneId } from './sensor-port';

export interface GarageStateBundle {
  drivers: Driver[];
  cars: Car[];
  tracks: Track[];
  records: TrackRecord[];
  assignments: LaneAssignments;
  championships: Championship[];
  raceHistory: SavedRaceRecord[];
}

const SEED_TRACK_ID = 'track-speed-race';
const SEED_DRIVER_1_ID = 'driver-p1';
const SEED_DRIVER_2_ID = 'driver-p2';
const SEED_CAR_1_ID = 'car-audi-rs3-999';
const SEED_CAR_2_ID = 'car-mercedes-amg-4';

function generateId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isValidScale(value: unknown): value is CarScale {
  return value === '1:43' || value === '1:32';
}

/**
 * Valida y normaliza un GarageSnapshot antes de importarlo para evitar
 * sobrescribir datos buenos con un JSON corrupto o incompatible.
 */
export function validateGarageSnapshot(raw: unknown): GarageSnapshot {
  if (!isObject(raw)) {
    throw new Error('El archivo de copia de seguridad no es un objeto JSON válido.');
  }

  if (raw.version !== 1 && raw.version !== 2) {
    throw new Error(
      'Versión de copia de seguridad no soportada (se esperaba version: 1 o version: 2).'
    );
  }

  if (!isFiniteNumber(raw.exportedAt)) {
    throw new Error('El campo exportedAt no es válido.');
  }

  if (
    !Array.isArray(raw.drivers) ||
    !Array.isArray(raw.cars) ||
    !Array.isArray(raw.tracks) ||
    !Array.isArray(raw.records)
  ) {
    throw new Error('Faltan colecciones obligatorias (drivers, cars, tracks, records).');
  }

  const drivers: Driver[] = raw.drivers.map((item, idx) => {
    if (!isObject(item) || !isNonEmptyString(item.id) || !isNonEmptyString(item.name)) {
      throw new Error(`Piloto inválido en la posición ${idx + 1}.`);
    }
    return {
      id: item.id.trim(),
      name: item.name.trim().slice(0, 48),
      shortCode: sanitizeShortCode(
        typeof item.shortCode === 'string' ? item.shortCode : undefined,
        item.name
      ),
      number: sanitizeDriverNumber(isFiniteNumber(item.number) ? item.number : idx + 1, idx + 1),
      badgeBg: sanitizeHexColor(
        typeof item.badgeBg === 'string' ? item.badgeBg : undefined,
        DEFAULT_DRIVER_BADGE_BG
      ),
      badgeText: sanitizeHexColor(
        typeof item.badgeText === 'string' ? item.badgeText : undefined,
        DEFAULT_DRIVER_BADGE_TEXT
      ),
      avatarDataUrl: typeof item.avatarDataUrl === 'string' ? item.avatarDataUrl : undefined,
      totalLaps: isFiniteNumber(item.totalLaps) ? Math.max(0, Math.round(item.totalLaps)) : 0,
      totalRaces: isFiniteNumber(item.totalRaces) ? Math.max(0, Math.round(item.totalRaces)) : 0,
      wins: isFiniteNumber(item.wins) ? Math.max(0, Math.round(item.wins)) : 0,
      createdAt: isFiniteNumber(item.createdAt) ? item.createdAt : Date.now(),
    };
  });

  const cars: Car[] = raw.cars.map((item, idx) => {
    if (!isObject(item) || !isNonEmptyString(item.id) || !isNonEmptyString(item.name)) {
      throw new Error(`Coche inválido en la posición ${idx + 1}.`);
    }
    const rawCats = Array.isArray(item.categories)
      ? item.categories.filter((c): c is string => typeof c === 'string')
      : [];
    return {
      id: item.id.trim(),
      name: item.name.trim().slice(0, 64),
      brand: typeof item.brand === 'string' ? item.brand.trim().slice(0, 40) : '',
      manufacturer:
        typeof item.manufacturer === 'string' ? item.manufacturer.trim().slice(0, 48) : '',
      scale: isValidScale(item.scale) ? item.scale : '1:43',
      categories: normalizeCategories(rawCats),
      hasMagnet: typeof item.hasMagnet === 'boolean' ? item.hasMagnet : true,
      tiresNote: typeof item.tiresNote === 'string' ? item.tiresNote.trim().slice(0, 120) : '',
      setupNotes: typeof item.setupNotes === 'string' ? item.setupNotes.trim().slice(0, 400) : '',
      photoDataUrl: typeof item.photoDataUrl === 'string' ? item.photoDataUrl : undefined,
      totalLaps: isFiniteNumber(item.totalLaps) ? Math.max(0, Math.round(item.totalLaps)) : 0,
      lapsSinceMaintenance: isFiniteNumber(item.lapsSinceMaintenance)
        ? Math.max(0, Math.round(item.lapsSinceMaintenance))
        : 0,
      maintenanceIntervalLaps: sanitizeMaintenanceInterval(
        isFiniteNumber(item.maintenanceIntervalLaps) ? item.maintenanceIntervalLaps : undefined,
        DEFAULT_MAINTENANCE_INTERVAL_LAPS
      ),
      lastMaintenanceAt: isFiniteNumber(item.lastMaintenanceAt)
        ? item.lastMaintenanceAt
        : undefined,
      createdAt: isFiniteNumber(item.createdAt) ? item.createdAt : Date.now(),
    };
  });

  const tracks: Track[] = raw.tracks.map((item, idx) => {
    if (!isObject(item) || !isNonEmptyString(item.id) || !isNonEmptyString(item.name)) {
      throw new Error(`Pista inválida en la posición ${idx + 1}.`);
    }
    return {
      id: item.id.trim(),
      name: item.name.trim().slice(0, 64),
      lengthMeters: sanitizeTrackLength(
        isFiniteNumber(item.lengthMeters) ? item.lengthMeters : DEFAULT_TRACK_LENGTH_M
      ),
      scaleFactor: sanitizeScaleFactor(
        isFiniteNumber(item.scaleFactor) ? item.scaleFactor : DEFAULT_TRACK_SCALE_FACTOR
      ),
      photoDataUrl: typeof item.photoDataUrl === 'string' ? item.photoDataUrl : undefined,
      createdAt: isFiniteNumber(item.createdAt) ? item.createdAt : Date.now(),
    };
  });

  if (drivers.length === 0 || cars.length === 0 || tracks.length === 0) {
    throw new Error('La copia de seguridad debe incluir al menos un piloto, un coche y una pista.');
  }

  const driverIds = new Set(drivers.map((d) => d.id));
  const carIds = new Set(cars.map((c) => c.id));
  const trackIds = new Set(tracks.map((t) => t.id));

  const records: TrackRecord[] = raw.records.map((item, idx) => {
    if (
      !isObject(item) ||
      !isNonEmptyString(item.id) ||
      !isNonEmptyString(item.trackId) ||
      !isNonEmptyString(item.carId) ||
      !isNonEmptyString(item.driverId) ||
      !isFiniteNumber(item.bestLapMs) ||
      item.bestLapMs <= 0
    ) {
      throw new Error(`Récord inválido en la posición ${idx + 1}.`);
    }
    return {
      id: item.id.trim(),
      trackId: item.trackId.trim(),
      carId: item.carId.trim(),
      driverId: item.driverId.trim(),
      bestLapMs: item.bestLapMs,
      achievedAt: isFiniteNumber(item.achievedAt) ? item.achievedAt : Date.now(),
    };
  });

  if (!isObject(raw.assignments)) {
    throw new Error('El objeto assignments es obligatorio en la copia de seguridad.');
  }

  const rawLane1 = raw.assignments['1'];
  const rawLane2 = raw.assignments['2'];
  if (!isObject(rawLane1) || !isObject(rawLane2)) {
    throw new Error('Las asignaciones de carriles 1 y 2 son obligatorias.');
  }

  const fallbackDriver1 = drivers[0].id;
  const fallbackDriver2 = drivers[1]?.id ?? drivers[0].id;
  const fallbackCar1 = cars[0].id;
  const fallbackCar2 = cars[1]?.id ?? cars[0].id;

  const lane1DriverId =
    isNonEmptyString(rawLane1.driverId) && driverIds.has(rawLane1.driverId.trim())
      ? rawLane1.driverId.trim()
      : fallbackDriver1;
  const lane1CarId =
    isNonEmptyString(rawLane1.carId) && carIds.has(rawLane1.carId.trim())
      ? rawLane1.carId.trim()
      : fallbackCar1;

  const lane2DriverId =
    isNonEmptyString(rawLane2.driverId) && driverIds.has(rawLane2.driverId.trim())
      ? rawLane2.driverId.trim()
      : fallbackDriver2;
  const lane2CarId =
    isNonEmptyString(rawLane2.carId) && carIds.has(rawLane2.carId.trim())
      ? rawLane2.carId.trim()
      : fallbackCar2;

  const activeTrackId =
    isNonEmptyString(raw.assignments.activeTrackId) &&
    trackIds.has(raw.assignments.activeTrackId.trim())
      ? raw.assignments.activeTrackId.trim()
      : tracks[0].id;

  let championships: Championship[] = [];
  let raceHistory: SavedRaceRecord[] = [];

  if (raw.version === 2) {
    if (raw.championships !== undefined && !Array.isArray(raw.championships)) {
      throw new Error('El campo championships debe ser una lista válida.');
    }
    if (raw.raceHistory !== undefined && !Array.isArray(raw.raceHistory)) {
      throw new Error('El campo raceHistory debe ser una lista válida.');
    }

    championships = (raw.championships ?? []).map((item, idx) => {
      if (!isObject(item) || !isNonEmptyString(item.id) || !isNonEmptyString(item.name)) {
        throw new Error(`Campeonato inválido en la posición ${idx + 1}.`);
      }
      const participantDriverIds = Array.isArray(item.participantDriverIds)
        ? item.participantDriverIds
            .filter((d): d is string => isNonEmptyString(d))
            .map((d) => d.trim())
        : [];
      const roundRaceIds = Array.isArray(item.roundRaceIds)
        ? Array.from(
            new Set(
              item.roundRaceIds
                .filter((r): r is string => isNonEmptyString(r))
                .map((r) => r.trim())
            )
          )
        : [];
      const rawPoints = Array.isArray(item.pointsTable)
        ? item.pointsTable.filter((p): p is number => isFiniteNumber(p) && p >= 0)
        : [10, 6];
      const targetRounds =
        isFiniteNumber(item.targetRounds) && item.targetRounds >= 1
          ? Math.round(item.targetRounds)
          : null;
      const fastestLapBonus =
        isFiniteNumber(item.fastestLapBonus) && item.fastestLapBonus >= 0
          ? Math.round(item.fastestLapBonus * 100) / 100
          : DEFAULT_FASTEST_LAP_BONUS;
      const rawStatus = item.status === 'COMPLETED' ? 'COMPLETED' : 'ACTIVE';

      const base: Championship = {
        id: item.id.trim(),
        name: item.name.trim().slice(0, 64),
        participantDriverIds,
        targetRounds,
        pointsTable: sanitizePointsTable(rawPoints),
        fastestLapBonus,
        status: rawStatus,
        roundRaceIds,
        createdAt: isFiniteNumber(item.createdAt) ? item.createdAt : Date.now(),
      };
      return {
        ...base,
        status: resolveChampionshipStatus(base),
      };
    });

    raceHistory = (raw.raceHistory ?? []).map((item, idx) => {
      if (
        !isObject(item) ||
        !isNonEmptyString(item.id) ||
        !isNonEmptyString(item.trackId) ||
        !isNonEmptyString(item.trackName) ||
        !Array.isArray(item.participants) ||
        !Array.isArray(item.laps)
      ) {
        throw new Error(`Carrera en historial inválida en la posición ${idx + 1}.`);
      }

      const participants: SavedRaceParticipant[] = item.participants
        .filter((p): p is Record<string, unknown> => isObject(p))
        .map((p, pIdx) => ({
          lane: p.lane === 2 ? 2 : 1,
          driverId: isNonEmptyString(p.driverId) ? p.driverId.trim() : '',
          carId: isNonEmptyString(p.carId) ? p.carId.trim() : '',
          position: isFiniteNumber(p.position) ? Math.max(1, Math.round(p.position)) : pIdx + 1,
          laps: isFiniteNumber(p.laps) ? Math.max(0, Math.round(p.laps)) : 0,
          totalTimeMs: isFiniteNumber(p.totalTimeMs) ? Math.max(0, p.totalTimeMs) : 0,
          bestLapMs: isFiniteNumber(p.bestLapMs) && p.bestLapMs > 0 ? p.bestLapMs : null,
          pitStopsCount: isFiniteNumber(p.pitStopsCount)
            ? Math.max(0, Math.round(p.pitStopsCount))
            : 0,
          isDnf: typeof p.isDnf === 'boolean' ? p.isDnf : false,
        }));

      const laps: SavedLapEntry[] = item.laps
        .filter((l): l is Record<string, unknown> => isObject(l))
        .map((l, lIdx) => ({
          lapNumber: isFiniteNumber(l.lapNumber) ? Math.max(1, Math.round(l.lapNumber)) : lIdx + 1,
          lane: l.lane === 2 ? 2 : 1,
          driverId: isNonEmptyString(l.driverId) ? l.driverId.trim() : '',
          carId: isNonEmptyString(l.carId) ? l.carId.trim() : '',
          lapTimeMs: isFiniteNumber(l.lapTimeMs) && l.lapTimeMs > 0 ? l.lapTimeMs : 0,
          scaleSpeedKmh: isFiniteNumber(l.scaleSpeedKmh) ? l.scaleSpeedKmh : null,
          fuelPctAfter: isFiniteNumber(l.fuelPctAfter) ? l.fuelPctAfter : null,
          wasInPit: typeof l.wasInPit === 'boolean' ? l.wasInPit : false,
        }));

      return {
        id: item.id.trim(),
        finishedAt: isFiniteNumber(item.finishedAt) ? item.finishedAt : Date.now(),
        trackId: item.trackId.trim(),
        trackName: item.trackName.trim().slice(0, 64),
        trackLengthMeters: sanitizeTrackLength(
          isFiniteNumber(item.trackLengthMeters) ? item.trackLengthMeters : DEFAULT_TRACK_LENGTH_M
        ),
        scaleFactor: sanitizeScaleFactor(
          isFiniteNumber(item.scaleFactor) ? item.scaleFactor : DEFAULT_TRACK_SCALE_FACTOR
        ),
        targetLaps: isFiniteNumber(item.targetLaps) ? Math.max(1, Math.round(item.targetLaps)) : 1,
        fuelEnabled: typeof item.fuelEnabled === 'boolean' ? item.fuelEnabled : false,
        winnerLane: item.winnerLane === 2 ? 2 : 1,
        winnerDriverId: isNonEmptyString(item.winnerDriverId) ? item.winnerDriverId.trim() : '',
        fastestLapMs:
          isFiniteNumber(item.fastestLapMs) && item.fastestLapMs > 0 ? item.fastestLapMs : null,
        fastestLapDriverId: isNonEmptyString(item.fastestLapDriverId)
          ? item.fastestLapDriverId.trim()
          : null,
        participants,
        laps,
      };
    });
  }

  return {
    version: 2,
    exportedAt: raw.exportedAt,
    drivers,
    cars,
    tracks,
    records,
    assignments: {
      1: { driverId: lane1DriverId, carId: lane1CarId },
      2: { driverId: lane2DriverId, carId: lane2CarId },
      activeTrackId,
    },
    championships,
    raceHistory,
  };
}

/**
 * Servicio de dominio para Pilotos, Garaje de Coches, Pistas y Caza Récords.
 * Serializa las operaciones de escritura para evitar condiciones de carrera cuando
 * ambos carriles cruzan meta casi de forma simultánea.
 */
export class GarageService {
  private readonly storage: GarageStoragePort;
  private readonly now: () => number;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(storage: GarageStoragePort, now: () => number = () => Date.now()) {
    this.storage = storage;
    this.now = now;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Inicializa el almacenamiento y crea una sola vez los datos de ejemplo útiles
   * (idempotente: no duplica ni sobrescribe datos existentes en arranques sucesivos).
   */
  public ensureInitialSeed(): Promise<GarageStateBundle> {
    return this.enqueue(async () => {
      await this.storage.init();

      let tracks = await this.storage.listTracks();
      let drivers = await this.storage.listDrivers();
      let cars = await this.storage.listCars();

      const timestamp = this.now();

      if (tracks.length === 0) {
        const defaultTrack: Track = {
          id: SEED_TRACK_ID,
          name: 'Scalextric Compact Speed Race',
          lengthMeters: DEFAULT_TRACK_LENGTH_M,
          scaleFactor: DEFAULT_TRACK_SCALE_FACTOR,
          createdAt: timestamp,
        };
        await this.storage.saveTrack(defaultTrack);
        tracks = [defaultTrack];
      }

      if (drivers.length === 0) {
        const driver1: Driver = {
          id: SEED_DRIVER_1_ID,
          name: 'Piloto 1',
          shortCode: 'P1',
          number: 1,
          badgeBg: '#0ea5e9',
          badgeText: '#031522',
          totalLaps: 0,
          totalRaces: 0,
          wins: 0,
          createdAt: timestamp,
        };
        const driver2: Driver = {
          id: SEED_DRIVER_2_ID,
          name: 'Piloto 2',
          shortCode: 'P2',
          number: 2,
          badgeBg: '#fb923c',
          badgeText: '#1f0d02',
          totalLaps: 0,
          totalRaces: 0,
          wins: 0,
          createdAt: timestamp + 1,
        };
        await this.storage.saveDriver(driver1);
        await this.storage.saveDriver(driver2);
        drivers = [driver1, driver2];
      }

      if (cars.length === 0) {
        const audi: Car = {
          id: SEED_CAR_1_ID,
          name: 'Audi RS3 Blanco #999',
          brand: 'Audi',
          manufacturer: 'Scalextric Compact',
          scale: '1:43',
          categories: ['Compact 1:43', 'Turismos'],
          hasMagnet: true,
          tiresNote: 'Neumáticos de serie',
          setupNotes: '',
          totalLaps: 0,
          lapsSinceMaintenance: 0,
          maintenanceIntervalLaps: DEFAULT_MAINTENANCE_INTERVAL_LAPS,
          createdAt: timestamp,
        };
        const mercedes: Car = {
          id: SEED_CAR_2_ID,
          name: 'Mercedes-AMG Azul #4',
          brand: 'Mercedes-AMG',
          manufacturer: 'Scalextric Compact',
          scale: '1:43',
          categories: ['Compact 1:43', 'Turismos'],
          hasMagnet: true,
          tiresNote: 'Neumáticos de serie',
          setupNotes: '',
          totalLaps: 0,
          lapsSinceMaintenance: 0,
          maintenanceIntervalLaps: DEFAULT_MAINTENANCE_INTERVAL_LAPS,
          createdAt: timestamp + 1,
        };
        await this.storage.saveCar(audi);
        await this.storage.saveCar(mercedes);
        cars = [audi, mercedes];
      }

      const assignments = await this.reconcileAssignmentsInternal(drivers, cars, tracks);
      const [records, championships, raceHistory] = await Promise.all([
        this.storage.listRecords(),
        this.storage.listChampionships(),
        this.storage.listRaceHistory(),
      ]);

      return { drivers, cars, tracks, records, assignments, championships, raceHistory };
    });
  }

  public async getState(): Promise<GarageStateBundle> {
    await this.writeQueue;
    const [drivers, cars, tracks, records, championships, raceHistory] = await Promise.all([
      this.storage.listDrivers(),
      this.storage.listCars(),
      this.storage.listTracks(),
      this.storage.listRecords(),
      this.storage.listChampionships(),
      this.storage.listRaceHistory(),
    ]);
    const assignments = await this.reconcileAssignmentsInternal(drivers, cars, tracks);
    return { drivers, cars, tracks, records, assignments, championships, raceHistory };
  }

  public async listDrivers(): Promise<Driver[]> {
    await this.writeQueue;
    return this.storage.listDrivers();
  }

  public async listCars(): Promise<Car[]> {
    await this.writeQueue;
    return this.storage.listCars();
  }

  public async listTracks(): Promise<Track[]> {
    await this.writeQueue;
    return this.storage.listTracks();
  }

  public async listRecords(trackId?: string): Promise<TrackRecord[]> {
    await this.writeQueue;
    return this.storage.listRecords(trackId);
  }

  public async getAssignments(): Promise<LaneAssignments> {
    const state = await this.getState();
    return state.assignments;
  }

  // =========================================================================
  // CRUD Pilotos
  // =========================================================================

  public createDriver(input: DriverInput): Promise<Driver> {
    return this.enqueue(async () => {
      const name = input.name.trim().slice(0, 48);
      if (!name) {
        throw new Error('El nombre del piloto es obligatorio.');
      }
      const driver: Driver = {
        id: generateId('driver'),
        name,
        shortCode: sanitizeShortCode(input.shortCode, name),
        number: sanitizeDriverNumber(input.number, 1),
        badgeBg: sanitizeHexColor(input.badgeBg, DEFAULT_DRIVER_BADGE_BG),
        badgeText: sanitizeHexColor(input.badgeText, DEFAULT_DRIVER_BADGE_TEXT),
        avatarDataUrl: input.avatarDataUrl,
        totalLaps: 0,
        totalRaces: 0,
        wins: 0,
        createdAt: this.now(),
      };
      await this.storage.saveDriver(driver);
      return driver;
    });
  }

  public updateDriver(id: string, patch: Partial<DriverInput>): Promise<Driver> {
    return this.enqueue(async () => {
      const existing = await this.storage.getDriver(id);
      if (!existing) {
        throw new Error(`Piloto no encontrado: ${id}`);
      }
      const nextName =
        patch.name !== undefined ? patch.name.trim().slice(0, 48) : existing.name;
      if (!nextName) {
        throw new Error('El nombre del piloto no puede quedar vacío.');
      }
      const updated: Driver = {
        ...existing,
        name: nextName,
        shortCode:
          patch.shortCode !== undefined
            ? sanitizeShortCode(patch.shortCode, nextName)
            : existing.shortCode,
        number:
          patch.number !== undefined
            ? sanitizeDriverNumber(patch.number, existing.number)
            : existing.number,
        badgeBg:
          patch.badgeBg !== undefined
            ? sanitizeHexColor(patch.badgeBg, existing.badgeBg)
            : existing.badgeBg,
        badgeText:
          patch.badgeText !== undefined
            ? sanitizeHexColor(patch.badgeText, existing.badgeText)
            : existing.badgeText,
        avatarDataUrl:
          'avatarDataUrl' in patch ? patch.avatarDataUrl : existing.avatarDataUrl,
      };
      await this.storage.saveDriver(updated);
      return updated;
    });
  }

  public deleteDriver(id: string): Promise<void> {
    return this.enqueue(async () => {
      const drivers = await this.storage.listDrivers();
      if (drivers.length <= 1) {
        throw new Error('Debe existir al menos un piloto en el garaje.');
      }
      await this.storage.deleteDriver(id);
      const remainingDrivers = drivers.filter((d) => d.id !== id);
      const [cars, tracks] = await Promise.all([
        this.storage.listCars(),
        this.storage.listTracks(),
      ]);
      await this.reconcileAssignmentsInternal(remainingDrivers, cars, tracks);
    });
  }

  // =========================================================================
  // CRUD Coches y Mantenimiento
  // =========================================================================

  public createCar(input: CarInput): Promise<Car> {
    return this.enqueue(async () => {
      const name = input.name.trim().slice(0, 64);
      if (!name) {
        throw new Error('El nombre del coche es obligatorio.');
      }
      const car: Car = {
        id: generateId('car'),
        name,
        brand: input.brand.trim().slice(0, 40),
        manufacturer: input.manufacturer.trim().slice(0, 48),
        scale: input.scale === '1:32' ? '1:32' : '1:43',
        categories: normalizeCategories(input.categories),
        hasMagnet: input.hasMagnet ?? true,
        tiresNote: (input.tiresNote ?? '').trim().slice(0, 120),
        setupNotes: (input.setupNotes ?? '').trim().slice(0, 400),
        photoDataUrl: input.photoDataUrl,
        totalLaps: 0,
        lapsSinceMaintenance: 0,
        maintenanceIntervalLaps: sanitizeMaintenanceInterval(
          input.maintenanceIntervalLaps,
          DEFAULT_MAINTENANCE_INTERVAL_LAPS
        ),
        createdAt: this.now(),
      };
      await this.storage.saveCar(car);
      return car;
    });
  }

  public updateCar(id: string, patch: Partial<CarInput>): Promise<Car> {
    return this.enqueue(async () => {
      const existing = await this.storage.getCar(id);
      if (!existing) {
        throw new Error(`Coche no encontrado: ${id}`);
      }
      const nextName =
        patch.name !== undefined ? patch.name.trim().slice(0, 64) : existing.name;
      if (!nextName) {
        throw new Error('El nombre del coche no puede quedar vacío.');
      }
      const updated: Car = {
        ...existing,
        name: nextName,
        brand: patch.brand !== undefined ? patch.brand.trim().slice(0, 40) : existing.brand,
        manufacturer:
          patch.manufacturer !== undefined
            ? patch.manufacturer.trim().slice(0, 48)
            : existing.manufacturer,
        scale: patch.scale !== undefined ? (patch.scale === '1:32' ? '1:32' : '1:43') : existing.scale,
        categories:
          patch.categories !== undefined
            ? normalizeCategories(patch.categories)
            : existing.categories,
        hasMagnet: patch.hasMagnet !== undefined ? patch.hasMagnet : existing.hasMagnet,
        tiresNote:
          patch.tiresNote !== undefined ? patch.tiresNote.trim().slice(0, 120) : existing.tiresNote,
        setupNotes:
          patch.setupNotes !== undefined
            ? patch.setupNotes.trim().slice(0, 400)
            : existing.setupNotes,
        photoDataUrl: 'photoDataUrl' in patch ? patch.photoDataUrl : existing.photoDataUrl,
        maintenanceIntervalLaps:
          patch.maintenanceIntervalLaps !== undefined
            ? sanitizeMaintenanceInterval(
                patch.maintenanceIntervalLaps,
                existing.maintenanceIntervalLaps
              )
            : existing.maintenanceIntervalLaps,
      };
      await this.storage.saveCar(updated);
      return updated;
    });
  }

  public deleteCar(id: string): Promise<void> {
    return this.enqueue(async () => {
      const cars = await this.storage.listCars();
      if (cars.length <= 1) {
        throw new Error('Debe existir al menos un coche en el garaje.');
      }
      await this.storage.deleteCar(id);
      await this.storage.deleteRecordsByCarAllTracks(id);
      const remainingCars = cars.filter((c) => c.id !== id);
      const [drivers, tracks] = await Promise.all([
        this.storage.listDrivers(),
        this.storage.listTracks(),
      ]);
      await this.reconcileAssignmentsInternal(drivers, remainingCars, tracks);
    });
  }

  public markMaintenanceDone(carId: string): Promise<Car> {
    return this.enqueue(async () => {
      const car = await this.storage.getCar(carId);
      if (!car) {
        throw new Error(`Coche no encontrado: ${carId}`);
      }
      const updated: Car = {
        ...car,
        lapsSinceMaintenance: 0,
        lastMaintenanceAt: this.now(),
      };
      await this.storage.saveCar(updated);
      return updated;
    });
  }

  // =========================================================================
  // CRUD Pistas
  // =========================================================================

  public createTrack(input: TrackInput): Promise<Track> {
    return this.enqueue(async () => {
      const name = input.name.trim().slice(0, 64);
      if (!name) {
        throw new Error('El nombre de la pista es obligatorio.');
      }
      const track: Track = {
        id: generateId('track'),
        name,
        lengthMeters: sanitizeTrackLength(input.lengthMeters, DEFAULT_TRACK_LENGTH_M),
        scaleFactor: sanitizeScaleFactor(input.scaleFactor, DEFAULT_TRACK_SCALE_FACTOR),
        photoDataUrl: input.photoDataUrl,
        createdAt: this.now(),
      };
      await this.storage.saveTrack(track);
      return track;
    });
  }

  public updateTrack(id: string, patch: Partial<TrackInput>): Promise<Track> {
    return this.enqueue(async () => {
      const existing = await this.storage.getTrack(id);
      if (!existing) {
        throw new Error(`Pista no encontrada: ${id}`);
      }
      const nextName =
        patch.name !== undefined ? patch.name.trim().slice(0, 64) : existing.name;
      if (!nextName) {
        throw new Error('El nombre de la pista no puede quedar vacío.');
      }
      const updated: Track = {
        ...existing,
        name: nextName,
        lengthMeters:
          patch.lengthMeters !== undefined
            ? sanitizeTrackLength(patch.lengthMeters, existing.lengthMeters)
            : existing.lengthMeters,
        scaleFactor:
          patch.scaleFactor !== undefined
            ? sanitizeScaleFactor(patch.scaleFactor, existing.scaleFactor)
            : existing.scaleFactor,
        photoDataUrl: 'photoDataUrl' in patch ? patch.photoDataUrl : existing.photoDataUrl,
      };
      await this.storage.saveTrack(updated);
      return updated;
    });
  }

  public deleteTrack(id: string): Promise<void> {
    return this.enqueue(async () => {
      const tracks = await this.storage.listTracks();
      if (tracks.length <= 1) {
        throw new Error('Debe existir al menos una pista configurada.');
      }
      await this.storage.deleteTrack(id);
      await this.storage.deleteRecordsByTrack(id);
      const remainingTracks = tracks.filter((t) => t.id !== id);
      const [drivers, cars] = await Promise.all([
        this.storage.listDrivers(),
        this.storage.listCars(),
      ]);
      await this.reconcileAssignmentsInternal(drivers, cars, remainingTracks);
    });
  }

  // =========================================================================
  // Asignaciones de Carril y Pista Activa
  // =========================================================================

  public setLaneAssignment(lane: LaneId, assignment: LaneAssignment): Promise<LaneAssignments> {
    return this.enqueue(async () => {
      const [drivers, cars, tracks] = await Promise.all([
        this.storage.listDrivers(),
        this.storage.listCars(),
        this.storage.listTracks(),
      ]);
      const current = await this.reconcileAssignmentsInternal(drivers, cars, tracks);
      const driverExists = drivers.some((d) => d.id === assignment.driverId);
      const carExists = cars.some((c) => c.id === assignment.carId);
      if (!driverExists) {
        throw new Error(`Piloto no encontrado: ${assignment.driverId}`);
      }
      if (!carExists) {
        throw new Error(`Coche no encontrado: ${assignment.carId}`);
      }
      const next: LaneAssignments = {
        ...current,
        [lane]: {
          driverId: assignment.driverId,
          carId: assignment.carId,
        },
      };
      await this.storage.saveAssignments(next);
      return next;
    });
  }

  public setActiveTrack(trackId: string): Promise<LaneAssignments> {
    return this.enqueue(async () => {
      const [drivers, cars, tracks] = await Promise.all([
        this.storage.listDrivers(),
        this.storage.listCars(),
        this.storage.listTracks(),
      ]);
      if (!tracks.some((t) => t.id === trackId)) {
        throw new Error(`Pista no encontrada: ${trackId}`);
      }
      const current = await this.reconcileAssignmentsInternal(drivers, cars, tracks);
      const next: LaneAssignments = {
        ...current,
        activeTrackId: trackId,
      };
      await this.storage.saveAssignments(next);
      return next;
    });
  }

  // =========================================================================
  // Imputación de Vueltas, Récords y Carreras
  // =========================================================================

  public recordValidLap(params: RecordLapParams): Promise<LapAttributionResult | null> {
    return this.enqueue(async () => {
      if (!Number.isFinite(params.lapTimeMs) || params.lapTimeMs <= 0) {
        return null;
      }

      const assignments = await this.storage.getAssignments();
      const trackId = params.trackId ?? assignments?.activeTrackId;
      const laneAssignment = assignments?.[params.lane];
      const driverId = params.driverId ?? laneAssignment?.driverId;
      const carId = params.carId ?? laneAssignment?.carId;

      if (!trackId || !driverId || !carId) {
        return null;
      }

      const [driver, car, trackRecords] = await Promise.all([
        this.storage.getDriver(driverId),
        this.storage.getCar(carId),
        this.storage.listRecords(trackId),
      ]);

      if (!driver || !car) {
        return null;
      }

      const wasMaintenanceDue = isCarMaintenanceDue(car);

      const updatedDriver: Driver = {
        ...driver,
        totalLaps: driver.totalLaps + 1,
      };

      const updatedCar: Car = {
        ...car,
        totalLaps: car.totalLaps + 1,
        lapsSinceMaintenance: car.lapsSinceMaintenance + 1,
      };

      const maintenanceDue = isCarMaintenanceDue(updatedCar);
      const maintenanceJustReached = !wasMaintenanceDue && maintenanceDue;

      await Promise.all([
        this.storage.saveDriver(updatedDriver),
        this.storage.saveCar(updatedCar),
      ]);

      let previousTrackBestMs: number | null = null;
      let existingCarRecord: TrackRecord | null = null;

      for (const rec of trackRecords) {
        if (previousTrackBestMs === null || rec.bestLapMs < previousTrackBestMs) {
          previousTrackBestMs = rec.bestLapMs;
        }
        if (rec.carId === carId) {
          if (!existingCarRecord || rec.bestLapMs < existingCarRecord.bestLapMs) {
            existingCarRecord = rec;
          }
        }
      }

      let isNewCarRecord = false;
      let isNewTrackRecord = false;
      let savedRecord: TrackRecord | null = existingCarRecord;

      if (!existingCarRecord || params.lapTimeMs < existingCarRecord.bestLapMs) {
        isNewCarRecord = true;
        isNewTrackRecord =
          previousTrackBestMs === null || params.lapTimeMs < previousTrackBestMs;

        const nextRecord: TrackRecord = {
          id: existingCarRecord?.id ?? generateId('rec'),
          trackId,
          carId,
          driverId,
          bestLapMs: params.lapTimeMs,
          achievedAt: this.now(),
        };
        await this.storage.saveRecord(nextRecord);
        savedRecord = nextRecord;
      }

      return {
        isNewCarRecord,
        isNewTrackRecord,
        maintenanceJustReached,
        maintenanceDue,
        driver: updatedDriver,
        car: updatedCar,
        record: savedRecord,
      };
    });
  }

  public recordRaceFinish(winnerLane: LaneId): Promise<void> {
    return this.enqueue(async () => {
      const assignments = await this.storage.getAssignments();
      if (!assignments) {
        return;
      }

      const d1Id = assignments[1].driverId;
      const d2Id = assignments[2].driverId;
      const winnerDriverId = assignments[winnerLane].driverId;

      const participantIds = Array.from(new Set([d1Id, d2Id]));

      for (const driverId of participantIds) {
        const driver = await this.storage.getDriver(driverId);
        if (!driver) {
          continue;
        }
        const updated: Driver = {
          ...driver,
          totalRaces: driver.totalRaces + 1,
          wins: driver.wins + (driverId === winnerDriverId ? 1 : 0),
        };
        await this.storage.saveDriver(updated);
      }
    });
  }

  // =========================================================================
  // Gestión de Récords y Tabla Caza Récords
  // =========================================================================

  public deleteRecord(recordId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.storage.deleteRecord(recordId);
    });
  }

  public deleteCarRecordsOnTrack(trackId: string, carId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.storage.deleteRecordsByCar(trackId, carId);
    });
  }

  public clearCarRecords(carId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.storage.deleteRecordsByCarAllTracks(carId);
    });
  }

  public clearTrackRecords(trackId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.storage.deleteRecordsByTrack(trackId);
    });
  }

  public clearAllRecords(): Promise<void> {
    return this.enqueue(async () => {
      await this.storage.clearAllRecords();
    });
  }

  // =========================================================================
  // Historial de Carreras y Campeonatos (Iteración 4A)
  // =========================================================================

  public async listRaceHistory(): Promise<SavedRaceRecord[]> {
    await this.writeQueue;
    return this.storage.listRaceHistory();
  }

  public saveRaceRecord(race: SavedRaceRecord): Promise<SavedRaceRecord> {
    return this.enqueue(async () => {
      const normalized: SavedRaceRecord = {
        ...race,
        id: race.id.trim() || generateId('race'),
      };
      await this.storage.saveRaceRecord(normalized);
      return normalized;
    });
  }

  public deleteRaceRecord(raceId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.storage.deleteRaceRecord(raceId);
      const championships = await this.storage.listChampionships();
      for (const championship of championships) {
        if (championship.roundRaceIds.includes(raceId)) {
          const updated = removeRaceFromChampionship(championship, raceId);
          await this.storage.saveChampionship(updated);
        }
      }
    });
  }

  public async listChampionships(): Promise<Championship[]> {
    await this.writeQueue;
    return this.storage.listChampionships();
  }

  public createChampionship(input: ChampionshipInput): Promise<Championship> {
    return this.enqueue(async () => {
      const name = input.name.trim().slice(0, 64);
      if (!name) {
        throw new Error('El nombre del campeonato es obligatorio.');
      }
      const participants = Array.from(
        new Set(input.participantDriverIds.map((id) => id.trim()).filter(Boolean))
      );
      if (participants.length === 0) {
        throw new Error('Selecciona al menos un piloto participante.');
      }
      const pointsTable = sanitizePointsTable(input.pointsTable);
      const targetRounds =
        input.targetRounds !== undefined &&
        input.targetRounds !== null &&
        Number.isFinite(input.targetRounds) &&
        input.targetRounds >= 1
          ? Math.round(input.targetRounds)
          : null;
      const fastestLapBonus =
        input.fastestLapBonus !== undefined &&
        Number.isFinite(input.fastestLapBonus) &&
        input.fastestLapBonus >= 0
          ? Math.round(input.fastestLapBonus * 100) / 100
          : DEFAULT_FASTEST_LAP_BONUS;

      const championship: Championship = {
        id: generateId('champ'),
        name,
        participantDriverIds: participants,
        targetRounds,
        pointsTable,
        fastestLapBonus,
        status: 'ACTIVE',
        roundRaceIds: [],
        createdAt: this.now(),
      };
      await this.storage.saveChampionship(championship);
      return championship;
    });
  }

  public deleteChampionship(id: string): Promise<void> {
    return this.enqueue(async () => {
      await this.storage.deleteChampionship(id);
    });
  }

  public registerRaceInChampionship(
    championshipId: string,
    raceId: string
  ): Promise<Championship> {
    return this.enqueue(async () => {
      const [championship, race] = await Promise.all([
        this.storage.getChampionship(championshipId),
        this.storage.getRaceRecord(raceId),
      ]);
      if (!championship) {
        throw new Error(`Campeonato no encontrado: ${championshipId}`);
      }
      if (!race) {
        throw new Error(`Carrera no encontrada en el historial: ${raceId}`);
      }
      const updated = addRaceToChampionship(championship, race.id);
      await this.storage.saveChampionship(updated);
      return updated;
    });
  }

  public removeRoundFromChampionship(
    championshipId: string,
    raceId: string
  ): Promise<Championship> {
    return this.enqueue(async () => {
      const championship = await this.storage.getChampionship(championshipId);
      if (!championship) {
        throw new Error(`Campeonato no encontrado: ${championshipId}`);
      }
      const updated = removeRaceFromChampionship(championship, raceId);
      await this.storage.saveChampionship(updated);
      return updated;
    });
  }

  public async getRecordHuntTable(
    trackId: string,
    filter?: RecordHuntFilter
  ): Promise<RecordHuntRow[]> {
    await this.writeQueue;
    const [track, records, cars, drivers] = await Promise.all([
      this.storage.getTrack(trackId),
      this.storage.listRecords(trackId),
      this.storage.listCars(),
      this.storage.listDrivers(),
    ]);
    if (!track) {
      return [];
    }
    return buildRecordHuntTable({ track, records, cars, drivers, filter });
  }

  // =========================================================================
  // Backup / Restore JSON
  // =========================================================================

  public async exportSnapshot(): Promise<GarageSnapshot> {
    await this.writeQueue;
    const snapshot = await this.storage.exportSnapshot();
    return {
      ...snapshot,
      version: 2,
      exportedAt: this.now(),
    };
  }

  public importSnapshot(raw: unknown): Promise<GarageSnapshot> {
    return this.enqueue(async () => {
      const validated = validateGarageSnapshot(raw);
      await this.storage.importSnapshot(validated);
      return validated;
    });
  }

  private async reconcileAssignmentsInternal(
    drivers: readonly Driver[],
    cars: readonly Car[],
    tracks: readonly Track[]
  ): Promise<LaneAssignments> {
    const existing = await this.storage.getAssignments();

    const driverIds = new Set(drivers.map((d) => d.id));
    const carIds = new Set(cars.map((c) => c.id));
    const trackIds = new Set(tracks.map((t) => t.id));

    const defaultDriver1 = drivers[0]?.id ?? '';
    const defaultDriver2 = drivers[1]?.id ?? defaultDriver1;
    const defaultCar1 = cars[0]?.id ?? '';
    const defaultCar2 = cars[1]?.id ?? defaultCar1;
    const defaultTrack = tracks[0]?.id ?? '';

    const resolved: LaneAssignments = {
      1: {
        driverId:
          existing && driverIds.has(existing[1].driverId)
            ? existing[1].driverId
            : defaultDriver1,
        carId: existing && carIds.has(existing[1].carId) ? existing[1].carId : defaultCar1,
      },
      2: {
        driverId:
          existing && driverIds.has(existing[2].driverId)
            ? existing[2].driverId
            : defaultDriver2,
        carId: existing && carIds.has(existing[2].carId) ? existing[2].carId : defaultCar2,
      },
      activeTrackId:
        existing && trackIds.has(existing.activeTrackId)
          ? existing.activeTrackId
          : defaultTrack,
    };

    const changed =
      !existing ||
      existing.activeTrackId !== resolved.activeTrackId ||
      existing[1].driverId !== resolved[1].driverId ||
      existing[1].carId !== resolved[1].carId ||
      existing[2].driverId !== resolved[2].driverId ||
      existing[2].carId !== resolved[2].carId;

    if (changed) {
      await this.storage.saveAssignments(resolved);
    }

    return resolved;
  }
}
