import type { Championship, SavedRaceRecord } from './championship-types';
import type { LaneId } from './sensor-port';

export type CarScale = '1:43' | '1:32';

export interface Driver {
  id: string;
  name: string;
  shortCode: string;
  number: number;
  badgeBg: string;
  badgeText: string;
  avatarDataUrl?: string;
  totalLaps: number;
  totalRaces: number;
  wins: number;
  createdAt: number;
}

export interface Car {
  id: string;
  name: string;
  brand: string;
  manufacturer: string;
  scale: CarScale;
  categories: string[];
  hasMagnet: boolean;
  tiresNote: string;
  setupNotes: string;
  photoDataUrl?: string;
  totalLaps: number;
  lapsSinceMaintenance: number;
  maintenanceIntervalLaps: number;
  lastMaintenanceAt?: number;
  createdAt: number;
}

export interface Track {
  id: string;
  name: string;
  lengthMeters: number;
  scaleFactor: number;
  photoDataUrl?: string;
  createdAt: number;
}

export interface TrackRecord {
  id: string;
  trackId: string;
  carId: string;
  driverId: string;
  bestLapMs: number;
  achievedAt: number;
}

export interface LaneAssignment {
  driverId: string;
  carId: string;
}

export interface LaneAssignments {
  1: LaneAssignment;
  2: LaneAssignment;
  activeTrackId: string;
}

export interface GarageSnapshot {
  version: 2;
  exportedAt: number;
  drivers: Driver[];
  cars: Car[];
  tracks: Track[];
  records: TrackRecord[];
  assignments: LaneAssignments;
  championships: Championship[];
  raceHistory: SavedRaceRecord[];
}

export interface DriverInput {
  name: string;
  shortCode?: string;
  number: number;
  badgeBg?: string;
  badgeText?: string;
  avatarDataUrl?: string;
}

export interface CarInput {
  name: string;
  brand: string;
  manufacturer: string;
  scale?: CarScale;
  categories?: string[];
  hasMagnet?: boolean;
  tiresNote?: string;
  setupNotes?: string;
  photoDataUrl?: string;
  maintenanceIntervalLaps?: number;
}

export interface TrackInput {
  name: string;
  lengthMeters: number;
  scaleFactor?: number;
  photoDataUrl?: string;
}

export interface RecordLapParams {
  lane: LaneId;
  lapTimeMs: number;
  trackId?: string;
  driverId?: string;
  carId?: string;
}

export interface LapAttributionResult {
  readonly isNewCarRecord: boolean;
  readonly isNewTrackRecord: boolean;
  readonly maintenanceJustReached: boolean;
  readonly maintenanceDue: boolean;
  readonly driver: Driver;
  readonly car: Car;
  readonly record: TrackRecord | null;
}

export const DEFAULT_MAINTENANCE_INTERVAL_LAPS = 200;
export const DEFAULT_TRACK_LENGTH_M = 5.36;
export const DEFAULT_TRACK_SCALE_FACTOR = 43;
export const DEFAULT_DRIVER_BADGE_BG = '#0ea5e9';
export const DEFAULT_DRIVER_BADGE_TEXT = '#031522';

export function isCarMaintenanceDue(
  car: Pick<Car, 'lapsSinceMaintenance' | 'maintenanceIntervalLaps'>
): boolean {
  return (
    car.maintenanceIntervalLaps > 0 &&
    car.lapsSinceMaintenance >= car.maintenanceIntervalLaps
  );
}

export function normalizeCategories(categories: readonly string[] | undefined): string[] {
  if (!categories || categories.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of categories) {
    const cleaned = raw.trim().replace(/\s+/g, ' ');
    if (!cleaned) {
      continue;
    }
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(cleaned);
    }
  }
  return result;
}

export function sanitizeShortCode(raw: string | undefined, fallbackName: string): string {
  const source = (raw ?? '').trim();
  const base = source.length > 0 ? source : fallbackName.trim();
  const alphanumeric = base
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
  if (alphanumeric.length > 0) {
    return alphanumeric.slice(0, 3);
  }
  return 'DRV';
}

export function sanitizeDriverNumber(value: number, fallback = 1): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, Math.min(999, Math.round(value)));
}

export function sanitizeHexColor(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') {
    return fallback;
  }
  const trimmed = raw.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return fallback;
}

export function sanitizeMaintenanceInterval(value: number | undefined, fallback = DEFAULT_MAINTENANCE_INTERVAL_LAPS): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.min(100000, Math.round(value)));
}

export function sanitizeTrackLength(value: number, fallback = DEFAULT_TRACK_LENGTH_M): number {
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.round(Math.min(500, Math.max(0.1, value)) * 100) / 100;
}

export function sanitizeScaleFactor(value: number | undefined, fallback = DEFAULT_TRACK_SCALE_FACTOR): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, Math.min(200, Math.round(value)));
}
