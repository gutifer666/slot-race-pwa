import type { LaneId } from './sensor-port';

export interface SavedLapEntry {
  readonly lapNumber: number;
  readonly lane: LaneId;
  readonly driverId: string;
  readonly carId: string;
  readonly lapTimeMs: number;
  readonly scaleSpeedKmh: number | null;
  readonly fuelPctAfter: number | null;
  readonly wasInPit: boolean;
}

export interface SavedRaceParticipant {
  readonly lane: LaneId;
  readonly driverId: string;
  readonly carId: string;
  readonly position: number;
  readonly laps: number;
  readonly totalTimeMs: number;
  readonly bestLapMs: number | null;
  readonly pitStopsCount: number;
  readonly isDnf: boolean;
}

export interface SavedRaceRecord {
  readonly id: string;
  readonly finishedAt: number;
  readonly trackId: string;
  readonly trackName: string;
  readonly trackLengthMeters: number;
  readonly scaleFactor: number;
  readonly targetLaps: number;
  readonly fuelEnabled: boolean;
  readonly winnerLane: LaneId;
  readonly winnerDriverId: string;
  readonly fastestLapMs: number | null;
  readonly fastestLapDriverId: string | null;
  readonly participants: readonly SavedRaceParticipant[];
  readonly laps: readonly SavedLapEntry[];
}

export type ChampionshipStatus = 'ACTIVE' | 'COMPLETED';

export type ScoringPresetId = 'duel-2' | 'classic-top10' | 'custom';

export interface ScoringPreset {
  readonly id: ScoringPresetId;
  readonly label: string;
  readonly pointsTable: readonly number[];
}

export const SCORING_PRESETS: readonly ScoringPreset[] = [
  {
    id: 'duel-2',
    label: 'Duelo 2 pilotos (10, 6)',
    pointsTable: [10, 6],
  },
  {
    id: 'classic-top10',
    label: 'Clásico Top 10 (25, 18, 15…)',
    pointsTable: [25, 18, 15, 12, 10, 8, 6, 4, 2, 1],
  },
  {
    id: 'custom',
    label: 'Personalizado',
    pointsTable: [],
  },
] as const;

export const DEFAULT_FASTEST_LAP_BONUS = 1;

export interface Championship {
  readonly id: string;
  readonly name: string;
  readonly participantDriverIds: string[];
  readonly targetRounds: number | null;
  readonly pointsTable: number[];
  readonly fastestLapBonus: number;
  readonly status: ChampionshipStatus;
  readonly roundRaceIds: string[];
  readonly createdAt: number;
}

export interface ChampionshipInput {
  name: string;
  participantDriverIds: string[];
  targetRounds?: number | null;
  pointsTable: number[];
  fastestLapBonus?: number;
}

export interface ChampionshipStanding {
  readonly position: number;
  readonly driverId: string;
  readonly racesPlayed: number;
  readonly wins: number;
  readonly podiums: number;
  readonly fastestLaps: number;
  readonly points: number;
  readonly bestLapMs: number | null;
}
