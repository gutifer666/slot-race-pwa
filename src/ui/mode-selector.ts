export type AppMode = 'panel' | 'sensor' | 'local';

export interface ModeSelectorOptions {
  container: HTMLElement;
  onSelect: (mode: AppMode) => void;
}

/**
 * Pantalla de inicio para elegir el rol del dispositivo en la sesión:
 * Panel de Carrera (iPad), Sensor Óptico (iPhone) o Modo Local (1 dispositivo).
 */
export class ModeSelectorView {
  private readonly container: HTMLElement;
  private readonly onSelect: (mode: AppMode) => void;
  private readonly cleanups: Array<() => void> = [];

  constructor(options: ModeSelectorOptions) {
    this.container = options.container;
    this.onSelect = options.onSelect;
    this.render();
  }

  private render(): void {
    this.container.innerHTML = `
      <div class="mode-selector-page">
        <header class="mode-hero">
          <div class="mode-brand">
            <img src="/icon.svg" alt="" class="brand-icon mode-brand-icon" width="44" height="44" />
            <div>
              <h1>SlotTimer 1:43</h1>
              <p class="mode-subtitle">Cronometraje óptico de 2 carriles · Scalextric Compact</p>
            </div>
          </div>
          <p class="mode-lead">
            Elige el rol de este dispositivo. Para el modo Dual-Device, abre
            <strong>Panel de Carrera</strong> en el iPad y escanea el código QR con el iPhone.
          </p>
        </header>

        <section class="mode-grid" aria-label="Modos de funcionamiento">
          <button type="button" class="mode-card mode-card-panel" data-mode="panel">
            <span class="mode-card-badge">Recomendado · iPad</span>
            <h2>Panel de Carrera</h2>
            <p>
              Semáforo F1, telemetría grande legible a 2 metros, locución en español, podio y control
              remoto del sensor por QR.
            </p>
            <span class="mode-card-cta">Abrir Panel de Carrera →</span>
          </button>

          <button type="button" class="mode-card mode-card-sensor" data-mode="sensor">
            <span class="mode-card-badge">Cámara 60 FPS · iPhone</span>
            <h2>Sensor Óptico</h2>
            <p>
              Detecta el paso de los dos carriles a 60 FPS, se conecta al Panel por QR o código de 4
              caracteres e incluye Modo Baja Energía.
            </p>
            <span class="mode-card-cta">Abrir Modo Sensor →</span>
          </button>

          <button type="button" class="mode-card mode-card-local" data-mode="local">
            <span class="mode-card-badge">1 Dispositivo · Pruebas</span>
            <h2>Modo Local</h2>
            <p>
              Ejecuta el Panel de Carrera completo usando la cámara de este mismo dispositivo (ideal
              para iMac, portátil o pruebas rápidas).
            </p>
            <span class="mode-card-cta">Abrir Modo Local →</span>
          </button>
        </section>
      </div>
    `;

    const buttons = this.container.querySelectorAll<HTMLButtonElement>('[data-mode]');
    for (const button of buttons) {
      const mode = button.dataset.mode as AppMode | undefined;
      if (!mode) {
        continue;
      }
      const handler = (): void => {
        this.onSelect(mode);
      };
      button.addEventListener('click', handler);
      this.cleanups.push(() => button.removeEventListener('click', handler));
    }
  }

  public destroy(): void {
    for (const cleanup of this.cleanups) {
      cleanup();
    }
    this.cleanups.length = 0;
    this.container.innerHTML = '';
  }
}
