export type SensorSourceType = 'webrtc' | 'local-camera' | 'keyboard-sim' | 'esp32';

export interface SensorSourceMeta {
  readonly id: SensorSourceType;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly available: boolean;
  readonly availabilityNote?: string;
  readonly supportsCalibration: boolean;
  readonly supportsSignalMeter: boolean;
}

export const SENSOR_SOURCES: readonly SensorSourceMeta[] = [
  {
    id: 'webrtc',
    label: 'iPhone (WebRTC)',
    shortLabel: 'iPhone',
    description: 'Sensor óptico remoto en iPhone conectado por código QR / PeerJS.',
    available: true,
    supportsCalibration: true,
    supportsSignalMeter: true,
  },
  {
    id: 'local-camera',
    label: 'Cámara Local',
    shortLabel: 'Cámara Local',
    description: 'Usa la cámara integrada de este dispositivo con ROIs configurables.',
    available: true,
    supportsCalibration: true,
    supportsSignalMeter: true,
  },
  {
    id: 'keyboard-sim',
    label: 'Simulador Teclado (1/2)',
    shortLabel: 'Teclado (1/2)',
    description: 'Teclas 1 y 2: toque = vuelta · mantener = parada en boxes.',
    available: true,
    supportsCalibration: false,
    supportsSignalMeter: true,
  },
  {
    id: 'esp32',
    label: 'ESP32 (Wi-Fi)',
    shortLabel: 'ESP32',
    description: 'Sensor hardware óptico/Hall vía WebSocket en red local.',
    available: false,
    availabilityNote: 'Disponible en Iteración 4B',
    supportsCalibration: false,
    supportsSignalMeter: true,
  },
] as const;

const SENSOR_SOURCE_MAP: ReadonlyMap<SensorSourceType, SensorSourceMeta> = new Map(
  SENSOR_SOURCES.map((meta) => [meta.id, meta])
);

export function isSensorSourceType(value: unknown): value is SensorSourceType {
  return (
    value === 'webrtc' ||
    value === 'local-camera' ||
    value === 'keyboard-sim' ||
    value === 'esp32'
  );
}

export function getSensorSourceMeta(type: SensorSourceType): SensorSourceMeta {
  return SENSOR_SOURCE_MAP.get(type) ?? SENSOR_SOURCES[0];
}

export function isSensorSourceAvailable(type: SensorSourceType): boolean {
  return getSensorSourceMeta(type).available;
}
