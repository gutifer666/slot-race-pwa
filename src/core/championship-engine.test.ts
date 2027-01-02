import { describe, expect, it } from 'vitest';
import {
  addRaceToChampionship,
  computeChampionshipStandings,
  isChampionshipCompleted,
  parsePointsTable,
  removeRaceFromChampionship,
} from './championship-engine';
import {
  SCORING_PRESETS,
  type Championship,
  type SavedRaceParticipant,
  type SavedRaceRecord,
} from './championship-types';

function makeRace(
  id: string,
  participants: SavedRaceParticipant[],
  overrides: Partial<SavedRaceRecord> = {}
): SavedRaceRecord {
  const winner = participants.find((p) => p.position === 1) ?? participants[0];
  let fastestLapMs: number | null = null;
  let fastestLapDriverId: string | null = null;
  for (const p of participants) {
    if (p.bestLapMs !== null && (fastestLapMs === null || p.bestLapMs < fastestLapMs)) {
      fastestLapMs = p.bestLapMs;
      fastestLapDriverId = p.driverId;
    }
  }
  return {
    id,
    finishedAt: 1_700_000_000_000,
    trackId: 'track-1',
    trackName: 'Circuito GP',
    trackLengthMeters: 5.36,
    scaleFactor: 43,
    targetLaps: 15,
    fuelEnabled: true,
    winnerLane: winner?.lane ?? 1,
    winnerDriverId: winner?.driverId ?? '',
    fastestLapMs,
    fastestLapDriverId,
    participants,
    laps: [],
    ...overrides,
  };
}

function makeChampionship(overrides: Partial<Championship> = {}): Championship {
  return {
    id: 'champ-1',
    name: 'Copa Salón',
    participantDriverIds: ['d1', 'd2'],
    targetRounds: null,
    pointsTable: [...SCORING_PRESETS[0].pointsTable], // [10, 6]
    fastestLapBonus: 1,
    status: 'ACTIVE',
    roundRaceIds: [],
    createdAt: 1000,
    ...overrides,
  };
}

describe('championship-engine', () => {
  it('suma puntos por posición y bono de vuelta rápida en el preset Duelo 2 pilotos', () => {
    const r1 = makeRace('r1', [
      {
        lane: 1,
        driverId: 'd1',
        carId: 'c1',
        position: 1,
        laps: 15,
        totalTimeMs: 52000,
        bestLapMs: 3400,
        pitStopsCount: 1,
        isDnf: false,
      },
      {
        lane: 2,
        driverId: 'd2',
        carId: 'c2',
        position: 2,
        laps: 15,
        totalTimeMs: 52800,
        bestLapMs: 3250, // Vuelta rápida para d2
        pitStopsCount: 1,
        isDnf: false,
      },
    ]);

    const champ = addRaceToChampionship(makeChampionship(), 'r1');
    const standings = computeChampionshipStandings(champ, new Map([['r1', r1]]));

    expect(standings).toHaveLength(2);
    expect(standings[0]).toMatchObject({
      position: 1,
      driverId: 'd1',
      racesPlayed: 1,
      wins: 1,
      podiums: 1,
      fastestLaps: 0,
      points: 10,
      bestLapMs: 3400,
    });
    expect(standings[1]).toMatchObject({
      position: 2,
      driverId: 'd2',
      racesPlayed: 1,
      wins: 0,
      podiums: 1,
      fastestLaps: 1,
      points: 7, // 6 + 1 bono VR
      bestLapMs: 3250,
    });
  });

  it('desempata de forma determinista por victorias, vueltas rápidas y mejor vuelta', () => {
    // R1: d1 gana (10) + VR (1) = 11; d2 2º (6)
    // R2: d2 gana (10) + VR (1) = 11; d1 2º (6)
    // Total ambos: 17 pts, 1 victoria, 1 VR -> desempata bestLapMs (d2 tiene 3100 < d1 3200)
    const r1 = makeRace('r1', [
      {
        lane: 1,
        driverId: 'd1',
        carId: 'c1',
        position: 1,
        laps: 10,
        totalTimeMs: 34000,
        bestLapMs: 3200,
        pitStopsCount: 0,
        isDnf: false,
      },
      {
        lane: 2,
        driverId: 'd2',
        carId: 'c2',
        position: 2,
        laps: 10,
        totalTimeMs: 35000,
        bestLapMs: 3300,
        pitStopsCount: 0,
        isDnf: false,
      },
    ]);

    const r2 = makeRace('r2', [
      {
        lane: 2,
        driverId: 'd2',
        carId: 'c2',
        position: 1,
        laps: 10,
        totalTimeMs: 33500,
        bestLapMs: 3100,
        pitStopsCount: 0,
        isDnf: false,
      },
      {
        lane: 1,
        driverId: 'd1',
        carId: 'c1',
        position: 2,
        laps: 10,
        totalTimeMs: 34100,
        bestLapMs: 3250,
        pitStopsCount: 0,
        isDnf: false,
      },
    ]);

    let champ = makeChampionship({ pointsTable: [10, 6], fastestLapBonus: 1 });
    champ = addRaceToChampionship(champ, 'r1');
    champ = addRaceToChampionship(champ, 'r2');

    const standings = computeChampionshipStandings(champ, { r1, r2 });
    expect(standings[0].driverId).toBe('d2');
    expect(standings[0].points).toBe(17);
    expect(standings[1].driverId).toBe('d1');
    expect(standings[1].points).toBe(17);

    // Desempate por victorias (mismos puntos: d3 gana 1 vez [10 pts], d4 hace dos 2ºs [5+5 = 10 pts])
    const r3 = makeRace('r3', [
      {
        lane: 1,
        driverId: 'd3',
        carId: 'c1',
        position: 1,
        laps: 10,
        totalTimeMs: 30000,
        bestLapMs: 3500,
        pitStopsCount: 0,
        isDnf: false,
      },
      {
        lane: 2,
        driverId: 'd4',
        carId: 'c2',
        position: 2,
        laps: 10,
        totalTimeMs: 30500,
        bestLapMs: 3400,
        pitStopsCount: 0,
        isDnf: false,
      },
    ]);
    const r4 = makeRace('r4', [
      {
        lane: 1,
        driverId: 'd5',
        carId: 'c1',
        position: 1,
        laps: 10,
        totalTimeMs: 30000,
        bestLapMs: 3100,
        pitStopsCount: 0,
        isDnf: false,
      },
      {
        lane: 2,
        driverId: 'd4',
        carId: 'c2',
        position: 2,
        laps: 10,
        totalTimeMs: 30200,
        bestLapMs: 3150,
        pitStopsCount: 0,
        isDnf: false,
      },
    ]);

    const tieWinsChamp = makeChampionship({
      participantDriverIds: ['d3', 'd4', 'd5'],
      pointsTable: [10, 5],
      fastestLapBonus: 0,
      roundRaceIds: ['r3', 'r4'],
    });
    const tieWinsStandings = computeChampionshipStandings(tieWinsChamp, { r3, r4 });
    // d5: 10 pts, 1 win, bestLap 3100 -> 1º; d3: 10 pts, 1 win, bestLap 3500 -> 2º; d4: 10 pts, 0 wins -> 3º
    expect(tieWinsStandings.map((s) => s.driverId)).toEqual(['d5', 'd3', 'd4']);
  });

  it('excluye a pilotos DNF de puntos de posición, victorias y bono de vuelta rápida', () => {
    const r1 = makeRace('r1', [
      {
        lane: 1,
        driverId: 'd1',
        carId: 'c1',
        position: 1,
        laps: 15,
        totalTimeMs: 55000,
        bestLapMs: 3600,
        pitStopsCount: 1,
        isDnf: false,
      },
      {
        lane: 2,
        driverId: 'd2',
        carId: 'c2',
        position: 2,
        laps: 8,
        totalTimeMs: 26000,
        bestLapMs: 3000, // Vuelta más rápida absoluta, pero acabó DNF sin gasolina
        pitStopsCount: 0,
        isDnf: true,
      },
    ]);

    const champ = addRaceToChampionship(
      makeChampionship({ pointsTable: [25, 18], fastestLapBonus: 1 }),
      'r1'
    );
    const standings = computeChampionshipStandings(champ, { r1 });

    expect(standings[0]).toMatchObject({
      driverId: 'd1',
      points: 26, // 25 + 1 bono VR (piloto clasificado más rápido)
      wins: 1,
      fastestLaps: 1,
    });
    expect(standings[1]).toMatchObject({
      driverId: 'd2',
      racesPlayed: 1,
      points: 0,
      wins: 0,
      podiums: 0,
      fastestLaps: 0,
    });
  });

  it('cierra automáticamente al alcanzar targetRounds, impide duplicados y recalcula al quitar una ronda', () => {
    const r1 = makeRace('r1', [
      {
        lane: 1,
        driverId: 'd1',
        carId: 'c1',
        position: 1,
        laps: 10,
        totalTimeMs: 35000,
        bestLapMs: 3400,
        pitStopsCount: 0,
        isDnf: false,
      },
      {
        lane: 2,
        driverId: 'd2',
        carId: 'c2',
        position: 2,
        laps: 10,
        totalTimeMs: 36000,
        bestLapMs: 3500,
        pitStopsCount: 0,
        isDnf: false,
      },
    ]);
    const r2 = makeRace('r2', [
      {
        lane: 2,
        driverId: 'd2',
        carId: 'c2',
        position: 1,
        laps: 10,
        totalTimeMs: 34500,
        bestLapMs: 3300,
        pitStopsCount: 0,
        isDnf: false,
      },
      {
        lane: 1,
        driverId: 'd1',
        carId: 'c1',
        position: 2,
        laps: 10,
        totalTimeMs: 35500,
        bestLapMs: 3450,
        pitStopsCount: 0,
        isDnf: false,
      },
    ]);

    let champ = makeChampionship({ targetRounds: 2, fastestLapBonus: 1 });
    champ = addRaceToChampionship(champ, 'r1');
    expect(champ.status).toBe('ACTIVE');
    expect(isChampionshipCompleted(champ)).toBe(false);

    // No permite registrar la misma carrera dos veces
    expect(() => addRaceToChampionship(champ, 'r1')).toThrow(/ya está registrada/i);

    champ = addRaceToChampionship(champ, 'r2');
    expect(champ.status).toBe('COMPLETED');
    expect(isChampionshipCompleted(champ)).toBe(true);

    // No permite añadir más rondas una vez completado
    expect(() => addRaceToChampionship(champ, 'r3')).toThrow(/completado/i);

    // Quitar ronda 2 reabre el campeonato y recalcula puntos inmediatamente
    const reopened = removeRaceFromChampionship(champ, 'r2');
    expect(reopened.status).toBe('ACTIVE');
    expect(reopened.roundRaceIds).toEqual(['r1']);

    const afterRemove = computeChampionshipStandings(reopened, { r1, r2 });
    expect(afterRemove[0]).toMatchObject({ driverId: 'd1', points: 11, wins: 1 });
    expect(afterRemove[1]).toMatchObject({ driverId: 'd2', points: 6, wins: 0 });
  });

  it('parsea baremos personalizados y rechaza valores inválidos', () => {
    expect(parsePointsTable('12, 8, 5, 3, 1')).toEqual([12, 8, 5, 3, 1]);
    expect(parsePointsTable(' 25 , 18 , 15 ')).toEqual([25, 18, 15]);
    expect(() => parsePointsTable('10, -2, 5')).toThrow();
    expect(() => parsePointsTable('10, abc')).toThrow();
  });
});
