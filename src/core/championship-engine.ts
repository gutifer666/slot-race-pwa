import type {
  Championship,
  ChampionshipStanding,
  ChampionshipStatus,
  SavedRaceRecord,
} from './championship-types';

/**
 * Parsea un baremo personalizado de puntos separado por comas (p. ej. "12, 8, 5, 3").
 * Descarta entradas vacías y exige enteros/números no negativos.
 */
export function parsePointsTable(raw: string): number[] {
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (parts.length === 0) {
    return [];
  }

  const parsed: number[] = [];
  for (const part of parts) {
    const value = Number(part);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`Puntuación inválida en el baremo: "${part}"`);
    }
    parsed.push(Math.round(value * 100) / 100);
  }
  return parsed;
}

export function sanitizePointsTable(points: readonly number[]): number[] {
  const cleaned = points
    .filter((value) => Number.isFinite(value) && value >= 0)
    .map((value) => Math.round(value * 100) / 100);
  return cleaned.length > 0 ? cleaned : [10, 6];
}

export function resolveChampionshipStatus(
  championship: Pick<Championship, 'targetRounds' | 'roundRaceIds' | 'status'>
): ChampionshipStatus {
  if (
    championship.targetRounds !== null &&
    championship.targetRounds > 0 &&
    championship.roundRaceIds.length >= championship.targetRounds
  ) {
    return 'COMPLETED';
  }
  return championship.status === 'COMPLETED' && championship.targetRounds === null
    ? 'COMPLETED'
    : 'ACTIVE';
}

export function isChampionshipCompleted(
  championship: Pick<Championship, 'targetRounds' | 'roundRaceIds' | 'status'>
): boolean {
  return resolveChampionshipStatus(championship) === 'COMPLETED';
}

/**
 * Añade una carrera al campeonato de forma pura e inmutable:
 * - Impide registrar dos veces la misma carrera en el mismo torneo.
 * - Impide añadir rondas a un campeonato ya completado.
 * - Marca automáticamente `status: 'COMPLETED'` al alcanzar `targetRounds`.
 */
export function addRaceToChampionship(
  championship: Championship,
  raceId: string
): Championship {
  const trimmedId = raceId.trim();
  if (!trimmedId) {
    throw new Error('El identificador de carrera es obligatorio.');
  }
  if (championship.roundRaceIds.includes(trimmedId)) {
    throw new Error('Esta carrera ya está registrada en este campeonato.');
  }
  if (isChampionshipCompleted(championship)) {
    throw new Error('El campeonato ya ha alcanzado todas sus rondas y está completado.');
  }

  const nextRoundRaceIds = [...championship.roundRaceIds, trimmedId];
  const reachedTarget =
    championship.targetRounds !== null &&
    championship.targetRounds > 0 &&
    nextRoundRaceIds.length >= championship.targetRounds;

  return {
    ...championship,
    roundRaceIds: nextRoundRaceIds,
    status: reachedTarget ? 'COMPLETED' : 'ACTIVE',
  };
}

/**
 * Elimina una ronda de un campeonato y recalcula su estado (reabriendo a ACTIVE
 * si tenía `targetRounds` definido y queda por debajo del objetivo).
 */
export function removeRaceFromChampionship(
  championship: Championship,
  raceId: string
): Championship {
  const nextRoundRaceIds = championship.roundRaceIds.filter((id) => id !== raceId);
  if (nextRoundRaceIds.length === championship.roundRaceIds.length) {
    return championship;
  }

  const nextStatus: ChampionshipStatus =
    championship.targetRounds !== null && championship.targetRounds > 0
      ? nextRoundRaceIds.length >= championship.targetRounds
        ? 'COMPLETED'
        : 'ACTIVE'
      : championship.status;

  return {
    ...championship,
    roundRaceIds: nextRoundRaceIds,
    status: nextStatus,
  };
}

interface MutableStanding {
  driverId: string;
  racesPlayed: number;
  wins: number;
  podiums: number;
  fastestLaps: number;
  points: number;
  bestLapMs: number | null;
}

function getRaceFromLookup(
  racesById: ReadonlyMap<string, SavedRaceRecord> | Readonly<Record<string, SavedRaceRecord>>,
  raceId: string
): SavedRaceRecord | undefined {
  if (racesById instanceof Map) {
    return racesById.get(raceId);
  }
  return (racesById as Readonly<Record<string, SavedRaceRecord>>)[raceId];
}

/**
 * Motor puro de clasificación de campeonato.
 *
 * Reglas consistentes:
 * - Cada participante clasificado (`!isDnf`) recibe `pointsTable[position - 1] ?? 0`.
 * - Los pilotos marcados `isDnf` NO reciben puntos de posición, victorias, podios
 *   ni bono de vuelta rápida.
 * - El bono de vuelta rápida (`fastestLapBonus`) se concede al piloto clasificado
 *   (`!isDnf`) con la vuelta válida más rápida de la carrera.
 * - Desempate determinista:
 *   1) `points` desc, 2) `wins` desc, 3) `fastestLaps` desc,
 *   4) `bestLapMs` asc (`null` al final), 5) `driverId` asc.
 */
export function computeChampionshipStandings(
  championship: Championship,
  racesById: ReadonlyMap<string, SavedRaceRecord> | Readonly<Record<string, SavedRaceRecord>>
): ChampionshipStanding[] {
  const byDriver = new Map<string, MutableStanding>();

  const ensureDriver = (driverId: string): MutableStanding => {
    let entry = byDriver.get(driverId);
    if (!entry) {
      entry = {
        driverId,
        racesPlayed: 0,
        wins: 0,
        podiums: 0,
        fastestLaps: 0,
        points: 0,
        bestLapMs: null,
      };
      byDriver.set(driverId, entry);
    }
    return entry;
  };

  for (const driverId of championship.participantDriverIds) {
    ensureDriver(driverId);
  }

  for (const raceId of championship.roundRaceIds) {
    const race = getRaceFromLookup(racesById, raceId);
    if (!race) {
      continue;
    }

    const sortedParticipants = [...race.participants].sort((a, b) => a.position - b.position);

    let fastestEligibleDriverId: string | null = null;
    let fastestEligibleLapMs = Number.POSITIVE_INFINITY;

    for (const participant of sortedParticipants) {
      const entry = ensureDriver(participant.driverId);
      entry.racesPlayed += 1;

      const validLap =
        participant.bestLapMs !== null &&
        Number.isFinite(participant.bestLapMs) &&
        participant.bestLapMs > 0
          ? participant.bestLapMs
          : null;

      if (validLap !== null) {
        entry.bestLapMs =
          entry.bestLapMs === null ? validLap : Math.min(entry.bestLapMs, validLap);
      }

      if (participant.isDnf) {
        continue;
      }

      const positionPoints =
        participant.position >= 1 ? (championship.pointsTable[participant.position - 1] ?? 0) : 0;
      entry.points += positionPoints;

      if (participant.position === 1) {
        entry.wins += 1;
      }
      if (participant.position >= 1 && participant.position <= 3) {
        entry.podiums += 1;
      }

      if (validLap !== null && validLap < fastestEligibleLapMs) {
        fastestEligibleLapMs = validLap;
        fastestEligibleDriverId = participant.driverId;
      }
    }

    // Fallback si la carrera sintética solo informó fastestLapDriverId sin bestLapMs por participante
    if (!fastestEligibleDriverId && race.fastestLapDriverId) {
      const matching = sortedParticipants.find(
        (p) => p.driverId === race.fastestLapDriverId && !p.isDnf
      );
      if (matching) {
        fastestEligibleDriverId = matching.driverId;
      }
    }

    if (fastestEligibleDriverId) {
      const fastestEntry = ensureDriver(fastestEligibleDriverId);
      fastestEntry.fastestLaps += 1;
      if (championship.fastestLapBonus > 0) {
        fastestEntry.points += championship.fastestLapBonus;
      }
    }
  }

  const ordered = Array.from(byDriver.values()).sort((a, b) => {
    if (b.points !== a.points) {
      return b.points - a.points;
    }
    if (b.wins !== a.wins) {
      return b.wins - a.wins;
    }
    if (b.fastestLaps !== a.fastestLaps) {
      return b.fastestLaps - a.fastestLaps;
    }
    const aBest = a.bestLapMs ?? Number.POSITIVE_INFINITY;
    const bBest = b.bestLapMs ?? Number.POSITIVE_INFINITY;
    if (aBest !== bBest) {
      return aBest - bBest;
    }
    return a.driverId.localeCompare(b.driverId);
  });

  return ordered.map((item, idx) => ({
    position: idx + 1,
    driverId: item.driverId,
    racesPlayed: item.racesPlayed,
    wins: item.wins,
    podiums: item.podiums,
    fastestLaps: item.fastestLaps,
    points: item.points,
    bestLapMs: item.bestLapMs,
  }));
}
