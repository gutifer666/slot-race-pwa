import type { Championship, SavedRaceRecord } from '../core/championship-types';
import type { GarageStoragePort } from '../core/garage-storage-port';
import type {
  Car,
  Driver,
  GarageSnapshot,
  LaneAssignments,
  Track,
  TrackRecord,
} from '../core/garage-types';

function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Adaptador en memoria para Vitest y fallback automático si IndexedDB
 * no está disponible en el navegador.
 */
export class InMemoryGarageStorage implements GarageStoragePort {
  private readonly drivers = new Map<string, Driver>();
  private readonly cars = new Map<string, Car>();
  private readonly tracks = new Map<string, Track>();
  private readonly records = new Map<string, TrackRecord>();
  private readonly championships = new Map<string, Championship>();
  private readonly raceHistory = new Map<string, SavedRaceRecord>();
  private assignments: LaneAssignments | null = null;

  public async init(): Promise<void> {
    // Sin inicialización externa requerida
  }

  public async listDrivers(): Promise<Driver[]> {
    return Array.from(this.drivers.values())
      .map(clone)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  public async getDriver(id: string): Promise<Driver | null> {
    const found = this.drivers.get(id);
    return found ? clone(found) : null;
  }

  public async saveDriver(driver: Driver): Promise<void> {
    this.drivers.set(driver.id, clone(driver));
  }

  public async deleteDriver(id: string): Promise<void> {
    this.drivers.delete(id);
  }

  public async listCars(): Promise<Car[]> {
    return Array.from(this.cars.values())
      .map(clone)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  public async getCar(id: string): Promise<Car | null> {
    const found = this.cars.get(id);
    return found ? clone(found) : null;
  }

  public async saveCar(car: Car): Promise<void> {
    this.cars.set(car.id, clone(car));
  }

  public async deleteCar(id: string): Promise<void> {
    this.cars.delete(id);
  }

  public async listTracks(): Promise<Track[]> {
    return Array.from(this.tracks.values())
      .map(clone)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  public async getTrack(id: string): Promise<Track | null> {
    const found = this.tracks.get(id);
    return found ? clone(found) : null;
  }

  public async saveTrack(track: Track): Promise<void> {
    this.tracks.set(track.id, clone(track));
  }

  public async deleteTrack(id: string): Promise<void> {
    this.tracks.delete(id);
  }

  public async listRecords(trackId?: string): Promise<TrackRecord[]> {
    const items = Array.from(this.records.values());
    const filtered = trackId ? items.filter((r) => r.trackId === trackId) : items;
    return filtered.map(clone).sort((a, b) => a.bestLapMs - b.bestLapMs);
  }

  public async saveRecord(record: TrackRecord): Promise<void> {
    this.records.set(record.id, clone(record));
  }

  public async deleteRecord(id: string): Promise<void> {
    this.records.delete(id);
  }

  public async deleteRecordsByCar(trackId: string, carId: string): Promise<void> {
    for (const [id, rec] of this.records.entries()) {
      if (rec.trackId === trackId && rec.carId === carId) {
        this.records.delete(id);
      }
    }
  }

  public async deleteRecordsByCarAllTracks(carId: string): Promise<void> {
    for (const [id, rec] of this.records.entries()) {
      if (rec.carId === carId) {
        this.records.delete(id);
      }
    }
  }

  public async deleteRecordsByTrack(trackId: string): Promise<void> {
    for (const [id, rec] of this.records.entries()) {
      if (rec.trackId === trackId) {
        this.records.delete(id);
      }
    }
  }

  public async clearAllRecords(): Promise<void> {
    this.records.clear();
  }

  public async listRaceHistory(): Promise<SavedRaceRecord[]> {
    return Array.from(this.raceHistory.values())
      .map(clone)
      .sort((a, b) => b.finishedAt - a.finishedAt);
  }

  public async getRaceRecord(id: string): Promise<SavedRaceRecord | null> {
    const found = this.raceHistory.get(id);
    return found ? clone(found) : null;
  }

  public async saveRaceRecord(race: SavedRaceRecord): Promise<void> {
    this.raceHistory.set(race.id, clone(race));
  }

  public async deleteRaceRecord(id: string): Promise<void> {
    this.raceHistory.delete(id);
  }

  public async listChampionships(): Promise<Championship[]> {
    return Array.from(this.championships.values())
      .map(clone)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  public async getChampionship(id: string): Promise<Championship | null> {
    const found = this.championships.get(id);
    return found ? clone(found) : null;
  }

  public async saveChampionship(championship: Championship): Promise<void> {
    this.championships.set(championship.id, clone(championship));
  }

  public async deleteChampionship(id: string): Promise<void> {
    this.championships.delete(id);
  }

  public async getAssignments(): Promise<LaneAssignments | null> {
    return this.assignments ? clone(this.assignments) : null;
  }

  public async saveAssignments(assignments: LaneAssignments): Promise<void> {
    this.assignments = clone(assignments);
  }

  public async exportSnapshot(): Promise<GarageSnapshot> {
    const drivers = await this.listDrivers();
    const cars = await this.listCars();
    const tracks = await this.listTracks();
    const records = await this.listRecords();
    const championships = await this.listChampionships();
    const raceHistory = await this.listRaceHistory();

    const assignments: LaneAssignments = this.assignments
      ? clone(this.assignments)
      : {
          1: { driverId: drivers[0]?.id ?? '', carId: cars[0]?.id ?? '' },
          2: {
            driverId: drivers[1]?.id ?? drivers[0]?.id ?? '',
            carId: cars[1]?.id ?? cars[0]?.id ?? '',
          },
          activeTrackId: tracks[0]?.id ?? '',
        };

    return {
      version: 2,
      exportedAt: Date.now(),
      drivers,
      cars,
      tracks,
      records,
      assignments,
      championships,
      raceHistory,
    };
  }

  public async importSnapshot(snapshot: GarageSnapshot): Promise<void> {
    this.drivers.clear();
    this.cars.clear();
    this.tracks.clear();
    this.records.clear();
    this.championships.clear();
    this.raceHistory.clear();

    for (const d of snapshot.drivers) {
      this.drivers.set(d.id, clone(d));
    }
    for (const c of snapshot.cars) {
      this.cars.set(c.id, clone(c));
    }
    for (const t of snapshot.tracks) {
      this.tracks.set(t.id, clone(t));
    }
    for (const r of snapshot.records) {
      this.records.set(r.id, clone(r));
    }
    for (const ch of snapshot.championships) {
      this.championships.set(ch.id, clone(ch));
    }
    for (const race of snapshot.raceHistory) {
      this.raceHistory.set(race.id, clone(race));
    }
    this.assignments = clone(snapshot.assignments);
  }
}
