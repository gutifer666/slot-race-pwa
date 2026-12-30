import { LANE_IDS, type LaneId } from './sensor-port';

export type FuelEmptyRule = 'IGNORE_LAPS' | 'DNF';

export type FuelRaceStatus = 'IDLE' | 'COUNTDOWN' | 'RUNNING' | 'PAUSED' | 'FINISHED';

export type FuelDomainEventType =
  | 'LOW_FUEL'
  | 'FUEL_EMPTY'
  | 'PIT_STARTED'
  | 'FUEL_FULL'
  | 'PIT_ENDED'
  | 'INVALID_LAP_NO_FUEL'
  | 'DNF_NO_FUEL';

export interface FuelDomainEvent {
  readonly type: FuelDomainEventType;
  readonly lane: LaneId;
  readonly timestampMs: number;
  readonly fuelPct: number;
}

export interface FuelConfig {
  /** Activa simulación de combustible en modo RACE (por defecto true) */
  enabled: boolean;
  /** Permite activar también combustible en modo PRACTICE (por defecto false) */
  enabledInPractice: boolean;
  /** Autonomía en vueltas con depósito lleno (rango 3..30, defecto 6) */
  autonomyLaps: number;
  /** Ajusta consumo por ritmo dentro de [0.8x, 1.2x] usando referenceLapMs (defecto false) */
  paceConsumptionEnabled: boolean;
  /** Segundos necesarios para llenar del 0 % al 100 % (rango 2.0..12.0, defecto 5.0) */
  fullRefuelTimeSec: number;
  /** Si es false, salir de boxes antes del 100 % descarta la recarga de esa parada */
  allowPartialRefuel: boolean;
  /** Porcentaje umbral de aviso de reserva (defecto 25) */
  reserveThresholdPct: number;
  /** Regla al cruzar meta con depósito vacío (defecto 'IGNORE_LAPS') */
  emptyRule: FuelEmptyRule;
}

export type FuelConfigInput = Partial<FuelConfig>;

export interface LaneFuelState {
  readonly fuelPct: number;
  readonly inPit: boolean;
  readonly pitStopsCount: number;
  readonly fuelAddedThisStop: number;
  readonly fullNotifiedThisStop: boolean;
  readonly reserveNotified: boolean;
  readonly emptyNotified: boolean;
  readonly isDnf: boolean;
  readonly estimatedLapsLeft: number;
}

export interface LapFuelConsumptionResult {
  readonly lapValid: boolean;
  readonly consumedPct: number;
  readonly events: readonly FuelDomainEvent[];
}

interface InternalLaneFuelState {
  fuelPct: number;
  inPit: boolean;
  pitStopsCount: number;
  fuelAddedThisStop: number;
  fullNotifiedThisStop: boolean;
  reserveNotified: boolean;
  emptyNotified: boolean;
  isDnf: boolean;
  fuelAtPitEnter: number;
  reserveNotifiedAtPitEnter: boolean;
  emptyNotifiedAtPitEnter: boolean;
  stopCountedThisStop: boolean;
}

export const MIN_AUTONOMY_LAPS = 3;
export const MAX_AUTONOMY_LAPS = 30;
export const DEFAULT_AUTONOMY_LAPS = 6;

export const MIN_FULL_REFUEL_TIME_SEC = 2.0;
export const MAX_FULL_REFUEL_TIME_SEC = 12.0;
export const DEFAULT_FULL_REFUEL_TIME_SEC = 5.0;

export const DEFAULT_RESERVE_THRESHOLD_PCT = 25;
export const LOW_FUEL_ESTIMATED_LAPS_THRESHOLD = 1.5;
export const MIN_FUEL_ADDED_FOR_PIT_COUNT = 5;

const MIN_PACE_MULTIPLIER = 0.8;
const MAX_PACE_MULTIPLIER = 1.2;
const FLOAT_EPSILON = 1e-6;

export const DEFAULT_FUEL_CONFIG: FuelConfig = {
  enabled: true,
  enabledInPractice: false,
  autonomyLaps: DEFAULT_AUTONOMY_LAPS,
  paceConsumptionEnabled: false,
  fullRefuelTimeSec: DEFAULT_FULL_REFUEL_TIME_SEC,
  allowPartialRefuel: true,
  reserveThresholdPct: DEFAULT_RESERVE_THRESHOLD_PCT,
  emptyRule: 'IGNORE_LAPS',
};

function clampNumber(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

export function sanitizeFuelConfig(
  input: FuelConfigInput | undefined,
  base: FuelConfig = DEFAULT_FUEL_CONFIG
): FuelConfig {
  if (!input) {
    return { ...base };
  }
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled,
    enabledInPractice:
      typeof input.enabledInPractice === 'boolean'
        ? input.enabledInPractice
        : base.enabledInPractice,
    autonomyLaps: Math.round(
      clampNumber(input.autonomyLaps, MIN_AUTONOMY_LAPS, MAX_AUTONOMY_LAPS, base.autonomyLaps)
    ),
    paceConsumptionEnabled:
      typeof input.paceConsumptionEnabled === 'boolean'
        ? input.paceConsumptionEnabled
        : base.paceConsumptionEnabled,
    fullRefuelTimeSec:
      Math.round(
        clampNumber(
          input.fullRefuelTimeSec,
          MIN_FULL_REFUEL_TIME_SEC,
          MAX_FULL_REFUEL_TIME_SEC,
          base.fullRefuelTimeSec
        ) * 10
      ) / 10,
    allowPartialRefuel:
      typeof input.allowPartialRefuel === 'boolean'
        ? input.allowPartialRefuel
        : base.allowPartialRefuel,
    reserveThresholdPct: clampNumber(
      input.reserveThresholdPct,
      1,
      95,
      base.reserveThresholdPct
    ),
    emptyRule:
      input.emptyRule === 'DNF' || input.emptyRule === 'IGNORE_LAPS'
        ? input.emptyRule
        : base.emptyRule,
  };
}

/**
 * Modelo puro de dominio para simulación de combustible y repostaje en boxes.
 * Sin dependencias del DOM ni de Date.now(); todo avance temporal se conduce
 * de forma determinista mediante `tick(nowMs, raceStatus)`.
 */
export class FuelModel {
  private config: FuelConfig;
  private lastTickMs: number | null = null;
  private readonly lanes: Record<LaneId, InternalLaneFuelState>;

  constructor(initialConfig: FuelConfigInput = {}) {
    this.config = sanitizeFuelConfig(initialConfig, DEFAULT_FUEL_CONFIG);
    this.lanes = {
      1: this.createInitialLaneState(),
      2: this.createInitialLaneState(),
    };
  }

  private createInitialLaneState(): InternalLaneFuelState {
    return {
      fuelPct: 100,
      inPit: false,
      pitStopsCount: 0,
      fuelAddedThisStop: 0,
      fullNotifiedThisStop: false,
      reserveNotified: false,
      emptyNotified: false,
      isDnf: false,
      fuelAtPitEnter: 100,
      reserveNotifiedAtPitEnter: false,
      emptyNotifiedAtPitEnter: false,
      stopCountedThisStop: false,
    };
  }

  public getConfig(): Readonly<FuelConfig> {
    return { ...this.config };
  }

  public updateConfig(partial: FuelConfigInput): FuelConfig {
    this.config = sanitizeFuelConfig(partial, this.config);
    return this.getConfig();
  }

  public isActiveForMode(mode: 'RACE' | 'PRACTICE'): boolean {
    if (!this.config.enabled) {
      return false;
    }
    return mode === 'RACE' ? true : this.config.enabledInPractice;
  }

  public reset(initialTimestampMs?: number): void {
    this.lastTickMs =
      initialTimestampMs !== undefined && Number.isFinite(initialTimestampMs)
        ? initialTimestampMs
        : null;
    for (const lane of LANE_IDS) {
      this.lanes[lane] = this.createInitialLaneState();
    }
  }

  /**
   * Actualiza el reloj interno sin añadir combustible (útil en pausas / Bandera Roja).
   */
  public syncClock(nowMs: number): void {
    if (!Number.isFinite(nowMs)) {
      return;
    }
    if (this.lastTickMs === null || nowMs > this.lastTickMs) {
      this.lastTickMs = nowMs;
    }
  }

  public getLaneState(lane: LaneId): LaneFuelState {
    const state = this.lanes[lane];
    return {
      fuelPct: state.fuelPct,
      inPit: state.inPit,
      pitStopsCount: state.pitStopsCount,
      fuelAddedThisStop: state.fuelAddedThisStop,
      fullNotifiedThisStop: state.fullNotifiedThisStop,
      reserveNotified: state.reserveNotified,
      emptyNotified: state.emptyNotified,
      isDnf: state.isDnf,
      estimatedLapsLeft: this.estimateLapsLeft(state.fuelPct),
    };
  }

  public getAllStates(): Record<LaneId, LaneFuelState> {
    return {
      1: this.getLaneState(1),
      2: this.getLaneState(2),
    };
  }

  /**
   * Evalúa validez y consumo de combustible al cruzar meta en `RUNNING`.
   * - Si `isDnf`: se ignora el paso.
   * - Si `fuelPct <= 0`: según `emptyRule`, invalida vuelta o marca DNF.
   * - Si `fuelPct > 0`: la vuelta cuenta y luego descuenta consumo.
   */
  public consumeForLap(
    lane: LaneId,
    timestampMs: number,
    lapTimeMs: number | null,
    referenceLapMs: number | null
  ): LapFuelConsumptionResult {
    const state = this.lanes[lane];

    if (state.isDnf) {
      return {
        lapValid: false,
        consumedPct: 0,
        events: [],
      };
    }

    if (state.fuelPct <= 0) {
      if (this.config.emptyRule === 'DNF') {
        state.isDnf = true;
        state.inPit = false;
        return {
          lapValid: false,
          consumedPct: 0,
          events: [
            {
              type: 'DNF_NO_FUEL',
              lane,
              timestampMs,
              fuelPct: 0,
            },
          ],
        };
      }

      return {
        lapValid: false,
        consumedPct: 0,
        events: [
          {
            type: 'INVALID_LAP_NO_FUEL',
            lane,
            timestampMs,
            fuelPct: 0,
          },
        ],
      };
    }

    const baseConsumption = 100 / this.config.autonomyLaps;
    const multiplier = this.computePaceMultiplier(lapTimeMs, referenceLapMs);
    const consumedPct = baseConsumption * multiplier;

    let nextFuel = Math.max(0, state.fuelPct - consumedPct);
    if (nextFuel < FLOAT_EPSILON) {
      nextFuel = 0;
    }
    state.fuelPct = nextFuel;

    const events: FuelDomainEvent[] = [];

    if (state.fuelPct <= 0) {
      state.fuelPct = 0;
      if (!state.emptyNotified) {
        state.emptyNotified = true;
        state.reserveNotified = true;
        events.push({
          type: 'FUEL_EMPTY',
          lane,
          timestampMs,
          fuelPct: 0,
        });
      }
    } else if (!state.reserveNotified && this.isInReserve(state.fuelPct)) {
      state.reserveNotified = true;
      events.push({
        type: 'LOW_FUEL',
        lane,
        timestampMs,
        fuelPct: state.fuelPct,
      });
    }

    return {
      lapValid: true,
      consumedPct,
      events,
    };
  }

  /**
   * Registra la entrada del carril en boxes (`PIT_ENTER`).
   * El parámetro opcional `hostNowMs` pertenece EXCLUSIVAMENTE al reloj local del host (iPad);
   * si se omite, no modifica `lastTickMs` para evitar contaminar el reloj de repostaje
   * con marcas temporales procedentes de otro dispositivo.
   */
  public onPitEnter(
    lane: LaneId,
    hostNowMs?: number,
    raceStatus: FuelRaceStatus = 'RUNNING'
  ): FuelDomainEvent[] {
    const events: FuelDomainEvent[] = [];

    if (hostNowMs !== undefined && Number.isFinite(hostNowMs)) {
      if (this.lastTickMs === null) {
        this.lastTickMs = hostNowMs;
      } else if (hostNowMs > this.lastTickMs) {
        events.push(...this.tick(hostNowMs, raceStatus));
      }
    }

    const state = this.lanes[lane];
    if (state.isDnf || state.inPit) {
      return events;
    }

    state.inPit = true;
    state.fuelAtPitEnter = state.fuelPct;
    state.reserveNotifiedAtPitEnter = state.reserveNotified;
    state.emptyNotifiedAtPitEnter = state.emptyNotified;
    state.fuelAddedThisStop = 0;
    state.fullNotifiedThisStop = state.fuelPct >= 100 - FLOAT_EPSILON;
    state.stopCountedThisStop = false;

    events.push({
      type: 'PIT_STARTED',
      lane,
      timestampMs: hostNowMs ?? this.lastTickMs ?? 0,
      fuelPct: state.fuelPct,
    });

    return events;
  }

  /**
   * Registra la salida del carril de boxes (`PIT_EXIT`).
   * El parámetro opcional `hostNowMs` pertenece EXCLUSIVAMENTE al reloj local del host (iPad).
   */
  public onPitExit(
    lane: LaneId,
    hostNowMs?: number,
    raceStatus: FuelRaceStatus = 'RUNNING'
  ): FuelDomainEvent[] {
    const events: FuelDomainEvent[] = [];

    if (hostNowMs !== undefined && Number.isFinite(hostNowMs)) {
      if (this.lastTickMs === null) {
        this.lastTickMs = hostNowMs;
      } else if (hostNowMs > this.lastTickMs) {
        events.push(...this.tick(hostNowMs, raceStatus));
      }
    }

    const state = this.lanes[lane];
    if (!state.inPit) {
      return events;
    }

    if (!this.config.allowPartialRefuel && state.fuelPct < 100 - FLOAT_EPSILON) {
      // Descarta la recarga incompleta restaurando el estado previo a la parada
      state.fuelPct = state.fuelAtPitEnter;
      state.fuelAddedThisStop = 0;
      state.reserveNotified = state.reserveNotifiedAtPitEnter;
      state.emptyNotified = state.emptyNotifiedAtPitEnter;
    } else if (
      !state.stopCountedThisStop &&
      state.fuelAddedThisStop >= MIN_FUEL_ADDED_FOR_PIT_COUNT
    ) {
      state.pitStopsCount += 1;
      state.stopCountedThisStop = true;
    }

    state.inPit = false;

    events.push({
      type: 'PIT_ENDED',
      lane,
      timestampMs: hostNowMs ?? this.lastTickMs ?? 0,
      fuelPct: state.fuelPct,
    });

    return events;
  }

  /**
   * Avanza el reloj de repostaje de forma determinista.
   * Solo suma gasolina si `raceStatus === 'RUNNING'` y el carril está en `inPit && !isDnf`.
   * En `PAUSED` (Bandera Roja) u otros estados actualiza el reloj sin añadir combustible.
   */
  public tick(nowMs: number, raceStatus: FuelRaceStatus): FuelDomainEvent[] {
    if (!Number.isFinite(nowMs)) {
      return [];
    }

    if (this.lastTickMs === null) {
      this.lastTickMs = nowMs;
      return [];
    }

    const dtMs = nowMs - this.lastTickMs;
    if (dtMs <= 0) {
      return [];
    }

    this.lastTickMs = nowMs;

    if (raceStatus !== 'RUNNING') {
      return [];
    }

    const events: FuelDomainEvent[] = [];
    const refuelRatePctPerSec = 100 / this.config.fullRefuelTimeSec;

    for (const lane of LANE_IDS) {
      const state = this.lanes[lane];
      if (!state.inPit || state.isDnf || state.fuelPct >= 100) {
        continue;
      }

      const prevFuel = state.fuelPct;
      let nextFuel = Math.min(100, prevFuel + (dtMs / 1000) * refuelRatePctPerSec);
      if (nextFuel >= 100 - FLOAT_EPSILON) {
        nextFuel = 100;
      }

      const added = Math.max(0, nextFuel - prevFuel);
      state.fuelPct = nextFuel;
      state.fuelAddedThisStop += added;

      if (state.fuelPct > 0) {
        state.emptyNotified = false;
      }
      if (!this.isInReserve(state.fuelPct)) {
        state.reserveNotified = false;
      }

      if (state.fuelPct >= 100) {
        state.fuelPct = 100;
        if (
          !state.stopCountedThisStop &&
          state.fuelAddedThisStop >= MIN_FUEL_ADDED_FOR_PIT_COUNT
        ) {
          state.pitStopsCount += 1;
          state.stopCountedThisStop = true;
        }
        if (!state.fullNotifiedThisStop) {
          state.fullNotifiedThisStop = true;
          events.push({
            type: 'FUEL_FULL',
            lane,
            timestampMs: nowMs,
            fuelPct: 100,
          });
        }
      }
    }

    return events;
  }

  private estimateLapsLeft(fuelPct: number): number {
    if (fuelPct <= 0) {
      return 0;
    }
    return (fuelPct / 100) * this.config.autonomyLaps;
  }

  private isInReserve(fuelPct: number): boolean {
    return (
      fuelPct <= this.config.reserveThresholdPct ||
      this.estimateLapsLeft(fuelPct) < LOW_FUEL_ESTIMATED_LAPS_THRESHOLD
    );
  }

  private computePaceMultiplier(lapTimeMs: number | null, referenceLapMs: number | null): number {
    if (
      !this.config.paceConsumptionEnabled ||
      lapTimeMs === null ||
      referenceLapMs === null ||
      !Number.isFinite(lapTimeMs) ||
      !Number.isFinite(referenceLapMs) ||
      lapTimeMs <= 0 ||
      referenceLapMs <= 0
    ) {
      return 1;
    }

    // Más rápido que la referencia (lapTimeMs < referenceLapMs) => mayor consumo (hasta 1.2x)
    // Más lento que la referencia (lapTimeMs > referenceLapMs) => ahorro (hasta 0.8x)
    const rawRatio = referenceLapMs / lapTimeMs;
    return Math.min(MAX_PACE_MULTIPLIER, Math.max(MIN_PACE_MULTIPLIER, rawRatio));
  }
}
