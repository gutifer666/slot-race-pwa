import {
  LANE_IDS,
  type LaneId,
  type LanePassEvent,
  type LaneSignalReading,
  type PitEvent,
  type SensorConnectionState,
  type SensorMetrics,
  type SensorPort,
  type Unsubscribe,
} from '../core/sensor-port';

export const DEFAULT_KEYBOARD_COOLDOWN_MS = 1500;
export const DEFAULT_KEYBOARD_PIT_HOLD_MS = 600;

export interface KeyboardSimAdapterOptions {
  cooldownMs?: number;
  pitHoldMs?: number;
  target?: EventTarget;
  now?: () => number;
}

export interface KeyboardSimConfigPatch {
  cooldownMs?: number;
  pitHoldMs?: number;
}

type TimeoutHandle = ReturnType<typeof setTimeout>;

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') {
    return false;
  }
  const candidate = target as { tagName?: unknown; isContentEditable?: unknown };
  if (candidate.isContentEditable === true) {
    return true;
  }
  if (typeof candidate.tagName === 'string') {
    const tag = candidate.tagName.toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }
  return false;
}

function mapKeyToLane(key: string): LaneId | null {
  if (key === '1') {
    return 1;
  }
  if (key === '2') {
    return 2;
  }
  return null;
}

/**
 * Adaptador de simulador por teclado que implementa íntegramente `SensorPort`.
 * - Tecla `1` = Carril 1 · Tecla `2` = Carril 2.
 * - Al pulsar (`keydown`): emite `LANE_PASS` respetando `cooldownMs` e inicia
 *   temporizador interno de `pitHoldMs` (600 ms por defecto).
 * - Si se mantiene pulsada `>= pitHoldMs`: emite `PIT_ENTER`.
 * - Al soltar (`keyup`): cancela el temporizador; si estaba en boxes, emite
 *   `PIT_EXIT` sin emitir nunca un `LANE_PASS` adicional.
 */
export class KeyboardSimAdapter implements SensorPort {
  private cooldownMs: number;
  private pitHoldMs: number;
  private readonly target: EventTarget | null;
  private readonly now: () => number;

  private running = false;
  private connectionState: SensorConnectionState = 'disconnected';

  private passCounts: Record<LaneId, number> = { 1: 0, 2: 0 };
  private lastPassTimestampMs: Record<LaneId, number | null> = { 1: null, 2: null };
  private keyDown: Record<LaneId, boolean> = { 1: false, 2: false };
  private inPit: Record<LaneId, boolean> = { 1: false, 2: false };
  private pitTimers: Record<LaneId, TimeoutHandle | null> = { 1: null, 2: null };

  private readonly passListeners = new Set<(event: LanePassEvent) => void>();
  private readonly pitEnterListeners = new Set<(event: PitEvent) => void>();
  private readonly pitExitListeners = new Set<(event: PitEvent) => void>();
  private readonly signalListeners = new Set<(reading: LaneSignalReading) => void>();
  private readonly metricsListeners = new Set<(metrics: SensorMetrics) => void>();
  private readonly connectionListeners = new Set<(state: SensorConnectionState) => void>();

  private readonly handleKeyDown = (rawEvent: Event): void => {
    if (!this.running) {
      return;
    }
    const event = rawEvent as KeyboardEvent;
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    if (isEditableElement(event.target)) {
      return;
    }
    if (typeof document !== 'undefined' && isEditableElement(document.activeElement)) {
      return;
    }

    const lane = mapKeyToLane(event.key);
    if (!lane || this.keyDown[lane]) {
      return;
    }

    this.keyDown[lane] = true;
    const timestampMs = this.now();
    this.emitSignal(lane, 255, timestampMs);

    const prevTimestamp = this.lastPassTimestampMs[lane];
    const cooldownElapsed =
      prevTimestamp === null || timestampMs - prevTimestamp >= this.cooldownMs;

    if (cooldownElapsed) {
      const lapTimeMs = prevTimestamp === null ? null : Math.max(0, timestampMs - prevTimestamp);
      this.lastPassTimestampMs[lane] = timestampMs;
      this.passCounts[lane] += 1;

      const passEvent: LanePassEvent = {
        lane,
        timestampMs,
        passCount: this.passCounts[lane],
        lapTimeMs,
        signal: 255,
      };
      for (const listener of this.passListeners) {
        listener(passEvent);
      }
    }

    this.clearPitTimer(lane);
    this.pitTimers[lane] = globalThis.setTimeout(() => {
      this.pitTimers[lane] = null;
      if (!this.running || !this.keyDown[lane] || this.inPit[lane]) {
        return;
      }
      this.inPit[lane] = true;
      const pitEvent: PitEvent = {
        lane,
        timestampMs: this.now(),
      };
      for (const listener of this.pitEnterListeners) {
        listener(pitEvent);
      }
    }, this.pitHoldMs);
  };

  private readonly handleKeyUp = (rawEvent: Event): void => {
    if (!this.running) {
      return;
    }
    const event = rawEvent as KeyboardEvent;
    const lane = mapKeyToLane(event.key);
    if (!lane) {
      return;
    }
    this.releaseLane(lane);
  };

  private readonly handleBlur = (): void => {
    if (!this.running) {
      return;
    }
    for (const lane of LANE_IDS) {
      this.releaseLane(lane);
    }
  };

  constructor(options: KeyboardSimAdapterOptions = {}) {
    this.cooldownMs =
      options.cooldownMs !== undefined && Number.isFinite(options.cooldownMs)
        ? Math.max(0, options.cooldownMs)
        : DEFAULT_KEYBOARD_COOLDOWN_MS;
    this.pitHoldMs =
      options.pitHoldMs !== undefined && Number.isFinite(options.pitHoldMs)
        ? Math.max(50, options.pitHoldMs)
        : DEFAULT_KEYBOARD_PIT_HOLD_MS;
    this.target = options.target ?? (typeof window !== 'undefined' ? window : null);
    this.now = options.now ?? (() => performance.now());
  }

  public async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    this.target?.addEventListener('keydown', this.handleKeyDown);
    this.target?.addEventListener('keyup', this.handleKeyUp);
    this.target?.addEventListener('blur', this.handleBlur);

    this.setConnectionState('connected');
    this.emitMetrics();
  }

  public stop(): void {
    if (!this.running) {
      return;
    }
    this.target?.removeEventListener('keydown', this.handleKeyDown);
    this.target?.removeEventListener('keyup', this.handleKeyUp);
    this.target?.removeEventListener('blur', this.handleBlur);

    for (const lane of LANE_IDS) {
      this.releaseLane(lane);
    }

    this.running = false;
    this.setConnectionState('disconnected');
  }

  public isRunning(): boolean {
    return this.running;
  }

  public getConnectionState(): SensorConnectionState {
    return this.connectionState;
  }

  public updateConfig(patch: KeyboardSimConfigPatch): void {
    if (patch.cooldownMs !== undefined && Number.isFinite(patch.cooldownMs)) {
      this.cooldownMs = Math.max(0, patch.cooldownMs);
    }
    if (patch.pitHoldMs !== undefined && Number.isFinite(patch.pitHoldMs)) {
      this.pitHoldMs = Math.max(50, patch.pitHoldMs);
    }
  }

  public reset(): void {
    this.passCounts = { 1: 0, 2: 0 };
    this.lastPassTimestampMs = { 1: null, 2: null };
  }

  public onPass(listener: (event: LanePassEvent) => void): Unsubscribe {
    this.passListeners.add(listener);
    return () => {
      this.passListeners.delete(listener);
    };
  }

  public onPitEnter(callback: (event: PitEvent) => void): Unsubscribe {
    this.pitEnterListeners.add(callback);
    return () => {
      this.pitEnterListeners.delete(callback);
    };
  }

  public onPitExit(callback: (event: PitEvent) => void): Unsubscribe {
    this.pitExitListeners.add(callback);
    return () => {
      this.pitExitListeners.delete(callback);
    };
  }

  public onSignal(listener: (reading: LaneSignalReading) => void): Unsubscribe {
    this.signalListeners.add(listener);
    return () => {
      this.signalListeners.delete(listener);
    };
  }

  public onMetrics(listener: (metrics: SensorMetrics) => void): Unsubscribe {
    this.metricsListeners.add(listener);
    return () => {
      this.metricsListeners.delete(listener);
    };
  }

  public onConnectionState(listener: (state: SensorConnectionState) => void): Unsubscribe {
    this.connectionListeners.add(listener);
    return () => {
      this.connectionListeners.delete(listener);
    };
  }

  private releaseLane(lane: LaneId): void {
    this.clearPitTimer(lane);
    const wasDown = this.keyDown[lane];
    const wasInPit = this.inPit[lane];
    this.keyDown[lane] = false;
    this.inPit[lane] = false;

    if (!wasDown && !wasInPit) {
      return;
    }

    const timestampMs = this.now();
    this.emitSignal(lane, 0, timestampMs);

    if (wasInPit) {
      const pitExitEvent: PitEvent = {
        lane,
        timestampMs,
      };
      for (const listener of this.pitExitListeners) {
        listener(pitExitEvent);
      }
    }
  }

  private clearPitTimer(lane: LaneId): void {
    const timer = this.pitTimers[lane];
    if (timer !== null) {
      globalThis.clearTimeout(timer);
      this.pitTimers[lane] = null;
    }
  }

  private emitSignal(lane: LaneId, value: number, timestampMs: number): void {
    const reading: LaneSignalReading = {
      lane,
      value,
      timestampMs,
      isCalibrated: true,
    };
    for (const listener of this.signalListeners) {
      listener(reading);
    }
  }

  private emitMetrics(): void {
    const metrics: SensorMetrics = {
      fps: 60,
      width: 0,
      height: 0,
      isCalibrated: true,
    };
    for (const listener of this.metricsListeners) {
      listener(metrics);
    }
  }

  private setConnectionState(next: SensorConnectionState): void {
    if (this.connectionState === next) {
      return;
    }
    this.connectionState = next;
    for (const listener of this.connectionListeners) {
      listener(next);
    }
  }
}
