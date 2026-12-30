import jsQR from 'jsqr';
import {
  OpticalSensor,
  type LaneRois,
  type NormalizedRoi,
} from '../adapters/optical-sensor';
import { WebRtcSensorClient } from '../adapters/webrtc-sensor-client';
import { BeepEngine } from '../audio/beep-engine';
import { DEFAULT_PIT_HOLD_MS, LapFilter } from '../core/lap-filter';
import { extractRoomCodeFromPayload, normalizeRoomCode } from '../core/protocol';
import {
  LANE_IDS,
  type LaneId,
  type LanePassEvent,
  type LaneSignalReading,
  type SensorConnectionState,
  type SensorMetrics,
  type SensorRuntimeConfig,
  type Unsubscribe,
} from '../core/sensor-port';
import { RoiOverlay } from './roi-overlay';

export interface SensorViewOptions {
  container: HTMLElement;
  initialRoomCode?: string | null;
  onBack: () => void;
}

export interface PersistedSensorConfig {
  threshold: number;
  cooldownMs: number;
  pitHoldMs: number;
  autoAdaptLight: boolean;
  rois: LaneRois;
}

const STORAGE_KEY_V2 = 'slot-race-pwa:sensor-config:v2';
const LEGACY_STORAGE_KEY_V1 = 'slot-race-pwa:config:v1';
const LAST_ROOM_STORAGE_KEY = 'slot-race-pwa:last-room:v1';

export const DEFAULT_SENSOR_THRESHOLD = 45;
export const DEFAULT_SENSOR_COOLDOWN_MS = 2500;
export const DEFAULT_SENSOR_PIT_HOLD_MS = DEFAULT_PIT_HOLD_MS;
const THRESHOLD_MIN = 5;
const THRESHOLD_MAX = 150;
const COOLDOWN_MIN_MS = 500;
const COOLDOWN_MAX_MS = 10000;
export const PIT_HOLD_MIN_MS = 300;
export const PIT_HOLD_MAX_MS = 1500;
const CALIBRATION_COUNTDOWN_SECONDS = 3;
const AUTO_RECALIBRATE_DELAY_MS = 1500;
const QR_SCAN_INTERVAL_MS = 250;

const DEFAULT_CONFIG: PersistedSensorConfig = {
  threshold: DEFAULT_SENSOR_THRESHOLD,
  cooldownMs: DEFAULT_SENSOR_COOLDOWN_MS,
  pitHoldMs: DEFAULT_SENSOR_PIT_HOLD_MS,
  autoAdaptLight: true,
  rois: {
    1: { x: 0.2, y: 0.38, width: 0.2, height: 0.24 },
    2: { x: 0.6, y: 0.38, width: 0.2, height: 0.24 },
  },
};

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

function sanitizeRoi(raw: unknown, fallback: NormalizedRoi): NormalizedRoi {
  if (!raw || typeof raw !== 'object') {
    return { ...fallback };
  }
  const obj = raw as Partial<NormalizedRoi>;
  const width = clampNumber(Number(obj.width), 0.06, 1, fallback.width);
  const height = clampNumber(Number(obj.height), 0.06, 1, fallback.height);
  const x = clampNumber(Number(obj.x), 0, 1 - width, fallback.x);
  const y = clampNumber(Number(obj.y), 0, 1 - height, fallback.y);
  return { x, y, width, height };
}

export function loadSensorConfig(): PersistedSensorConfig {
  try {
    const rawV2 = window.localStorage.getItem(STORAGE_KEY_V2);
    if (rawV2) {
      return parseConfigJson(rawV2, DEFAULT_CONFIG.threshold);
    }

    // Migración suave desde v1: conserva las ROIs guardadas pero sube el umbral por defecto a 45
    const rawV1 = window.localStorage.getItem(LEGACY_STORAGE_KEY_V1);
    if (rawV1) {
      const migrated = parseConfigJson(rawV1, DEFAULT_CONFIG.threshold);
      if (migrated.threshold === 30) {
        migrated.threshold = DEFAULT_SENSOR_THRESHOLD;
      }
      saveSensorConfig(migrated);
      return migrated;
    }

    return structuredClone(DEFAULT_CONFIG);
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

function parseConfigJson(raw: string, fallbackThreshold: number): PersistedSensorConfig {
  const parsed = JSON.parse(raw) as Partial<PersistedSensorConfig>;
  const rawRois = parsed.rois as Partial<LaneRois> | undefined;
  return {
    threshold: Math.round(
      clampNumber(Number(parsed.threshold), THRESHOLD_MIN, THRESHOLD_MAX, fallbackThreshold)
    ),
    cooldownMs: Math.round(
      clampNumber(
        Number(parsed.cooldownMs),
        COOLDOWN_MIN_MS,
        COOLDOWN_MAX_MS,
        DEFAULT_CONFIG.cooldownMs
      )
    ),
    pitHoldMs: Math.round(
      clampNumber(
        Number(parsed.pitHoldMs),
        PIT_HOLD_MIN_MS,
        PIT_HOLD_MAX_MS,
        DEFAULT_CONFIG.pitHoldMs
      )
    ),
    autoAdaptLight:
      typeof parsed.autoAdaptLight === 'boolean'
        ? parsed.autoAdaptLight
        : DEFAULT_CONFIG.autoAdaptLight,
    rois: {
      1: sanitizeRoi(rawRois?.[1], DEFAULT_CONFIG.rois[1]),
      2: sanitizeRoi(rawRois?.[2], DEFAULT_CONFIG.rois[2]),
    },
  };
}

export function saveSensorConfig(config: PersistedSensorConfig): void {
  try {
    window.localStorage.setItem(STORAGE_KEY_V2, JSON.stringify(config));
  } catch {
    // Modo privado o cuota llena
  }
}

function loadLastRoomCode(): string {
  try {
    const saved = window.localStorage.getItem(LAST_ROOM_STORAGE_KEY);
    return (saved && normalizeRoomCode(saved)) || '';
  } catch {
    return '';
  }
}

function saveLastRoomCode(roomCode: string): void {
  try {
    window.localStorage.setItem(LAST_ROOM_STORAGE_KEY, roomCode);
  } catch {
    // Ignorar
  }
}

function updateRangeProgressVar(input: HTMLInputElement): void {
  const min = Number(input.min);
  const max = Number(input.max);
  const value = Number(input.value);
  const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--progress', `${pct.toFixed(1)}%`);
}

function formatCameraError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
      return 'Permiso de cámara denegado. Autoriza el acceso a la cámara en Safari/navegador y vuelve a intentarlo.';
    }
    if (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError') {
      return 'No se encontró ninguna cámara disponible en este dispositivo.';
    }
    if (error.name === 'NotReadableError' || error.name === 'TrackStartError') {
      return 'La cámara está en uso por otra aplicación. Ciérrala e inténtalo de nuevo.';
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return 'No se pudo iniciar la cámara. Verifica los permisos y que accedes mediante HTTPS.';
}

type CalibrationPillVariant = 'idle' | 'warning' | 'calibrating' | 'calibrated';

/**
 * Vista de Modo Sensor Óptico para iPhone:
 * - Cámara 60 FPS + cajas ROI arrastrables
 * - Emparejamiento WebRTC por código de 4 caracteres, URL QR o escáner QR integrado (jsQR)
 * - Calibración local y remota con overlay grande centrado (3... 2... 1...)
 * - Modo Baja Energía para reducir calor y consumo manteniendo los 60 FPS ópticos
 */
export class SensorView {
  private readonly container: HTMLElement;
  private readonly onBack: () => void;

  private config: PersistedSensorConfig;
  private readonly lapFilter: LapFilter;
  private readonly beepEngine: BeepEngine;
  private readonly sensor: OpticalSensor;
  private readonly roiOverlay: RoiOverlay;
  private readonly webrtcClient: WebRtcSensorClient;

  // Referencias DOM
  private readonly backBtn: HTMLButtonElement;
  private readonly videoEl: HTMLVideoElement;
  private readonly overlayEl: HTMLDivElement;
  private readonly placeholderEl: HTMLDivElement;
  private readonly errorBannerEl: HTMLDivElement;
  private readonly metricsBadgeEl: HTMLSpanElement;
  private readonly connectionBadgeEl: HTMLSpanElement;
  private readonly calibrationPillEl: HTMLSpanElement;
  private readonly wakeLockPillEl: HTMLSpanElement;
  private readonly calibrationOverlayEl: HTMLDivElement;
  private readonly calibrationOverlayValueEl: HTMLSpanElement;
  private readonly calibrationOverlaySubEl: HTMLSpanElement;

  // Pairing DOM
  private readonly roomInput: HTMLInputElement;
  private readonly connectBtn: HTMLButtonElement;
  private readonly scanQrBtn: HTMLButtonElement;
  private readonly qrHintEl: HTMLParagraphElement;
  private readonly qrReticleEl: HTMLDivElement;

  // Action DOM
  private readonly toggleBtn: HTMLButtonElement;
  private readonly calibrateBtn: HTMLButtonElement;
  private readonly lowPowerBtn: HTMLButtonElement;
  private readonly resetBtn: HTMLButtonElement;
  private readonly testSoundBtn: HTMLButtonElement;

  // Low power curtain DOM
  private readonly lowPowerCurtainEl: HTMLDivElement;
  private readonly lowPowerStatusEl: HTMLParagraphElement;

  // Controls DOM
  private readonly autoAdaptToggle: HTMLInputElement;
  private readonly thresholdSlider: HTMLInputElement;
  private readonly thresholdOutput: HTMLOutputElement;
  private readonly hysteresisOutput: HTMLSpanElement;
  private readonly cooldownSlider: HTMLInputElement;
  private readonly cooldownOutput: HTMLOutputElement;
  private readonly pitHoldSlider: HTMLInputElement;
  private readonly pitHoldOutput: HTMLOutputElement;

  private readonly laneUi: Record<
    LaneId,
    {
      card: HTMLElement;
      pitPill: HTMLElement;
      meter: HTMLElement;
      bar: HTMLElement;
      thresholdMark: HTMLElement;
      signalText: HTMLElement;
      peakText: HTMLElement;
      lapsText: HTMLElement;
      lapTimeText: HTMLElement;
      flashTimer: number | null;
    }
  >;

  private lanePeaks: Record<LaneId, number> = { 1: 0, 2: 0 };
  private laneInPit: Record<LaneId, boolean> = { 1: false, 2: false };
  private isStarting = false;
  private isCalibrating = false;
  private isLowPower = false;
  private isScanningQr = false;
  private calibrationSequenceId = 0;
  private countdownTimerId: number | null = null;
  private autoRecalibrateTimerId: number | null = null;
  private calibrateFeedbackTimerId: number | null = null;
  private qrScanTimerId: number | null = null;
  private lowPowerStatusTimerId: number | null = null;
  private roiMovedDuringDrag = false;
  private wakeLockSentinel: WakeLockSentinel | null = null;
  private latestFps = 0;
  private latestMetricsWidth = 0;
  private latestMetricsHeight = 0;
  private latestCalibrated = false;
  private destroyed = false;

  private qrCanvas: HTMLCanvasElement | null = null;
  private qrCtx: CanvasRenderingContext2D | null = null;

  private readonly unsubscribes: Unsubscribe[] = [];

  private readonly handleVisibilityChange = (): void => {
    if (document.visibilityState === 'visible' && this.sensor.isRunning()) {
      void this.acquireWakeLock();
    }
  };

  constructor(options: SensorViewOptions) {
    this.container = options.container;
    this.onBack = options.onBack;
    this.config = loadSensorConfig();

    this.renderMarkup();

    this.backBtn = this.q<HTMLButtonElement>('#sensor-btn-back');
    this.videoEl = this.q<HTMLVideoElement>('#camera-video');
    this.overlayEl = this.q<HTMLDivElement>('#roi-overlay');
    this.placeholderEl = this.q<HTMLDivElement>('#camera-placeholder');
    this.errorBannerEl = this.q<HTMLDivElement>('#error-banner');
    this.metricsBadgeEl = this.q<HTMLSpanElement>('#metrics-badge');
    this.connectionBadgeEl = this.q<HTMLSpanElement>('#connection-badge');
    this.calibrationPillEl = this.q<HTMLSpanElement>('#calibration-pill');
    this.wakeLockPillEl = this.q<HTMLSpanElement>('#wakelock-pill');
    this.calibrationOverlayEl = this.q<HTMLDivElement>('#calibration-overlay');
    this.calibrationOverlayValueEl = this.q<HTMLSpanElement>('#calibration-overlay-value');
    this.calibrationOverlaySubEl = this.q<HTMLSpanElement>('#calibration-overlay-sub');

    this.roomInput = this.q<HTMLInputElement>('#sensor-room-input');
    this.connectBtn = this.q<HTMLButtonElement>('#sensor-btn-connect');
    this.scanQrBtn = this.q<HTMLButtonElement>('#sensor-btn-scan-qr');
    this.qrHintEl = this.q<HTMLParagraphElement>('#sensor-qr-hint');
    this.qrReticleEl = this.q<HTMLDivElement>('#qr-scan-reticle');

    this.toggleBtn = this.q<HTMLButtonElement>('#btn-toggle-sensor');
    this.calibrateBtn = this.q<HTMLButtonElement>('#btn-calibrate');
    this.lowPowerBtn = this.q<HTMLButtonElement>('#btn-low-power');
    this.resetBtn = this.q<HTMLButtonElement>('#btn-reset');
    this.testSoundBtn = this.q<HTMLButtonElement>('#btn-test-sound');

    this.lowPowerCurtainEl = this.q<HTMLDivElement>('#low-power-curtain');
    this.lowPowerStatusEl = this.q<HTMLParagraphElement>('#low-power-status');

    this.autoAdaptToggle = this.q<HTMLInputElement>('#toggle-auto-adapt');
    this.thresholdSlider = this.q<HTMLInputElement>('#slider-threshold');
    this.thresholdOutput = this.q<HTMLOutputElement>('#threshold-value');
    this.hysteresisOutput = this.q<HTMLSpanElement>('#hysteresis-value');
    this.cooldownSlider = this.q<HTMLInputElement>('#slider-cooldown');
    this.cooldownOutput = this.q<HTMLOutputElement>('#cooldown-value');
    this.pitHoldSlider = this.q<HTMLInputElement>('#slider-pit-hold');
    this.pitHoldOutput = this.q<HTMLOutputElement>('#pit-hold-value');

    this.laneUi = {
      1: this.bindLaneElements(1),
      2: this.bindLaneElements(2),
    };

    this.lapFilter = new LapFilter({
      threshold: this.config.threshold,
      cooldownMs: this.config.cooldownMs,
      pitHoldMs: this.config.pitHoldMs,
    });

    this.beepEngine = new BeepEngine();

    this.sensor = new OpticalSensor({
      videoElement: this.videoEl,
      lapFilter: this.lapFilter,
      rois: this.config.rois,
      autoAdapt: this.config.autoAdaptLight,
    });

    this.roiOverlay = new RoiOverlay({
      container: this.overlayEl,
      video: this.videoEl,
      initialRois: this.config.rois,
      onChange: (rois) => {
        this.config.rois = rois;
        const changed = this.sensor.setRois(rois);
        if (changed) {
          this.roiMovedDuringDrag = true;
          this.handleRoiInvalidated();
        }
      },
      onCommit: (rois) => {
        this.config.rois = rois;
        saveSensorConfig(this.config);
        if (this.roiMovedDuringDrag) {
          this.roiMovedDuringDrag = false;
          this.scheduleAutoRecalibration();
        }
      },
    });

    this.webrtcClient = new WebRtcSensorClient({
      sensor: this.sensor,
      onRemoteCalibrate: () => {
        void this.handleRemoteCalibrateRequest();
      },
      onRemoteConfig: (partial) => {
        this.applyRemoteConfig(partial);
      },
    });

    this.syncControlsFromConfig();
    this.bindSensorEvents();
    this.bindUiEvents();

    const prefilledRoom =
      (options.initialRoomCode ? normalizeRoomCode(options.initialRoomCode) : null) ??
      loadLastRoomCode();

    if (prefilledRoom) {
      this.roomInput.value = prefilledRoom;
    }

    // Si llegamos desde un QR con ?room=XXXX, conectamos de inmediato
    if (options.initialRoomCode && normalizeRoomCode(options.initialRoomCode)) {
      this.connectToRoom(normalizeRoomCode(options.initialRoomCode)!);
    }
  }

  private renderMarkup(): void {
    this.container.innerHTML = `
      <div class="sensor-page">
        <header class="top-bar">
          <div class="brand">
            <button id="sensor-btn-back" type="button" class="btn btn-icon-back" aria-label="Volver al selector de modo">
              ← Inicio
            </button>
            <div class="brand-text">
              <h1>Sensor Óptico</h1>
              <span class="brand-subtitle">iPhone · 2 Carriles · 60 FPS</span>
            </div>
          </div>

          <div class="status-badges">
            <span id="connection-badge" class="badge badge-conn conn-disconnected" aria-live="polite">
              <span class="status-dot" aria-hidden="true"></span>
              Sin emparejar
            </span>
            <span id="metrics-badge" class="badge badge-metrics" aria-live="polite">
              En espera · Sin cámara
            </span>
          </div>
        </header>

        <main class="app-shell">
          <div id="error-banner" class="error-banner" role="alert" hidden></div>

          <section class="pairing-strip" aria-label="Emparejamiento con Panel de Carrera">
            <div class="pairing-strip-row">
              <label class="pairing-input-group" for="sensor-room-input">
                <span class="pairing-label">Sala iPad</span>
                <input
                  id="sensor-room-input"
                  class="room-code-input"
                  type="text"
                  inputmode="text"
                  maxlength="4"
                  placeholder="A7K4"
                  autocomplete="off"
                  autocapitalize="characters"
                  spellcheck="false"
                />
              </label>
              <button id="sensor-btn-connect" type="button" class="btn btn-primary">
                Conectar
              </button>
              <button id="sensor-btn-scan-qr" type="button" class="btn btn-secondary">
                Escanear QR
              </button>
            </div>
            <p id="sensor-qr-hint" class="pairing-hint">
              Escanea el QR del iPad con la cámara de iOS o introduce el código de 4 caracteres.
            </p>
          </section>

          <section class="camera-section" aria-label="Vista de cámara y zonas de detección">
            <div class="camera-stage" id="camera-stage">
              <video id="camera-video" playsinline muted autoplay></video>
              <div id="roi-overlay" class="roi-overlay"></div>

              <div id="qr-scan-reticle" class="qr-scan-reticle" hidden>
                <div class="qr-scan-frame" aria-hidden="true"></div>
                <span class="qr-scan-label">Apunta al código QR del iPad…</span>
              </div>

              <div id="calibration-overlay" class="calibration-overlay" aria-live="assertive" hidden>
                <span id="calibration-overlay-value" class="calibration-overlay-value">3</span>
                <span id="calibration-overlay-sub" class="calibration-overlay-sub">
                  Retira la mano de la pista
                </span>
              </div>

              <div id="camera-placeholder" class="camera-placeholder">
                <p class="placeholder-title">Cámara detenida</p>
                <p class="placeholder-hint">
                  Pulsa <strong>Iniciar Sensor</strong> y arrastra las cajas <strong>C1</strong> y
                  <strong>C2</strong> sobre los dos carriles.
                </p>
              </div>

              <div class="stage-hud">
                <span id="calibration-pill" class="pill pill-idle" aria-live="polite">
                  Sensor detenido
                </span>
                <span id="wakelock-pill" class="pill pill-wakelock" hidden>
                  Pantalla activa
                </span>
              </div>
            </div>

            <div class="primary-actions primary-actions-3">
              <button id="btn-toggle-sensor" type="button" class="btn btn-primary">
                Iniciar Sensor
              </button>
              <button id="btn-calibrate" type="button" class="btn btn-secondary" disabled>
                Calibrar Pista
              </button>
              <button id="btn-low-power" type="button" class="btn btn-low-power" disabled>
                Modo Baja Energía
              </button>
            </div>
          </section>

          <section class="telemetry-section" aria-label="Telemetría en tiempo real">
            <div class="lanes-grid">
              ${this.renderLaneCardMarkup(1)}
              ${this.renderLaneCardMarkup(2)}
            </div>

            <div class="controls-panel">
              <label class="toggle-row" for="toggle-auto-adapt">
                <span class="toggle-copy">
                  <span class="toggle-title">Adaptación automática de luz</span>
                  <span class="toggle-hint">Absorbe autoexposición y sombras lentas</span>
                </span>
                <input
                  id="toggle-auto-adapt"
                  class="toggle-switch"
                  type="checkbox"
                  role="switch"
                  checked
                />
              </label>

              <div class="slider-group">
                <div class="slider-header">
                  <label for="slider-threshold">Umbral (Threshold)</label>
                  <output id="threshold-value" for="slider-threshold">45</output>
                </div>
                <input
                  id="slider-threshold"
                  type="range"
                  min="5"
                  max="150"
                  step="1"
                  value="45"
                />
                <div class="slider-scale" aria-hidden="true">
                  <span>5</span>
                  <span>Histéresis: <span id="hysteresis-value">32</span></span>
                  <span>150</span>
                </div>
              </div>

              <div class="slider-group">
                <div class="slider-header">
                  <label for="slider-cooldown">Tiempo mínimo de vuelta (Cooldown)</label>
                  <output id="cooldown-value" for="slider-cooldown">2500 ms (2.5 s)</output>
                </div>
                <input
                  id="slider-cooldown"
                  type="range"
                  min="500"
                  max="10000"
                  step="100"
                  value="2500"
                />
                <div class="slider-scale" aria-hidden="true">
                  <span>0.5 s</span>
                  <span>10.0 s</span>
                </div>
              </div>

              <div class="slider-group">
                <div class="slider-header">
                  <label for="slider-pit-hold">Detección parada en boxes (pitHoldMs)</label>
                  <output id="pit-hold-value" for="slider-pit-hold">600 ms (0.6 s)</output>
                </div>
                <input
                  id="slider-pit-hold"
                  type="range"
                  min="300"
                  max="1500"
                  step="50"
                  value="600"
                />
                <div class="slider-scale" aria-hidden="true">
                  <span>0.3 s</span>
                  <span>1.5 s</span>
                </div>
              </div>

              <div class="utility-actions">
                <button id="btn-reset" type="button" class="btn btn-ghost">
                  Reiniciar contadores
                </button>
                <button id="btn-test-sound" type="button" class="btn btn-ghost">
                  Probar sonido
                </button>
              </div>
            </div>
          </section>
        </main>

        <div id="low-power-curtain" class="low-power-curtain" role="button" tabindex="0" aria-label="Salir de Modo Baja Energía" hidden>
          <div class="low-power-content">
            <span class="low-power-badge">MODO BAJA ENERGÍA</span>
            <p id="low-power-status" class="low-power-status">Sensor activo a 60 FPS</p>
            <p class="low-power-hint">
              Detector óptico y WebRTC activos a máxima velocidad.<br />
              Toca la pantalla para restaurar la vista.
            </p>
          </div>
        </div>
      </div>
    `;
  }

  private renderLaneCardMarkup(lane: LaneId): string {
    return `
      <article id="lane-card-${lane}" class="lane-card lane-${lane}" data-lane="${lane}">
        <div class="lane-header">
          <div class="lane-title">
            <span class="lane-dot" aria-hidden="true"></span>
            <h2>Carril ${lane}</h2>
            <span id="lane-${lane}-pit-pill" class="sensor-pit-pill" hidden>PIT</span>
          </div>
          <div class="lane-metrics">
            <span class="signal-readout">
              Señal: <strong id="lane-${lane}-signal">0</strong><span class="signal-max">/255</span>
            </span>
            <span class="peak-badge">
              Pico: <strong id="lane-${lane}-peak">0</strong>
            </span>
          </div>
        </div>

        <div class="meter-track" role="meter" aria-label="Señal óptica Carril ${lane}" aria-valuemin="0" aria-valuemax="255" aria-valuenow="0" id="lane-${lane}-meter">
          <div id="lane-${lane}-bar" class="meter-fill"></div>
          <div id="lane-${lane}-threshold" class="meter-threshold" aria-hidden="true"></div>
        </div>

        <div class="lane-stats">
          <div class="stat">
            <span class="stat-label">Pasos</span>
            <span id="lane-${lane}-laps" class="stat-value">0</span>
          </div>
          <div class="stat stat-align-end">
            <span class="stat-label">Último paso</span>
            <span id="lane-${lane}-lap-time" class="stat-value stat-time">--.-- s</span>
          </div>
        </div>
      </article>
    `;
  }

  private q<T extends HTMLElement>(selector: string): T {
    const el = this.container.querySelector<T>(selector);
    if (!el) {
      throw new Error(`Elemento DOM requerido no encontrado en SensorView: ${selector}`);
    }
    return el;
  }

  private bindLaneElements(lane: LaneId) {
    return {
      card: this.q<HTMLElement>(`#lane-card-${lane}`),
      pitPill: this.q<HTMLElement>(`#lane-${lane}-pit-pill`),
      meter: this.q<HTMLElement>(`#lane-${lane}-meter`),
      bar: this.q<HTMLElement>(`#lane-${lane}-bar`),
      thresholdMark: this.q<HTMLElement>(`#lane-${lane}-threshold`),
      signalText: this.q<HTMLElement>(`#lane-${lane}-signal`),
      peakText: this.q<HTMLElement>(`#lane-${lane}-peak`),
      lapsText: this.q<HTMLElement>(`#lane-${lane}-laps`),
      lapTimeText: this.q<HTMLElement>(`#lane-${lane}-lap-time`),
      flashTimer: null as number | null,
    };
  }

  private syncControlsFromConfig(): void {
    this.autoAdaptToggle.checked = this.config.autoAdaptLight;
    this.thresholdSlider.value = String(this.config.threshold);
    this.cooldownSlider.value = String(this.config.cooldownMs);
    this.pitHoldSlider.value = String(this.config.pitHoldMs);

    updateRangeProgressVar(this.thresholdSlider);
    updateRangeProgressVar(this.cooldownSlider);
    updateRangeProgressVar(this.pitHoldSlider);

    this.renderThresholdIndicators();
    this.renderCooldownReadout();
    this.renderPitHoldReadout();
  }

  private bindSensorEvents(): void {
    this.unsubscribes.push(
      this.sensor.onSignal((reading) => {
        this.handleSignalReading(reading);
      }),
      this.sensor.onPass((event) => {
        this.handleLanePass(event);
      }),
      this.sensor.onPitEnter((event) => {
        this.laneInPit[event.lane] = true;
        if (!this.isLowPower) {
          this.renderLanePitIndicator(event.lane, true);
        }
      }),
      this.sensor.onPitExit((event) => {
        this.laneInPit[event.lane] = false;
        if (!this.isLowPower) {
          this.renderLanePitIndicator(event.lane, false);
        }
      }),
      this.sensor.onMetrics((metrics) => {
        this.handleMetrics(metrics);
      }),
      this.webrtcClient.onConnectionState((state, roomCode) => {
        this.renderConnectionState(state, roomCode);
      })
    );
  }

  private bindUiEvents(): void {
    this.backBtn.addEventListener('click', () => {
      this.onBack();
    });

    this.roomInput.addEventListener('input', () => {
      this.roomInput.value = this.roomInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    });

    this.roomInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        this.handleConnectClick();
      }
    });

    this.connectBtn.addEventListener('click', () => {
      this.beepEngine.unlock();
      this.handleConnectClick();
    });

    this.scanQrBtn.addEventListener('click', () => {
      this.beepEngine.unlock();
      if (this.isScanningQr) {
        this.stopQrScanner();
      } else {
        void this.startQrScanner();
      }
    });

    this.toggleBtn.addEventListener('click', () => {
      this.beepEngine.unlock();
      if (this.sensor.isRunning()) {
        this.stopSensor();
      } else {
        void this.startSensor();
      }
    });

    this.calibrateBtn.addEventListener('click', () => {
      this.beepEngine.unlock();
      void this.runCalibrationWithCountdown();
    });

    this.lowPowerBtn.addEventListener('click', () => {
      this.setLowPowerMode(!this.isLowPower);
    });

    this.lowPowerCurtainEl.addEventListener('click', () => {
      this.setLowPowerMode(false);
    });

    this.lowPowerCurtainEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'Escape') {
        event.preventDefault();
        this.setLowPowerMode(false);
      }
    });

    this.resetBtn.addEventListener('click', () => {
      this.resetCounters();
    });

    this.testSoundBtn.addEventListener('click', () => {
      this.beepEngine.playTestSequence();
    });

    this.autoAdaptToggle.addEventListener('change', () => {
      const enabled = this.autoAdaptToggle.checked;
      this.config.autoAdaptLight = enabled;
      this.sensor.setAutoAdapt(enabled);
      saveSensorConfig(this.config);
      this.webrtcClient.flushTelemetryNow();
    });

    this.thresholdSlider.addEventListener('input', () => {
      const threshold = Math.round(
        clampNumber(
          Number(this.thresholdSlider.value),
          THRESHOLD_MIN,
          THRESHOLD_MAX,
          DEFAULT_SENSOR_THRESHOLD
        )
      );
      this.config.threshold = threshold;
      this.lapFilter.updateConfig({ threshold });
      updateRangeProgressVar(this.thresholdSlider);
      this.renderThresholdIndicators();
      saveSensorConfig(this.config);
      this.webrtcClient.flushTelemetryNow();
    });

    this.cooldownSlider.addEventListener('input', () => {
      const cooldownMs = Math.round(
        clampNumber(
          Number(this.cooldownSlider.value),
          COOLDOWN_MIN_MS,
          COOLDOWN_MAX_MS,
          DEFAULT_SENSOR_COOLDOWN_MS
        )
      );
      this.config.cooldownMs = cooldownMs;
      this.lapFilter.updateConfig({ cooldownMs });
      updateRangeProgressVar(this.cooldownSlider);
      this.renderCooldownReadout();
      saveSensorConfig(this.config);
      this.webrtcClient.flushTelemetryNow();
    });

    this.pitHoldSlider.addEventListener('input', () => {
      const pitHoldMs = Math.round(
        clampNumber(
          Number(this.pitHoldSlider.value),
          PIT_HOLD_MIN_MS,
          PIT_HOLD_MAX_MS,
          DEFAULT_SENSOR_PIT_HOLD_MS
        )
      );
      this.config.pitHoldMs = pitHoldMs;
      this.lapFilter.updateConfig({ pitHoldMs });
      updateRangeProgressVar(this.pitHoldSlider);
      this.renderPitHoldReadout();
      saveSensorConfig(this.config);
      this.webrtcClient.flushTelemetryNow();
    });

    document.addEventListener('visibilitychange', this.handleVisibilityChange);
  }

  private handleConnectClick(): void {
    const activeTarget = this.webrtcClient.getTargetRoomCode();
    if (activeTarget) {
      this.webrtcClient.disconnect();
      return;
    }

    const code = normalizeRoomCode(this.roomInput.value);
    if (!code) {
      this.showError(
        'Introduce un código de sala válido de 4 caracteres (sin 0, O, 1 ni I), por ejemplo A7K4.'
      );
      this.roomInput.focus();
      return;
    }

    this.clearError();
    this.connectToRoom(code);
  }

  private connectToRoom(roomCode: string): void {
    this.roomInput.value = roomCode;
    saveLastRoomCode(roomCode);
    this.webrtcClient.connect(roomCode);
  }

  private renderConnectionState(state: SensorConnectionState, roomCode: string | null): void {
    const badge = this.connectionBadgeEl;
    badge.className = `badge badge-conn conn-${state}`;

    switch (state) {
      case 'connected':
        badge.innerHTML = `<span class="status-dot" aria-hidden="true"></span>Panel ${roomCode ?? ''}`;
        this.connectBtn.textContent = 'Desconectar';
        this.connectBtn.classList.add('is-running');
        this.roomInput.disabled = true;
        this.qrHintEl.textContent = `Conectado al Panel (${roomCode}). Puedes controlar calibración y ajustes desde el iPad.`;
        break;
      case 'connecting':
        badge.innerHTML = `<span class="status-dot" aria-hidden="true"></span>Conectando ${roomCode ?? ''}…`;
        this.connectBtn.textContent = 'Cancelar';
        this.connectBtn.classList.add('is-running');
        this.roomInput.disabled = true;
        this.qrHintEl.textContent = `Buscando Panel de Carrera en sala ${roomCode}…`;
        break;
      case 'reconnecting':
        badge.innerHTML = `<span class="status-dot" aria-hidden="true"></span>Reconectando ${roomCode ?? ''}…`;
        this.connectBtn.textContent = 'Desconectar';
        this.connectBtn.classList.add('is-running');
        this.roomInput.disabled = true;
        this.qrHintEl.textContent = `Conexión interrumpida. Reintentando automáticamente con sala ${roomCode}…`;
        break;
      case 'disconnected':
        badge.innerHTML = `<span class="status-dot" aria-hidden="true"></span>Sin emparejar`;
        this.connectBtn.textContent = 'Conectar';
        this.connectBtn.classList.remove('is-running');
        this.roomInput.disabled = false;
        this.qrHintEl.textContent =
          'Escanea el QR del iPad con la cámara de iOS o introduce el código de 4 caracteres.';
        break;
    }

    this.updateLowPowerButtonHighlight();
    this.updateLowPowerStatusText();
  }

  private async startQrScanner(): Promise<void> {
    this.clearError();
    if (!this.sensor.isRunning()) {
      await this.startSensor();
      if (!this.sensor.isRunning()) {
        return;
      }
    }

    if (!this.qrCanvas) {
      this.qrCanvas = document.createElement('canvas');
      this.qrCtx = this.qrCanvas.getContext('2d', { willReadFrequently: true });
    }

    this.isScanningQr = true;
    this.qrReticleEl.hidden = false;
    this.scanQrBtn.textContent = 'Cancelar QR';
    this.qrHintEl.textContent = 'Apunta la cámara trasera al código QR mostrado en el iPad.';

    this.qrScanTimerId = window.setInterval(() => {
      this.scanCurrentVideoFrameForQr();
    }, QR_SCAN_INTERVAL_MS);
  }

  private stopQrScanner(): void {
    this.isScanningQr = false;
    this.qrReticleEl.hidden = true;
    this.scanQrBtn.textContent = 'Escanear QR';
    if (this.qrScanTimerId !== null) {
      window.clearInterval(this.qrScanTimerId);
      this.qrScanTimerId = null;
    }
  }

  private scanCurrentVideoFrameForQr(): void {
    if (!this.isScanningQr || !this.qrCanvas || !this.qrCtx) {
      return;
    }
    const vw = this.videoEl.videoWidth;
    const vh = this.videoEl.videoHeight;
    if (vw === 0 || vh === 0) {
      return;
    }

    const scale = Math.min(1, 360 / Math.max(vw, vh));
    const sw = Math.max(1, Math.round(vw * scale));
    const sh = Math.max(1, Math.round(vh * scale));
    if (this.qrCanvas.width !== sw || this.qrCanvas.height !== sh) {
      this.qrCanvas.width = sw;
      this.qrCanvas.height = sh;
    }

    this.qrCtx.drawImage(this.videoEl, 0, 0, sw, sh);
    const imageData = this.qrCtx.getImageData(0, 0, sw, sh);
    const decoded = jsQR(imageData.data, sw, sh, { inversionAttempts: 'dontInvert' });
    if (!decoded?.data) {
      return;
    }

    const roomCode = extractRoomCodeFromPayload(decoded.data);
    if (roomCode) {
      this.stopQrScanner();
      this.beepEngine.playCalibrationDone();
      this.connectToRoom(roomCode);
    }
  }

  private async startSensor(): Promise<void> {
    if (this.isStarting || this.sensor.isRunning()) {
      return;
    }

    this.isStarting = true;
    this.clearError();
    this.toggleBtn.disabled = true;
    this.toggleBtn.textContent = 'Iniciando cámara…';

    void this.acquireWakeLock();

    try {
      await this.sensor.start();
      this.placeholderEl.hidden = true;
      this.roiOverlay.updateLayout();

      this.toggleBtn.textContent = 'Detener';
      this.toggleBtn.classList.add('is-running');
      this.calibrateBtn.disabled = false;
      this.lowPowerBtn.disabled = false;
      this.calibrateBtn.classList.add('needs-recalibration');
      this.setCalibrationPill('warning', 'Falta calibrar (baseline temporal)');
      this.webrtcClient.flushTelemetryNow();
    } catch (error) {
      this.showError(formatCameraError(error));
      this.toggleBtn.textContent = 'Iniciar Sensor';
      this.toggleBtn.classList.remove('is-running');
      this.calibrateBtn.disabled = true;
      this.lowPowerBtn.disabled = true;
      this.calibrateBtn.classList.remove('needs-recalibration');
      this.setCalibrationPill('idle', 'Sensor detenido');
      await this.releaseWakeLock();
    } finally {
      this.toggleBtn.disabled = false;
      this.isStarting = false;
    }
  }

  private stopSensor(): void {
    this.stopQrScanner();
    this.setLowPowerMode(false);
    this.cancelPendingCalibrationWork();
    this.sensor.stop();

    this.placeholderEl.hidden = false;
    this.toggleBtn.textContent = 'Iniciar Sensor';
    this.toggleBtn.classList.remove('is-running');
    this.calibrateBtn.disabled = true;
    this.lowPowerBtn.disabled = true;
    this.calibrateBtn.textContent = 'Calibrar Pista';
    this.calibrateBtn.classList.remove('is-success', 'needs-recalibration');

    this.setCalibrationPill('idle', 'Sensor detenido');
    this.resetSignalMeters();
    this.webrtcClient.sendCalibrationState('idle');
    this.webrtcClient.flushTelemetryNow();
    void this.releaseWakeLock();
  }

  private async handleRemoteCalibrateRequest(): Promise<void> {
    if (!this.sensor.isRunning()) {
      await this.startSensor();
      if (!this.sensor.isRunning()) {
        this.webrtcClient.sendCalibrationState('idle');
        return;
      }
    }
    await this.runCalibrationWithCountdown();
  }

  private applyRemoteConfig(partial: Partial<SensorRuntimeConfig>): void {
    if (partial.threshold !== undefined) {
      const threshold = Math.round(
        clampNumber(partial.threshold, THRESHOLD_MIN, THRESHOLD_MAX, this.config.threshold)
      );
      this.config.threshold = threshold;
      this.lapFilter.updateConfig({ threshold });
    }
    if (partial.cooldownMs !== undefined) {
      const cooldownMs = Math.round(
        clampNumber(partial.cooldownMs, COOLDOWN_MIN_MS, COOLDOWN_MAX_MS, this.config.cooldownMs)
      );
      this.config.cooldownMs = cooldownMs;
      this.lapFilter.updateConfig({ cooldownMs });
    }
    if (partial.pitHoldMs !== undefined) {
      const pitHoldMs = Math.round(
        clampNumber(partial.pitHoldMs, PIT_HOLD_MIN_MS, PIT_HOLD_MAX_MS, this.config.pitHoldMs)
      );
      this.config.pitHoldMs = pitHoldMs;
      this.lapFilter.updateConfig({ pitHoldMs });
    }
    if (partial.autoAdapt !== undefined) {
      this.config.autoAdaptLight = partial.autoAdapt;
      this.sensor.setAutoAdapt(partial.autoAdapt);
    }

    this.syncControlsFromConfig();
    saveSensorConfig(this.config);
    this.updateLowPowerStatusText();
    if (!this.isLowPower && this.sensor.isRunning() && this.latestMetricsWidth > 0) {
      this.metricsBadgeEl.textContent = `${this.latestFps} FPS · ${this.latestMetricsWidth}×${this.latestMetricsHeight} · CD ${this.config.cooldownMs} ms`;
    }
  }

  /**
   * Cuenta atrás de 3 segundos con overlay grande centrado sobre el vídeo
   * ("3... 2... 1...") y notificación en vivo al Panel por WebRTC.
   */
  private async runCalibrationWithCountdown(): Promise<void> {
    if (!this.sensor.isRunning() || this.isCalibrating) {
      return;
    }

    this.cancelPendingCalibrationWork();
    const sequenceId = ++this.calibrationSequenceId;
    this.isCalibrating = true;
    this.calibrateBtn.disabled = true;
    this.calibrateBtn.classList.remove('is-success', 'needs-recalibration');

    for (let secondsLeft = CALIBRATION_COUNTDOWN_SECONDS; secondsLeft >= 1; secondsLeft -= 1) {
      if (sequenceId !== this.calibrationSequenceId || !this.sensor.isRunning()) {
        return;
      }
      const message = `Calibrando en ${secondsLeft}…`;
      this.calibrateBtn.textContent = message;
      this.setCalibrationPill('calibrating', message);
      this.showCalibrationOverlay(String(secondsLeft), 'Retira la mano de la pista');
      this.webrtcClient.sendCalibrationState('countdown', secondsLeft);

      const completedWait = await this.waitForCountdownStep(1000, sequenceId);
      if (!completedWait || !this.sensor.isRunning()) {
        return;
      }
    }

    await this.captureBaselineFrames(sequenceId);
  }

  private waitForCountdownStep(durationMs: number, sequenceId: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      this.countdownTimerId = window.setTimeout(() => {
        this.countdownTimerId = null;
        resolve(sequenceId === this.calibrationSequenceId && !this.destroyed);
      }, durationMs);
    });
  }

  private handleRoiInvalidated(): void {
    this.cancelPendingCalibrationWork();
    if (!this.sensor.isRunning()) {
      return;
    }
    this.calibrateBtn.disabled = false;
    this.calibrateBtn.textContent = 'Calibrar Pista';
    this.calibrateBtn.classList.remove('is-success');
    this.calibrateBtn.classList.add('needs-recalibration');
    this.setCalibrationPill('warning', 'ROI movida · Requiere calibración');
    this.webrtcClient.sendCalibrationState('idle');
  }

  private scheduleAutoRecalibration(): void {
    if (!this.sensor.isRunning()) {
      return;
    }

    this.clearAutoRecalibrateTimer();
    this.setCalibrationPill('warning', 'ROI ajustada · Recalibrando en 1,5 s…');
    this.calibrateBtn.classList.add('needs-recalibration');

    const sequenceId = ++this.calibrationSequenceId;
    this.autoRecalibrateTimerId = window.setTimeout(() => {
      this.autoRecalibrateTimerId = null;
      if (sequenceId !== this.calibrationSequenceId || !this.sensor.isRunning()) {
        return;
      }
      void this.captureBaselineFrames(sequenceId);
    }, AUTO_RECALIBRATE_DELAY_MS);
  }

  private async captureBaselineFrames(sequenceId: number): Promise<void> {
    if (!this.sensor.isRunning() || sequenceId !== this.calibrationSequenceId) {
      return;
    }

    this.isCalibrating = true;
    this.calibrateBtn.disabled = true;
    this.calibrateBtn.classList.remove('is-success', 'needs-recalibration');
    this.calibrateBtn.textContent = 'Capturando…';
    this.setCalibrationPill('calibrating', 'Capturando pista vacía…');
    this.showCalibrationOverlay('●', 'Capturando pista vacía…');
    this.webrtcClient.sendCalibrationState('capturing');

    try {
      await this.sensor.calibrate();
      if (sequenceId !== this.calibrationSequenceId || !this.sensor.isRunning()) {
        return;
      }

      this.hideCalibrationOverlay();
      this.beepEngine.playCalibrationDone();
      this.setCalibrationPill('calibrated', 'Pista calibrada');
      this.calibrateBtn.textContent = 'Calibrado ✓';
      this.calibrateBtn.classList.add('is-success');
      this.webrtcClient.sendCalibrationState('done');
      this.webrtcClient.flushTelemetryNow();
      this.updateLowPowerButtonHighlight();

      this.calibrateFeedbackTimerId = window.setTimeout(() => {
        this.calibrateBtn.textContent = 'Calibrar Pista';
        this.calibrateBtn.classList.remove('is-success');
        this.calibrateFeedbackTimerId = null;
      }, 1800);
    } catch {
      this.hideCalibrationOverlay();
      if (sequenceId === this.calibrationSequenceId && this.sensor.isRunning()) {
        this.setCalibrationPill('warning', 'Falta calibrar (baseline temporal)');
        this.calibrateBtn.textContent = 'Calibrar Pista';
        this.calibrateBtn.classList.add('needs-recalibration');
        this.webrtcClient.sendCalibrationState('idle');
      }
    } finally {
      if (sequenceId === this.calibrationSequenceId) {
        this.isCalibrating = false;
        this.calibrateBtn.disabled = !this.sensor.isRunning();
      }
    }
  }

  private showCalibrationOverlay(valueText: string, subtitleText: string): void {
    this.calibrationOverlayValueEl.textContent = valueText;
    this.calibrationOverlaySubEl.textContent = subtitleText;
    this.calibrationOverlayEl.hidden = false;
  }

  private hideCalibrationOverlay(): void {
    this.calibrationOverlayEl.hidden = true;
  }

  private setLowPowerMode(enabled: boolean): void {
    if (enabled && !this.sensor.isRunning()) {
      return;
    }
    this.isLowPower = enabled;
    this.lowPowerCurtainEl.hidden = !enabled;
    this.lowPowerBtn.classList.toggle('is-active', enabled);
    this.lowPowerBtn.textContent = enabled ? 'Salir Baja Energía' : 'Modo Baja Energía';

    if (this.lowPowerStatusTimerId !== null) {
      window.clearInterval(this.lowPowerStatusTimerId);
      this.lowPowerStatusTimerId = null;
    }

    if (enabled) {
      this.updateLowPowerStatusText();
      this.lowPowerStatusTimerId = window.setInterval(() => {
        this.updateLowPowerStatusText();
      }, 1500);
    } else {
      // Al salir de Baja Energía sincronizamos visualmente el estado PIT de ambos carriles
      for (const lane of LANE_IDS) {
        this.renderLanePitIndicator(lane, this.laneInPit[lane]);
      }
    }
  }

  private updateLowPowerStatusText(): void {
    if (!this.isLowPower) {
      return;
    }
    const connState = this.webrtcClient.getConnectionState();
    const room = this.webrtcClient.getTargetRoomCode();
    const connText =
      connState === 'connected'
        ? `Conectado a sala ${room ?? ''}`
        : connState === 'reconnecting'
          ? 'Reconectando…'
          : 'Sin panel';
    const calText = this.latestCalibrated ? 'Pista calibrada' : 'Sin calibrar';
    this.lowPowerStatusEl.textContent = `${this.latestFps} FPS · CD ${this.config.cooldownMs} ms · ${connText} · ${calText}`;
  }

  private updateLowPowerButtonHighlight(): void {
    const readyForLowPower =
      this.sensor.isRunning() &&
      this.latestCalibrated &&
      this.webrtcClient.getConnectionState() === 'connected';
    this.lowPowerBtn.classList.toggle('is-recommended', readyForLowPower && !this.isLowPower);
  }

  private cancelPendingCalibrationWork(): void {
    this.calibrationSequenceId += 1;
    this.isCalibrating = false;
    this.hideCalibrationOverlay();

    if (this.countdownTimerId !== null) {
      window.clearTimeout(this.countdownTimerId);
      this.countdownTimerId = null;
    }
    this.clearAutoRecalibrateTimer();
    this.clearCalibrateFeedbackTimer();
  }

  private clearAutoRecalibrateTimer(): void {
    if (this.autoRecalibrateTimerId !== null) {
      window.clearTimeout(this.autoRecalibrateTimerId);
      this.autoRecalibrateTimerId = null;
    }
  }

  private handleSignalReading(reading: LaneSignalReading): void {
    // En Modo Baja Energía omitimos las actualizaciones DOM a 60 Hz para reducir calentamiento
    if (this.isLowPower) {
      return;
    }

    const ui = this.laneUi[reading.lane];
    const clamped = Math.min(255, Math.max(0, reading.value));
    const ratio = clamped / 255;
    const rounded = Math.round(clamped);

    ui.bar.style.transform = `scaleX(${ratio.toFixed(4)})`;
    ui.signalText.textContent = String(rounded);
    ui.meter.setAttribute('aria-valuenow', String(rounded));

    if (!this.isCalibrating && clamped > this.lanePeaks[reading.lane]) {
      this.lanePeaks[reading.lane] = clamped;
      ui.peakText.textContent = String(Math.round(clamped));
    }
  }

  private handleLanePass(event: LanePassEvent): void {
    // Si no está emparejado al iPad, emite sonido local; si está emparejado, el iPad gestiona el audio
    if (this.webrtcClient.getConnectionState() !== 'connected') {
      this.beepEngine.playLanePass(event.lane);
    }

    if (this.isLowPower) {
      return;
    }

    this.roiOverlay.flashLane(event.lane);

    const ui = this.laneUi[event.lane];
    ui.lapsText.textContent = String(event.passCount);
    ui.lapTimeText.textContent =
      event.lapTimeMs === null ? '--.-- s' : `${(event.lapTimeMs / 1000).toFixed(2)} s`;

    if (ui.flashTimer !== null) {
      window.clearTimeout(ui.flashTimer);
    }
    ui.card.classList.remove('is-flashing');
    void ui.card.offsetWidth;
    ui.card.classList.add('is-flashing');

    ui.flashTimer = window.setTimeout(() => {
      ui.card.classList.remove('is-flashing');
      ui.flashTimer = null;
    }, 380);
  }

  private handleMetrics(metrics: SensorMetrics): void {
    this.latestFps = metrics.fps;
    this.latestMetricsWidth = metrics.width;
    this.latestMetricsHeight = metrics.height;
    this.latestCalibrated = metrics.isCalibrated;
    this.updateLowPowerButtonHighlight();

    if (this.isLowPower) {
      return;
    }

    if (!this.sensor.isRunning() || metrics.width === 0 || metrics.height === 0) {
      this.metricsBadgeEl.textContent = `En espera · CD ${this.config.cooldownMs} ms`;
      this.metricsBadgeEl.classList.remove('is-live');
      return;
    }

    this.metricsBadgeEl.textContent = `${metrics.fps} FPS · ${metrics.width}×${metrics.height} · CD ${this.config.cooldownMs} ms`;
    this.metricsBadgeEl.classList.add('is-live');

    if (!this.isCalibrating && this.autoRecalibrateTimerId === null) {
      if (metrics.isCalibrated) {
        this.setCalibrationPill('calibrated', 'Pista calibrada');
        this.calibrateBtn.classList.remove('needs-recalibration');
      } else {
        this.setCalibrationPill('warning', 'Falta calibrar (baseline temporal)');
        this.calibrateBtn.classList.add('needs-recalibration');
      }
    }
  }

  private resetCounters(): void {
    this.sensor.resetLapFilter();
    this.lanePeaks = { 1: 0, 2: 0 };
    this.laneInPit = { 1: false, 2: false };
    for (const lane of LANE_IDS) {
      const ui = this.laneUi[lane];
      ui.lapsText.textContent = '0';
      ui.lapTimeText.textContent = '--.-- s';
      ui.peakText.textContent = '0';
      this.renderLanePitIndicator(lane, false);
    }
  }

  private renderLanePitIndicator(lane: LaneId, inPit: boolean): void {
    this.roiOverlay.setLaneInPit(lane, inPit);
    const ui = this.laneUi[lane];
    ui.pitPill.hidden = !inPit;
    ui.card.classList.toggle('is-in-pit', inPit);
  }

  private resetSignalMeters(): void {
    for (const lane of LANE_IDS) {
      const ui = this.laneUi[lane];
      ui.bar.style.transform = 'scaleX(0)';
      ui.signalText.textContent = '0';
      ui.meter.setAttribute('aria-valuenow', '0');
    }
  }

  private renderThresholdIndicators(): void {
    const threshold = this.config.threshold;
    const pct = (threshold / 255) * 100;
    this.thresholdOutput.textContent = String(threshold);
    this.hysteresisOutput.textContent = String(Math.round(this.lapFilter.getReleaseThreshold()));

    for (const lane of LANE_IDS) {
      this.laneUi[lane].thresholdMark.style.left = `${pct.toFixed(2)}%`;
    }
  }

  private renderCooldownReadout(): void {
    const ms = this.config.cooldownMs;
    this.cooldownOutput.textContent = `${ms} ms (${(ms / 1000).toFixed(1)} s)`;
    if (!this.isLowPower && !this.sensor.isRunning()) {
      this.metricsBadgeEl.textContent = `En espera · CD ${ms} ms`;
    } else if (!this.isLowPower && this.latestMetricsWidth > 0) {
      this.metricsBadgeEl.textContent = `${this.latestFps} FPS · ${this.latestMetricsWidth}×${this.latestMetricsHeight} · CD ${ms} ms`;
    }
  }

  private renderPitHoldReadout(): void {
    const ms = this.config.pitHoldMs;
    this.pitHoldOutput.textContent = `${ms} ms (${(ms / 1000).toFixed(2)} s)`;
  }

  private setCalibrationPill(variant: CalibrationPillVariant, text: string): void {
    this.calibrationPillEl.className = `pill pill-${variant}`;
    this.calibrationPillEl.textContent = text;
  }

  private async acquireWakeLock(): Promise<void> {
    if (!('wakeLock' in navigator) || typeof navigator.wakeLock?.request !== 'function') {
      return;
    }
    if (this.wakeLockSentinel && !this.wakeLockSentinel.released) {
      return;
    }

    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (this.destroyed) {
        await sentinel.release();
        return;
      }
      this.wakeLockSentinel = sentinel;
      this.wakeLockPillEl.hidden = false;
      sentinel.addEventListener('release', () => {
        if (this.wakeLockSentinel === sentinel) {
          this.wakeLockSentinel = null;
          this.wakeLockPillEl.hidden = true;
        }
      });
    } catch {
      this.wakeLockPillEl.hidden = true;
    }
  }

  private async releaseWakeLock(): Promise<void> {
    const sentinel = this.wakeLockSentinel;
    this.wakeLockSentinel = null;
    this.wakeLockPillEl.hidden = true;
    if (sentinel && !sentinel.released) {
      try {
        await sentinel.release();
      } catch {
        // Ignorar
      }
    }
  }

  private clearCalibrateFeedbackTimer(): void {
    if (this.calibrateFeedbackTimerId !== null) {
      window.clearTimeout(this.calibrateFeedbackTimerId);
      this.calibrateFeedbackTimerId = null;
    }
  }

  private showError(message: string): void {
    this.errorBannerEl.textContent = message;
    this.errorBannerEl.hidden = false;
  }

  private clearError(): void {
    this.errorBannerEl.textContent = '';
    this.errorBannerEl.hidden = true;
  }

  public destroy(): void {
    this.destroyed = true;
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    this.stopQrScanner();
    this.setLowPowerMode(false);
    this.cancelPendingCalibrationWork();

    for (const lane of LANE_IDS) {
      const timer = this.laneUi[lane].flashTimer;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    }

    for (const unsub of this.unsubscribes) {
      unsub();
    }
    this.unsubscribes.length = 0;

    this.webrtcClient.destroy();
    this.roiOverlay.destroy();
    this.sensor.stop();
    void this.releaseWakeLock();
    this.container.innerHTML = '';
  }
}
