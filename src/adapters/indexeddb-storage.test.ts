import { describe, expect, it } from 'vitest';
import type { Car } from '../core/garage-types';
import { IndexedDbGarageStorage } from './indexeddb-storage';

interface MockStoreSchema {
  keyPath: string;
  data: Map<string, unknown>;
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
 * para probar cierres inesperados de conexión en segundo plano (Safari iPadOS).
 */
function createMockIdbEnvironment(): {
  factory: IDBFactory;
  getOpenCount: () => number;
  getLatestDb: () => MockDatabaseHandle;
} {
  const stores = new Map<string, MockStoreSchema>();
  let openCount = 0;
  let latestHandle: MockDatabaseHandle | null = null;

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
    open(_name: string, _version?: number): IDBOpenDBRequest {
      openCount += 1;
      const isFirstOpen = openCount === 1;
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
        if (isFirstOpen) {
          req.onupgradeneeded?.({ oldVersion: 0 } as IDBVersionChangeEvent);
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
});
