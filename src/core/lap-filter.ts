import { LANE_IDS, type LaneId, type LanePassEvent } from './sensor-port';

export interface LapFilterConfig {
  /** Umbral de disparo en rango 0..255 */
  threshold: number;
  /** Tiempo mínimo entre vueltas válidas del mismo carril en milisegundos */
  cooldownMs: number;
  /** Factor de histéresis para rearmar el sensor (por defecto 0.7 -> threshold * 0.7) */
  hysteresisRatio?: number;
}

export interface LaneFilterState {
  isActive: boolean;
  lastPassTimestampMs: number | null;
  passCount: number;
}

const DEFAULT_HYSTERESIS_RATIO = 0.7;

/**
 * Filtro puro de detección de paso por carril:
 * flanco de subida + histéresis (Schmitt trigger) + cooldown.
 */
export class LapFilter {
  private threshold: number;
  private cooldownMs: number;
  private hysteresisRatio: number;
  private readonly lanes: Record<LaneId, LaneFilterState>;

  constructor(config: LapFilterConfig) {
    this.threshold = Math.max(0, config.threshold);
    this.cooldownMs = Math.max(0, config.cooldownMs);
    this.hysteresisRatio = this.clampHysteresis(config.hysteresisRatio ?? DEFAULT_HYSTERESIS_RATIO);
    this.lanes = {
      1: this.createInitialState(),
      2: this.createInitialState(),
    };
  }

  private createInitialState(): LaneFilterState {
    return {
      isActive: false,
      lastPassTimestampMs: null,
      passCount: 0,
    };
  }

  private clampHysteresis(ratio: number): number {
    if (!Number.isFinite(ratio)) {
      return DEFAULT_HYSTERESIS_RATIO;
    }
    return Math.min(1, Math.max(0, ratio));
  }

  public getConfig(): Readonly<Required<LapFilterConfig>> {
    return {
      threshold: this.threshold,
      cooldownMs: this.cooldownMs,
      hysteresisRatio: this.hysteresisRatio,
    };
  }

  public getReleaseThreshold(): number {
    return this.threshold * this.hysteresisRatio;
  }

  public updateConfig(partial: Partial<LapFilterConfig>): void {
    if (partial.threshold !== undefined && Number.isFinite(partial.threshold)) {
      this.threshold = Math.max(0, partial.threshold);
    }
    if (partial.cooldownMs !== undefined && Number.isFinite(partial.cooldownMs)) {
      this.cooldownMs = Math.max(0, partial.cooldownMs);
    }
    if (partial.hysteresisRatio !== undefined) {
      this.hysteresisRatio = this.clampHysteresis(partial.hysteresisRatio);
    }
  }

  public getLaneState(lane: LaneId): Readonly<LaneFilterState> {
    return { ...this.lanes[lane] };
  }

  public reset(lane?: LaneId): void {
    if (lane !== undefined) {
      this.lanes[lane] = this.createInitialState();
      return;
    }
    for (const id of LANE_IDS) {
      this.lanes[id] = this.createInitialState();
    }
  }

  /**
   * Procesa una nueva muestra de señal para un carril concreto.
   * Devuelve un LanePassEvent solo cuando se detecta un paso válido.
   */
  public processSample(lane: LaneId, signal: number, timestampMs: number): LanePassEvent | null {
    const state = this.lanes[lane];
    const releaseThreshold = this.getReleaseThreshold();

    if (state.isActive) {
      if (signal < releaseThreshold) {
        state.isActive = false;
      }
      return null;
    }

    if (signal < this.threshold) {
      return null;
    }

    // Flanco de subida detectado: enclavamos el carril hasta que la señal baje de histéresis
    state.isActive = true;

    const previousTimestamp = state.lastPassTimestampMs;
    const elapsedMs = previousTimestamp === null ? Number.POSITIVE_INFINITY : timestampMs - previousTimestamp;

    if (elapsedMs < this.cooldownMs) {
      return null;
    }

    const lapTimeMs = previousTimestamp === null ? null : elapsedMs;
    state.lastPassTimestampMs = timestampMs;
    state.passCount += 1;

    return {
      lane,
      timestampMs,
      passCount: state.passCount,
      lapTimeMs,
      signal,
    };
  }
}
