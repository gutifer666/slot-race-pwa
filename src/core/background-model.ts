export interface BackgroundModelConfig {
  /** Factor de suavizado EMA para el fondo (por defecto 0.04 => 0.96 * baseline + 0.04 * current) */
  alpha?: number;
  /** Umbral de frameDelta por debajo del cual se asume escena estable y se adapta el fondo (por defecto 8) */
  maxFrameDeltaForAdapt?: number;
  /** Factor sobre threshold para considerar el carril ocupado y congelar la EMA (por defecto 0.65) */
  occupancyThresholdRatio?: number;
  /** Activa o desactiva la adaptación automática de luz */
  autoAdapt?: boolean;
}

export interface FrameEvaluation {
  /** Diferencia media absoluta RGB frente al baseline (0..255) */
  readonly baselineDelta: number;
  /** Diferencia media absoluta RGB frente al fotograma anterior (0..255) */
  readonly frameDelta: number;
  /** Indica si se aplicó la media móvil exponencial al baseline en este fotograma */
  readonly adapted: boolean;
  /** Indica si este fotograma inicializó un baseline temporal */
  readonly initializedBaseline: boolean;
}

export const DEFAULT_EMA_ALPHA = 0.04;
export const DEFAULT_MAX_FRAME_DELTA_FOR_ADAPT = 8;
export const DEFAULT_OCCUPANCY_THRESHOLD_RATIO = 0.65;

/**
 * Modelo de fondo RGB puro por carril con media móvil exponencial (EMA)
 * condicionada por movimiento entre fotogramas consecutivos (frameDelta)
 * y congelada por ocupación (baselineDelta >= threshold * 0.65).
 *
 * Absorbe derivas de autoexposición y sombras lentas sin absorber coches
 * detenidos en boxes, preservando picos nítidos ante el paso rápido de coches 1:43.
 */
export class LaneBackgroundModel {
  private readonly alpha: number;
  private readonly maxFrameDeltaForAdapt: number;
  private readonly occupancyThresholdRatio: number;
  private autoAdapt: boolean;

  private pixelCount = 0;
  private baselineRgb: Float32Array | null = null;
  private prevFrameRgb: Float32Array | null = null;

  constructor(config: BackgroundModelConfig = {}) {
    this.alpha = this.clampUnitRatio(config.alpha, DEFAULT_EMA_ALPHA);
    this.maxFrameDeltaForAdapt = Math.max(
      0,
      config.maxFrameDeltaForAdapt ?? DEFAULT_MAX_FRAME_DELTA_FOR_ADAPT
    );
    this.occupancyThresholdRatio = this.clampUnitRatio(
      config.occupancyThresholdRatio,
      DEFAULT_OCCUPANCY_THRESHOLD_RATIO
    );
    this.autoAdapt = config.autoAdapt ?? true;
  }

  private clampUnitRatio(value: number | undefined, fallback: number): number {
    if (value === undefined || !Number.isFinite(value)) {
      return fallback;
    }
    return Math.min(1, Math.max(0, value));
  }

  public isAutoAdaptEnabled(): boolean {
    return this.autoAdapt;
  }

  public setAutoAdapt(enabled: boolean): void {
    this.autoAdapt = enabled;
  }

  public hasBaseline(): boolean {
    return this.baselineRgb !== null && this.pixelCount > 0;
  }

  public getBaseline(): Readonly<Float32Array> | null {
    return this.baselineRgb;
  }

  public reset(): void {
    this.pixelCount = 0;
    this.baselineRgb = null;
    this.prevFrameRgb = null;
  }

  /**
   * Establece explícitamente un baseline calibrado (por ejemplo, el promedio de 10 frames).
   */
  public setBaseline(
    baselineRgb: Float32Array,
    pixelCount: number,
    lastFrameRgb?: Float32Array
  ): void {
    const expectedLength = pixelCount * 3;
    if (pixelCount <= 0 || baselineRgb.length !== expectedLength) {
      this.reset();
      return;
    }

    this.pixelCount = pixelCount;
    this.baselineRgb = new Float32Array(baselineRgb);
    this.prevFrameRgb =
      lastFrameRgb && lastFrameRgb.length === expectedLength
        ? new Float32Array(lastFrameRgb)
        : new Float32Array(baselineRgb);
  }

  /**
   * Evalúa un nuevo fotograma RGBA de la ROI:
   * 1. Calcula baselineDelta (vs baseline) y frameDelta (vs frame anterior).
   * 2. Si autoAdapt está activo, aplica EMA ÚNICAMENTE cuando:
   *    - frameDelta < maxFrameDeltaForAdapt (imagen estable), Y
   *    - baselineDelta < threshold * occupancyThresholdRatio (carril libre, si se proporciona threshold).
   * 3. Guarda el fotograma actual como prevFrameRgb para el siguiente ciclo.
   */
  public evaluate(
    rgba: Uint8ClampedArray,
    pixelCount: number,
    threshold?: number
  ): FrameEvaluation {
    const rgbLength = pixelCount * 3;
    if (pixelCount <= 0 || rgba.length < pixelCount * 4) {
      return {
        baselineDelta: 0,
        frameDelta: 0,
        adapted: false,
        initializedBaseline: false,
      };
    }

    if (
      !this.baselineRgb ||
      !this.prevFrameRgb ||
      this.pixelCount !== pixelCount ||
      this.baselineRgb.length !== rgbLength
    ) {
      const initial = new Float32Array(rgbLength);
      for (let i = 0, b = 0; b < rgbLength; i += 4, b += 3) {
        initial[b] = rgba[i];
        initial[b + 1] = rgba[i + 1];
        initial[b + 2] = rgba[i + 2];
      }
      this.pixelCount = pixelCount;
      this.baselineRgb = initial;
      this.prevFrameRgb = new Float32Array(initial);

      return {
        baselineDelta: 0,
        frameDelta: 0,
        adapted: false,
        initializedBaseline: true,
      };
    }

    const baseline = this.baselineRgb;
    const prev = this.prevFrameRgb;

    let baselineDiffSum = 0;
    let frameDiffSum = 0;

    for (let i = 0, b = 0; b < rgbLength; i += 4, b += 3) {
      const r = rgba[i];
      const g = rgba[i + 1];
      const bl = rgba[i + 2];

      baselineDiffSum +=
        Math.abs(r - baseline[b]) +
        Math.abs(g - baseline[b + 1]) +
        Math.abs(bl - baseline[b + 2]);

      frameDiffSum +=
        Math.abs(r - prev[b]) +
        Math.abs(g - prev[b + 1]) +
        Math.abs(bl - prev[b + 2]);
    }

    const denom = 3 * pixelCount;
    const baselineDelta = baselineDiffSum / denom;
    const frameDelta = frameDiffSum / denom;
    const isLaneClear =
      threshold === undefined || !Number.isFinite(threshold)
        ? true
        : baselineDelta < Math.max(0, threshold) * this.occupancyThresholdRatio;
    const shouldAdapt =
      this.autoAdapt && frameDelta < this.maxFrameDeltaForAdapt && isLaneClear;

    if (shouldAdapt) {
      const retain = 1 - this.alpha;
      const weight = this.alpha;
      for (let i = 0, b = 0; b < rgbLength; i += 4, b += 3) {
        const r = rgba[i];
        const g = rgba[i + 1];
        const bl = rgba[i + 2];

        baseline[b] = baseline[b] * retain + r * weight;
        baseline[b + 1] = baseline[b + 1] * retain + g * weight;
        baseline[b + 2] = baseline[b + 2] * retain + bl * weight;

        prev[b] = r;
        prev[b + 1] = g;
        prev[b + 2] = bl;
      }
    } else {
      for (let i = 0, b = 0; b < rgbLength; i += 4, b += 3) {
        prev[b] = rgba[i];
        prev[b + 1] = rgba[i + 1];
        prev[b + 2] = rgba[i + 2];
      }
    }

    return {
      baselineDelta,
      frameDelta,
      adapted: shouldAdapt,
      initializedBaseline: false,
    };
  }
}
