import { Peer, type DataConnection } from 'peerjs';
import {
  buildPeerId,
  buildSensorPairingUrl,
  generateRoomCode,
  isSensorToPanelMessage,
  normalizeRoomCode,
  type CalibrationStateMessage,
  type PanelToSensorMessage,
  type SensorToPanelMessage,
} from '../core/protocol';
import {
  LANE_IDS,
  type LaneId,
  type LanePassEvent,
  type LaneSignalReading,
  type PitEvent,
  type SensorConnectionState,
  type SensorMetrics,
  type SensorPort,
  type SensorRuntimeConfig,
  type Unsubscribe,
} from '../core/sensor-port';

export interface WebRtcPanelHostOptions {
  roomCode?: string;
}

const HEARTBEAT_INTERVAL_MS = 3000;
const DEGRADED_AFTER_MS = 6500;
const DISCONNECTED_AFTER_MS = 10000;
const CALIBRATION_TIMEOUT_MS = 15000;

/**
 * Adaptador WebRTC (PeerJS Host) que implementa SensorPort en el iPad.
 * Recibe eventos LANE_PASS y telemetría desde el iPhone y permite enviar
 * comandos remotos de calibración y configuración sin tocar el móvil.
 */
export class WebRtcPanelHost implements SensorPort {
  private roomCode: string;
  private peer: Peer | null = null;
  private connection: DataConnection | null = null;
  private running = false;
  private connectionState: SensorConnectionState = 'disconnected';
  private peerReady = false;

  private heartbeatTimerId: number | null = null;
  private lastActivityAtMs = 0;
  private latencyMs: number | null = null;
  private clockOffsetMs = 0;
  private hasClockSync = false;
  private bestRttMs = Number.POSITIVE_INFINITY;

  private passCounts: Record<LaneId, number> = { 1: 0, 2: 0 };
  private lastPassTimestampMs: Record<LaneId, number | null> = { 1: null, 2: null };
  private laneInPit: Record<LaneId, boolean> = { 1: false, 2: false };

  private latestMetrics: SensorMetrics = {
    fps: 0,
    width: 0,
    height: 0,
    isCalibrated: false,
  };
  private latestConfig: SensorRuntimeConfig | null = null;

  private pendingCalibration: {
    resolve: () => void;
    reject: (reason?: unknown) => void;
    timerId: number;
  } | null = null;

  private readonly passListeners = new Set<(event: LanePassEvent) => void>();
  private readonly pitEnterListeners = new Set<(event: PitEvent) => void>();
  private readonly pitExitListeners = new Set<(event: PitEvent) => void>();
  private readonly pitTelemetryListeners = new Set<(inPit: Record<LaneId, boolean>) => void>();
  private readonly signalListeners = new Set<(reading: LaneSignalReading) => void>();
  private readonly metricsListeners = new Set<(metrics: SensorMetrics) => void>();
  private readonly connectionListeners = new Set<(state: SensorConnectionState) => void>();
  private readonly calibrationListeners = new Set<(msg: CalibrationStateMessage) => void>();
  private readonly configListeners = new Set<(config: SensorRuntimeConfig) => void>();
  private readonly roomCodeListeners = new Set<(roomCode: string) => void>();

  constructor(options: WebRtcPanelHostOptions = {}) {
    this.roomCode =
      (options.roomCode ? normalizeRoomCode(options.roomCode) : null) ?? generateRoomCode();
  }

  public getRoomCode(): string {
    return this.roomCode;
  }

  public getPairingUrl(): string {
    return buildSensorPairingUrl(this.roomCode);
  }

  public isRunning(): boolean {
    return this.running;
  }

  public isPeerReady(): boolean {
    return this.peerReady;
  }

  public getConnectionState(): SensorConnectionState {
    return this.connectionState;
  }

  public getLatencyMs(): number | null {
    return this.latencyMs;
  }

  public getLatestMetrics(): SensorMetrics {
    return { ...this.latestMetrics };
  }

  public getRemoteConfig(): SensorRuntimeConfig | null {
    return this.latestConfig ? { ...this.latestConfig } : null;
  }

  /**
   * Estima la marca temporal actual en el dominio del reloj monotónico del sensor
   * usando la sincronización PING/PONG para proyectar el instante de GO y pausas.
   */
  public getEstimatedSensorNowMs(): number {
    if (!this.hasClockSync) {
      return performance.now();
    }
    return performance.now() + this.clockOffsetMs;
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

  public onPitTelemetry(listener: (inPit: Record<LaneId, boolean>) => void): Unsubscribe {
    this.pitTelemetryListeners.add(listener);
    return () => {
      this.pitTelemetryListeners.delete(listener);
    };
  }

  public getLaneInPit(lane: LaneId): boolean {
    return this.laneInPit[lane];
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

  public onCalibrationState(listener: (msg: CalibrationStateMessage) => void): Unsubscribe {
    this.calibrationListeners.add(listener);
    return () => {
      this.calibrationListeners.delete(listener);
    };
  }

  public onRemoteConfig(listener: (config: SensorRuntimeConfig) => void): Unsubscribe {
    this.configListeners.add(listener);
    return () => {
      this.configListeners.delete(listener);
    };
  }

  public onRoomCodeChange(listener: (roomCode: string) => void): Unsubscribe {
    this.roomCodeListeners.add(listener);
    return () => {
      this.roomCodeListeners.delete(listener);
    };
  }

  public async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    await this.openPeer(true);
    this.startHeartbeatLoop();
  }

  public stop(): void {
    this.running = false;
    this.peerReady = false;
    this.stopHeartbeatLoop();
    this.rejectPendingCalibration('Host detenido');
    this.emitSyntheticPitExitsIfNeeded();
    this.closeActiveConnection();

    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignorar errores al destruir peer ya cerrado
      }
      this.peer = null;
    }

    this.latencyMs = null;
    this.hasClockSync = false;
    this.bestRttMs = Number.POSITIVE_INFINITY;
    this.setConnectionState('disconnected');
  }

  public async regenerateRoomCode(): Promise<string> {
    const nextCode = generateRoomCode();
    this.roomCode = nextCode;
    for (const listener of this.roomCodeListeners) {
      listener(nextCode);
    }
    if (this.running) {
      this.closeActiveConnection();
      if (this.peer) {
        try {
          this.peer.destroy();
        } catch {
          // Ignorar
        }
        this.peer = null;
      }
      this.peerReady = false;
      this.setConnectionState('disconnected');
      await this.openPeer(false);
    }
    return nextCode;
  }

  public calibrate(): Promise<void> {
    if (!this.connection || !this.connection.open) {
      return Promise.reject(new Error('No hay ningún sensor conectado para calibrar.'));
    }

    this.rejectPendingCalibration('Nueva calibración solicitada');
    this.sendMessage({ type: 'CMD_CALIBRATE' });

    return new Promise<void>((resolve, reject) => {
      const timerId = window.setTimeout(() => {
        if (this.pendingCalibration?.timerId === timerId) {
          this.pendingCalibration = null;
          reject(new Error('Tiempo de espera agotado en la calibración remota.'));
        }
      }, CALIBRATION_TIMEOUT_MS);

      this.pendingCalibration = { resolve, reject, timerId };
    });
  }

  public sendConfig(partial: Partial<SensorRuntimeConfig>): boolean {
    return this.sendMessage({
      type: 'CMD_SET_CONFIG',
      ...(partial.threshold !== undefined ? { threshold: partial.threshold } : {}),
      ...(partial.cooldownMs !== undefined ? { cooldownMs: partial.cooldownMs } : {}),
      ...(partial.autoAdapt !== undefined ? { autoAdapt: partial.autoAdapt } : {}),
      ...(partial.pitHoldMs !== undefined ? { pitHoldMs: partial.pitHoldMs } : {}),
    });
  }

  private openPeer(allowRetryOnUnavailableId: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const peerId = buildPeerId(this.roomCode);
      const peer = new Peer(peerId, { debug: 0 });
      this.peer = peer;

      const finishResolve = (): void => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const finishReject = (error: unknown): void => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      };

      peer.on('open', () => {
        if (this.peer !== peer) {
          return;
        }
        this.peerReady = true;
        finishResolve();
      });

      peer.on('connection', (conn) => {
        if (!this.running || this.peer !== peer) {
          conn.close();
          return;
        }
        this.attachConnection(conn);
      });

      peer.on('disconnected', () => {
        if (!this.running || this.peer !== peer) {
          return;
        }
        this.peerReady = false;
        window.setTimeout(() => {
          if (this.running && this.peer === peer && !peer.destroyed && peer.disconnected) {
            try {
              peer.reconnect();
            } catch {
              // Ignorar si ya está destruido
            }
          }
        }, 1500);
      });

      peer.on('error', (err) => {
        const errorType = (err as { type?: string }).type;
        if (errorType === 'unavailable-id' && allowRetryOnUnavailableId && !settled) {
          try {
            peer.destroy();
          } catch {
            // Ignorar
          }
          this.roomCode = generateRoomCode();
          for (const listener of this.roomCodeListeners) {
            listener(this.roomCode);
          }
          void this.openPeer(false).then(finishResolve, finishReject);
          return;
        }

        if (!settled) {
          finishReject(err);
        }
      });
    });
  }

  private attachConnection(conn: DataConnection): void {
    this.closeActiveConnection();
    this.connection = conn;
    this.hasClockSync = false;
    this.bestRttMs = Number.POSITIVE_INFINITY;
    this.passCounts = { 1: 0, 2: 0 };
    this.lastPassTimestampMs = { 1: null, 2: null };
    this.setConnectionState('connecting');

    conn.on('open', () => {
      if (this.connection !== conn) {
        return;
      }
      this.lastActivityAtMs = performance.now();
      this.setConnectionState('connected');
      this.sendMessage({ type: 'PING', sentAtMs: performance.now() });
    });

    conn.on('data', (payload) => {
      if (this.connection !== conn) {
        return;
      }
      this.handleIncomingPayload(payload);
    });

    conn.on('close', () => {
      if (this.connection !== conn) {
        return;
      }
      this.connection = null;
      this.latencyMs = null;
      this.emitSyntheticPitExitsIfNeeded();
      this.rejectPendingCalibration('El sensor se desconectó durante la calibración.');
      this.setConnectionState('disconnected');
    });

    conn.on('error', () => {
      if (this.connection !== conn) {
        return;
      }
      this.setConnectionState('reconnecting');
    });
  }

  private closeActiveConnection(): void {
    const conn = this.connection;
    this.connection = null;
    if (conn) {
      try {
        conn.close();
      } catch {
        // Ignorar
      }
    }
  }

  private handleIncomingPayload(payload: unknown): void {
    if (!isSensorToPanelMessage(payload)) {
      return;
    }

    const now = performance.now();
    this.lastActivityAtMs = now;
    if (this.connectionState !== 'connected') {
      this.setConnectionState('connected');
    }

    this.dispatchMessage(payload, now);
  }

  private dispatchMessage(msg: SensorToPanelMessage, receivedAtMs: number): void {
    switch (msg.type) {
      case 'LANE_PASS': {
        const prev = this.lastPassTimestampMs[msg.lane];
        const lapTimeMs = prev === null ? null : Math.max(0, msg.timestampMs - prev);
        this.lastPassTimestampMs[msg.lane] = msg.timestampMs;
        this.passCounts[msg.lane] += 1;

        const event: LanePassEvent = {
          lane: msg.lane,
          timestampMs: msg.timestampMs,
          passCount: this.passCounts[msg.lane],
          lapTimeMs,
          signal: msg.signalStrength,
        };
        for (const listener of this.passListeners) {
          listener(event);
        }
        return;
      }

      case 'PIT_ENTER': {
        this.laneInPit[msg.lane] = true;
        const event: PitEvent = {
          lane: msg.lane,
          timestampMs: msg.timestampMs,
        };
        for (const listener of this.pitEnterListeners) {
          listener(event);
        }
        return;
      }

      case 'PIT_EXIT': {
        this.laneInPit[msg.lane] = false;
        const event: PitEvent = {
          lane: msg.lane,
          timestampMs: msg.timestampMs,
        };
        for (const listener of this.pitExitListeners) {
          listener(event);
        }
        return;
      }

      case 'SENSOR_TELEMETRY': {
        this.latestMetrics = {
          fps: msg.fps,
          width: msg.width,
          height: msg.height,
          isCalibrated: msg.calibrated,
        };
        for (const listener of this.metricsListeners) {
          listener(this.latestMetrics);
        }

        const signals: Record<LaneId, number> = {
          1: msg.signal1,
          2: msg.signal2,
        };
        for (const lane of LANE_IDS) {
          const reading: LaneSignalReading = {
            lane,
            value: signals[lane],
            timestampMs: receivedAtMs,
            isCalibrated: msg.calibrated,
          };
          for (const listener of this.signalListeners) {
            listener(reading);
          }
        }

        // Reconciliación ligera de estado de boxes frente a paquetes perdidos o coches ya detenidos
        const reportedPit: Record<LaneId, boolean> = {
          1: msg.inPit1,
          2: msg.inPit2,
        };
        for (const lane of LANE_IDS) {
          const prevInPit = this.laneInPit[lane];
          const nextInPit = reportedPit[lane];
          if (nextInPit !== prevInPit) {
            this.laneInPit[lane] = nextInPit;
            const pitEvent: PitEvent = { lane, timestampMs: receivedAtMs };
            const targets = nextInPit ? this.pitEnterListeners : this.pitExitListeners;
            for (const listener of targets) {
              listener(pitEvent);
            }
          }
        }
        for (const listener of this.pitTelemetryListeners) {
          listener({ 1: msg.inPit1, 2: msg.inPit2 });
        }

        this.latestConfig = {
          threshold: msg.threshold,
          cooldownMs: msg.cooldownMs,
          autoAdapt: msg.autoAdapt,
          pitHoldMs: msg.pitHoldMs,
        };
        for (const listener of this.configListeners) {
          listener(this.latestConfig);
        }
        return;
      }

      case 'CALIBRATION_STATE': {
        for (const listener of this.calibrationListeners) {
          listener(msg);
        }
        if (msg.state === 'done' && this.pendingCalibration) {
          const pending = this.pendingCalibration;
          this.pendingCalibration = null;
          window.clearTimeout(pending.timerId);
          pending.resolve();
        }
        return;
      }

      case 'PONG': {
        const rtt = Math.max(0, receivedAtMs - msg.sentAtMs);
        this.latencyMs = Math.round(rtt);
        const estimatedOffset = msg.sensorNowMs + rtt / 2 - receivedAtMs;
        if (!this.hasClockSync || rtt <= this.bestRttMs + 15) {
          this.clockOffsetMs = this.hasClockSync
            ? this.clockOffsetMs * 0.7 + estimatedOffset * 0.3
            : estimatedOffset;
          this.bestRttMs = Math.min(this.bestRttMs, rtt);
          this.hasClockSync = true;
        }
        return;
      }
    }
  }

  private startHeartbeatLoop(): void {
    this.stopHeartbeatLoop();
    this.heartbeatTimerId = window.setInterval(() => {
      if (!this.running || !this.connection) {
        return;
      }

      const now = performance.now();
      if (this.connection.open) {
        this.sendMessage({ type: 'PING', sentAtMs: now });
        const silenceMs = now - this.lastActivityAtMs;
        if (silenceMs > DISCONNECTED_AFTER_MS) {
          this.emitSyntheticPitExitsIfNeeded();
          this.closeActiveConnection();
          this.latencyMs = null;
          this.setConnectionState('disconnected');
        } else if (silenceMs > DEGRADED_AFTER_MS) {
          this.setConnectionState('reconnecting');
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeatLoop(): void {
    if (this.heartbeatTimerId !== null) {
      window.clearInterval(this.heartbeatTimerId);
      this.heartbeatTimerId = null;
    }
  }

  private sendMessage(message: PanelToSensorMessage): boolean {
    if (!this.connection || !this.connection.open) {
      return false;
    }
    try {
      this.connection.send(message);
      return true;
    } catch {
      return false;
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

  private emitSyntheticPitExitsIfNeeded(): void {
    const nowMs = this.getEstimatedSensorNowMs();
    for (const lane of LANE_IDS) {
      if (this.laneInPit[lane]) {
        this.laneInPit[lane] = false;
        const event: PitEvent = { lane, timestampMs: nowMs };
        for (const listener of this.pitExitListeners) {
          listener(event);
        }
      }
    }
  }

  private rejectPendingCalibration(reason: string): void {
    if (!this.pendingCalibration) {
      return;
    }
    const pending = this.pendingCalibration;
    this.pendingCalibration = null;
    window.clearTimeout(pending.timerId);
    pending.reject(new Error(reason));
  }
}
