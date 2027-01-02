export type ImagePreset = 'vehicle' | 'avatar';

interface PresetDimensions {
  readonly maxWidth: number;
  readonly maxHeight: number;
}

const PRESET_DIMENSIONS: Record<ImagePreset, PresetDimensions> = {
  vehicle: { maxWidth: 480, maxHeight: 320 },
  avatar: { maxWidth: 240, maxHeight: 240 },
};

const INITIAL_QUALITY = 0.78;
const QUALITY_STEPS = [0.78, 0.68, 0.56, 0.45] as const;
// ~50 KB binarios ≈ ~68 KB en base64 DataURL
const TARGET_MAX_DATA_URL_CHARS = 68_000;

let cachedWebpSupport: boolean | null = null;

function supportsWebpEncode(): boolean {
  if (cachedWebpSupport !== null) {
    return cachedWebpSupport;
  }
  const testCanvas = document.createElement('canvas');
  try {
    testCanvas.width = 2;
    testCanvas.height = 2;
    cachedWebpSupport = testCanvas.toDataURL('image/webp', 0.8).startsWith('data:image/webp');
  } catch {
    cachedWebpSupport = false;
  } finally {
    testCanvas.width = 0;
    testCanvas.height = 0;
  }
  return cachedWebpSupport;
}

function loadImageElement(file: File): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const url = URL.createObjectURL(file);
    let revoked = false;
    const revoke = (): void => {
      if (!revoked) {
        revoked = true;
        URL.revokeObjectURL(url);
      }
    };
    const img = new Image();
    img.onload = () => {
      revoke();
      resolve(img);
    };
    img.onerror = () => {
      revoke();
      reject(new Error('No se pudo decodificar la imagen seleccionada.'));
    };
    img.src = url;
  });
}

function computeTargetDimensions(
  srcWidth: number,
  srcHeight: number,
  maxWidth: number,
  maxHeight: number
): { width: number; height: number } {
  if (srcWidth <= 0 || srcHeight <= 0) {
    return { width: maxWidth, height: maxHeight };
  }
  const scale = Math.min(1, maxWidth / srcWidth, maxHeight / srcHeight);
  return {
    width: Math.max(1, Math.round(srcWidth * scale)),
    height: Math.max(1, Math.round(srcHeight * scale)),
  };
}

/**
 * Redimensiona y comprime una imagen elegida desde cámara o fototeca usando
 * un `<canvas>` temporal, manteniendo relación de aspecto y un tamaño ligero
 * (< ~50 KB) apto para almacenamiento local en IndexedDB.
 */
export async function compressImageFile(file: File, preset: ImagePreset): Promise<string> {
  if (!file.type.startsWith('image/') && file.type !== '') {
    throw new Error('El archivo seleccionado no es una imagen válida.');
  }

  const { maxWidth, maxHeight } = PRESET_DIMENSIONS[preset];

  let source: CanvasImageSource;
  let srcWidth: number;
  let srcHeight: number;
  let bitmap: ImageBitmap | null = null;
  let imgEl: HTMLImageElement | null = null;
  let canvas: HTMLCanvasElement | null = null;

  try {
    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(file);
        source = bitmap;
        srcWidth = bitmap.width;
        srcHeight = bitmap.height;
      } catch {
        imgEl = await loadImageElement(file);
        source = imgEl;
        srcWidth = imgEl.naturalWidth || imgEl.width;
        srcHeight = imgEl.naturalHeight || imgEl.height;
      }
    } else {
      imgEl = await loadImageElement(file);
      source = imgEl;
      srcWidth = imgEl.naturalWidth || imgEl.width;
      srcHeight = imgEl.naturalHeight || imgEl.height;
    }

    const { width, height } = computeTargetDimensions(srcWidth, srcHeight, maxWidth, maxHeight);
    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('No se pudo inicializar el contexto 2D del canvas.');
    }

    // Relleno de fondo oscuro neutro para PNGs con transparencia al exportar a JPEG
    ctx.fillStyle = '#0d1422';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, width, height);

    const mimeType = supportsWebpEncode() ? 'image/webp' : 'image/jpeg';
    let dataUrl = canvas.toDataURL(mimeType, INITIAL_QUALITY);

    if (dataUrl.length > TARGET_MAX_DATA_URL_CHARS) {
      for (const quality of QUALITY_STEPS.slice(1)) {
        dataUrl = canvas.toDataURL(mimeType, quality);
        if (dataUrl.length <= TARGET_MAX_DATA_URL_CHARS) {
          break;
        }
      }
    }

    return dataUrl;
  } finally {
    if (bitmap) {
      bitmap.close();
      bitmap = null;
    }
    if (imgEl) {
      imgEl.src = '';
      imgEl = null;
    }
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
      canvas = null;
    }
  }
}

export function attachDialogLightDismiss(dialog: HTMLDialogElement): void {
  if ('closedBy' in HTMLDialogElement.prototype) {
    return;
  }
  const isOutside = (e: PointerEvent): boolean => {
    const rect = dialog.getBoundingClientRect();
    return (
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom
    );
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => {
    pressedOutside = isOutside(e);
  });
  dialog.addEventListener('pointerup', (e) => {
    if (pressedOutside && isOutside(e) && dialog.open) {
      dialog.close();
    }
  });
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderCarSilhouetteSvg(className = 'car-silhouette-svg'): string {
  return `
    <svg class="${className}" viewBox="0 0 160 80" fill="none" aria-hidden="true">
      <path d="M16 52h128c4 0 7-3 7-7v-5c0-4-3-7-7-8l-22-4-20-14c-4-3-9-4-14-4H54c-7 0-14 3-19 8L22 30l-9 3c-4 1-7 5-7 9v3c0 4 4 7 10 7Z" fill="currentColor" opacity="0.22" stroke="currentColor" stroke-width="2.5"/>
      <path d="M46 28h46l14 10H36l10-10Z" fill="currentColor" opacity="0.32"/>
      <circle cx="42" cy="54" r="13" fill="#0b0f17" stroke="currentColor" stroke-width="3"/>
      <circle cx="42" cy="54" r="5" fill="currentColor"/>
      <circle cx="120" cy="54" r="13" fill="#0b0f17" stroke="currentColor" stroke-width="3"/>
      <circle cx="120" cy="54" r="5" fill="currentColor"/>
    </svg>
  `;
}
