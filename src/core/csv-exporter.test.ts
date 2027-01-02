import { describe, expect, it } from 'vitest';
import type {
  Championship,
  ChampionshipStanding,
  SavedRaceRecord,
} from './championship-types';
import {
  UTF8_BOM,
  escapeCsvField,
  exportChampionshipStandingsToCsv,
  exportRaceToCsv,
  exportRecordHuntToCsv,
} from './csv-exporter';
import type { Car, Driver, Track, TrackRecord } from './garage-types';
import type { RecordHuntRow } from './record-hunt';

describe('csv-exporter', () => {
  it('escapa correctamente comas, comillas dobles y saltos de línea según RFC 4180', () => {
    expect(escapeCsvField('Piloto Normal')).toBe('Piloto Normal');
    expect(escapeCsvField('Sainz, Carlos')).toBe('"Sainz, Carlos"');
    expect(escapeCsvField('Audi "Quattro" RS3')).toBe('"Audi ""Quattro"" RS3"');
    expect(escapeCsvField('Línea 1\nLínea 2')).toBe('"Línea 1\nLínea 2"');
    expect(escapeCsvField(null)).toBe('');
  });

  it('exporta acta vuelta a vuelta de carrera con BOM UTF-8, escape RFC 4180 y formato decimal limpio', () => {
    const finishedAt = Date.UTC(2026, 4, 10, 14, 30, 5);
    const race: SavedRaceRecord = {
      id: 'race-1',
      finishedAt,
      trackId: 't1',
      trackName: 'Circuito "Norte", Salón',
      trackLengthMeters: 5.36,
      scaleFactor: 43,
      targetLaps: 2,
      fuelEnabled: true,
      winnerLane: 1,
      winnerDriverId: 'd1',
      fastestLapMs: 3452,
      fastestLapDriverId: 'd1',
      participants: [],
      laps: [
        {
          lapNumber: 1,
          lane: 1,
          driverId: 'd1',
          carId: 'c1',
          lapTimeMs: 3452,
          scaleSpeedKmh: 240.34,
          fuelPctAfter: 83.33,
          wasInPit: false,
        },
        {
          lapNumber: 1,
          lane: 2,
          driverId: 'd2',
          carId: 'c2',
          lapTimeMs: 6120,
          scaleSpeedKmh: 135.56,
          fuelPctAfter: 100,
          wasInPit: true,
        },
      ],
    };

    const driversMap = new Map<string, Pick<Driver, 'name'>>([
      ['d1', { name: 'Alonso, Fernando' }],
      ['d2', { name: 'Max "Mad" Verstappen' }],
    ]);
    const carsMap = new Map<string, Pick<Car, 'name'>>([
      ['c1', { name: 'Audi RS3, #999' }],
      ['c2', { name: 'Mercedes "AMG" #4' }],
    ]);

    const csv = exportRaceToCsv(race, driversMap, carsMap);
    expect(csv.startsWith(UTF8_BOM)).toBe(true);

    const lines = csv.slice(1).split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(
      'Fecha,Pista,Vuelta,Carril,Piloto,Coche,Tiempo_s,Velocidad_Escala_kmh,Combustible_pct,En_Boxes'
    );
    expect(lines[1]).toBe(
      '2026-05-10 14:30:05,"Circuito ""Norte"", Salón",1,1,"Alonso, Fernando","Audi RS3, #999",3.452,240.3,83.3,No'
    );
    expect(lines[2]).toBe(
      '2026-05-10 14:30:05,"Circuito ""Norte"", Salón",1,2,"Max ""Mad"" Verstappen","Mercedes ""AMG"" #4",6.120,135.6,100.0,Sí'
    );
  });

  it('exporta la clasificación de campeonato con BOM UTF-8 y columnas exactas', () => {
    const championship: Pick<Championship, 'id' | 'name'> = {
      id: 'champ-1',
      name: 'Copa 1:43',
    };
    const standings: ChampionshipStanding[] = [
      {
        position: 1,
        driverId: 'd1',
        racesPlayed: 3,
        wins: 2,
        podiums: 3,
        fastestLaps: 1,
        points: 27,
        bestLapMs: 3125,
      },
      {
        position: 2,
        driverId: 'd2',
        racesPlayed: 3,
        wins: 1,
        podiums: 3,
        fastestLaps: 2,
        points: 24,
        bestLapMs: null,
      },
    ];
    const driversMap = new Map<string, Pick<Driver, 'name'>>([
      ['d1', { name: 'Piloto "Uno", Sr.' }],
      ['d2', { name: 'Piloto Dos' }],
    ]);

    const csv = exportChampionshipStandingsToCsv(championship, standings, driversMap);
    expect(csv.startsWith(UTF8_BOM)).toBe(true);

    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toBe('Posicion,Piloto,Carreras,Victorias,Vueltas_Rapidas,Mejor_Vuelta_s,Puntos');
    expect(lines[1]).toBe('1,"Piloto ""Uno"", Sr.",3,2,1,3.125,27');
    expect(lines[2]).toBe('2,Piloto Dos,3,1,2,,24');
  });

  it('exporta la tabla de Caza Récords con BOM UTF-8, escape correcto y formato decimal limpio', () => {
    const track: Pick<Track, 'name'> = { name: 'Speed Race, 1:43' };
    const car: Car = {
      id: 'c1',
      name: 'Porsche "911" GT3',
      brand: 'Porsche',
      manufacturer: 'Carrera GO',
      scale: '1:43',
      categories: ['GT'],
      hasMagnet: false,
      tiresNote: '',
      setupNotes: '',
      totalLaps: 12,
      lapsSinceMaintenance: 12,
      maintenanceIntervalLaps: 200,
      createdAt: 1000,
    };
    const driver: Driver = {
      id: 'd1',
      name: 'Sainz, Carlos',
      shortCode: 'SAI',
      number: 55,
      badgeBg: '#ef4444',
      badgeText: '#ffffff',
      totalLaps: 12,
      totalRaces: 1,
      wins: 1,
      createdAt: 1000,
    };
    const record: TrackRecord = {
      id: 'rec-1',
      trackId: 't1',
      carId: car.id,
      driverId: driver.id,
      bestLapMs: 3600,
      achievedAt: Date.UTC(2026, 4, 12, 10, 0, 0),
    };
    const rows: RecordHuntRow[] = [
      {
        position: 1,
        record,
        car,
        driver,
        bestLapMs: 3600,
        gapToFastestMs: 0,
        realSpeedKmh: 5.36,
        scaleSpeedKmh: 230.48,
        maintenanceDue: false,
      },
    ];

    const csv = exportRecordHuntToCsv(track, rows);
    expect(csv.startsWith(UTF8_BOM)).toBe(true);

    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toBe(
      'Pista,Posicion,Coche,Marca,Con_Iman,Piloto,Mejor_Vuelta_s,Diferencia_s,Velocidad_Escala_kmh,Fecha'
    );
    expect(lines[1]).toBe(
      '"Speed Race, 1:43",1,"Porsche ""911"" GT3",Porsche,No,"Sainz, Carlos",3.600,0.000,230.5,2026-05-12'
    );
  });
});
