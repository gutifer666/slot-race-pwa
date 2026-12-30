import { Peer, type DataConnection } from 'peerjs';
import {
  buildPeerId,
  isPanelToSensorMessage,
  normalizeRoomCode,
  type PanelToSensorMessage,
  type SensorToPanelMessage,
} from '../core/protocol';
import type {
  SensorCalibrationPhase,
  SensorConnectionState,
  SensorMetrics,
  SensorRuntimeConfig,
  Unsubscribe,
} from '../core/sensor-port';
import type { OpticalSensor } from './optical-sensor';

export interface WebRtcSensorClientOptions {
  sensor: OpticalSensor;
  onRemoteCalibrate: () => void;
  onRemoteConfig: (partial: Partial<SensorRuntimeConfig>) => void;
}

const TELEMETRY_INTERVAL_MS = 250; // Máximo 4 Hz
const RECONNECT_DELAYS_MS = [1500, 2500, 4000, 5000] as const;

/**
 * Cliente WebRTC (PeerJS) para el iPhone en Modo Sensor.
 * Conecta el OpticalSensor al WebRtcPanelHost del iPad:
 * - Envía LANE_PASS sin throttling al instante.
 * - Envía SENSOR_TELEMETRY a un máximo de 4 Hz.
 * - Obedece comandos remotos (CMD_CALIBRATE, CMD_SET_CONFIG, PING).
 * - Reconecta automáticamente al volver de segundo plano o tras cortes de Wi-Fi.
 */
export class WebRtcSensorClient {
  private readonly sensor: OpticalSensor;
  private readonly onRemoteCalibrate: () => void;
  private readonly onRemoteConfig: (partial: Partial<SensorRuntimeConfig>) => void;

  private peer: Peer | null = null;
  private connection: DataConnection | null = null;
  private targetRoomCode: string | null = null;
  private connectionState: SensorConnectionState = 'disconnected';
  private reconnectAttempt = 0;
  private reconnectTimerId: number | null = null;
  private telemetryTimerId: number | null = null;
  private destroyed = false;

  private latestSignals: { 1: number; 2: number } = { 1: 0, 2: 0 };
  private latestMetrics: SensorMetrics = {
    fps: 0,
    width: 0,
    height: 0,
    isCalibrated: false,
  };

  private readonly sensorUnsubscribes: Unsubscribe[] = [];
  private readonly stateListeners = new Set<(state: SensorConnectionState, roomCode: string | null) => void>();

  private readonly handleVisibilityChange = (): void => {
    if (document.visibilityState !== 'visible' || this.destroyed || !this.targetRoomCode) {
      return;
    }
    if (!this.connection || !this.connection.open) {
      this.reconnectAttempt = 0;
      this.clearReconnectTimer();
      this.establishConnection(this.targetRoomCode);
    }
  };

  constructor(options: WebRtcSensorClientOptions) {
    this.sensor = options.sensor;
    this.onRemoteCalibrate = options.onRemoteCalibrate;
    this.onRemoteConfig = options.onRemoteConfig;

    this.sensorUnsubscribes.push(
      this.sensor.onPass((event) => {
        this.sendMessage({
          type: 'LANE_PASS',
          lane: event.lane,
          timestampMs: event.timestampMs,
          signalStrength: Math.round(event.signal * 10) / 10,
        });
      }),
      this.sensor.onPitEnter((event) => {
        this.sendMessage({
          type: 'PIT_ENTER',
          lane: event.lane,
          timestampMs: event.timestampMs,
        });
      }),
      this.sensor.onPitExit((event) => {
        this.sendMessage({
          type: 'PIT_EXIT',
          lane: event.lane,
          timestampMs: event.timestampMs,
        });
      }),
      this.sensor.onSignal((reading) => {
        this.latestSignals[reading.lane] = reading.value;
      }),
      this.sensor.onMetrics((metrics) => {
        this.latestMetrics = metrics;
      })
    );

    document.addEventListener('visibilitychange', this.handleVisibilityChange);
  }

  public getConnectionState(): SensorConnectionState {
    return this.connectionState;
  }

  public getTargetRoomCode(): string | null {
    return this.targetRoomCode;
  }

  public onConnectionState(
    listener: (state: SensorConnectionState, roomCode: string | null) => void
  ): Unsubscribe {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  public connect(rawRoomCode: string): boolean {
    const normalized = normalizeRoomCode(rawRoomCode);
    if (!normalized || this.destroyed) {
      return false;
    }

    this.targetRoomCode = normalized;
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    this.establishConnection(normalized);
    return true;
  }

  public disconnect(): void {
    this.targetRoomCode = null;
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    this.stopTelemetryLoop();
    this.teardownPeer();
    this.setConnectionState('disconnected');
  }

  public destroy(): void {
    this.destroyed = true;
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    for (const unsub of this.sensorUnsubscribes) {
      unsub();
    }
    this.sensorUnsubscribes.length = 0;
    this.disconnect();
    this.stateListeners.clear();
  }

  public sendCalibrationState(state: SensorCalibrationPhase, secondsLeft?: number): void {
    this.sendMessage({
      type: 'CALIBRATION_STATE',
      state,
      ...(secondsLeft !== undefined ? { secondsLeft } : {}),
    });
  }

  public flushTelemetryNow(): void {
    const filterConfig = this.sensor.getFilterConfig();
    this.sendMessage({
      type: 'SENSOR_TELEMETRY',
      fps: this.sensor.isRunning() ? this.latestMetrics.fps : 0,
      width: this.sensor.isRunning() ? this.latestMetrics.width : 0,
      height: this.sensor.isRunning() ? this.latestMetrics.height : 0,
      calibrated: this.sensor.isRunning() && this.sensor.isCalibrated(),
      signal1: Math.round(this.latestSignals[1] * 10) / 10,
      signal2: Math.round(this.latestSignals[2] * 10) / 10,
      threshold: filterConfig.threshold,
      cooldownMs: filterConfig.cooldownMs,
      autoAdapt: this.sensor.isAutoAdaptEnabled(),
      pitHoldMs: filterConfig.pitHoldMs,
      inPit1: this.sensor.isRunning() && this.sensor.isLaneInPit(1),
      inPit2: this.sensor.isRunning() && this.sensor.isLaneInPit(2),
    });
  }

  private establishConnection(roomCode: string): void {
    this.teardownPeer();
    this.stopTelemetryLoop();
    this.setConnectionState(this.reconnectAttempt === 0 ? 'connecting' : 'reconnecting');

    const peer = new Peer({ debug: 0 });
    this.peer = peer;

    peer.on('open', () => {
      if (this.peer !== peer || this.destroyed || this.targetRoomCode !== roomCode) {
        return;
      }

      const conn = peer.connect(buildPeerId(roomCode), {
        reliable: true,
        serialization: 'json',
      });
      this.connection = conn;

      conn.on('open', () => {
        if (this.connection !== conn || this.destroyed) {
          return;
        }
        this.reconnectAttempt = 0;
        this.setConnectionState('connected');
        this.flushTelemetryNow();
        this.startTelemetryLoop();
      });

      conn.on('data', (payload) => {
        if (this.connection !== conn || this.destroyed) {
          return;
        }
        this.handleIncomingPayload(payload);
      });

      conn.on('close', () => {
        if (this.connection !== conn) {
          return;
        }
        this.stopTelemetryLoop();
        this.connection = null;
        this.scheduleReconnect();
      });

      conn.on('error', () => {
        if (this.connection !== conn) {
          return;
        }
        this.stopTelemetryLoop();
        this.scheduleReconnect();
      });
    });

    peer.on('disconnected', () => {
      if (this.peer !== peer || this.destroyed || !this.targetRoomCode) {
        return;
      }
      this.scheduleReconnect();
    });

    peer.on('error', () => {
      if (this.peer !== peer || this.destroyed || !this.targetRoomCode) {
        return;
      }
      this.stopTelemetryLoop();
      this.scheduleReconnect();
    });
  }

  private handleIncomingPayload(payload: unknown): void {
    if (!isPanelToSensorMessage(payload)) {
      return;
    }
    this.handlePanelCommand(payload);
  }

  private handlePanelCommand(cmd: PanelToSensorMessage): void {
    switch (cmd.type) {
      case 'PING':
        this.sendMessage({
          type: 'PONG',
          sentAtMs: cmd.sentAtMs,
          sensorNowMs: performance.now(),
        });
        return;

      case 'CMD_CALIBRATE':
        this.onRemoteCalibrate();
        return;

      case 'CMD_SET_CONFIG':
        this.onRemoteConfig({
          ...(cmd.threshold !== undefined ? { threshold: cmd.threshold } : {}),
          ...(cmd.cooldownMs !== undefined ? { cooldownMs: cmd.cooldownMs } : {}),
          ...(cmd.autoAdapt !== undefined ? { autoAdapt: cmd.autoAdapt } : {}),
          ...(cmd.pitHoldMs !== undefined ? { pitHoldMs: cmd.pitHoldMs } : {}),
        });
        this.flushTelemetryNow();
        return;
    }
  }

  private startTelemetryLoop(): void {
    this.stopTelemetryLoop();
    this.telemetryTimerId = window.setInterval(() => {
      if (this.connection?.open) {
        this.flushTelemetryNow();
      }
    }, TELEMETRY_INTERVAL_MS);
  }

  private stopTelemetryLoop(): void {
    if (this.telemetryTimerId !== null) {
      window.clearInterval(this.telemetryTimerId);
      this.telemetryTimerId = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.destroyed || !this.targetRoomCode) {
      this.setConnectionState('disconnected');
      return;
    }
    if (this.reconnectTimerId !== null) {
      return;
    }

    this.setConnectionState('reconnecting');
    const delayMs =
      RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectAttempt += 1;

    this.reconnectTimerId = window.setTimeout(() => {
      this.reconnectTimerId = null;
      if (!this.destroyed && this.targetRoomCode) {
        this.establishConnection(this.targetRoomCode);
      }
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimerId !== null) {
      window.clearTimeout(this.reconnectTimerId);
      this.reconnectTimerId = null;
    }
  }

  private teardownPeer(): void {
    if (this.connection) {
      try {
        this.connection.close();
      } catch {
        // Ignorar
      }
      this.connection = null;
    }
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignorar
      }
      this.peer = null;
    }
  }

  private sendMessage(message: SensorToPanelMessage): boolean {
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
    for (const listener of this.stateListeners) {
      listener(next, this.targetRoomCode);
    }
  }
}
