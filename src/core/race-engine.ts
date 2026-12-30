import {
  DEFAULT_FUEL_CONFIG,
  FuelModel,
  type FuelConfig,
  type FuelConfigInput,
  type FuelDomainEvent,
  type LaneFuelState,
} from './fuel-model';
import { LANE_IDS, type LaneId, type LanePassEvent, type PitEvent } from './sensor-port';

export type SessionMode = 'RACE' | 'PRACTICE';

export type RaceStatus = 'IDLE' | 'COUNTDOWN' | 'RUNNING' | 'PAUSED' | 'FINISHED';

export type PassRejectReason =
  | 'NOT_RUNNING'
  | 'START_GRACE'
  | 'NON_MONOTONIC'
  | 'NO_FUEL'
  | 'DNF';

export interface RaceConfig {
  mode: SessionMode;
  targetLaps: number;
  startGraceMs: number;
  trackLengthMeters: number;
  scaleFactor: number;
  laneNames: Record<LaneId, string>;
  fuel: FuelConfig;
}

export interface RaceConfigInput {
  mode?: SessionMode;
  targetLaps?: number;
  startGraceMs?: number;
  trackLengthMeters?: number;
  scaleFactor?: number;
  laneNames?: Partial<Record<LaneId, string>>;
  fuel?: FuelConfigInput;
}

export interface LaneRaceSnapshot {
  readonly lane: LaneId;
  readonly name: string;
  readonly laps: number;
  readonly lastLapMs: number | null;
  readonly bestLapMs: number | null;
  readonly totalTimeMs: number;
  readonly isSessionFastestLap: boolean;
  readonly position: 1 | 2;
  readonly gapToLeaderMs: number | null;
  readonly lapsBehind: number;
  readonly avgScaleSpeedKmh: number | null;
  readonly hasStartedFlyingLap: boolean;
  readonly fuel: LaneFuelState;
}

export interface RaceSnapshot {
  readonly status: RaceStatus;
  readonly config: Readonly<RaceConfig>;
  readonly fuelActive: boolean;
  readonly startTimestampMs: number | null;
  readonly winnerLane: LaneId | null;
  readonly sessionFastestLapMs: number | null;
  readonly sessionFastestLane: LaneId | null;
  readonly totalPausedMs: number;
  readonly lanes: Readonly<Record<LaneId, LaneRaceSnapshot>>;
  readonly standings: readonly [LaneId, LaneId];
}

export interface PassResult {
  readonly accepted: boolean;
  readonly reason?: PassRejectReason;
  readonly lane: LaneId;
  readonly lapNumber: number;
  readonly lapTimeMs: number | null;
  readonly isFlyingStart: boolean;
  readonly isPersonalBest: boolean;
  readonly isSessionFastestLap: boolean;
  readonly isImprovedSessionRecord: boolean;
  readonly isFinalLap: boolean;
  readonly isRaceFinished: boolean;
  readonly winnerLane: LaneId | null;
  readonly fuelEvents: readonly FuelDomainEvent[];
  readonly snapshot: RaceSnapshot;
}

export interface FuelUpdateResult {
  readonly events: readonly FuelDomainEvent[];
  readonly snapshot: RaceSnapshot;
}

interface InternalLaneState {
  laps: number;
  lastLapMs: number | null;
  bestLapMs: number | null;
  totalTimeMs: number;
  lastPassTimestampMs: number | null;
  currentLapPausedMs: number;
}

export const DEFAULT_TARGET_LAPS = 15;
export const DEFAULT_START_GRACE_MS = 400;
export const DEFAULT_TRACK_LENGTH_METERS = 5.36;
export const DEFAULT_SCALE_FACTOR = 43;

export const DEFAULT_RACE_CONFIG: RaceConfig = {
  mode: 'RACE',
  targetLaps: DEFAULT_TARGET_LAPS,
  startGraceMs: DEFAULT_START_GRACE_MS,
  trackLengthMeters: DEFAULT_TRACK_LENGTH_METERS,
  scaleFactor: DEFAULT_SCALE_FACTOR,
  laneNames: {
    1: 'Carril 1',
    2: 'Carril 2',
  },
  fuel: { ...DEFAULT_FUEL_CONFIG },
};

function sanitizePositiveInt(value: number | undefined, fallback: number, min = 1): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.round(value));
}

function sanitizeNonNegative(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, value);
}

function sanitizeLaneName(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') {
    return fallback;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 28) : fallback;
}

/**
 * Motor puro de dominio para carreras y práctica libre de 2 carriles con
 * simulación determinista de combustible y paradas en boxes.
 * No depende del DOM, red ni temporizadores del navegador: todos los cálculos
 * utilizan marcas temporales explícitas en el reloj único del sensor emisor.
 */
export class RaceEngine {
  private config: RaceConfig;
  private readonly fuelModel: FuelModel;
  private status: RaceStatus = 'IDLE';
  private startTimestampMs: number | null = null;
  private pauseStartedAtMs: number | null = null;
  private totalPausedMs = 0;
  private winnerLane: LaneId | null = null;
  private sessionFastestLapMs: number | null = null;
  private sessionFastestLane: LaneId | null = null;
  private readonly lanes: Record<LaneId, InternalLaneState>;

  constructor(initialConfig: RaceConfigInput = {}) {
    this.fuelModel = new FuelModel(initialConfig.fuel);
    this.config = {
      mode: initialConfig.mode ?? DEFAULT_RACE_CONFIG.mode,
      targetLaps: sanitizePositiveInt(initialConfig.targetLaps, DEFAULT_RACE_CONFIG.targetLaps, 1),
      startGraceMs: sanitizeNonNegative(
        initialConfig.startGraceMs,
        DEFAULT_RACE_CONFIG.startGraceMs
      ),
      trackLengthMeters: sanitizeNonNegative(
        initialConfig.trackLengthMeters,
        DEFAULT_RACE_CONFIG.trackLengthMeters
      ),
      scaleFactor: sanitizePositiveInt(
        initialConfig.scaleFactor,
        DEFAULT_RACE_CONFIG.scaleFactor,
        1
      ),
      laneNames: {
        1: sanitizeLaneName(initialConfig.laneNames?.[1], DEFAULT_RACE_CONFIG.laneNames[1]),
        2: sanitizeLaneName(initialConfig.laneNames?.[2], DEFAULT_RACE_CONFIG.laneNames[2]),
      },
      fuel: { ...this.fuelModel.getConfig() },
    };

    this.lanes = {
      1: this.createEmptyLaneState(),
      2: this.createEmptyLaneState(),
    };
  }

  private createEmptyLaneState(): InternalLaneState {
    return {
      laps: 0,
      lastLapMs: null,
      bestLapMs: null,
      totalTimeMs: 0,
      lastPassTimestampMs: null,
      currentLapPausedMs: 0,
    };
  }

  public getStatus(): RaceStatus {
    return this.status;
  }

  public isFuelActive(): boolean {
    return this.fuelModel.isActiveForMode(this.config.mode);
  }

  public getConfig(): Readonly<RaceConfig> {
    return {
      ...this.config,
      laneNames: { ...this.config.laneNames },
      fuel: { ...this.fuelModel.getConfig() },
    };
  }

  /**
   * Actualiza parámetros de configuración. Los cambios de modo o vueltas objetivo
   * se aplican libremente en IDLE/FINISHED (o incluso en caliente si se desea).
   */
  public updateConfig(partial: RaceConfigInput): RaceSnapshot {
    if (partial.mode !== undefined) {
      this.config.mode = partial.mode;
    }
    if (partial.targetLaps !== undefined) {
      this.config.targetLaps = sanitizePositiveInt(
        partial.targetLaps,
        this.config.targetLaps,
        1
      );
    }
    if (partial.startGraceMs !== undefined) {
      this.config.startGraceMs = sanitizeNonNegative(
        partial.startGraceMs,
        this.config.startGraceMs
      );
    }
    if (partial.trackLengthMeters !== undefined) {
      this.config.trackLengthMeters = sanitizeNonNegative(
        partial.trackLengthMeters,
        this.config.trackLengthMeters
      );
    }
    if (partial.scaleFactor !== undefined) {
      this.config.scaleFactor = sanitizePositiveInt(
        partial.scaleFactor,
        this.config.scaleFactor,
        1
      );
    }
    if (partial.laneNames) {
      this.config.laneNames = {
        1: sanitizeLaneName(partial.laneNames[1], this.config.laneNames[1]),
        2: sanitizeLaneName(partial.laneNames[2], this.config.laneNames[2]),
      };
    }
    if (partial.fuel) {
      this.config.fuel = { ...this.fuelModel.updateConfig(partial.fuel) };
    }

    return this.getSnapshot();
  }

  /**
   * Inicia la fase de semáforo F1 (`IDLE` -> `COUNTDOWN`).
   */
  public startCountdown(): boolean {
    if (this.status !== 'IDLE') {
      return false;
    }
    this.clearSessionMetrics();
    this.status = 'COUNTDOWN';
    return true;
  }

  /**
   * Da la salida (`IDLE` o `COUNTDOWN` -> `RUNNING`) guardando la marca temporal
   * de inicio en el dominio temporal del sensor.
   * El parámetro opcional `hostNowMs` inicializa el reloj local de combustible (iPad)
   * de forma completamente aislada del reloj del sensor.
   */
  public startRace(startTimestampMs: number, hostNowMs?: number): boolean {
    if (this.status !== 'IDLE' && this.status !== 'COUNTDOWN') {
      return false;
    }
    if (!Number.isFinite(startTimestampMs)) {
      return false;
    }
    this.clearSessionMetrics(hostNowMs);
    this.startTimestampMs = startTimestampMs;
    this.status = 'RUNNING';
    return true;
  }

  /**
   * Activa Bandera Roja (`RUNNING` -> `PAUSED`) registrando el instante de pausa
   * y congelando el repostaje a partir de ese instante (en reloj local `hostNowMs`).
   */
  public pause(timestampMs: number, hostNowMs?: number): boolean {
    if (this.status !== 'RUNNING' || !Number.isFinite(timestampMs)) {
      return false;
    }
    if (hostNowMs !== undefined && Number.isFinite(hostNowMs)) {
      if (this.isFuelActive()) {
        this.fuelModel.tick(hostNowMs, 'RUNNING');
      }
      this.fuelModel.syncClock(hostNowMs);
    }
    this.pauseStartedAtMs = timestampMs;
    this.status = 'PAUSED';
    return true;
  }

  /**
   * Reanuda tras Bandera Roja (`PAUSED` -> `RUNNING`), descontando la duración
   * de la pausa de la vuelta en curso y sincronizando el reloj local de combustible
   * (`hostNowMs`) para no regalar repostaje durante la pausa.
   */
  public resume(timestampMs: number, hostNowMs?: number): boolean {
    if (this.status !== 'PAUSED' || !Number.isFinite(timestampMs)) {
      return false;
    }
    const pauseDeltaMs =
      this.pauseStartedAtMs !== null ? Math.max(0, timestampMs - this.pauseStartedAtMs) : 0;

    this.totalPausedMs += pauseDeltaMs;
    for (const laneId of LANE_IDS) {
      this.lanes[laneId].currentLapPausedMs += pauseDeltaMs;
    }

    if (hostNowMs !== undefined && Number.isFinite(hostNowMs)) {
      this.fuelModel.syncClock(hostNowMs);
    }
    this.pauseStartedAtMs = null;
    this.status = 'RUNNING';
    return true;
  }

  /**
   * Reinicia la sesión a `IDLE` manteniendo intacta toda la configuración actual.
   */
  public reset(): RaceSnapshot {
    this.clearSessionMetrics();
    this.status = 'IDLE';
    return this.getSnapshot();
  }

  /**
   * Procesa una entrada en boxes (`PIT_ENTER`) procedente del sensor.
   * Nunca mezcla `event.timestampMs` (reloj del sensor) con el reloj local de repostaje (`hostNowMs`).
   */
  public registerPitEnter(event: PitEvent, hostNowMs?: number): FuelUpdateResult {
    if (!this.isFuelActive() || (this.status !== 'RUNNING' && this.status !== 'PAUSED')) {
      return {
        events: [],
        snapshot: this.getSnapshot(),
      };
    }

    const events = this.fuelModel.onPitEnter(event.lane, hostNowMs, this.status);
    return {
      events,
      snapshot: this.getSnapshot(),
    };
  }

  /** Alias explícito de `registerPitEnter`. */
  public onPitEnter(event: PitEvent, hostNowMs?: number): FuelUpdateResult {
    return this.registerPitEnter(event, hostNowMs);
  }

  /**
   * Procesa una salida de boxes (`PIT_EXIT`) procedente del sensor.
   * Nunca mezcla `event.timestampMs` (reloj del sensor) con el reloj local de repostaje (`hostNowMs`).
   */
  public registerPitExit(event: PitEvent, hostNowMs?: number): FuelUpdateResult {
    if (!this.isFuelActive()) {
      return {
        events: [],
        snapshot: this.getSnapshot(),
      };
    }

    const events = this.fuelModel.onPitExit(event.lane, hostNowMs, this.status);
    return {
      events,
      snapshot: this.getSnapshot(),
    };
  }

  /** Alias explícito de `registerPitExit`. */
  public onPitExit(event: PitEvent, hostNowMs?: number): FuelUpdateResult {
    return this.registerPitExit(event, hostNowMs);
  }

  /**
   * Avanza el modelo determinista de combustible hasta `nowMs`.
   * Solo reposta coches en `inPit` cuando el estado es `RUNNING`.
   */
  public tick(nowMs: number): FuelUpdateResult {
    if (!this.isFuelActive()) {
      this.fuelModel.syncClock(nowMs);
      return {
        events: [],
        snapshot: this.getSnapshot(),
      };
    }

    const events = this.fuelModel.tick(nowMs, this.status);
    return {
      events,
      snapshot: this.getSnapshot(),
    };
  }

  /**
   * Registra un evento `LANE_PASS` procedente de cualquier `SensorPort`.
   * - Ignora pasos fuera de `RUNNING`.
   * - Integra validación y consumo de combustible cuando está activo para el modo actual.
   * - En `RACE`: el primer paso tras `GO` completa la vuelta 1 si ha transcurrido
   *   al menos `startGraceMs` (descontando pausas). Las siguientes vueltas usan
   *   estrictamente `timestampMs - lastPassTimestampMs - pausedMs`.
   * - En `PRACTICE`: salida lanzada (el primer paso inicia el crono del carril y
   *   el segundo completa la vuelta 1).
   */
  public registerPass(event: Pick<LanePassEvent, 'lane' | 'timestampMs'>): PassResult {
    const { lane, timestampMs } = event;

    if (this.status !== 'RUNNING' || this.startTimestampMs === null) {
      return this.buildRejectedResult(lane, 'NOT_RUNNING', []);
    }

    const fuelActive = this.isFuelActive();
    const state = this.lanes[lane];

    if (fuelActive && this.fuelModel.getLaneState(lane).isDnf) {
      return this.buildRejectedResult(lane, 'DNF', []);
    }

    if (this.config.mode === 'PRACTICE' && state.lastPassTimestampMs === null) {
      const elapsedSinceStart = timestampMs - this.startTimestampMs - state.currentLapPausedMs;
      if (elapsedSinceStart < 0) {
        return this.buildRejectedResult(lane, 'NON_MONOTONIC', []);
      }

      state.lastPassTimestampMs = timestampMs;
      state.currentLapPausedMs = 0;

      return {
        accepted: true,
        lane,
        lapNumber: 0,
        lapTimeMs: null,
        isFlyingStart: true,
        isPersonalBest: false,
        isSessionFastestLap: false,
        isImprovedSessionRecord: false,
        isFinalLap: false,
        isRaceFinished: false,
        winnerLane: null,
        fuelEvents: [],
        snapshot: this.getSnapshot(),
      };
    }

    let lapTimeMs: number;

    if (state.lastPassTimestampMs === null) {
      // Modo RACE, primera vuelta desde el apagado del semáforo (GO)
      const effectiveElapsed = timestampMs - this.startTimestampMs - state.currentLapPausedMs;
      if (effectiveElapsed < this.config.startGraceMs) {
        return this.buildRejectedResult(lane, 'START_GRACE', []);
      }
      lapTimeMs = effectiveElapsed;
    } else {
      if (timestampMs <= state.lastPassTimestampMs) {
        return this.buildRejectedResult(lane, 'NON_MONOTONIC', []);
      }
      lapTimeMs = Math.max(0, timestampMs - state.lastPassTimestampMs - state.currentLapPausedMs);
    }

    let fuelEvents: readonly FuelDomainEvent[] = [];

    if (fuelActive) {
      const referenceLapMs = state.bestLapMs ?? this.sessionFastestLapMs;
      const fuelResult = this.fuelModel.consumeForLap(
        lane,
        timestampMs,
        lapTimeMs,
        referenceLapMs
      );
      fuelEvents = fuelResult.events;

      if (!fuelResult.lapValid) {
        const laneFuel = this.fuelModel.getLaneState(lane);
        const reason: PassRejectReason = laneFuel.isDnf ? 'DNF' : 'NO_FUEL';

        // Actualizamos la marca de último paso para que si luego reposta no acumule
        // una vuelta de 2 minutos distorsionando el tiempo de la siguiente vuelta válida,
        // solo cuando se trata de IGNORE_LAPS? No: si ignoramos la vuelta sin gasolina,
        // dejamos intacto el tiempo total/vueltas y actualizamos lastPassTimestampMs para
        // evitar tiempos negativos o gigantes al reanudar, manteniendo la monotonicidad.
        if (!laneFuel.isDnf) {
          state.lastPassTimestampMs = timestampMs;
          state.currentLapPausedMs = 0;
        }

        // En RACE con regla DNF: si ambos coches quedan DNF, finaliza la carrera
        let finishedByDoubleDnf = false;
        if (
          this.config.mode === 'RACE' &&
          laneFuel.isDnf &&
          this.fuelModel.getLaneState(1).isDnf &&
          this.fuelModel.getLaneState(2).isDnf
        ) {
          this.status = 'FINISHED';
          this.winnerLane = this.computeStandings()[0];
          finishedByDoubleDnf = true;
        }

        return {
          accepted: false,
          reason,
          lane,
          lapNumber: state.laps,
          lapTimeMs: null,
          isFlyingStart: false,
          isPersonalBest: false,
          isSessionFastestLap: false,
          isImprovedSessionRecord: false,
          isFinalLap: false,
          isRaceFinished: finishedByDoubleDnf,
          winnerLane: this.winnerLane,
          fuelEvents,
          snapshot: this.getSnapshot(),
        };
      }
    }

    state.laps += 1;
    state.lastLapMs = lapTimeMs;
    state.totalTimeMs += lapTimeMs;
    state.lastPassTimestampMs = timestampMs;
    state.currentLapPausedMs = 0;

    const isPersonalBest = state.bestLapMs === null || lapTimeMs < state.bestLapMs;
    if (isPersonalBest) {
      state.bestLapMs = lapTimeMs;
    }

    const previousSessionFastest = this.sessionFastestLapMs;
    const isSessionFastestLap =
      previousSessionFastest === null || lapTimeMs < previousSessionFastest;
    const isImprovedSessionRecord =
      previousSessionFastest !== null && lapTimeMs < previousSessionFastest;

    if (isSessionFastestLap) {
      this.sessionFastestLapMs = lapTimeMs;
      this.sessionFastestLane = lane;
    }

    const isRaceMode = this.config.mode === 'RACE';
    const isRaceFinished = isRaceMode && state.laps >= this.config.targetLaps;
    const isFinalLap =
      isRaceMode && !isRaceFinished && state.laps === this.config.targetLaps - 1;

    if (isRaceFinished) {
      this.status = 'FINISHED';
      this.winnerLane = lane;
    }

    return {
      accepted: true,
      lane,
      lapNumber: state.laps,
      lapTimeMs,
      isFlyingStart: false,
      isPersonalBest,
      isSessionFastestLap,
      isImprovedSessionRecord,
      isFinalLap,
      isRaceFinished,
      winnerLane: this.winnerLane,
      fuelEvents,
      snapshot: this.getSnapshot(),
    };
  }

  public getSnapshot(): RaceSnapshot {
    const standings = this.computeStandings();
    const leaderId = standings[0];
    const trailerId = standings[1];

    const leaderState = this.lanes[leaderId];
    const trailerState = this.lanes[trailerId];

    const lapsBehind = Math.max(0, leaderState.laps - trailerState.laps);
    let trailerGapMs: number | null = null;
    if (lapsBehind === 0 && leaderState.laps > 0) {
      trailerGapMs = Math.max(0, trailerState.totalTimeMs - leaderState.totalTimeMs);
    }

    const laneSnapshots: Record<LaneId, LaneRaceSnapshot> = {
      1: this.buildLaneSnapshot(
        1,
        leaderId === 1 ? 1 : 2,
        leaderId === 1 ? 0 : trailerGapMs,
        leaderId === 1 ? 0 : lapsBehind
      ),
      2: this.buildLaneSnapshot(
        2,
        leaderId === 2 ? 1 : 2,
        leaderId === 2 ? 0 : trailerGapMs,
        leaderId === 2 ? 0 : lapsBehind
      ),
    };

    return {
      status: this.status,
      config: this.getConfig(),
      fuelActive: this.isFuelActive(),
      startTimestampMs: this.startTimestampMs,
      winnerLane: this.winnerLane,
      sessionFastestLapMs: this.sessionFastestLapMs,
      sessionFastestLane: this.sessionFastestLane,
      totalPausedMs: this.totalPausedMs,
      lanes: laneSnapshots,
      standings,
    };
  }

  private buildLaneSnapshot(
    lane: LaneId,
    position: 1 | 2,
    gapToLeaderMs: number | null,
    lapsBehind: number
  ): LaneRaceSnapshot {
    const state = this.lanes[lane];
    const isSessionFastestLap =
      this.sessionFastestLapMs !== null &&
      state.bestLapMs !== null &&
      state.bestLapMs === this.sessionFastestLapMs &&
      this.sessionFastestLane === lane;

    let avgScaleSpeedKmh: number | null = null;
    if (
      this.config.trackLengthMeters > 0 &&
      state.lastLapMs !== null &&
      state.lastLapMs > 0
    ) {
      const realSpeedMetersPerSec = this.config.trackLengthMeters / (state.lastLapMs / 1000);
      avgScaleSpeedKmh = realSpeedMetersPerSec * 3.6 * this.config.scaleFactor;
    }

    return {
      lane,
      name: this.config.laneNames[lane],
      laps: state.laps,
      lastLapMs: state.lastLapMs,
      bestLapMs: state.bestLapMs,
      totalTimeMs: state.totalTimeMs,
      isSessionFastestLap,
      position,
      gapToLeaderMs,
      lapsBehind,
      avgScaleSpeedKmh,
      hasStartedFlyingLap: state.lastPassTimestampMs !== null,
      fuel: this.fuelModel.getLaneState(lane),
    };
  }

  private computeStandings(): [LaneId, LaneId] {
    if (this.winnerLane !== null) {
      return this.winnerLane === 1 ? [1, 2] : [2, 1];
    }

    const l1 = this.lanes[1];
    const l2 = this.lanes[2];

    if (l1.laps !== l2.laps) {
      return l1.laps > l2.laps ? [1, 2] : [2, 1];
    }

    if (l1.laps > 0 && l1.totalTimeMs !== l2.totalTimeMs) {
      return l1.totalTimeMs < l2.totalTimeMs ? [1, 2] : [2, 1];
    }

    return [1, 2];
  }

  private buildRejectedResult(
    lane: LaneId,
    reason: PassRejectReason,
    fuelEvents: readonly FuelDomainEvent[]
  ): PassResult {
    return {
      accepted: false,
      reason,
      lane,
      lapNumber: this.lanes[lane].laps,
      lapTimeMs: null,
      isFlyingStart: false,
      isPersonalBest: false,
      isSessionFastestLap: false,
      isImprovedSessionRecord: false,
      isFinalLap: false,
      isRaceFinished: false,
      winnerLane: this.winnerLane,
      fuelEvents,
      snapshot: this.getSnapshot(),
    };
  }

  private clearSessionMetrics(hostNowMs?: number): void {
    this.startTimestampMs = null;
    this.pauseStartedAtMs = null;
    this.totalPausedMs = 0;
    this.winnerLane = null;
    this.sessionFastestLapMs = null;
    this.sessionFastestLane = null;
    for (const laneId of LANE_IDS) {
      this.lanes[laneId] = this.createEmptyLaneState();
    }
    this.fuelModel.reset(hostNowMs);
  }
}
