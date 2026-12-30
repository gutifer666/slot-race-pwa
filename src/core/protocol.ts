import type { LaneId, SensorCalibrationPhase } from './sensor-port';

/**
 * Alfabeto sin caracteres ambiguos (sin 0, O, 1, I) para códigos de sala legibles.
 */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 4;
export const PEER_ID_PREFIX = 'slottimer-143-';

/**
 * Mensajes enviados desde el Sensor (iPhone) hacia el Panel de Carrera (iPad).
 */
export interface LanePassMessage {
  readonly type: 'LANE_PASS';
  readonly lane: LaneId;
  readonly timestampMs: number;
  readonly signalStrength: number;
}

export interface PitEnterMessage {
  readonly type: 'PIT_ENTER';
  readonly lane: LaneId;
  readonly timestampMs: number;
}

export interface PitExitMessage {
  readonly type: 'PIT_EXIT';
  readonly lane: LaneId;
  readonly timestampMs: number;
}

export interface SensorTelemetryMessage {
  readonly type: 'SENSOR_TELEMETRY';
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly calibrated: boolean;
  readonly signal1: number;
  readonly signal2: number;
  readonly threshold: number;
  readonly cooldownMs: number;
  readonly autoAdapt: boolean;
  readonly pitHoldMs: number;
  readonly inPit1: boolean;
  readonly inPit2: boolean;
}

export interface CalibrationStateMessage {
  readonly type: 'CALIBRATION_STATE';
  readonly state: SensorCalibrationPhase;
  readonly secondsLeft?: number;
}

export interface PongMessage {
  readonly type: 'PONG';
  readonly sentAtMs: number;
  readonly sensorNowMs: number;
}

export type SensorToPanelMessage =
  | LanePassMessage
  | PitEnterMessage
  | PitExitMessage
  | SensorTelemetryMessage
  | CalibrationStateMessage
  | PongMessage;

/**
 * Mensajes enviados desde el Panel de Carrera (iPad) hacia el Sensor (iPhone).
 */
export interface CmdCalibrateMessage {
  readonly type: 'CMD_CALIBRATE';
}

export interface CmdSetConfigMessage {
  readonly type: 'CMD_SET_CONFIG';
  readonly threshold?: number;
  readonly cooldownMs?: number;
  readonly autoAdapt?: boolean;
  readonly pitHoldMs?: number;
}

export interface PingMessage {
  readonly type: 'PING';
  readonly sentAtMs: number;
}

export type PanelToSensorMessage = CmdCalibrateMessage | CmdSetConfigMessage | PingMessage;

export type ProtocolMessage = SensorToPanelMessage | PanelToSensorMessage;

const ROOM_CODE_REGEX = new RegExp(`^[${ROOM_CODE_ALPHABET}]{${ROOM_CODE_LENGTH}}$`);
const CALIBRATION_STATES: ReadonlySet<string> = new Set([
  'idle',
  'countdown',
  'capturing',
  'done',
]);

export function generateRoomCode(): string {
  const chars: string[] = [];
  const alphabetLen = ROOM_CODE_ALPHABET.length;

  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(ROOM_CODE_LENGTH);
    crypto.getRandomValues(bytes);
    for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
      chars.push(ROOM_CODE_ALPHABET[bytes[i] % alphabetLen]);
    }
    return chars.join('');
  }

  for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
    chars.push(ROOM_CODE_ALPHABET[Math.floor(Math.random() * alphabetLen)]);
  }
  return chars.join('');
}

export function normalizeRoomCode(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!ROOM_CODE_REGEX.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export function buildPeerId(roomCode: string): string {
  const normalized = normalizeRoomCode(roomCode);
  if (!normalized) {
    throw new Error(`Código de sala inválido: "${roomCode}"`);
  }
  return `${PEER_ID_PREFIX}${normalized}`;
}

export function buildSensorPairingUrl(roomCode: string, baseUrl?: string): string {
  const normalized = normalizeRoomCode(roomCode);
  if (!normalized) {
    throw new Error(`Código de sala inválido: "${roomCode}"`);
  }
  const origin =
    baseUrl ??
    (typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}`
      : 'https://localhost:5173/');
  const url = new URL(origin);
  url.searchParams.set('mode', 'sensor');
  url.searchParams.set('room', normalized);
  url.hash = '';
  return url.toString();
}

/**
 * Extrae un código de sala válido desde una URL (?room=XXXX), un Peer ID (slottimer-143-XXXX)
 * o un código directo de 4 caracteres.
 */
export function extractRoomCodeFromPayload(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  const direct = normalizeRoomCode(trimmed);
  if (direct) {
    return direct;
  }

  if (trimmed.toLowerCase().startsWith(PEER_ID_PREFIX)) {
    return normalizeRoomCode(trimmed.slice(PEER_ID_PREFIX.length));
  }

  try {
    const parsed = new URL(trimmed);
    const param = parsed.searchParams.get('room');
    if (param) {
      return normalizeRoomCode(param);
    }
  } catch {
    // No es URL válida; intentamos extraer patrón room=XXXX
    const match = trimmed.match(/[?&]room=([A-Za-z0-9]{4})/i);
    if (match?.[1]) {
      return normalizeRoomCode(match[1]);
    }
  }

  return null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isLaneId(value: unknown): value is LaneId {
  return value === 1 || value === 2;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isSensorToPanelMessage(value: unknown): value is SensorToPanelMessage {
  if (!isObject(value) || typeof value.type !== 'string') {
    return false;
  }

  switch (value.type) {
    case 'LANE_PASS':
      return (
        isLaneId(value.lane) &&
        isFiniteNumber(value.timestampMs) &&
        isFiniteNumber(value.signalStrength)
      );

    case 'PIT_ENTER':
    case 'PIT_EXIT':
      return isLaneId(value.lane) && isFiniteNumber(value.timestampMs);

    case 'SENSOR_TELEMETRY':
      return (
        isFiniteNumber(value.fps) &&
        isFiniteNumber(value.width) &&
        isFiniteNumber(value.height) &&
        typeof value.calibrated === 'boolean' &&
        isFiniteNumber(value.signal1) &&
        isFiniteNumber(value.signal2) &&
        isFiniteNumber(value.threshold) &&
        isFiniteNumber(value.cooldownMs) &&
        typeof value.autoAdapt === 'boolean' &&
        isFiniteNumber(value.pitHoldMs) &&
        typeof value.inPit1 === 'boolean' &&
        typeof value.inPit2 === 'boolean'
      );

    case 'CALIBRATION_STATE':
      return (
        typeof value.state === 'string' &&
        CALIBRATION_STATES.has(value.state) &&
        (value.secondsLeft === undefined || isFiniteNumber(value.secondsLeft))
      );

    case 'PONG':
      return isFiniteNumber(value.sentAtMs) && isFiniteNumber(value.sensorNowMs);

    default:
      return false;
  }
}

export function isPanelToSensorMessage(value: unknown): value is PanelToSensorMessage {
  if (!isObject(value) || typeof value.type !== 'string') {
    return false;
  }

  switch (value.type) {
    case 'CMD_CALIBRATE':
      return true;

    case 'CMD_SET_CONFIG':
      return (
        (value.threshold === undefined || isFiniteNumber(value.threshold)) &&
        (value.cooldownMs === undefined || isFiniteNumber(value.cooldownMs)) &&
        (value.autoAdapt === undefined || typeof value.autoAdapt === 'boolean') &&
        (value.pitHoldMs === undefined || isFiniteNumber(value.pitHoldMs))
      );

    case 'PING':
      return isFiniteNumber(value.sentAtMs);

    default:
      return false;
  }
}
