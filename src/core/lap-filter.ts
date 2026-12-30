import { LANE_IDS, type LaneId, type LanePassEvent, type PitEvent } from './sensor-port';

export type LaneDetectionPhase = 'CLEAR' | 'OCCUPIED' | 'IN_PIT';

export interface LapFilterConfig {
  /** Umbral de disparo en rango 0..255 */
  threshold: number;
  /** Tiempo mínimo entre vueltas válidas del mismo carril en milisegundos */
  cooldownMs: number;
  /** Factor de histéresis para rearmar el sensor (por defecto 0.7 -> threshold * 0.7) */
  hysteresisRatio?: number;
  /** Tiempo de ocupación continua para entrar en boxes IN_PIT (por defecto 600 ms) */
  pitHoldMs?: number;
  /** Tiempo continuo con señal baja para confirmar salida de boxes (por defecto 150 ms) */
  pitExitDebounceMs?: number;
  /** Ventana de guarda tras salir de boxes que impide vueltas fantasma (por defecto 300 ms) */
  pitExitGuardMs?: number;
}

export interface LaneFilterState {
  phase: LaneDetectionPhase;
  isActive: boolean;
  isInPit: boolean;
  lastPassTimestampMs: number | null;
  passCount: number;
  occupiedSinceMs: number | null;
  pitExitSinceMs: number | null;
  lastPitExitMs: number | null;
}

export interface LapFilterPitTransition {
  readonly type: 'PIT_ENTER' | 'PIT_EXIT';
  readonly event: PitEvent;
}

export interface LapFilterSampleResult {
  readonly passEvent: LanePassEvent | null;
  readonly pitTransition: LapFilterPitTransition | null;
  readonly phase: LaneDetectionPhase;
}

export const DEFAULT_HYSTERESIS_RATIO = 0.7;
export const DEFAULT_PIT_HOLD_MS = 600;
export const DEFAULT_PIT_EXIT_DEBOUNCE_MS = 150;
export const DEFAULT_PIT_EXIT_GUARD_MS = 300;

/**
 * Máquina de estados determinista de detección de paso y parada en boxes por carril:
 * `CLEAR -> OCCUPIED -> IN_PIT -> CLEAR`
 *
 * Distingue el paso rápido de una vuelta de una parada sostenida en boxes,
 * filtra micro-parpadeos al ajustar con el mando y aplica guarda post-salida
 * para evitar vueltas fantasma al acelerar desde boxes.
 */
export class LapFilter {
  private threshold: number;
  private cooldownMs: number;
  private hysteresisRatio: number;
  private pitHoldMs: number;
  private pitExitDebounceMs: number;
  private pitExitGuardMs: number;
  private readonly lanes: Record<LaneId, LaneFilterState>;

  constructor(config: LapFilterConfig) {
    this.threshold = Math.max(0, config.threshold);
    this.cooldownMs = Math.max(0, config.cooldownMs);
    this.hysteresisRatio = this.clampHysteresis(config.hysteresisRatio ?? DEFAULT_HYSTERESIS_RATIO);
    this.pitHoldMs = this.sanitizeNonNegative(config.pitHoldMs, DEFAULT_PIT_HOLD_MS);
    this.pitExitDebounceMs = this.sanitizeNonNegative(
      config.pitExitDebounceMs,
      DEFAULT_PIT_EXIT_DEBOUNCE_MS
    );
    this.pitExitGuardMs = this.sanitizeNonNegative(
      config.pitExitGuardMs,
      DEFAULT_PIT_EXIT_GUARD_MS
    );
    this.lanes = {
      1: this.createInitialState(),
      2: this.createInitialState(),
    };
  }

  private createInitialState(): LaneFilterState {
    return {
      phase: 'CLEAR',
      isActive: false,
      isInPit: false,
      lastPassTimestampMs: null,
      passCount: 0,
      occupiedSinceMs: null,
      pitExitSinceMs: null,
      lastPitExitMs: null,
    };
  }

  private clampHysteresis(ratio: number): number {
    if (!Number.isFinite(ratio)) {
      return DEFAULT_HYSTERESIS_RATIO;
    }
    return Math.min(1, Math.max(0, ratio));
  }

  private sanitizeNonNegative(value: number | undefined, fallback: number): number {
    if (value === undefined || !Number.isFinite(value)) {
      return fallback;
    }
    return Math.max(0, value);
  }

  public getConfig(): Readonly<Required<LapFilterConfig>> {
    return {
      threshold: this.threshold,
      cooldownMs: this.cooldownMs,
      hysteresisRatio: this.hysteresisRatio,
      pitHoldMs: this.pitHoldMs,
      pitExitDebounceMs: this.pitExitDebounceMs,
      pitExitGuardMs: this.pitExitGuardMs,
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
    if (partial.pitHoldMs !== undefined && Number.isFinite(partial.pitHoldMs)) {
      this.pitHoldMs = Math.max(0, partial.pitHoldMs);
    }
    if (partial.pitExitDebounceMs !== undefined && Number.isFinite(partial.pitExitDebounceMs)) {
      this.pitExitDebounceMs = Math.max(0, partial.pitExitDebounceMs);
    }
    if (partial.pitExitGuardMs !== undefined && Number.isFinite(partial.pitExitGuardMs)) {
      this.pitExitGuardMs = Math.max(0, partial.pitExitGuardMs);
    }
  }

  public getLaneState(lane: LaneId): Readonly<LaneFilterState> {
    return { ...this.lanes[lane] };
  }

  /**
   * Reinicia por completo contadores y estado de detección.
   * Si algún carril estaba en `IN_PIT`, devuelve el `PitEvent` de salida para
   * que el adaptador emita `PIT_EXIT` y no deje bloqueada la interfaz.
   */
  public reset(lane?: LaneId, timestampMs = 0): PitEvent[] {
    const targets = lane !== undefined ? [lane] : LANE_IDS;
    const pitExits: PitEvent[] = [];

    for (const id of targets) {
      if (this.lanes[id].phase === 'IN_PIT') {
        pitExits.push({ lane: id, timestampMs });
      }
      this.lanes[id] = this.createInitialState();
    }

    return pitExits;
  }

  /**
   * Devuelve el carril limpiamente a `CLEAR` (por ejemplo al calibrar o detener la cámara)
   * preservando `passCount` y `lastPassTimestampMs`. Emite `PIT_EXIT` si estaba en `IN_PIT`.
   */
  public forceClear(lane?: LaneId, timestampMs = 0): PitEvent[] {
    const targets = lane !== undefined ? [lane] : LANE_IDS;
    const pitExits: PitEvent[] = [];

    for (const id of targets) {
      const state = this.lanes[id];
      if (state.phase === 'IN_PIT') {
        pitExits.push({ lane: id, timestampMs });
      }
      state.phase = 'CLEAR';
      state.isActive = false;
      state.isInPit = false;
      state.occupiedSinceMs = null;
      state.pitExitSinceMs = null;
      state.lastPitExitMs = null;
    }

    return pitExits;
  }

  /**
   * Procesa una muestra de señal y devuelve tanto un posible `LANE_PASS`
   * como una transición de parada en boxes (`PIT_ENTER` / `PIT_EXIT`).
   */
  public evaluateSample(
    lane: LaneId,
    signal: number,
    timestampMs: number
  ): LapFilterSampleResult {
    const state = this.lanes[lane];
    const releaseThreshold = this.getReleaseThreshold();

    if (state.phase === 'IN_PIT') {
      if (signal < releaseThreshold) {
        if (state.pitExitSinceMs === null) {
          state.pitExitSinceMs = timestampMs;
        }
        const clearDurationMs = timestampMs - state.pitExitSinceMs;
        if (clearDurationMs >= this.pitExitDebounceMs) {
          state.phase = 'CLEAR';
          state.isActive = false;
          state.isInPit = false;
          state.occupiedSinceMs = null;
          state.pitExitSinceMs = null;
          state.lastPitExitMs = timestampMs;

          return {
            passEvent: null,
            pitTransition: {
              type: 'PIT_EXIT',
              event: { lane, timestampMs },
            },
            phase: 'CLEAR',
          };
        }
      } else {
        // Señal volvió a subir por micro-parpadeo o vibración: cancelamos el debounce
        state.pitExitSinceMs = null;
      }

      return {
        passEvent: null,
        pitTransition: null,
        phase: 'IN_PIT',
      };
    }

    if (state.phase === 'OCCUPIED') {
      if (signal < releaseThreshold) {
        // Paso rápido normal completado antes de pitHoldMs
        state.phase = 'CLEAR';
        state.isActive = false;
        state.isInPit = false;
        state.occupiedSinceMs = null;
        state.pitExitSinceMs = null;

        return {
          passEvent: null,
          pitTransition: null,
          phase: 'CLEAR',
        };
      }

      const occupiedDurationMs =
        state.occupiedSinceMs !== null ? timestampMs - state.occupiedSinceMs : 0;

      if (occupiedDurationMs >= this.pitHoldMs) {
        state.phase = 'IN_PIT';
        state.isActive = true;
        state.isInPit = true;
        state.pitExitSinceMs = null;

        return {
          passEvent: null,
          pitTransition: {
            type: 'PIT_ENTER',
            event: { lane, timestampMs },
          },
          phase: 'IN_PIT',
        };
      }

      return {
        passEvent: null,
        pitTransition: null,
        phase: 'OCCUPIED',
      };
    }

    // Estado CLEAR
    if (signal < this.threshold) {
      return {
        passEvent: null,
        pitTransition: null,
        phase: 'CLEAR',
      };
    }

    // Guarda tras salir de boxes: evita vueltas fantasma al acelerar
    if (
      state.lastPitExitMs !== null &&
      timestampMs - state.lastPitExitMs < this.pitExitGuardMs
    ) {
      return {
        passEvent: null,
        pitTransition: null,
        phase: 'CLEAR',
      };
    }

    // Transición CLEAR -> OCCUPIED
    state.phase = 'OCCUPIED';
    state.isActive = true;
    state.isInPit = false;
    state.occupiedSinceMs = timestampMs;
    state.pitExitSinceMs = null;

    const previousTimestamp = state.lastPassTimestampMs;
    const elapsedMs =
      previousTimestamp === null ? Number.POSITIVE_INFINITY : timestampMs - previousTimestamp;

    if (elapsedMs < this.cooldownMs) {
      return {
        passEvent: null,
        pitTransition: null,
        phase: 'OCCUPIED',
      };
    }

    const lapTimeMs = previousTimestamp === null ? null : elapsedMs;
    state.lastPassTimestampMs = timestampMs;
    state.passCount += 1;

    return {
      passEvent: {
        lane,
        timestampMs,
        passCount: state.passCount,
        lapTimeMs,
        signal,
      },
      pitTransition: null,
      phase: 'OCCUPIED',
    };
  }

  /**
   * Conveniencia compatible para consumidores que solo necesitan `LanePassEvent | null`.
   */
  public processSample(lane: LaneId, signal: number, timestampMs: number): LanePassEvent | null {
    return this.evaluateSample(lane, signal, timestampMs).passEvent;
  }
}
