import type { GarageStoragePort } from '../core/garage-storage-port';
import type {
  Car,
  Driver,
  GarageSnapshot,
  LaneAssignments,
  Track,
  TrackRecord,
} from '../core/garage-types';
import { InMemoryGarageStorage } from './memory-storage';

const DB_NAME = 'slottimer-143-garage';
const DB_VERSION = 1;

const STORE_DRIVERS = 'drivers';
const STORE_CARS = 'cars';
const STORE_TRACKS = 'tracks';
const STORE_RECORDS = 'records';
const STORE_META = 'meta';

const ALL_STORES = [
  STORE_DRIVERS,
  STORE_CARS,
  STORE_TRACKS,
  STORE_RECORDS,
  STORE_META,
];

const META_ASSIGNMENTS_KEY = 'lane_assignments';

interface MetaEntry {
  key: string;
  value: LaneAssignments;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Error en petición IndexedDB.'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Error en transacción IndexedDB.'));
    tx.onabort = () => reject(tx.error ?? new Error('Transacción IndexedDB abortada.'));
  });
}

function isConnectionClosingError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    if (typeof error === 'string') {
      const lower = error.toLowerCase();
      return (
        lower.includes('closing') ||
        lower.includes('closed') ||
        lower.includes('connection')
      );
    }
    return false;
  }

  const candidate = error as { name?: unknown; message?: unknown };
  if (candidate.name === 'InvalidStateError') {
    return true;
  }

  if (typeof candidate.message === 'string') {
    const msg = candidate.message.toLowerCase();
    if (
      msg.includes('closing') ||
      msg.includes('closed') ||
      msg.includes('connection')
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Adaptador de persistencia IndexedDB nativo (sin dependencias externas) con
 * migración limpia por versión, reconexión automática ante cierres en segundo
 * plano (Safari iPadOS/iOS) y transacciones atómicas para copias de seguridad.
 */
export class IndexedDbGarageStorage implements GarageStoragePort {
  private readonly idbFactory: IDBFactory | undefined;
  private db: IDBDatabase | null = null;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(idbFactory?: IDBFactory) {
    this.idbFactory = idbFactory;
  }

  public async init(): Promise<void> {
    await this.ensureOpen();
  }

  private resetConnection(): void {
    this.db = null;
    this.dbPromise = null;
  }

  private ensureOpen(): Promise<IDBDatabase> {
    if (this.db) {
      return Promise.resolve(this.db);
    }
    if (this.dbPromise) {
      return this.dbPromise;
    }

    const factory =
      this.idbFactory ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
    if (!factory) {
      return Promise.reject(new Error('IndexedDB no está disponible en este navegador.'));
    }

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try {
        request = factory.open(DB_NAME, DB_VERSION);
      } catch (err) {
        this.resetConnection();
        reject(err);
        return;
      }

      request.onupgradeneeded = (event) => {
        const db = request.result;
        const oldVersion = event.oldVersion;

        if (oldVersion < 1) {
          if (!db.objectStoreNames.contains(STORE_DRIVERS)) {
            db.createObjectStore(STORE_DRIVERS, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(STORE_CARS)) {
            db.createObjectStore(STORE_CARS, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(STORE_TRACKS)) {
            db.createObjectStore(STORE_TRACKS, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(STORE_RECORDS)) {
            const recordStore = db.createObjectStore(STORE_RECORDS, { keyPath: 'id' });
            recordStore.createIndex('by_track', 'trackId', { unique: false });
            recordStore.createIndex('by_track_car', ['trackId', 'carId'], { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_META)) {
            db.createObjectStore(STORE_META, { keyPath: 'key' });
          }
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onclose = () => {
          this.resetConnection();
        };
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // Ya cerrada
          }
          this.resetConnection();
        };
        this.db = db;
        resolve(db);
      };

      request.onerror = () => {
        this.resetConnection();
        reject(request.error ?? new Error('No se pudo abrir la base de datos IndexedDB.'));
      };
    });

    return this.dbPromise;
  }

  /**
   * Centraliza todas las transacciones de IndexedDB. Si Safari/WebKit cerró la
   * conexión al pasar a segundo plano (p. ej. al abrir la cámara nativa), resetea
   * la conexión, reabre IndexedDB y reintenta la operación una vez de forma transparente.
   */
  private async runWithTransaction<T>(
    storeNames: string | string[],
    mode: IDBTransactionMode,
    executor: (tx: IDBTransaction) => Promise<T> | T
  ): Promise<T> {
    let lastError: unknown;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let db: IDBDatabase | null = null;
      try {
        db = await this.ensureOpen();
        const tx = db.transaction(storeNames, mode);
        const donePromise = transactionDone(tx);
        const result = await executor(tx);
        await donePromise;
        return result;
      } catch (err) {
        lastError = err;
        if (attempt === 0 && isConnectionClosingError(err)) {
          try {
            db?.close();
          } catch {
            // Ignorar si ya está cerrando/cerrada
          }
          this.resetConnection();
          continue;
        }
        throw err;
      }
    }

    throw lastError;
  }

  private getAll<T>(storeName: string): Promise<T[]> {
    return this.runWithTransaction(storeName, 'readonly', (tx) => {
      const store = tx.objectStore(storeName);
      return requestToPromise(store.getAll() as IDBRequest<T[]>);
    });
  }

  private async getByKey<T>(storeName: string, key: IDBValidKey): Promise<T | null> {
    const item = await this.runWithTransaction(storeName, 'readonly', (tx) => {
      const store = tx.objectStore(storeName);
      return requestToPromise(store.get(key) as IDBRequest<T | undefined>);
    });
    return item ?? null;
  }

  private putItem<T>(storeName: string, value: T): Promise<void> {
    return this.runWithTransaction(storeName, 'readwrite', (tx) => {
      tx.objectStore(storeName).put(value);
    });
  }

  private deleteKey(storeName: string, key: IDBValidKey): Promise<void> {
    return this.runWithTransaction(storeName, 'readwrite', (tx) => {
      tx.objectStore(storeName).delete(key);
    });
  }

  public async listDrivers(): Promise<Driver[]> {
    const list = await this.getAll<Driver>(STORE_DRIVERS);
    return list.sort((a, b) => a.createdAt - b.createdAt);
  }

  public getDriver(id: string): Promise<Driver | null> {
    return this.getByKey<Driver>(STORE_DRIVERS, id);
  }

  public saveDriver(driver: Driver): Promise<void> {
    return this.putItem(STORE_DRIVERS, driver);
  }

  public deleteDriver(id: string): Promise<void> {
    return this.deleteKey(STORE_DRIVERS, id);
  }

  public async listCars(): Promise<Car[]> {
    const list = await this.getAll<Car>(STORE_CARS);
    return list.sort((a, b) => a.createdAt - b.createdAt);
  }

  public getCar(id: string): Promise<Car | null> {
    return this.getByKey<Car>(STORE_CARS, id);
  }

  public saveCar(car: Car): Promise<void> {
    return this.putItem(STORE_CARS, car);
  }

  public deleteCar(id: string): Promise<void> {
    return this.deleteKey(STORE_CARS, id);
  }

  public async listTracks(): Promise<Track[]> {
    const list = await this.getAll<Track>(STORE_TRACKS);
    return list.sort((a, b) => a.createdAt - b.createdAt);
  }

  public getTrack(id: string): Promise<Track | null> {
    return this.getByKey<Track>(STORE_TRACKS, id);
  }

  public saveTrack(track: Track): Promise<void> {
    return this.putItem(STORE_TRACKS, track);
  }

  public deleteTrack(id: string): Promise<void> {
    return this.deleteKey(STORE_TRACKS, id);
  }

  public async listRecords(trackId?: string): Promise<TrackRecord[]> {
    const items = await this.runWithTransaction(STORE_RECORDS, 'readonly', (tx) => {
      const store = tx.objectStore(STORE_RECORDS);
      if (trackId) {
        const index = store.index('by_track');
        return requestToPromise(index.getAll(trackId) as IDBRequest<TrackRecord[]>);
      }
      return requestToPromise(store.getAll() as IDBRequest<TrackRecord[]>);
    });
    return items.sort((a, b) => a.bestLapMs - b.bestLapMs);
  }

  public saveRecord(record: TrackRecord): Promise<void> {
    return this.putItem(STORE_RECORDS, record);
  }

  public deleteRecord(id: string): Promise<void> {
    return this.deleteKey(STORE_RECORDS, id);
  }

  public deleteRecordsByCar(trackId: string, carId: string): Promise<void> {
    return this.runWithTransaction(STORE_RECORDS, 'readwrite', async (tx) => {
      const store = tx.objectStore(STORE_RECORDS);
      const index = store.index('by_track_car');
      const keys = await requestToPromise(index.getAllKeys([trackId, carId]));
      for (const key of keys) {
        store.delete(key);
      }
    });
  }

  public deleteRecordsByCarAllTracks(carId: string): Promise<void> {
    return this.runWithTransaction(STORE_RECORDS, 'readwrite', async (tx) => {
      const store = tx.objectStore(STORE_RECORDS);
      const all = await requestToPromise(store.getAll() as IDBRequest<TrackRecord[]>);
      for (const rec of all) {
        if (rec.carId === carId) {
          store.delete(rec.id);
        }
      }
    });
  }

  public deleteRecordsByTrack(trackId: string): Promise<void> {
    return this.runWithTransaction(STORE_RECORDS, 'readwrite', async (tx) => {
      const store = tx.objectStore(STORE_RECORDS);
      const index = store.index('by_track');
      const keys = await requestToPromise(index.getAllKeys(trackId));
      for (const key of keys) {
        store.delete(key);
      }
    });
  }

  public async getAssignments(): Promise<LaneAssignments | null> {
    const entry = await this.getByKey<MetaEntry>(STORE_META, META_ASSIGNMENTS_KEY);
    return entry?.value ?? null;
  }

  public saveAssignments(assignments: LaneAssignments): Promise<void> {
    const entry: MetaEntry = {
      key: META_ASSIGNMENTS_KEY,
      value: assignments,
    };
    return this.putItem(STORE_META, entry);
  }

  public exportSnapshot(): Promise<GarageSnapshot> {
    return this.runWithTransaction(ALL_STORES, 'readonly', async (tx) => {
      const [rawDrivers, rawCars, rawTracks, rawRecords, metaEntry] = await Promise.all([
        requestToPromise(tx.objectStore(STORE_DRIVERS).getAll() as IDBRequest<Driver[]>),
        requestToPromise(tx.objectStore(STORE_CARS).getAll() as IDBRequest<Car[]>),
        requestToPromise(tx.objectStore(STORE_TRACKS).getAll() as IDBRequest<Track[]>),
        requestToPromise(tx.objectStore(STORE_RECORDS).getAll() as IDBRequest<TrackRecord[]>),
        requestToPromise(
          tx.objectStore(STORE_META).get(META_ASSIGNMENTS_KEY) as IDBRequest<MetaEntry | undefined>
        ),
      ]);

      const drivers = rawDrivers.sort((a, b) => a.createdAt - b.createdAt);
      const cars = rawCars.sort((a, b) => a.createdAt - b.createdAt);
      const tracks = rawTracks.sort((a, b) => a.createdAt - b.createdAt);
      const records = rawRecords.sort((a, b) => a.bestLapMs - b.bestLapMs);

      const resolvedAssignments: LaneAssignments = metaEntry?.value ?? {
        1: { driverId: drivers[0]?.id ?? '', carId: cars[0]?.id ?? '' },
        2: {
          driverId: drivers[1]?.id ?? drivers[0]?.id ?? '',
          carId: cars[1]?.id ?? cars[0]?.id ?? '',
        },
        activeTrackId: tracks[0]?.id ?? '',
      };

      return {
        version: 1,
        exportedAt: Date.now(),
        drivers,
        cars,
        tracks,
        records,
        assignments: resolvedAssignments,
      };
    });
  }

  public importSnapshot(snapshot: GarageSnapshot): Promise<void> {
    return this.runWithTransaction(ALL_STORES, 'readwrite', (tx) => {
      const driversStore = tx.objectStore(STORE_DRIVERS);
      const carsStore = tx.objectStore(STORE_CARS);
      const tracksStore = tx.objectStore(STORE_TRACKS);
      const recordsStore = tx.objectStore(STORE_RECORDS);
      const metaStore = tx.objectStore(STORE_META);

      driversStore.clear();
      carsStore.clear();
      tracksStore.clear();
      recordsStore.clear();
      metaStore.clear();

      for (const driver of snapshot.drivers) {
        driversStore.put(driver);
      }
      for (const car of snapshot.cars) {
        carsStore.put(car);
      }
      for (const track of snapshot.tracks) {
        tracksStore.put(track);
      }
      for (const record of snapshot.records) {
        recordsStore.put(record);
      }
      const metaEntry: MetaEntry = {
        key: META_ASSIGNMENTS_KEY,
        value: snapshot.assignments,
      };
      metaStore.put(metaEntry);
    });
  }
}

/**
 * Crea el adaptador de persistencia para navegador: intenta IndexedDB y cae
 * automáticamente a almacenamiento en memoria si IndexedDB falla o está bloqueado.
 */
export async function createBrowserGarageStorage(): Promise<{
  storage: GarageStoragePort;
  backend: 'indexeddb' | 'memory';
}> {
  const idb = new IndexedDbGarageStorage();
  try {
    await idb.init();
    return { storage: idb, backend: 'indexeddb' };
  } catch {
    const fallback = new InMemoryGarageStorage();
    await fallback.init();
    return { storage: fallback, backend: 'memory' };
  }
}
