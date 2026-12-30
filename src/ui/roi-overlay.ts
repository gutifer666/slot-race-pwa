import type { LaneRois, NormalizedRoi } from '../adapters/optical-sensor';
import { LANE_IDS, type LaneId } from '../core/sensor-port';

export interface VideoRenderRect {
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

export interface RoiOverlayOptions {
  container: HTMLElement;
  video: HTMLVideoElement;
  initialRois: LaneRois;
  onChange: (rois: LaneRois) => void;
  onCommit?: (rois: LaneRois) => void;
}

interface DragSession {
  lane: LaneId;
  mode: 'move' | 'resize';
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startRoi: NormalizedRoi;
  captureTarget: HTMLElement;
}

const MIN_ROI_SIZE = 0.06;
const DEFAULT_FALLBACK_ASPECT = 4 / 3;

/**
 * Calcula el rectángulo exacto donde se renderiza un <video> con `object-fit: contain`
 * dentro de su contenedor, descontando franjas negras (letterbox o pillarbox).
 */
export function computeContainedVideoRect(
  containerWidth: number,
  containerHeight: number,
  videoWidth: number,
  videoHeight: number
): VideoRenderRect {
  if (containerWidth <= 0 || containerHeight <= 0) {
    return { offsetX: 0, offsetY: 0, width: 0, height: 0 };
  }

  const targetAspect =
    videoWidth > 0 && videoHeight > 0 ? videoWidth / videoHeight : DEFAULT_FALLBACK_ASPECT;
  const containerAspect = containerWidth / containerHeight;

  if (targetAspect > containerAspect) {
    // Letterbox arriba y abajo
    const width = containerWidth;
    const height = width / targetAspect;
    return {
      offsetX: 0,
      offsetY: (containerHeight - height) / 2,
      width,
      height,
    };
  }

  // Pillarbox izquierda y derecha
  const height = containerHeight;
  const width = height * targetAspect;
  return {
    offsetX: (containerWidth - width) / 2,
    offsetY: 0,
    width,
    height,
  };
}

function clampRoi(roi: NormalizedRoi): NormalizedRoi {
  const width = Math.min(1, Math.max(MIN_ROI_SIZE, roi.width));
  const height = Math.min(1, Math.max(MIN_ROI_SIZE, roi.height));
  const x = Math.min(1 - width, Math.max(0, roi.x));
  const y = Math.min(1 - height, Math.max(0, roi.y));
  return { x, y, width, height };
}

/**
 * Overlay interactivo de 2 cajas ROI (Carril 1 azul/cian, Carril 2 naranja/rojo)
 * arrastrables desde el interior y redimensionables desde la esquina inferior derecha
 * mediante Pointer Events (`touch-action: none` en CSS).
 */
export class RoiOverlay {
  private readonly container: HTMLElement;
  private readonly video: HTMLVideoElement;
  private readonly onChange: (rois: LaneRois) => void;
  private readonly onCommit?: (rois: LaneRois) => void;

  private readonly frameGuide: HTMLDivElement;
  private readonly boxes: Record<LaneId, HTMLDivElement>;
  private readonly pitBadges: Record<LaneId, HTMLSpanElement>;
  private readonly flashTimers: Record<LaneId, number | null> = { 1: null, 2: null };

  private rois: LaneRois;
  private renderRect: VideoRenderRect = { offsetX: 0, offsetY: 0, width: 0, height: 0 };
  private dragSession: DragSession | null = null;
  private resizeObserver: ResizeObserver | null = null;

  private readonly boundUpdateLayout = (): void => {
    this.updateLayout();
  };

  constructor(options: RoiOverlayOptions) {
    this.container = options.container;
    this.video = options.video;
    this.onChange = options.onChange;
    this.onCommit = options.onCommit;

    this.rois = {
      1: clampRoi(options.initialRois[1]),
      2: clampRoi(options.initialRois[2]),
    };

    this.container.innerHTML = '';

    this.frameGuide = document.createElement('div');
    this.frameGuide.className = 'roi-video-frame';
    this.container.appendChild(this.frameGuide);

    this.pitBadges = {
      1: this.createPitBadge(),
      2: this.createPitBadge(),
    };

    this.boxes = {
      1: this.createLaneBox(1),
      2: this.createLaneBox(2),
    };

    for (const lane of LANE_IDS) {
      this.container.appendChild(this.boxes[lane]);
    }

    this.bindLayoutObservers();
    this.updateLayout();
  }

  public getRois(): LaneRois {
    return {
      1: { ...this.rois[1] },
      2: { ...this.rois[2] },
    };
  }

  public setRois(next: LaneRois): void {
    this.rois = {
      1: clampRoi(next[1]),
      2: clampRoi(next[2]),
    };
    this.renderBoxes();
  }

  public updateLayout(): void {
    const containerWidth = this.container.clientWidth;
    const containerHeight = this.container.clientHeight;

    this.renderRect = computeContainedVideoRect(
      containerWidth,
      containerHeight,
      this.video.videoWidth,
      this.video.videoHeight
    );

    this.frameGuide.style.left = `${this.renderRect.offsetX}px`;
    this.frameGuide.style.top = `${this.renderRect.offsetY}px`;
    this.frameGuide.style.width = `${this.renderRect.width}px`;
    this.frameGuide.style.height = `${this.renderRect.height}px`;

    this.renderBoxes();
  }

  public flashLane(lane: LaneId): void {
    const box = this.boxes[lane];
    const activeTimer = this.flashTimers[lane];
    if (activeTimer !== null) {
      window.clearTimeout(activeTimer);
    }

    box.classList.remove('is-triggered');
    // Forzar reflow ligero para reiniciar el destello si llegan pasos seguidos
    void box.offsetWidth;
    box.classList.add('is-triggered');

    this.flashTimers[lane] = window.setTimeout(() => {
      box.classList.remove('is-triggered');
      this.flashTimers[lane] = null;
    }, 260);
  }

  public setLaneInPit(lane: LaneId, inPit: boolean): void {
    this.boxes[lane].classList.toggle('is-in-pit', inPit);
    this.pitBadges[lane].hidden = !inPit;
  }

  public destroy(): void {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    window.removeEventListener('resize', this.boundUpdateLayout);
    this.video.removeEventListener('loadedmetadata', this.boundUpdateLayout);
    this.video.removeEventListener('resize', this.boundUpdateLayout);

    for (const lane of LANE_IDS) {
      const timer = this.flashTimers[lane];
      if (timer !== null) {
        window.clearTimeout(timer);
        this.flashTimers[lane] = null;
      }
    }
  }

  private createPitBadge(): HTMLSpanElement {
    const badge = document.createElement('span');
    badge.className = 'roi-pit-badge';
    badge.textContent = 'PIT';
    badge.hidden = true;
    return badge;
  }

  private createLaneBox(lane: LaneId): HTMLDivElement {
    const box = document.createElement('div');
    box.className = `roi-box roi-lane-${lane}`;
    box.dataset.lane = String(lane);
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', `Zona óptica Carril ${lane}`);

    const label = document.createElement('span');
    label.className = 'roi-label';
    label.textContent = `C${lane}`;
    box.appendChild(label);

    box.appendChild(this.pitBadges[lane]);

    const handle = document.createElement('div');
    handle.className = 'roi-resize-handle';
    handle.dataset.handle = 'resize';
    handle.setAttribute('aria-label', `Redimensionar Carril ${lane}`);
    box.appendChild(handle);

    box.addEventListener('pointerdown', (event) => this.handlePointerDown(lane, event));
    box.addEventListener('pointermove', (event) => this.handlePointerMove(event));
    box.addEventListener('pointerup', (event) => this.handlePointerEnd(event));
    box.addEventListener('pointercancel', (event) => this.handlePointerEnd(event));

    return box;
  }

  private handlePointerDown(lane: LaneId, event: PointerEvent): void {
    if (event.button !== 0 && event.pointerType === 'mouse') {
      return;
    }
    if (this.renderRect.width <= 0 || this.renderRect.height <= 0) {
      this.updateLayout();
    }
    if (this.renderRect.width <= 0 || this.renderRect.height <= 0) {
      return;
    }

    event.preventDefault();

    const target = event.target as HTMLElement | null;
    const isResize = Boolean(target?.closest('[data-handle="resize"]'));
    const captureTarget = this.boxes[lane];

    try {
      captureTarget.setPointerCapture(event.pointerId);
    } catch {
      // Fallback seguro si el dispositivo no admite pointer capture
    }

    captureTarget.classList.add('is-dragging');

    this.dragSession = {
      lane,
      mode: isResize ? 'resize' : 'move',
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startRoi: { ...this.rois[lane] },
      captureTarget,
    };
  }

  private handlePointerMove(event: PointerEvent): void {
    const session = this.dragSession;
    if (!session || session.pointerId !== event.pointerId) {
      return;
    }

    event.preventDefault();

    const dxNorm = (event.clientX - session.startClientX) / this.renderRect.width;
    const dyNorm = (event.clientY - session.startClientY) / this.renderRect.height;

    const base = session.startRoi;
    let updated: NormalizedRoi;

    if (session.mode === 'move') {
      updated = clampRoi({
        x: base.x + dxNorm,
        y: base.y + dyNorm,
        width: base.width,
        height: base.height,
      });
    } else {
      const maxWidth = 1 - base.x;
      const maxHeight = 1 - base.y;
      updated = {
        x: base.x,
        y: base.y,
        width: Math.min(maxWidth, Math.max(MIN_ROI_SIZE, base.width + dxNorm)),
        height: Math.min(maxHeight, Math.max(MIN_ROI_SIZE, base.height + dyNorm)),
      };
    }

    this.rois[session.lane] = updated;
    this.renderBox(session.lane);
    this.onChange(this.getRois());
  }

  private handlePointerEnd(event: PointerEvent): void {
    const session = this.dragSession;
    if (!session || session.pointerId !== event.pointerId) {
      return;
    }

    event.preventDefault();
    session.captureTarget.classList.remove('is-dragging');

    try {
      if (session.captureTarget.hasPointerCapture(event.pointerId)) {
        session.captureTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignorar si ya fue liberado por el navegador
    }

    this.dragSession = null;
    this.onCommit?.(this.getRois());
  }

  private renderBoxes(): void {
    for (const lane of LANE_IDS) {
      this.renderBox(lane);
    }
  }

  private renderBox(lane: LaneId): void {
    const box = this.boxes[lane];
    const roi = this.rois[lane];
    const { offsetX, offsetY, width, height } = this.renderRect;

    const leftPx = offsetX + roi.x * width;
    const topPx = offsetY + roi.y * height;
    const widthPx = roi.width * width;
    const heightPx = roi.height * height;

    box.style.left = `${leftPx}px`;
    box.style.top = `${topPx}px`;
    box.style.width = `${widthPx}px`;
    box.style.height = `${heightPx}px`;
  }

  private bindLayoutObservers(): void {
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(this.boundUpdateLayout);
      this.resizeObserver.observe(this.container);
    }
    window.addEventListener('resize', this.boundUpdateLayout);
    this.video.addEventListener('loadedmetadata', this.boundUpdateLayout);
    this.video.addEventListener('resize', this.boundUpdateLayout);
  }
}
