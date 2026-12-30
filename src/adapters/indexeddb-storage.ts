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

/**
 * Adaptador de persistencia IndexedDB nativo (sin dependencias externas) con
 * migración limpia por versión y transacciones atómicas para copias de seguridad.
 */
export class IndexedDbGarageStorage implements GarageStoragePort {
  private db: IDBDatabase | null = null;
  private openPromise: Promise<IDBDatabase> | null = null;

  public async init(): Promise<void> {
    await this.getDb();
  }

  private getDb(): Promise<IDBDatabase> {
    if (this.db) {
      return Promise.resolve(this.db);
    }
    if (this.openPromise) {
      return this.openPromise;
    }

    if (typeof indexedDB === 'undefined') {
      return Promise.reject(new Error('IndexedDB no está disponible en este navegador.'));
    }

    this.openPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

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
        db.onversionchange = () => {
          db.close();
          this.db = null;
          this.openPromise = null;
        };
        this.db = db;
        resolve(db);
      };

      request.onerror = () => {
        this.openPromise = null;
        reject(request.error ?? new Error('No se pudo abrir la base de datos IndexedDB.'));
      };
    });

    return this.openPromise;
  }

  private async getAll<T>(storeName: string): Promise<T[]> {
    const db = await this.getDb();
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const items = await requestToPromise(store.getAll() as IDBRequest<T[]>);
    await transactionDone(tx);
    return items;
  }

  private async getByKey<T>(storeName: string, key: IDBValidKey): Promise<T | null> {
    const db = await this.getDb();
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const item = await requestToPromise(store.get(key) as IDBRequest<T | undefined>);
    await transactionDone(tx);
    return item ?? null;
  }

  private async putItem<T>(storeName: string, value: T): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(value);
    await transactionDone(tx);
  }

  private async deleteKey(storeName: string, key: IDBValidKey): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    await transactionDone(tx);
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
    const db = await this.getDb();
    const tx = db.transaction(STORE_RECORDS, 'readonly');
    const store = tx.objectStore(STORE_RECORDS);
    let items: TrackRecord[];
    if (trackId) {
      const index = store.index('by_track');
      items = await requestToPromise(index.getAll(trackId) as IDBRequest<TrackRecord[]>);
    } else {
      items = await requestToPromise(store.getAll() as IDBRequest<TrackRecord[]>);
    }
    await transactionDone(tx);
    return items.sort((a, b) => a.bestLapMs - b.bestLapMs);
  }

  public saveRecord(record: TrackRecord): Promise<void> {
    return this.putItem(STORE_RECORDS, record);
  }

  public deleteRecord(id: string): Promise<void> {
    return this.deleteKey(STORE_RECORDS, id);
  }

  public async deleteRecordsByCar(trackId: string, carId: string): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(STORE_RECORDS, 'readwrite');
    const store = tx.objectStore(STORE_RECORDS);
    const index = store.index('by_track_car');
    const keys = await requestToPromise(index.getAllKeys([trackId, carId]));
    for (const key of keys) {
      store.delete(key);
    }
    await transactionDone(tx);
  }

  public async deleteRecordsByCarAllTracks(carId: string): Promise<void> {
    const all = await this.listRecords();
    const toDelete = all.filter((r) => r.carId === carId);
    if (toDelete.length === 0) {
      return;
    }
    const db = await this.getDb();
    const tx = db.transaction(STORE_RECORDS, 'readwrite');
    const store = tx.objectStore(STORE_RECORDS);
    for (const rec of toDelete) {
      store.delete(rec.id);
    }
    await transactionDone(tx);
  }

  public async deleteRecordsByTrack(trackId: string): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(STORE_RECORDS, 'readwrite');
    const store = tx.objectStore(STORE_RECORDS);
    const index = store.index('by_track');
    const keys = await requestToPromise(index.getAllKeys(trackId));
    for (const key of keys) {
      store.delete(key);
    }
    await transactionDone(tx);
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

  public async exportSnapshot(): Promise<GarageSnapshot> {
    const [drivers, cars, tracks, records, assignments] = await Promise.all([
      this.listDrivers(),
      this.listCars(),
      this.listTracks(),
      this.listRecords(),
      this.getAssignments(),
    ]);

    const resolvedAssignments: LaneAssignments = assignments ?? {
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
  }

  public async importSnapshot(snapshot: GarageSnapshot): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(
      [STORE_DRIVERS, STORE_CARS, STORE_TRACKS, STORE_RECORDS, STORE_META],
      'readwrite'
    );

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

    await transactionDone(tx);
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
