import './styles.css';
import {
  OpticalSensor,
  type LaneRois,
  type NormalizedRoi,
} from './adapters/optical-sensor';
import { BeepEngine } from './audio/beep-engine';
import { LapFilter } from './core/lap-filter';
import {
  LANE_IDS,
  type LaneId,
  type LanePassEvent,
  type LaneSignalReading,
  type SensorMetrics,
} from './core/sensor-port';
import { RoiOverlay } from './ui/roi-overlay';

interface PersistedConfig {
  threshold: number;
  cooldownMs: number;
  rois: LaneRois;
}

const STORAGE_KEY = 'slot-race-pwa:config:v1';
const THRESHOLD_MIN = 5;
const THRESHOLD_MAX = 150;
const COOLDOWN_MIN_MS = 500;
const COOLDOWN_MAX_MS = 10000;

const DEFAULT_CONFIG: PersistedConfig = {
  threshold: 30,
  cooldownMs: 2500,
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

function loadConfig(): PersistedConfig {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return structuredClone(DEFAULT_CONFIG);
    }
    const parsed = JSON.parse(raw) as Partial<PersistedConfig>;
    const rawRois = parsed.rois as Partial<LaneRois> | undefined;
    return {
      threshold: Math.round(
        clampNumber(Number(parsed.threshold), THRESHOLD_MIN, THRESHOLD_MAX, DEFAULT_CONFIG.threshold)
      ),
      cooldownMs: Math.round(
        clampNumber(
          Number(parsed.cooldownMs),
          COOLDOWN_MIN_MS,
          COOLDOWN_MAX_MS,
          DEFAULT_CONFIG.cooldownMs
        )
      ),
      rois: {
        1: sanitizeRoi(rawRois?.[1], DEFAULT_CONFIG.rois[1]),
        2: sanitizeRoi(rawRois?.[2], DEFAULT_CONFIG.rois[2]),
      },
    };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

function saveConfig(config: PersistedConfig): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Modo privado o cuota llena: la app sigue funcionando sin persistencia
  }
}

function getRequiredElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Elemento DOM requerido no encontrado: #${id}`);
  }
  return el as T;
}

function updateRangeProgressVar(input: HTMLInputElement): void {
  const min = Number(input.min);
  const max = Number(input.max);
  const value = Number(input.value);
  const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--progress', `${pct.toFixed(1)}%`);
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
      return 'Permiso de cámara denegado. Autoriza el acceso a la cámara en el navegador y vuelve a intentarlo.';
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

class SlotTimerApp {
  private config: PersistedConfig;
  private readonly lapFilter: LapFilter;
  private readonly beepEngine: BeepEngine;
  private readonly sensor: OpticalSensor;
  private readonly roiOverlay: RoiOverlay;

  // Referencias DOM
  private readonly videoEl = getRequiredElement<HTMLVideoElement>('camera-video');
  private readonly overlayEl = getRequiredElement<HTMLDivElement>('roi-overlay');
  private readonly placeholderEl = getRequiredElement<HTMLDivElement>('camera-placeholder');
  private readonly errorBannerEl = getRequiredElement<HTMLDivElement>('error-banner');
  private readonly metricsBadgeEl = getRequiredElement<HTMLSpanElement>('metrics-badge');
  private readonly calibrationPillEl = getRequiredElement<HTMLSpanElement>('calibration-pill');
  private readonly wakeLockPillEl = getRequiredElement<HTMLSpanElement>('wakelock-pill');

  private readonly toggleBtn = getRequiredElement<HTMLButtonElement>('btn-toggle-sensor');
  private readonly calibrateBtn = getRequiredElement<HTMLButtonElement>('btn-calibrate');
  private readonly resetBtn = getRequiredElement<HTMLButtonElement>('btn-reset');
  private readonly testSoundBtn = getRequiredElement<HTMLButtonElement>('btn-test-sound');

  private readonly thresholdSlider = getRequiredElement<HTMLInputElement>('slider-threshold');
  private readonly thresholdOutput = getRequiredElement<HTMLOutputElement>('threshold-value');
  private readonly hysteresisOutput = getRequiredElement<HTMLSpanElement>('hysteresis-value');
  private readonly cooldownSlider = getRequiredElement<HTMLInputElement>('slider-cooldown');
  private readonly cooldownOutput = getRequiredElement<HTMLOutputElement>('cooldown-value');

  private readonly laneUi: Record<
    LaneId,
    {
      card: HTMLElement;
      meter: HTMLElement;
      bar: HTMLElement;
      thresholdMark: HTMLElement;
      signalText: HTMLElement;
      lapsText: HTMLElement;
      lapTimeText: HTMLElement;
      flashTimer: number | null;
    }
  >;

  private isStarting = false;
  private isCalibrating = false;
  private calibrateFeedbackTimer: number | null = null;
  private wakeLockSentinel: WakeLockSentinel | null = null;

  constructor() {
    this.config = loadConfig();

    this.laneUi = {
      1: this.bindLaneElements(1),
      2: this.bindLaneElements(2),
    };

    this.lapFilter = new LapFilter({
      threshold: this.config.threshold,
      cooldownMs: this.config.cooldownMs,
    });

    this.beepEngine = new BeepEngine();

    this.sensor = new OpticalSensor({
      videoElement: this.videoEl,
      lapFilter: this.lapFilter,
      rois: this.config.rois,
    });

    this.roiOverlay = new RoiOverlay({
      container: this.overlayEl,
      video: this.videoEl,
      initialRois: this.config.rois,
      onChange: (rois) => {
        this.config.rois = rois;
        this.sensor.setRois(rois);
      },
      onCommit: (rois) => {
        this.config.rois = rois;
        saveConfig(this.config);
      },
    });

    this.syncControlsFromConfig();
    this.bindSensorEvents();
    this.bindUiEvents();
  }

  private bindLaneElements(lane: LaneId) {
    return {
      card: getRequiredElement<HTMLElement>(`lane-card-${lane}`),
      meter: getRequiredElement<HTMLElement>(`lane-${lane}-meter`),
      bar: getRequiredElement<HTMLElement>(`lane-${lane}-bar`),
      thresholdMark: getRequiredElement<HTMLElement>(`lane-${lane}-threshold`),
      signalText: getRequiredElement<HTMLElement>(`lane-${lane}-signal`),
      lapsText: getRequiredElement<HTMLElement>(`lane-${lane}-laps`),
      lapTimeText: getRequiredElement<HTMLElement>(`lane-${lane}-lap-time`),
      flashTimer: null as number | null,
    };
  }

  private syncControlsFromConfig(): void {
    this.thresholdSlider.value = String(this.config.threshold);
    this.cooldownSlider.value = String(this.config.cooldownMs);

    updateRangeProgressVar(this.thresholdSlider);
    updateRangeProgressVar(this.cooldownSlider);

    this.renderThresholdIndicators();
    this.renderCooldownReadout();
  }

  private bindSensorEvents(): void {
    this.sensor.onSignal((reading) => {
      this.handleSignalReading(reading);
    });

    this.sensor.onPass((event) => {
      this.handleLanePass(event);
    });

    this.sensor.onMetrics((metrics) => {
      this.handleMetrics(metrics);
    });
  }

  private bindUiEvents(): void {
    this.toggleBtn.addEventListener('click', () => {
      // Desbloqueo síncrono del AudioContext dentro del gesto de usuario (iOS/iPadOS Safari)
      this.beepEngine.unlock();
      if (this.sensor.isRunning()) {
        this.stopSensor();
      } else {
        void this.startSensor();
      }
    });

    this.calibrateBtn.addEventListener('click', () => {
      this.beepEngine.unlock();
      void this.runCalibration();
    });

    this.resetBtn.addEventListener('click', () => {
      this.resetCounters();
    });

    this.testSoundBtn.addEventListener('click', () => {
      this.beepEngine.playTestSequence();
    });

    this.thresholdSlider.addEventListener('input', () => {
      const threshold = Math.round(
        clampNumber(
          Number(this.thresholdSlider.value),
          THRESHOLD_MIN,
          THRESHOLD_MAX,
          DEFAULT_CONFIG.threshold
        )
      );
      this.config.threshold = threshold;
      this.lapFilter.updateConfig({ threshold });
      updateRangeProgressVar(this.thresholdSlider);
      this.renderThresholdIndicators();
      saveConfig(this.config);
    });

    this.cooldownSlider.addEventListener('input', () => {
      const cooldownMs = Math.round(
        clampNumber(
          Number(this.cooldownSlider.value),
          COOLDOWN_MIN_MS,
          COOLDOWN_MAX_MS,
          DEFAULT_CONFIG.cooldownMs
        )
      );
      this.config.cooldownMs = cooldownMs;
      this.lapFilter.updateConfig({ cooldownMs });
      updateRangeProgressVar(this.cooldownSlider);
      this.renderCooldownReadout();
      saveConfig(this.config);
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.sensor.isRunning()) {
        void this.acquireWakeLock();
      }
    });
  }

  private async startSensor(): Promise<void> {
    if (this.isStarting || this.sensor.isRunning()) {
      return;
    }

    this.isStarting = true;
    this.clearError();
    this.toggleBtn.disabled = true;
    this.toggleBtn.textContent = 'Iniciando cámara...';

    // Solicita Wake Lock dentro del flujo de click sin bloquear si no es soportado
    void this.acquireWakeLock();

    try {
      await this.sensor.start();
      this.placeholderEl.hidden = true;
      this.roiOverlay.updateLayout();

      this.toggleBtn.textContent = 'Detener';
      this.toggleBtn.classList.add('is-running');
      this.calibrateBtn.disabled = false;
      this.updateCalibrationPill('uncalibrated');
    } catch (error) {
      this.showError(formatErrorMessage(error));
      this.toggleBtn.textContent = 'Iniciar Sensor';
      this.toggleBtn.classList.remove('is-running');
      this.calibrateBtn.disabled = true;
      this.updateCalibrationPill('idle');
      await this.releaseWakeLock();
    } finally {
      this.toggleBtn.disabled = false;
      this.isStarting = false;
    }
  }

  private stopSensor(): void {
    this.sensor.stop();
    this.isCalibrating = false;
    this.clearCalibrateFeedbackTimer();

    this.placeholderEl.hidden = false;
    this.toggleBtn.textContent = 'Iniciar Sensor';
    this.toggleBtn.classList.remove('is-running');
    this.calibrateBtn.disabled = true;
    this.calibrateBtn.textContent = 'Calibrar Pista Vacía';
    this.calibrateBtn.classList.remove('is-success');

    this.updateCalibrationPill('idle');
    this.resetSignalMeters();
    void this.releaseWakeLock();
  }

  private async runCalibration(): Promise<void> {
    if (!this.sensor.isRunning() || this.isCalibrating) {
      return;
    }

    this.isCalibrating = true;
    this.clearCalibrateFeedbackTimer();
    this.calibrateBtn.disabled = true;
    this.calibrateBtn.classList.remove('is-success');
    this.calibrateBtn.textContent = 'Calibrando...';
    this.updateCalibrationPill('calibrating');

    try {
      await this.sensor.calibrate();
      this.beepEngine.playCalibrationDone();
      this.updateCalibrationPill('calibrated');
      this.calibrateBtn.textContent = 'Calibrado ✓';
      this.calibrateBtn.classList.add('is-success');

      this.calibrateFeedbackTimer = window.setTimeout(() => {
        this.calibrateBtn.textContent = 'Calibrar Pista Vacía';
        this.calibrateBtn.classList.remove('is-success');
        this.calibrateFeedbackTimer = null;
      }, 1800);
    } catch {
      if (this.sensor.isRunning()) {
        this.updateCalibrationPill('uncalibrated');
        this.calibrateBtn.textContent = 'Calibrar Pista Vacía';
      }
    } finally {
      this.isCalibrating = false;
      this.calibrateBtn.disabled = !this.sensor.isRunning();
    }
  }

  private handleSignalReading(reading: LaneSignalReading): void {
    const ui = this.laneUi[reading.lane];
    const clamped = Math.min(255, Math.max(0, reading.value));
    const ratio = clamped / 255;
    const rounded = Math.round(clamped);

    ui.bar.style.transform = `scaleX(${ratio.toFixed(4)})`;
    ui.signalText.textContent = String(rounded);
    ui.meter.setAttribute('aria-valuenow', String(rounded));
  }

  private handleLanePass(event: LanePassEvent): void {
    this.beepEngine.playLanePass(event.lane);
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
    if (!this.sensor.isRunning() || metrics.width === 0 || metrics.height === 0) {
      this.metricsBadgeEl.textContent = 'En espera · Sin cámara';
      this.metricsBadgeEl.classList.remove('is-live');
      return;
    }

    this.metricsBadgeEl.textContent = `${metrics.fps} FPS · ${metrics.width}×${metrics.height}`;
    this.metricsBadgeEl.classList.add('is-live');

    if (!this.isCalibrating) {
      this.updateCalibrationPill(metrics.isCalibrated ? 'calibrated' : 'uncalibrated');
    }
  }

  private resetCounters(): void {
    this.lapFilter.reset();
    for (const lane of LANE_IDS) {
      const ui = this.laneUi[lane];
      ui.lapsText.textContent = '0';
      ui.lapTimeText.textContent = '--.-- s';
    }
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
  }

  private updateCalibrationPill(
    state: 'idle' | 'uncalibrated' | 'calibrating' | 'calibrated'
  ): void {
    this.calibrationPillEl.className = 'pill';
    switch (state) {
      case 'idle':
        this.calibrationPillEl.classList.add('pill-idle');
        this.calibrationPillEl.textContent = 'Sensor detenido';
        break;
      case 'uncalibrated':
        this.calibrationPillEl.classList.add('pill-warning');
        this.calibrationPillEl.textContent = 'Falta calibrar (baseline temporal)';
        break;
      case 'calibrating':
        this.calibrationPillEl.classList.add('pill-calibrating');
        this.calibrationPillEl.textContent = 'Calibrando pista vacía...';
        break;
      case 'calibrated':
        this.calibrationPillEl.classList.add('pill-calibrated');
        this.calibrationPillEl.textContent = 'Pista calibrada';
        break;
    }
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
      this.wakeLockSentinel = sentinel;
      this.wakeLockPillEl.hidden = false;
      sentinel.addEventListener('release', () => {
        if (this.wakeLockSentinel === sentinel) {
          this.wakeLockSentinel = null;
          this.wakeLockPillEl.hidden = true;
        }
      });
    } catch {
      // No soportado o rechazado por ahorro de batería: degradación elegante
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
        // Ignorar errores al liberar Wake Lock
      }
    }
  }

  private clearCalibrateFeedbackTimer(): void {
    if (this.calibrateFeedbackTimer !== null) {
      window.clearTimeout(this.calibrateFeedbackTimer);
      this.calibrateFeedbackTimer = null;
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
}

new SlotTimerApp();
