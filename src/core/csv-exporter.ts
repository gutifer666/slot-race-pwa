import type {
  Championship,
  ChampionshipStanding,
  SavedRaceRecord,
} from './championship-types';
import type { Car, Driver, Track } from './garage-types';
import type { RecordHuntRow } from './record-hunt';

export const UTF8_BOM = '\uFEFF';
const CRLF = '\r\n';

/**
 * Escapa un campo CSV según RFC 4180:
 * envuelve en comillas dobles si contiene comas, comillas o saltos de línea,
 * y duplica las comillas internas.
 */
export function escapeCsvField(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsvDocument(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null | undefined>>
): string {
  const lines = [
    headers.map(escapeCsvField).join(','),
    ...rows.map((row) => row.map(escapeCsvField).join(',')),
  ];
  return `${UTF8_BOM}${lines.join(CRLF)}`;
}

function formatSeconds(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return '';
  }
  return (ms / 1000).toFixed(3);
}

function formatDecimal(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '';
  }
  return value.toFixed(digits);
}

function formatIsoDateTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    return '';
  }
  return new Date(timestampMs).toISOString().replace('T', ' ').slice(0, 19);
}

function formatIsoDate(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    return '';
  }
  return new Date(timestampMs).toISOString().slice(0, 10);
}

/**
 * Exporta el detalle vuelta a vuelta de una carrera con BOM UTF-8.
 */
export function exportRaceToCsv(
  race: SavedRaceRecord,
  driversMap: ReadonlyMap<string, Pick<Driver, 'name'>>,
  carsMap: ReadonlyMap<string, Pick<Car, 'name'>>
): string {
  const headers = [
    'Fecha',
    'Pista',
    'Vuelta',
    'Carril',
    'Piloto',
    'Coche',
    'Tiempo_s',
    'Velocidad_Escala_kmh',
    'Combustible_pct',
    'En_Boxes',
  ] as const;

  const dateStr = formatIsoDateTime(race.finishedAt);

  const rows = race.laps.map((lap) => [
    dateStr,
    race.trackName,
    lap.lapNumber,
    lap.lane,
    driversMap.get(lap.driverId)?.name ?? lap.driverId,
    carsMap.get(lap.carId)?.name ?? lap.carId,
    formatSeconds(lap.lapTimeMs),
    formatDecimal(lap.scaleSpeedKmh, 1),
    formatDecimal(lap.fuelPctAfter, 1),
    lap.wasInPit ? 'Sí' : 'No',
  ]);

  return buildCsvDocument(headers, rows);
}

/**
 * Exporta la tabla de clasificación de un campeonato con BOM UTF-8.
 */
export function exportChampionshipStandingsToCsv(
  championship: Pick<Championship, 'id' | 'name'>,
  standings: readonly ChampionshipStanding[],
  driversMap: ReadonlyMap<string, Pick<Driver, 'name'>>
): string {
  void championship;

  const headers = [
    'Posicion',
    'Piloto',
    'Carreras',
    'Victorias',
    'Vueltas_Rapidas',
    'Mejor_Vuelta_s',
    'Puntos',
  ] as const;

  const rows = standings.map((entry) => [
    entry.position,
    driversMap.get(entry.driverId)?.name ?? entry.driverId,
    entry.racesPlayed,
    entry.wins,
    entry.fastestLaps,
    entry.bestLapMs !== null && entry.bestLapMs > 0 ? formatSeconds(entry.bestLapMs) : '',
    entry.points,
  ]);

  return buildCsvDocument(headers, rows);
}

/**
 * Exporta la tabla histórica de Caza Récords de una pista con BOM UTF-8.
 */
export function exportRecordHuntToCsv(
  track: Pick<Track, 'name'>,
  rows: readonly RecordHuntRow[]
): string {
  const headers = [
    'Pista',
    'Posicion',
    'Coche',
    'Marca',
    'Con_Iman',
    'Piloto',
    'Mejor_Vuelta_s',
    'Diferencia_s',
    'Velocidad_Escala_kmh',
    'Fecha',
  ] as const;

  const dataRows = rows.map((row) => [
    track.name,
    row.position,
    row.car.name,
    row.car.brand,
    row.car.hasMagnet ? 'Sí' : 'No',
    row.driver?.name ?? '',
    formatSeconds(row.bestLapMs),
    formatSeconds(row.gapToFastestMs),
    formatDecimal(row.scaleSpeedKmh, 1),
    formatIsoDate(row.record.achievedAt),
  ]);

  return buildCsvDocument(headers, dataRows);
}
