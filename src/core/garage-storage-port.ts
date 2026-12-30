import type {
  Car,
  Driver,
  GarageSnapshot,
  LaneAssignments,
  Track,
  TrackRecord,
} from './garage-types';

/**
 * Puerto asíncrono de persistencia para Pilotos, Garaje, Pistas y Récords.
 * Permite desacoplar completamente la lógica de dominio de IndexedDB o memoria.
 */
export interface GarageStoragePort {
  init(): Promise<void>;

  // Drivers
  listDrivers(): Promise<Driver[]>;
  getDriver(id: string): Promise<Driver | null>;
  saveDriver(driver: Driver): Promise<void>;
  deleteDriver(id: string): Promise<void>;

  // Cars
  listCars(): Promise<Car[]>;
  getCar(id: string): Promise<Car | null>;
  saveCar(car: Car): Promise<void>;
  deleteCar(id: string): Promise<void>;

  // Tracks
  listTracks(): Promise<Track[]>;
  getTrack(id: string): Promise<Track | null>;
  saveTrack(track: Track): Promise<void>;
  deleteTrack(id: string): Promise<void>;

  // Track Records
  listRecords(trackId?: string): Promise<TrackRecord[]>;
  saveRecord(record: TrackRecord): Promise<void>;
  deleteRecord(id: string): Promise<void>;
  deleteRecordsByCar(trackId: string, carId: string): Promise<void>;
  deleteRecordsByCarAllTracks(carId: string): Promise<void>;
  deleteRecordsByTrack(trackId: string): Promise<void>;

  // Assignments & active track
  getAssignments(): Promise<LaneAssignments | null>;
  saveAssignments(assignments: LaneAssignments): Promise<void>;

  // Backup / Restore
  exportSnapshot(): Promise<GarageSnapshot>;
  importSnapshot(snapshot: GarageSnapshot): Promise<void>;
}
