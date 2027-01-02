import { describe, expect, it } from 'vitest';
import type { Championship, SavedRaceRecord } from '../core/championship-types';
import type { Car, Driver, Track, TrackRecord } from '../core/garage-types';
import { IndexedDbGarageStorage } from './indexeddb-storage';

interface MockStoreSchema {
  keyPath: string;
  data: Map<string, unknown>;
}

interface MockIdbOptions {
  initialVersion?: number;
  seedStores?: Record<string, { keyPath: string; items: Record<string, unknown>[] }>;
}

interface MockDatabaseHandle {
  readonly id: number;
  readonly db: IDBDatabase;
  triggerClose(): void;
  failNextTransactionWith(error: Error): void;
  abortNextTransactionWith(error: Error): void;
  getCloseCallCount(): number;
}

/**
 * Factory ligero en memoria que simula IDBFactory / IDBDatabase / IDBTransaction
 * para probar migraciones de esquema v1 -> v2 y cierres inesperados de conexión
 * en segundo plano (Safari iPadOS).
 */
function createMockIdbEnvironment(options: MockIdbOptions = {}): {
  factory: IDBFactory;
  getOpenCount: () => number;
  getLatestDb: () => MockDatabaseHandle;
  getUpgradeHistory: () => Array<{ oldVersion: number; newVersion: number }>;
  getStoreNames: () => string[];
} {
  const stores = new Map<string, MockStoreSchema>();
  let currentVersion = options.initialVersion ?? 0;
  let openCount = 0;
  let latestHandle: MockDatabaseHandle | null = null;
  const upgradeHistory: Array<{ oldVersion: number; newVersion: number }> = [];

  if (options.seedStores) {
    for (const [name, seed] of Object.entries(options.seedStores)) {
      const data = new Map<string, unknown>();
      for (const item of seed.items) {
        data.set(String(item[seed.keyPath]), structuredClone(item));
      }
      stores.set(name, { keyPath: seed.keyPath, data });
    }
  }

  function ensureStore(name: string, keyPath: string): MockStoreSchema {
    let schema = stores.get(name);
    if (!schema) {
      schema = { keyPath, data: new Map<string, unknown>() };
      stores.set(name, schema);
    }
    return schema;
  }

  function makeRequest<T>(value: T): IDBRequest<T> {
    const req = {
      result: value,
      error: null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
    };
    queueMicrotask(() => {
      req.onsuccess?.(new Event('success'));
    });
    return req as unknown as IDBRequest<T>;
  }

  function createDatabaseHandle(id: number): MockDatabaseHandle {
    let closed = false;
    let closeCallCount = 0;
    let syncTxError: Error | null = null;
    let asyncAbortError: Error | null = null;

    const dbObj = {
      objectStoreNames: {
        contains(name: string): boolean {
          return stores.has(name);
        },
      },
      onclose: null as ((ev: Event) => void) | null,
      onversionchange: null as ((ev: Event) => void) | null,
      createObjectStore(name: string, options?: IDBObjectStoreParameters) {
        const keyPath = typeof options?.keyPath === 'string' ? options.keyPath : 'id';
        ensureStore(name, keyPath);
        return {
          createIndex() {
            return {};
          },
        };
      },
      close() {
        closed = true;
        closeCallCount += 1;
      },
      transaction(storeNames: string | string[], _mode?: IDBTransactionMode): IDBTransaction {
        if (syncTxError) {
          const err = syncTxError;
          syncTxError = null;
          throw err;
        }
        if (closed) {
          throw new DOMException(
            "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.",
            'InvalidStateError'
          );
        }

        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        for (const name of names) {
          if (!stores.has(name)) {
            throw new Error(`Store no encontrado: ${name}`);
          }
        }

        const abortErr = asyncAbortError;
        asyncAbortError = null;

        const txObj = {
          error: abortErr,
          oncomplete: null as ((ev: Event) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onabort: null as ((ev: Event) => void) | null,
          objectStore(storeName: string) {
            const schema = stores.get(storeName)!;
            return {
              put(value: Record<string, unknown>) {
                if (!abortErr) {
                  const key = String(value[schema.keyPath]);
                  schema.data.set(key, structuredClone(value));
                }
                return makeRequest(undefined);
              },
              get(key: IDBValidKey) {
                const found = schema.data.get(String(key));
                return makeRequest(found !== undefined ? structuredClone(found) : undefined);
              },
              getAll() {
                return makeRequest(
                  Array.from(schema.data.values()).map((item) => structuredClone(item))
                );
              },
              delete(key: IDBValidKey) {
                if (!abortErr) {
                  schema.data.delete(String(key));
                }
                return makeRequest(undefined);
              },
              clear() {
                if (!abortErr) {
                  schema.data.clear();
                }
                return makeRequest(undefined);
              },
              index() {
                return {
                  getAll() {
                    return makeRequest(
                      Array.from(schema.data.values()).map((item) => structuredClone(item))
                    );
                  },
                  getAllKeys() {
                    return makeRequest(Array.from(schema.data.keys()));
                  },
                };
              },
            };
          },
        };

        // Completa o aborta en el siguiente tick tras procesarse las peticiones de la transacción
        setTimeout(() => {
          if (abortErr) {
            txObj.onabort?.(new Event('abort'));
          } else {
            txObj.oncomplete?.(new Event('complete'));
          }
        }, 0);

        return txObj as unknown as IDBTransaction;
      },
    };

    return {
      id,
      db: dbObj as unknown as IDBDatabase,
      triggerClose() {
        closed = true;
        dbObj.onclose?.(new Event('close'));
      },
      failNextTransactionWith(error: Error) {
        syncTxError = error;
      },
      abortNextTransactionWith(error: Error) {
        asyncAbortError = error;
      },
      getCloseCallCount() {
        return closeCallCount;
      },
    };
  }

  const factory = {
    open(_name: string, version?: number): IDBOpenDBRequest {
      openCount += 1;
      const requestedVersion = version ?? Math.max(1, currentVersion);
      const handle = createDatabaseHandle(openCount);
      latestHandle = handle;

      const req = {
        result: handle.db,
        error: null,
        onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
      };

      queueMicrotask(() => {
        if (requestedVersion > currentVersion) {
          const oldVersion = currentVersion;
          currentVersion = requestedVersion;
          upgradeHistory.push({ oldVersion, newVersion: requestedVersion });
          req.onupgradeneeded?.({
            oldVersion,
            newVersion: requestedVersion,
          } as IDBVersionChangeEvent);
        }
        req.onsuccess?.(new Event('success'));
      });

      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return {
    factory,
    getOpenCount: () => openCount,
    getLatestDb: () => {
      if (!latestHandle) {
        throw new Error('La base de datos mock aún no se ha abierto.');
      }
      return latestHandle;
    },
    getUpgradeHistory: () => [...upgradeHistory],
    getStoreNames: () => Array.from(stores.keys()),
  };
}

function makeSampleCar(overrides: Partial<Car> = {}): Car {
  return {
    id: 'car-1',
    name: 'Audi RS3 Blanco #999',
    brand: 'Audi',
    manufacturer: 'Scalextric Compact',
    scale: '1:43',
    categories: ['Compact 1:43', 'Turismos'],
    hasMagnet: true,
    tiresNote: 'Serie',
    setupNotes: '',
    totalLaps: 0,
    lapsSinceMaintenance: 0,
    maintenanceIntervalLaps: 200,
    createdAt: 1000,
    ...overrides,
  };
}

describe('IndexedDbGarageStorage (reconexión automática Safari iPadOS)', () => {
  it('reabre automáticamente IndexedDB y guarda sin error cuando se dispara db.onclose en segundo plano', async () => {
    const env = createMockIdbEnvironment();
    const storage = new IndexedDbGarageStorage(env.factory);

    await storage.init();
    expect(env.getOpenCount()).toBe(1);

    const initialCar = makeSampleCar();
    await storage.saveCar(initialCar);

    // Simula Safari cerrando la conexión al pasar a segundo plano (cámara nativa)
    env.getLatestDb().triggerClose();

    // La siguiente escritura debe reabrir automáticamente la BD y completarse sin error
    const updatedCar = makeSampleCar({
      name: 'Audi RS3 con Foto',
      photoDataUrl: 'data:image/jpeg;base64,AAAA',
    });
    await storage.saveCar(updatedCar);

    expect(env.getOpenCount()).toBe(2);
    const loaded = await storage.getCar(initialCar.id);
    expect(loaded).toEqual(updatedCar);
  });

  it('reintenta transparentemente tras InvalidStateError ("The database connection is closing.")', async () => {
    const env = createMockIdbEnvironment();
    const storage = new IndexedDbGarageStorage(env.factory);

    await storage.init();
    const firstDb = env.getLatestDb();
    expect(env.getOpenCount()).toBe(1);

    // Simula exactamente el error observado en iPadOS Safari al volver de la cámara
    firstDb.failNextTransactionWith(
      new DOMException(
        "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.",
        'InvalidStateError'
      )
    );

    const carWithPhoto = makeSampleCar({
      id: 'car-camera-test',
      name: 'Mercedes-AMG Azul #4',
      photoDataUrl: 'data:image/webp;base64,BBBB',
    });

    await storage.saveCar(carWithPhoto);

    // Debe haber cerrado/reseteado la conexión rota, reabierto una nueva y persistido el coche
    expect(env.getOpenCount()).toBe(2);
    expect(firstDb.getCloseCallCount()).toBeGreaterThanOrEqual(1);

    const loaded = await storage.getCar(carWithPhoto.id);
    expect(loaded).toEqual(carWithPhoto);
  });

  it('también reintenta si la transacción aborta de forma asíncrona por conexión cerrada y propaga errores ajenos', async () => {
    const env = createMockIdbEnvironment();
    const storage = new IndexedDbGarageStorage(env.factory);

    await storage.init();
    env
      .getLatestDb()
      .abortNextTransactionWith(
        new DOMException('The database connection is closing.', 'InvalidStateError')
      );

    const car = makeSampleCar({ id: 'car-async-retry' });
    await storage.saveCar(car);

    expect(env.getOpenCount()).toBe(2);
    expect(await storage.getCar(car.id)).toEqual(car);

    // Un error no relacionado con cierre de conexión (ej. QuotaExceededError) no se oculta
    env
      .getLatestDb()
      .failNextTransactionWith(new DOMException('Quota exceeded', 'QuotaExceededError'));
    await expect(storage.saveCar(makeSampleCar({ id: 'car-quota' }))).rejects.toThrow(
      /Quota exceeded/
    );
    expect(env.getOpenCount()).toBe(2);
  });

  it('migra de forma segura de v1 a v2 creando championships y raceHistory sin borrar datos v1 y manteniendo reconexión Safari', async () => {
    const v1Car = makeSampleCar({
      id: 'car-v1',
      name: 'Audi RS3 v1',
      photoDataUrl: 'data:image/jpeg;base64,V1PHOTO',
    });
    const v1Driver: Driver = {
      id: 'driver-v1',
      name: 'Piloto v1',
      shortCode: 'PV1',
      number: 1,
      badgeBg: '#0ea5e9',
      badgeText: '#031522',
      totalLaps: 42,
      totalRaces: 3,
      wins: 2,
      createdAt: 1000,
    };
    const v1Track: Track = {
      id: 'track-v1',
      name: 'Pista v1',
      lengthMeters: 5.36,
      scaleFactor: 43,
      createdAt: 1000,
    };
    const v1Record: TrackRecord = {
      id: 'rec-v1',
      trackId: v1Track.id,
      carId: v1Car.id,
      driverId: v1Driver.id,
      bestLapMs: 3420,
      achievedAt: 2000,
    };

    const env = createMockIdbEnvironment({
      initialVersion: 1,
      seedStores: {
        drivers: { keyPath: 'id', items: [v1Driver as unknown as Record<string, unknown>] },
        cars: { keyPath: 'id', items: [v1Car as unknown as Record<string, unknown>] },
        tracks: { keyPath: 'id', items: [v1Track as unknown as Record<string, unknown>] },
        records: { keyPath: 'id', items: [v1Record as unknown as Record<string, unknown>] },
        meta: {
          keyPath: 'key',
          items: [
            {
              key: 'lane_assignments',
              value: {
                1: { driverId: v1Driver.id, carId: v1Car.id },
                2: { driverId: v1Driver.id, carId: v1Car.id },
                activeTrackId: v1Track.id,
              },
            },
          ],
        },
      },
    });

    const storage = new IndexedDbGarageStorage(env.factory);
    await storage.init();

    // Verifica migración v1 -> v2 y creación de nuevos stores sin perder datos v1
    expect(env.getUpgradeHistory()).toEqual([{ oldVersion: 1, newVersion: 2 }]);
    expect(env.getStoreNames()).toEqual(
      expect.arrayContaining(['drivers', 'cars', 'tracks', 'records', 'meta', 'championships', 'raceHistory'])
    );

    expect(await storage.listCars()).toEqual([v1Car]);
    expect(await storage.listDrivers()).toEqual([v1Driver]);
    expect(await storage.listTracks()).toEqual([v1Track]);
    expect(await storage.listRecords()).toEqual([v1Record]);

    // Prueba reconexión automática Safari iPadOS sobre los nuevos stores v2
    const champ: Championship = {
      id: 'champ-v2',
      name: 'Copa Migrada',
      participantDriverIds: [v1Driver.id],
      targetRounds: 5,
      pointsTable: [10, 6],
      fastestLapBonus: 1,
      status: 'ACTIVE',
      roundRaceIds: [],
      createdAt: 5000,
    };
    const race: SavedRaceRecord = {
      id: 'race-v2',
      finishedAt: 6000,
      trackId: v1Track.id,
      trackName: v1Track.name,
      trackLengthMeters: 5.36,
      scaleFactor: 43,
      targetLaps: 10,
      fuelEnabled: true,
      winnerLane: 1,
      winnerDriverId: v1Driver.id,
      fastestLapMs: 3420,
      fastestLapDriverId: v1Driver.id,
      participants: [],
      laps: [],
    };

    env.getLatestDb().failNextTransactionWith(
      new DOMException('The database connection is closing.', 'InvalidStateError')
    );
    await storage.saveChampionship(champ);
    expect(env.getOpenCount()).toBe(2);
    expect(await storage.listChampionships()).toEqual([champ]);

    env.getLatestDb().triggerClose();
    await storage.saveRaceRecord(race);
    expect(env.getOpenCount()).toBe(3);
    expect(await storage.listRaceHistory()).toEqual([race]);

    // clearAllRecords limpia solo records manteniendo intactos los demás stores
    await storage.clearAllRecords();
    expect(await storage.listRecords()).toEqual([]);
    expect(await storage.listCars()).toEqual([v1Car]);
    expect(await storage.listChampionships()).toEqual([champ]);
  });
});
