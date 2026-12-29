import { LapFilter } from '../core/lap-filter';
import {
  LANE_IDS,
  type LaneId,
  type LanePassEvent,
  type LaneSignalReading,
  type SensorMetrics,
  type SensorPort,
  type Unsubscribe,
} from '../core/sensor-port';

/**
 * Caja ROI en coordenadas normalizadas (0..1) respecto al frame nativo del vídeo.
 */
export interface NormalizedRoi {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type LaneRois = Record<LaneId, NormalizedRoi>;

interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface LaneBaseline {
  pixelCount: number;
  rgb: Float32Array;
}

interface CalibrationSession {
  framesTarget: number;
  framesCollected: number;
  accumulators: Record<LaneId, Float32Array | null>;
  pixelCounts: Record<LaneId, number>;
  resolve: () => void;
  reject: (reason?: unknown) => void;
}

type VideoFrameCallback = (now: DOMHighResTimeStamp, metadata: unknown) => void;

type VideoWithFrameCallback = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: VideoFrameCallback) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

export interface OpticalSensorOptions {
  videoElement: HTMLVideoElement;
  lapFilter: LapFilter;
  rois: LaneRois;
  calibrationFrames?: number;
}

const DEFAULT_CALIBRATION_FRAMES = 10;
const FPS_REPORT_INTERVAL_MS = 500;

/**
 * Adaptador óptico que implementa SensorPort usando getUserMedia + Canvas oculto
 * y lectura exclusiva de píxeles dentro de las 2 ROIs configuradas.
 */
export class OpticalSensor implements SensorPort {
  private readonly video: VideoWithFrameCallback;
  private readonly lapFilter: LapFilter;
  private readonly calibrationFrames: number;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;

  private rois: LaneRois;
  private baselines: Record<LaneId, LaneBaseline | null> = { 1: null, 2: null };
  private calibrated = false;
  private calibrationSession: CalibrationSession | null = null;

  private stream: MediaStream | null = null;
  private running = false;
  private frameHandle: number | null = null;
  private usingVideoFrameCallback = false;

  private fpsWindowStartMs = 0;
  private framesInWindow = 0;
  private lastReportedFps = 0;

  private readonly passListeners = new Set<(event: LanePassEvent) => void>();
  private readonly signalListeners = new Set<(reading: LaneSignalReading) => void>();
  private readonly metricsListeners = new Set<(metrics: SensorMetrics) => void>();

  constructor(options: OpticalSensorOptions) {
    this.video = options.videoElement as VideoWithFrameCallback;
    this.lapFilter = options.lapFilter;
    this.calibrationFrames = options.calibrationFrames ?? DEFAULT_CALIBRATION_FRAMES;
    this.rois = this.cloneRois(options.rois);

    this.canvas = document.createElement('canvas');
    const context = this.canvas.getContext('2d', { willReadFrequently: true });
    if (!context) {
      throw new Error('No se pudo inicializar el contexto 2D del canvas oculto.');
    }
    this.ctx = context;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public isCalibrated(): boolean {
    return this.calibrated;
  }

  public onPass(listener: (event: LanePassEvent) => void): Unsubscribe {
    this.passListeners.add(listener);
    return () => {
      this.passListeners.delete(listener);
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

  public setRois(rois: LaneRois): void {
    const prev = this.rois;
    const next = this.cloneRois(rois);
    this.rois = next;

    let anyChanged = false;
    for (const lane of LANE_IDS) {
      if (!this.areRoisEqual(prev[lane], next[lane])) {
        this.baselines[lane] = null;
        anyChanged = true;
      }
    }

    if (anyChanged) {
      this.calibrated = false;
      if (this.calibrationSession) {
        this.resetCalibrationBuffers(this.calibrationSession);
      }
      if (this.running) {
        this.emitMetrics(this.lastReportedFps);
      }
    }
  }

  public async start(): Promise<void> {
    if (this.running) {
      return;
    }

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw new Error(
        'La cámara no está disponible en este contexto. Asegúrate de abrir la app por HTTPS.'
      );
    }

    const stream = await this.acquireCameraStream();
    this.stream = stream;

    this.video.playsInline = true;
    this.video.muted = true;
    this.video.autoplay = true;
    this.video.setAttribute('playsinline', '');
    this.video.setAttribute('muted', '');
    this.video.srcObject = stream;

    try {
      await this.waitForVideoReady();
    } catch (error) {
      this.cleanupStream();
      throw error;
    }

    this.syncCanvasSize();
    this.baselines = { 1: null, 2: null };
    this.calibrated = false;
    this.running = true;
    this.fpsWindowStartMs = performance.now();
    this.framesInWindow = 0;
    this.lastReportedFps = 0;

    this.emitMetrics(0);
    this.scheduleNextFrame();
  }

  public stop(): void {
    if (!this.running && !this.stream) {
      return;
    }

    this.running = false;
    this.cancelScheduledFrame();

    if (this.calibrationSession) {
      const pending = this.calibrationSession;
      this.calibrationSession = null;
      pending.reject(new Error('Calibración cancelada al detener el sensor.'));
    }

    this.cleanupStream();
    this.baselines = { 1: null, 2: null };
    this.calibrated = false;
    this.lastReportedFps = 0;
    this.framesInWindow = 0;

    this.emitMetrics(0, 0, 0);
  }

  /**
   * Promedia los siguientes N (por defecto 10) fotogramas de cada ROI
   * para construir el baseline RGB de pista vacía.
   */
  public calibrate(): Promise<void> {
    if (!this.running) {
      return Promise.reject(new Error('Inicia el sensor antes de calibrar la pista.'));
    }

    if (this.calibrationSession) {
      const previous = this.calibrationSession;
      this.calibrationSession = null;
      previous.reject(new Error('Calibración reiniciada.'));
    }

    this.calibrated = false;
    this.emitMetrics(this.lastReportedFps);

    return new Promise<void>((resolve, reject) => {
      this.calibrationSession = {
        framesTarget: this.calibrationFrames,
        framesCollected: 0,
        accumulators: { 1: null, 2: null },
        pixelCounts: { 1: 0, 2: 0 },
        resolve,
        reject,
      };
    });
  }

  private async acquireCameraStream(): Promise<MediaStream> {
    const preferredConstraints: MediaStreamConstraints = {
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 640 },
        height: { ideal: 480 },
        frameRate: { ideal: 60 },
      },
    };

    try {
      return await navigator.mediaDevices.getUserMedia(preferredConstraints);
    } catch (error) {
      // Si el usuario denegó el permiso explícitamente, no reintentar
      if (error instanceof DOMException && error.name === 'NotAllowedError') {
        throw error;
      }
      // Fallback amplio para móviles antiguos que rechacen constraints específicas
      return await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
    }
  }

  private async waitForVideoReady(): Promise<void> {
    await this.video.play();

    if (this.video.videoWidth > 0 && this.video.videoHeight > 0) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const timeoutId = window.setTimeout(() => {
        cleanup();
        reject(new Error('Tiempo de espera agotado al recibir fotogramas de la cámara.'));
      }, 6000);

      const onLoaded = (): void => {
        if (this.video.videoWidth > 0 && this.video.videoHeight > 0) {
          cleanup();
          resolve();
        }
      };

      const onError = (): void => {
        cleanup();
        reject(new Error('Error al reproducir el flujo de vídeo de la cámara.'));
      };

      const cleanup = (): void => {
        window.clearTimeout(timeoutId);
        this.video.removeEventListener('loadedmetadata', onLoaded);
        this.video.removeEventListener('loadeddata', onLoaded);
        this.video.removeEventListener('error', onError);
      };

      this.video.addEventListener('loadedmetadata', onLoaded);
      this.video.addEventListener('loadeddata', onLoaded);
      this.video.addEventListener('error', onError);
    });
  }

  private cleanupStream(): void {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    this.video.pause();
    this.video.srcObject = null;
  }

  private scheduleNextFrame(): void {
    if (!this.running) {
      return;
    }

    if (typeof this.video.requestVideoFrameCallback === 'function') {
      this.usingVideoFrameCallback = true;
      this.frameHandle = this.video.requestVideoFrameCallback(() => {
        this.handleFrameTick();
      });
    } else {
      this.usingVideoFrameCallback = false;
      this.frameHandle = window.requestAnimationFrame(() => {
        this.handleFrameTick();
      });
    }
  }

  private cancelScheduledFrame(): void {
    if (this.frameHandle === null) {
      return;
    }
    if (this.usingVideoFrameCallback && typeof this.video.cancelVideoFrameCallback === 'function') {
      this.video.cancelVideoFrameCallback(this.frameHandle);
    } else {
      window.cancelAnimationFrame(this.frameHandle);
    }
    this.frameHandle = null;
  }

  private handleFrameTick(): void {
    if (!this.running) {
      return;
    }

    const nowMs = performance.now();
    this.processCurrentFrame(nowMs);
    this.scheduleNextFrame();
  }

  private processCurrentFrame(timestampMs: number): void {
    const videoWidth = this.video.videoWidth;
    const videoHeight = this.video.videoHeight;

    if (
      this.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
      videoWidth === 0 ||
      videoHeight === 0
    ) {
      return;
    }

    if (this.canvas.width !== videoWidth || this.canvas.height !== videoHeight) {
      this.syncCanvasSize();
      this.baselines = { 1: null, 2: null };
      this.calibrated = false;
      if (this.calibrationSession) {
        this.resetCalibrationBuffers(this.calibrationSession);
      }
    }

    // Dibujamos el frame en el canvas oculto y leemos ÚNICAMENTE las 2 ROIs
    this.ctx.drawImage(this.video, 0, 0, videoWidth, videoHeight);

    const activeCalibration = this.calibrationSession;

    for (const lane of LANE_IDS) {
      const rect = this.toPixelRect(this.rois[lane], videoWidth, videoHeight);
      const imageData = this.ctx.getImageData(rect.x, rect.y, rect.width, rect.height);
      const pixels = imageData.data;
      const pixelCount = rect.width * rect.height;

      if (activeCalibration) {
        this.accumulateCalibrationFrame(activeCalibration, lane, pixels, pixelCount);
        this.emitSignal({
          lane,
          value: 0,
          timestampMs,
          isCalibrated: false,
        });
        continue;
      }

      const baseline = this.baselines[lane];
      if (!baseline || baseline.pixelCount !== pixelCount) {
        // Sin calibrar todavía: usamos el primer fotograma como baseline temporal
        this.baselines[lane] = this.createBaselineFromRgba(pixels, pixelCount);
        this.calibrated = false;
        this.emitSignal({
          lane,
          value: 0,
          timestampMs,
          isCalibrated: false,
        });
        continue;
      }

      const delta = this.computeMeanAbsRgbDelta(pixels, baseline.rgb, pixelCount);
      this.emitSignal({
        lane,
        value: delta,
        timestampMs,
        isCalibrated: this.calibrated,
      });

      const passEvent = this.lapFilter.processSample(lane, delta, timestampMs);
      if (passEvent) {
        for (const listener of this.passListeners) {
          listener(passEvent);
        }
      }
    }

    if (activeCalibration) {
      activeCalibration.framesCollected += 1;
      if (activeCalibration.framesCollected >= activeCalibration.framesTarget) {
        this.finalizeCalibration(activeCalibration);
      }
    }

    this.updateFpsCounter(timestampMs);
  }

  private accumulateCalibrationFrame(
    session: CalibrationSession,
    lane: LaneId,
    rgba: Uint8ClampedArray,
    pixelCount: number
  ): void {
    const rgbLength = pixelCount * 3;
    let acc = session.accumulators[lane];

    if (!acc || acc.length !== rgbLength) {
      // Si cambió la resolución o ROI a mitad de calibración, reiniciamos la serie
      if (session.framesCollected > 0) {
        this.resetCalibrationBuffers(session);
      }
      acc = new Float32Array(rgbLength);
      session.accumulators[lane] = acc;
      session.pixelCounts[lane] = pixelCount;
    }

    for (let i = 0, b = 0; i < rgba.length; i += 4, b += 3) {
      acc[b] += rgba[i];
      acc[b + 1] += rgba[i + 1];
      acc[b + 2] += rgba[i + 2];
    }
  }

  private finalizeCalibration(session: CalibrationSession): void {
    const count = session.framesCollected;
    for (const lane of LANE_IDS) {
      const acc = session.accumulators[lane];
      const pixelCount = session.pixelCounts[lane];
      if (!acc || pixelCount <= 0) {
        continue;
      }
      const averaged = new Float32Array(acc.length);
      for (let i = 0; i < acc.length; i += 1) {
        averaged[i] = acc[i] / count;
      }
      this.baselines[lane] = {
        pixelCount,
        rgb: averaged,
      };
    }

    this.calibrationSession = null;
    this.calibrated = true;
    this.emitMetrics(this.lastReportedFps);
    session.resolve();
  }

  private resetCalibrationBuffers(session: CalibrationSession): void {
    session.framesCollected = 0;
    session.accumulators = { 1: null, 2: null };
    session.pixelCounts = { 1: 0, 2: 0 };
  }

  private createBaselineFromRgba(rgba: Uint8ClampedArray, pixelCount: number): LaneBaseline {
    const rgb = new Float32Array(pixelCount * 3);
    for (let i = 0, b = 0; i < rgba.length; i += 4, b += 3) {
      rgb[b] = rgba[i];
      rgb[b + 1] = rgba[i + 1];
      rgb[b + 2] = rgba[i + 2];
    }
    return { pixelCount, rgb };
  }

  /**
   * delta = sum(|R-R0| + |G-G0| + |B-B0|) / (3 * numPixels)
   * Rango normalizado: 0..255.
   */
  private computeMeanAbsRgbDelta(
    rgba: Uint8ClampedArray,
    baselineRgb: Float32Array,
    pixelCount: number
  ): number {
    if (pixelCount <= 0) {
      return 0;
    }

    let diffSum = 0;
    for (let i = 0, b = 0; i < rgba.length; i += 4, b += 3) {
      diffSum +=
        Math.abs(rgba[i] - baselineRgb[b]) +
        Math.abs(rgba[i + 1] - baselineRgb[b + 1]) +
        Math.abs(rgba[i + 2] - baselineRgb[b + 2]);
    }

    return diffSum / (3 * pixelCount);
  }

  private syncCanvasSize(): void {
    if (this.video.videoWidth > 0 && this.video.videoHeight > 0) {
      this.canvas.width = this.video.videoWidth;
      this.canvas.height = this.video.videoHeight;
    }
  }

  private toPixelRect(roi: NormalizedRoi, videoWidth: number, videoHeight: number): PixelRect {
    const x = Math.max(0, Math.min(videoWidth - 1, Math.round(roi.x * videoWidth)));
    const y = Math.max(0, Math.min(videoHeight - 1, Math.round(roi.y * videoHeight)));
    const width = Math.max(1, Math.min(videoWidth - x, Math.round(roi.width * videoWidth)));
    const height = Math.max(1, Math.min(videoHeight - y, Math.round(roi.height * videoHeight)));
    return { x, y, width, height };
  }

  private updateFpsCounter(nowMs: number): void {
    this.framesInWindow += 1;
    const elapsedMs = nowMs - this.fpsWindowStartMs;
    if (elapsedMs >= FPS_REPORT_INTERVAL_MS) {
      const fps = Math.round((this.framesInWindow * 1000) / elapsedMs);
      this.lastReportedFps = fps;
      this.framesInWindow = 0;
      this.fpsWindowStartMs = nowMs;
      this.emitMetrics(fps);
    }
  }

  private emitSignal(reading: LaneSignalReading): void {
    for (const listener of this.signalListeners) {
      listener(reading);
    }
  }

  private emitMetrics(
    fps: number,
    width = this.video.videoWidth,
    height = this.video.videoHeight
  ): void {
    const metrics: SensorMetrics = {
      fps,
      width,
      height,
      isCalibrated: this.calibrated,
    };
    for (const listener of this.metricsListeners) {
      listener(metrics);
    }
  }

  private cloneRois(rois: LaneRois): LaneRois {
    return {
      1: { ...rois[1] },
      2: { ...rois[2] },
    };
  }

  private areRoisEqual(a: NormalizedRoi, b: NormalizedRoi): boolean {
    const eps = 1e-4;
    return (
      Math.abs(a.x - b.x) < eps &&
      Math.abs(a.y - b.y) < eps &&
      Math.abs(a.width - b.width) < eps &&
      Math.abs(a.height - b.height) < eps
    );
  }
}
