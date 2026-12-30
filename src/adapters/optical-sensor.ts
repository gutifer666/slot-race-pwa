import {
  DEFAULT_EMA_ALPHA,
  DEFAULT_MAX_FRAME_DELTA_FOR_ADAPT,
  LaneBackgroundModel,
} from '../core/background-model';
import { LapFilter, type LapFilterConfig } from '../core/lap-filter';
import {
  LANE_IDS,
  type LaneId,
  type LanePassEvent,
  type LaneSignalReading,
  type PitEvent,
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

interface CalibrationSession {
  framesTarget: number;
  framesCollected: number;
  accumulators: Record<LaneId, Float32Array | null>;
  lastFrames: Record<LaneId, Float32Array | null>;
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
  autoAdapt?: boolean;
}

const DEFAULT_CALIBRATION_FRAMES = 10;
const FPS_REPORT_INTERVAL_MS = 500;

/**
 * Adaptador óptico que implementa SensorPort usando getUserMedia + Canvas oculto,
 * lectura exclusiva de píxeles dentro de las 2 ROIs y modelo de fondo EMA por carril.
 */
export class OpticalSensor implements SensorPort {
  private readonly video: VideoWithFrameCallback;
  private readonly lapFilter: LapFilter;
  private readonly calibrationFrames: number;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;

  private rois: LaneRois;
  private readonly backgroundModels: Record<LaneId, LaneBackgroundModel>;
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
  private readonly pitEnterListeners = new Set<(event: PitEvent) => void>();
  private readonly pitExitListeners = new Set<(event: PitEvent) => void>();
  private readonly signalListeners = new Set<(reading: LaneSignalReading) => void>();
  private readonly metricsListeners = new Set<(metrics: SensorMetrics) => void>();

  constructor(options: OpticalSensorOptions) {
    this.video = options.videoElement as VideoWithFrameCallback;
    this.lapFilter = options.lapFilter;
    this.calibrationFrames = options.calibrationFrames ?? DEFAULT_CALIBRATION_FRAMES;
    this.rois = this.cloneRois(options.rois);

    const autoAdapt = options.autoAdapt ?? true;
    this.backgroundModels = {
      1: new LaneBackgroundModel({
        alpha: DEFAULT_EMA_ALPHA,
        maxFrameDeltaForAdapt: DEFAULT_MAX_FRAME_DELTA_FOR_ADAPT,
        autoAdapt,
      }),
      2: new LaneBackgroundModel({
        alpha: DEFAULT_EMA_ALPHA,
        maxFrameDeltaForAdapt: DEFAULT_MAX_FRAME_DELTA_FOR_ADAPT,
        autoAdapt,
      }),
    };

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

  public isAutoAdaptEnabled(): boolean {
    return this.backgroundModels[1].isAutoAdaptEnabled();
  }

  public setAutoAdapt(enabled: boolean): void {
    for (const lane of LANE_IDS) {
      this.backgroundModels[lane].setAutoAdapt(enabled);
    }
  }

  public getRois(): LaneRois {
    return this.cloneRois(this.rois);
  }

  public getFilterConfig(): Readonly<Required<LapFilterConfig>> {
    return this.lapFilter.getConfig();
  }

  public updateFilterConfig(partial: Partial<LapFilterConfig>): void {
    this.lapFilter.updateConfig(partial);
  }

  public isLaneInPit(lane: LaneId): boolean {
    return this.lapFilter.getLaneState(lane).isInPit;
  }

  public resetLapFilter(timestampMs = performance.now()): void {
    const exits = this.lapFilter.reset(undefined, timestampMs);
    this.emitPitExits(exits);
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

  /**
   * Actualiza las ROIs normalizadas. Devuelve true si al menos una caja cambió.
   */
  public setRois(rois: LaneRois): boolean {
    const prev = this.rois;
    const next = this.cloneRois(rois);
    this.rois = next;

    let anyChanged = false;
    for (const lane of LANE_IDS) {
      if (!this.areRoisEqual(prev[lane], next[lane])) {
        this.backgroundModels[lane].reset();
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

    return anyChanged;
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
    this.resetBackgroundModels();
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
    this.resetBackgroundModels();
    this.emitPitExits(this.lapFilter.forceClear(undefined, performance.now()));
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
        lastFrames: { 1: null, 2: null },
        pixelCounts: { 1: 0, 2: 0 },
        resolve,
        reject,
      };
    });
  }

  private resetBackgroundModels(): void {
    for (const lane of LANE_IDS) {
      this.backgroundModels[lane].reset();
    }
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
      this.resetBackgroundModels();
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

      const currentThreshold = this.lapFilter.getConfig().threshold;
      const evaluation = this.backgroundModels[lane].evaluate(
        pixels,
        pixelCount,
        currentThreshold
      );

      if (evaluation.initializedBaseline) {
        // Sin calibrar todavía (o tras mover ROI): usamos baseline temporal y devolvemos a CLEAR
        this.calibrated = false;
        this.emitPitExits(this.lapFilter.forceClear(lane, timestampMs));
        this.emitSignal({
          lane,
          value: 0,
          timestampMs,
          isCalibrated: false,
        });
        continue;
      }

      const delta = evaluation.baselineDelta;
      this.emitSignal({
        lane,
        value: delta,
        timestampMs,
        isCalibrated: this.calibrated,
      });

      const sampleResult = this.lapFilter.evaluateSample(lane, delta, timestampMs);
      if (sampleResult.passEvent) {
        for (const listener of this.passListeners) {
          listener(sampleResult.passEvent);
        }
      }
      if (sampleResult.pitTransition) {
        if (sampleResult.pitTransition.type === 'PIT_ENTER') {
          for (const listener of this.pitEnterListeners) {
            listener(sampleResult.pitTransition.event);
          }
        } else {
          for (const listener of this.pitExitListeners) {
            listener(sampleResult.pitTransition.event);
          }
        }
      }
    }

    if (activeCalibration) {
      activeCalibration.framesCollected += 1;
      if (activeCalibration.framesCollected >= activeCalibration.framesTarget) {
        this.finalizeCalibration(activeCalibration, timestampMs);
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
    let lastFrame = session.lastFrames[lane];

    if (!acc || !lastFrame || acc.length !== rgbLength) {
      // Si cambió la resolución o ROI a mitad de calibración, reiniciamos la serie
      if (session.framesCollected > 0) {
        this.resetCalibrationBuffers(session);
      }
      acc = new Float32Array(rgbLength);
      lastFrame = new Float32Array(rgbLength);
      session.accumulators[lane] = acc;
      session.lastFrames[lane] = lastFrame;
      session.pixelCounts[lane] = pixelCount;
    }

    for (let i = 0, b = 0; b < rgbLength; i += 4, b += 3) {
      const r = rgba[i];
      const g = rgba[i + 1];
      const bl = rgba[i + 2];

      acc[b] += r;
      acc[b + 1] += g;
      acc[b + 2] += bl;

      lastFrame[b] = r;
      lastFrame[b + 1] = g;
      lastFrame[b + 2] = bl;
    }
  }

  private finalizeCalibration(session: CalibrationSession, timestampMs: number): void {
    const count = session.framesCollected;
    for (const lane of LANE_IDS) {
      const acc = session.accumulators[lane];
      const lastFrame = session.lastFrames[lane];
      const pixelCount = session.pixelCounts[lane];
      if (!acc || pixelCount <= 0) {
        continue;
      }
      const averaged = new Float32Array(acc.length);
      for (let i = 0; i < acc.length; i += 1) {
        averaged[i] = acc[i] / count;
      }
      this.backgroundModels[lane].setBaseline(averaged, pixelCount, lastFrame ?? undefined);
      // Devuelve el carril limpiamente a CLEAR emitiendo PIT_EXIT si estaba en IN_PIT
      this.emitPitExits(this.lapFilter.forceClear(lane, timestampMs));
    }

    this.calibrationSession = null;
    this.calibrated = true;
    this.emitMetrics(this.lastReportedFps);
    session.resolve();
  }

  private resetCalibrationBuffers(session: CalibrationSession): void {
    session.framesCollected = 0;
    session.accumulators = { 1: null, 2: null };
    session.lastFrames = { 1: null, 2: null };
    session.pixelCounts = { 1: 0, 2: 0 };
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

  private emitPitExits(exits: readonly PitEvent[]): void {
    for (const event of exits) {
      for (const listener of this.pitExitListeners) {
        listener(event);
      }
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
