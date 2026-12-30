export type LaneId = 1 | 2;

export const LANE_IDS: readonly LaneId[] = [1, 2] as const;

/**
 * Evento agnóstico emitido cuando un coche cruza la línea de detección de un carril.
 */
export interface LanePassEvent {
  readonly lane: LaneId;
  readonly timestampMs: number;
  readonly passCount: number;
  readonly lapTimeMs: number | null;
  readonly signal: number;
}

/**
 * Evento agnóstico emitido cuando un coche entra o sale de parada en boxes sobre el sensor.
 */
export interface PitEvent {
  readonly lane: LaneId;
  readonly timestampMs: number;
}

/**
 * Lectura instantánea de la señal del sensor en un carril (rango normalizado 0..255).
 */
export interface LaneSignalReading {
  readonly lane: LaneId;
  readonly value: number;
  readonly timestampMs: number;
  readonly isCalibrated: boolean;
}

/**
 * Métricas operativas del sensor (FPS reales, resolución activa y estado de calibración).
 */
export interface SensorMetrics {
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly isCalibrated: boolean;
}

export type SensorConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export type SensorCalibrationPhase = 'idle' | 'countdown' | 'capturing' | 'done';

export interface SensorRuntimeConfig {
  readonly threshold: number;
  readonly cooldownMs: number;
  readonly autoAdapt: boolean;
  readonly pitHoldMs: number;
}

export type Unsubscribe = () => void;

/**
 * Puerto de entrada agnóstico (Ports & Adapters).
 * Permite sustituir el motor óptico por WebRTC, WebSockets o hardware ESP32
 * sin modificar la lógica de dominio ni la capa de orquestación.
 */
export interface SensorPort {
  start(): Promise<void>;
  stop(): void;
  isRunning(): boolean;
  onPass(listener: (event: LanePassEvent) => void): Unsubscribe;
  onPitEnter(callback: (event: PitEvent) => void): Unsubscribe;
  onPitExit(callback: (event: PitEvent) => void): Unsubscribe;
  onSignal(listener: (reading: LaneSignalReading) => void): Unsubscribe;
  onMetrics(listener: (metrics: SensorMetrics) => void): Unsubscribe;
  calibrate?(): Promise<void>;
  getConnectionState?(): SensorConnectionState;
  onConnectionState?(listener: (state: SensorConnectionState) => void): Unsubscribe;
}
