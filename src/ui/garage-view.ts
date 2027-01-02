import type { GarageService, GarageStateBundle } from '../core/garage-service';
import {
  DEFAULT_MAINTENANCE_INTERVAL_LAPS,
  isCarMaintenanceDue,
  type Car,
  type CarScale,
} from '../core/garage-types';
import { extractUniqueBrands, extractUniqueCategories } from '../core/record-hunt';
import {
  attachDialogLightDismiss,
  compressImageFile,
  escapeHtml,
  renderCarSilhouetteSvg,
} from './image-utils';

export interface GarageViewOptions {
  container: HTMLElement;
  service: GarageService;
  onStateChanged: () => Promise<void>;
}

type ConfirmAction =
  | { kind: 'maintenance'; carId: string; carName: string }
  | { kind: 'clear-records'; carId: string; carName: string }
  | { kind: 'delete'; carId: string; carName: string };

/**
 * Vista CRUD del Garaje de Coches: gestión de fotos comprimidas, etiquetas de
 * categoría, notas de neumáticos/setup, contador de mantenimiento y Backup JSON.
 */
export class GarageView {
  private readonly container: HTMLElement;
  private readonly service: GarageService;
  private readonly onStateChanged: () => Promise<void>;

  private state: GarageStateBundle | null = null;
  private filterCategory = '';
  private filterBrand = '';
  private filterMaintenanceOnly = false;

  private editingCarId: string | null = null;
  private draftPhotoDataUrl: string | undefined = undefined;
  private pendingConfirm: ConfirmAction | null = null;

  // DOM refs
  private readonly feedbackEl: HTMLDivElement;
  private readonly addCarBtn: HTMLButtonElement;
  private readonly exportBtn: HTMLButtonElement;
  private readonly importBtn: HTMLButtonElement;
  private readonly importInput: HTMLInputElement;
  private readonly selectCategory: HTMLSelectElement;
  private readonly selectBrand: HTMLSelectElement;
  private readonly toggleMaintenanceOnly: HTMLInputElement;
  private readonly gridEl: HTMLDivElement;

  // Modal Añadir/Editar coche
  private readonly carDialog: HTMLDialogElement;
  private readonly carDialogTitle: HTMLHeadingElement;
  private readonly carForm: HTMLFormElement;
  private readonly inputName: HTMLInputElement;
  private readonly inputBrand: HTMLInputElement;
  private readonly inputManufacturer: HTMLInputElement;
  private readonly selectScale: HTMLSelectElement;
  private readonly inputCategories: HTMLInputElement;
  private readonly toggleMagnet: HTMLInputElement;
  private readonly inputMaintInterval: HTMLInputElement;
  private readonly inputTiresNote: HTMLInputElement;
  private readonly inputSetupNotes: HTMLTextAreaElement;
  private readonly photoPreviewEl: HTMLDivElement;
  private readonly inputPhotoCamera: HTMLInputElement;
  private readonly inputPhotoGallery: HTMLInputElement;
  private readonly btnRemovePhoto: HTMLButtonElement;
  private readonly formErrorEl: HTMLParagraphElement;

  // Modal Confirmación
  private readonly confirmDialog: HTMLDialogElement;
  private readonly confirmTitleEl: HTMLHeadingElement;
  private readonly confirmMessageEl: HTMLParagraphElement;
  private readonly confirmAcceptBtn: HTMLButtonElement;

  constructor(options: GarageViewOptions) {
    this.container = options.container;
    this.service = options.service;
    this.onStateChanged = options.onStateChanged;

    this.renderShell();

    this.feedbackEl = this.q<HTMLDivElement>('#garage-feedback');
    this.addCarBtn = this.q<HTMLButtonElement>('#garage-btn-add');
    this.exportBtn = this.q<HTMLButtonElement>('#garage-btn-export');
    this.importBtn = this.q<HTMLButtonElement>('#garage-btn-import');
    this.importInput = this.q<HTMLInputElement>('#garage-import-file');
    this.selectCategory = this.q<HTMLSelectElement>('#garage-filter-category');
    this.selectBrand = this.q<HTMLSelectElement>('#garage-filter-brand');
    this.toggleMaintenanceOnly = this.q<HTMLInputElement>('#garage-filter-maint');
    this.gridEl = this.q<HTMLDivElement>('#garage-cards-grid');

    this.carDialog = this.q<HTMLDialogElement>('#garage-car-dialog');
    this.carDialogTitle = this.q<HTMLHeadingElement>('#garage-car-dialog-title');
    this.carForm = this.q<HTMLFormElement>('#garage-car-form');
    this.inputName = this.q<HTMLInputElement>('#car-field-name');
    this.inputBrand = this.q<HTMLInputElement>('#car-field-brand');
    this.inputManufacturer = this.q<HTMLInputElement>('#car-field-manufacturer');
    this.selectScale = this.q<HTMLSelectElement>('#car-field-scale');
    this.inputCategories = this.q<HTMLInputElement>('#car-field-categories');
    this.toggleMagnet = this.q<HTMLInputElement>('#car-field-magnet');
    this.inputMaintInterval = this.q<HTMLInputElement>('#car-field-maint');
    this.inputTiresNote = this.q<HTMLInputElement>('#car-field-tires');
    this.inputSetupNotes = this.q<HTMLTextAreaElement>('#car-field-setup');
    this.photoPreviewEl = this.q<HTMLDivElement>('#car-photo-preview');
    this.inputPhotoCamera = this.q<HTMLInputElement>('#car-photo-camera');
    this.inputPhotoGallery = this.q<HTMLInputElement>('#car-photo-gallery');
    this.btnRemovePhoto = this.q<HTMLButtonElement>('#car-photo-remove');
    this.formErrorEl = this.q<HTMLParagraphElement>('#car-form-error');

    this.confirmDialog = this.q<HTMLDialogElement>('#garage-confirm-dialog');
    this.confirmTitleEl = this.q<HTMLHeadingElement>('#garage-confirm-title');
    this.confirmMessageEl = this.q<HTMLParagraphElement>('#garage-confirm-message');
    this.confirmAcceptBtn = this.q<HTMLButtonElement>('#garage-confirm-accept');

    attachDialogLightDismiss(this.carDialog);
    attachDialogLightDismiss(this.confirmDialog);

    this.bindEvents();
  }

  private renderShell(): void {
    this.container.innerHTML = `
      <div class="mgmt-view">
        <div class="mgmt-header">
          <div>
            <h2 class="mgmt-title">Garaje de Coches</h2>
            <p class="mgmt-subtitle">Gestiona tu flota, fotos, setup, contador de mantenimiento y copias de seguridad.</p>
          </div>
          <div class="mgmt-actions">
            <button id="garage-btn-add" type="button" class="btn btn-primary btn-compact">+ Añadir Coche</button>
            <button id="garage-btn-export" type="button" class="btn btn-secondary btn-compact">Exportar Backup (.json)</button>
            <button id="garage-btn-import" type="button" class="btn btn-ghost btn-compact">Importar Backup (.json)</button>
            <input id="garage-import-file" type="file" accept="application/json,.json" hidden />
          </div>
        </div>

        <div id="garage-feedback" class="mgmt-feedback" role="status" aria-live="polite" hidden></div>

        <div class="filter-bar" role="region" aria-label="Filtros de coches">
          <label class="filter-field">
            <span>Categoría</span>
            <select id="garage-filter-category" class="field-select">
              <option value="">Todas</option>
            </select>
          </label>
          <label class="filter-field">
            <span>Marca</span>
            <select id="garage-filter-brand" class="field-select">
              <option value="">Todas</option>
            </select>
          </label>
          <label class="filter-toggle" for="garage-filter-maint">
            <input id="garage-filter-maint" class="toggle-switch" type="checkbox" role="switch" />
            <span>Solo mantenimiento pendiente</span>
          </label>
        </div>

        <div id="garage-cards-grid" class="entity-grid"></div>

        <dialog id="garage-car-dialog" class="app-dialog" closedby="any" aria-labelledby="garage-car-dialog-title">
          <div class="dialog-header">
            <h1 id="garage-car-dialog-title">Añadir Coche</h1>
            <form method="dialog">
              <button type="submit" class="btn btn-ghost btn-compact" aria-label="Cerrar diálogo">✕</button>
            </form>
          </div>
          <form id="garage-car-form" class="dialog-form">
            <div class="dialog-scroll-body">
              <div class="photo-uploader">
              <div id="car-photo-preview" class="photo-preview photo-preview-vehicle"></div>
              <div class="photo-uploader-actions">
                <label class="btn btn-secondary btn-compact file-trigger">
                  📷 Hacer foto
                  <input id="car-photo-camera" type="file" accept="image/*" capture="environment" hidden />
                </label>
                <label class="btn btn-ghost btn-compact file-trigger">
                  🖼️ Fototeca
                  <input id="car-photo-gallery" type="file" accept="image/*" hidden />
                </label>
                <button id="car-photo-remove" type="button" class="btn btn-ghost btn-compact" hidden>
                  Quitar foto
                </button>
                <span class="photo-hint">Comprimida automáticamente a máx. 480×320 (&lt; 50 KB)</span>
              </div>
            </div>

            <label class="field">
              <span>Nombre del coche *</span>
              <input id="car-field-name" type="text" maxlength="64" required placeholder="Ej. Audi RS3 Blanco #999" autofocus />
            </label>

            <div class="settings-two-col">
              <label class="field">
                <span>Marca</span>
                <input id="car-field-brand" type="text" maxlength="40" placeholder="Ej. Audi, Porsche" />
              </label>
              <label class="field">
                <span>Fabricante</span>
                <input id="car-field-manufacturer" type="text" maxlength="48" placeholder="Ej. Scalextric Compact" />
              </label>
            </div>

            <div class="settings-two-col">
              <label class="field">
                <span>Escala</span>
                <select id="car-field-scale" class="field-select">
                  <option value="1:43">1:43</option>
                  <option value="1:32">1:32</option>
                </select>
              </label>
              <label class="field">
                <span>Aviso mantenimiento (vueltas, 0 = sin aviso)</span>
                <input id="car-field-maint" type="number" min="0" max="100000" step="10" value="${DEFAULT_MAINTENANCE_INTERVAL_LAPS}" />
              </label>
            </div>

            <label class="field">
              <span>Categorías (separadas por coma)</span>
              <input id="car-field-categories" type="text" placeholder="Compact 1:43, Turismos, GT" />
            </label>

            <label class="toggle-row" for="car-field-magnet">
              <span class="toggle-copy">
                <span class="toggle-title">Con imán</span>
                <span class="toggle-hint">Permite filtrar récords con imán vs sin imán</span>
              </span>
              <input id="car-field-magnet" class="toggle-switch" type="checkbox" role="switch" checked />
            </label>

            <label class="field">
              <span>Neumáticos</span>
              <input id="car-field-tires" type="text" maxlength="120" placeholder="Ej. Serie, goma blanda, silicona…" />
            </label>

            <label class="field">
              <span>Notas de puesta a punto (Setup)</span>
              <textarea id="car-field-setup" class="field-textarea" rows="2" maxlength="400" placeholder="Trencillas, guía, lastre, lubricación…"></textarea>
            </label>

            <p id="car-form-error" class="form-error-msg" role="alert" hidden></p>
            </div>

            <div class="dialog-footer dialog-footer-gap">
              <button type="button" class="btn btn-ghost btn-compact" data-close-car-dialog>Cancelar</button>
              <button type="submit" class="btn btn-primary btn-compact">Guardar Coche</button>
            </div>
          </form>
        </dialog>

        <dialog id="garage-confirm-dialog" class="app-dialog app-dialog-sm" closedby="any" aria-labelledby="garage-confirm-title">
          <div class="dialog-header">
            <h1 id="garage-confirm-title">Confirmar acción</h1>
            <form method="dialog">
              <button type="submit" class="btn btn-ghost btn-compact" aria-label="Cerrar">✕</button>
            </form>
          </div>
          <div class="settings-modal-body">
            <p id="garage-confirm-message" class="confirm-copy"></p>
          </div>
          <div class="dialog-footer dialog-footer-gap">
            <form method="dialog">
              <button type="submit" value="cancel" class="btn btn-ghost btn-compact" autofocus>Cancelar</button>
            </form>
            <button id="garage-confirm-accept" type="button" class="btn btn-primary btn-compact">Confirmar</button>
          </div>
        </dialog>
      </div>
    `;
  }

  private q<T extends HTMLElement>(selector: string): T {
    const el = this.container.querySelector<T>(selector);
    if (!el) {
      throw new Error(`Elemento DOM no encontrado en GarageView: ${selector}`);
    }
    return el;
  }

  private bindEvents(): void {
    this.addCarBtn.addEventListener('click', () => {
      this.openCarDialog(null);
    });

    this.exportBtn.addEventListener('click', () => {
      void this.handleExportBackup();
    });

    this.importBtn.addEventListener('click', () => {
      this.importInput.value = '';
      this.importInput.click();
    });

    this.importInput.addEventListener('change', () => {
      const file = this.importInput.files?.[0];
      if (file) {
        void this.handleImportBackup(file);
      }
    });

    this.selectCategory.addEventListener('change', () => {
      this.filterCategory = this.selectCategory.value;
      this.renderCards();
    });

    this.selectBrand.addEventListener('change', () => {
      this.filterBrand = this.selectBrand.value;
      this.renderCards();
    });

    this.toggleMaintenanceOnly.addEventListener('change', () => {
      this.filterMaintenanceOnly = this.toggleMaintenanceOnly.checked;
      this.renderCards();
    });

    this.gridEl.addEventListener('click', (event) => {
      const btn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-car-action]');
      if (!btn || !this.state) {
        return;
      }
      const action = btn.dataset.carAction;
      const carId = btn.dataset.carId;
      if (!carId) {
        return;
      }
      const car = this.state.cars.find((c) => c.id === carId);
      if (!car) {
        return;
      }

      if (action === 'edit') {
        this.openCarDialog(car);
      } else if (action === 'maintenance') {
        this.openConfirm({ kind: 'maintenance', carId: car.id, carName: car.name });
      } else if (action === 'clear-records') {
        this.openConfirm({ kind: 'clear-records', carId: car.id, carName: car.name });
      } else if (action === 'delete') {
        this.openConfirm({ kind: 'delete', carId: car.id, carName: car.name });
      }
    });

    this.container
      .querySelector('[data-close-car-dialog]')
      ?.addEventListener('click', () => this.carDialog.close());

    const handlePhotoSelection = async (input: HTMLInputElement): Promise<void> => {
      const file = input.files?.[0];
      input.value = '';
      if (!file) {
        return;
      }
      try {
        this.clearFormError();
        this.draftPhotoDataUrl = await compressImageFile(file, 'vehicle');
        this.renderDraftPhotoPreview();
      } catch (err) {
        this.showFormError(
          err instanceof Error ? err.message : 'No se pudo procesar la imagen.'
        );
      }
    };

    this.inputPhotoCamera.addEventListener('change', () => {
      void handlePhotoSelection(this.inputPhotoCamera);
    });
    this.inputPhotoGallery.addEventListener('change', () => {
      void handlePhotoSelection(this.inputPhotoGallery);
    });
    this.btnRemovePhoto.addEventListener('click', () => {
      this.draftPhotoDataUrl = undefined;
      this.renderDraftPhotoPreview();
    });

    this.carForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.handleCarFormSubmit();
    });

    this.confirmAcceptBtn.addEventListener('click', () => {
      void this.executePendingConfirm();
    });

    this.confirmDialog.addEventListener('close', () => {
      this.confirmDialog.returnValue = '';
      this.pendingConfirm = null;
    });
  }

  public render(state: GarageStateBundle): void {
    this.state = state;
    this.populateFilterOptions(state.cars);
    this.renderCards();
  }

  private populateFilterOptions(cars: readonly Car[]): void {
    const categories = extractUniqueCategories(cars);
    const brands = extractUniqueBrands(cars);

    if (this.filterCategory && !categories.some((c) => c === this.filterCategory)) {
      this.filterCategory = '';
    }
    if (this.filterBrand && !brands.some((b) => b === this.filterBrand)) {
      this.filterBrand = '';
    }

    this.selectCategory.innerHTML =
      '<option value="">Todas</option>' +
      categories
        .map(
          (cat) =>
            `<option value="${escapeHtml(cat)}"${cat === this.filterCategory ? ' selected' : ''}>${escapeHtml(cat)}</option>`
        )
        .join('');

    this.selectBrand.innerHTML =
      '<option value="">Todas</option>' +
      brands
        .map(
          (brand) =>
            `<option value="${escapeHtml(brand)}"${brand === this.filterBrand ? ' selected' : ''}>${escapeHtml(brand)}</option>`
        )
        .join('');

    this.toggleMaintenanceOnly.checked = this.filterMaintenanceOnly;
  }

  private renderCards(): void {
    if (!this.state) {
      return;
    }

    const filtered = this.state.cars.filter((car) => {
      if (
        this.filterCategory &&
        !car.categories.some((c) => c.toLowerCase() === this.filterCategory.toLowerCase())
      ) {
        return false;
      }
      if (
        this.filterBrand &&
        car.brand.trim().toLowerCase() !== this.filterBrand.toLowerCase()
      ) {
        return false;
      }
      if (this.filterMaintenanceOnly && !isCarMaintenanceDue(car)) {
        return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      this.gridEl.innerHTML = `
        <div class="empty-state-card">
          <p>No hay coches que coincidan con los filtros seleccionados.</p>
        </div>
      `;
      return;
    }

    const canDelete = this.state.cars.length > 1;

    this.gridEl.innerHTML = filtered
      .map((car) => {
        const maintDue = isCarMaintenanceDue(car);
        const hasInterval = car.maintenanceIntervalLaps > 0;
        const pct = hasInterval
          ? Math.min(100, Math.round((car.lapsSinceMaintenance / car.maintenanceIntervalLaps) * 100))
          : 0;
        const maintLabel = hasInterval
          ? `${car.lapsSinceMaintenance} / ${car.maintenanceIntervalLaps} vtas`
          : `${car.lapsSinceMaintenance} vtas (sin aviso)`;

        const chips = car.categories
          .map((cat) => `<span class="tag-chip">${escapeHtml(cat)}</span>`)
          .join('');

        const photoHtml = car.photoDataUrl
          ? `<img class="car-card-img" src="${car.photoDataUrl}" alt="${escapeHtml(car.name)}" />`
          : `<div class="car-card-placeholder">${renderCarSilhouetteSvg()}</div>`;

        return `
          <article class="entity-card car-card${maintDue ? ' is-maint-due' : ''}">
            <div class="car-card-media">
              ${photoHtml}
              <div class="car-card-badges">
                <span class="mini-pill">${escapeHtml(car.scale)}</span>
                <span class="mini-pill ${car.hasMagnet ? 'mini-pill-info' : ''}">${car.hasMagnet ? 'Con imán' : 'Sin imán'}</span>
                ${maintDue ? '<span class="mini-pill mini-pill-warn">Mantenimiento</span>' : ''}
              </div>
            </div>

            <div class="car-card-body">
              <div class="car-card-heading">
                <h3>${escapeHtml(car.name)}</h3>
                <span class="car-card-meta">${escapeHtml([car.brand, car.manufacturer].filter(Boolean).join(' · '))}</span>
              </div>

              ${chips ? `<div class="tag-chip-row">${chips}</div>` : ''}

              ${
                car.tiresNote || car.setupNotes
                  ? `<div class="car-notes">
                      ${car.tiresNote ? `<p><strong>Neumáticos:</strong> ${escapeHtml(car.tiresNote)}</p>` : ''}
                      ${car.setupNotes ? `<p><strong>Setup:</strong> ${escapeHtml(car.setupNotes)}</p>` : ''}
                    </div>`
                  : ''
              }

              <div class="maint-box">
                <div class="maint-box-header">
                  <span>Mantenimiento: <strong>${escapeHtml(maintLabel)}</strong></span>
                  <span class="maint-total-laps">Total: ${car.totalLaps} vtas</span>
                </div>
                ${
                  hasInterval
                    ? `<div class="maint-progress-track" aria-hidden="true">
                        <div class="maint-progress-fill${maintDue ? ' is-due' : ''}" style="width:${pct}%"></div>
                      </div>`
                    : ''
                }
              </div>

              <div class="entity-card-actions">
                <button type="button" class="btn btn-secondary btn-compact" data-car-action="maintenance" data-car-id="${escapeHtml(car.id)}">
                  Registrar mantenimiento
                </button>
                <button type="button" class="btn btn-ghost btn-compact btn-danger-text" data-car-action="clear-records" data-car-id="${escapeHtml(car.id)}">
                  Borrar récords de este coche
                </button>
                <button type="button" class="btn btn-ghost btn-compact" data-car-action="edit" data-car-id="${escapeHtml(car.id)}">
                  Editar
                </button>
                <button type="button" class="btn btn-ghost btn-compact btn-danger-text" data-car-action="delete" data-car-id="${escapeHtml(car.id)}"${canDelete ? '' : ' disabled'}>
                  Eliminar
                </button>
              </div>
            </div>
          </article>
        `;
      })
      .join('');
  }

  private openCarDialog(car: Car | null): void {
    this.editingCarId = car ? car.id : null;
    this.draftPhotoDataUrl = car?.photoDataUrl;
    this.carDialogTitle.textContent = car ? 'Editar Coche' : 'Añadir Coche';

    this.inputName.value = car?.name ?? '';
    this.inputBrand.value = car?.brand ?? '';
    this.inputManufacturer.value = car?.manufacturer ?? 'Scalextric Compact';
    this.selectScale.value = car?.scale ?? '1:43';
    this.inputCategories.value = car?.categories.join(', ') ?? 'Compact 1:43';
    this.toggleMagnet.checked = car ? car.hasMagnet : true;
    this.inputMaintInterval.value = String(
      car?.maintenanceIntervalLaps ?? DEFAULT_MAINTENANCE_INTERVAL_LAPS
    );
    this.inputTiresNote.value = car?.tiresNote ?? '';
    this.inputSetupNotes.value = car?.setupNotes ?? '';

    this.clearFormError();
    this.renderDraftPhotoPreview();
    this.carDialog.showModal();
  }

  private renderDraftPhotoPreview(): void {
    if (this.draftPhotoDataUrl) {
      this.photoPreviewEl.innerHTML = `<img src="${this.draftPhotoDataUrl}" alt="Vista previa del coche" />`;
      this.btnRemovePhoto.hidden = false;
    } else {
      this.photoPreviewEl.innerHTML = renderCarSilhouetteSvg('car-silhouette-svg');
      this.btnRemovePhoto.hidden = true;
    }
  }

  private async handleCarFormSubmit(): Promise<void> {
    const name = this.inputName.value.trim();
    if (!name) {
      this.showFormError('Introduce un nombre para el coche.');
      return;
    }

    const categories = this.inputCategories.value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const scale: CarScale = this.selectScale.value === '1:32' ? '1:32' : '1:43';
    const maintenanceIntervalLaps = Math.max(0, Math.round(Number(this.inputMaintInterval.value) || 0));

    const payload = {
      name,
      brand: this.inputBrand.value.trim(),
      manufacturer: this.inputManufacturer.value.trim(),
      scale,
      categories,
      hasMagnet: this.toggleMagnet.checked,
      tiresNote: this.inputTiresNote.value.trim(),
      setupNotes: this.inputSetupNotes.value.trim(),
      maintenanceIntervalLaps,
      photoDataUrl: this.draftPhotoDataUrl,
    };

    try {
      if (this.editingCarId) {
        await this.service.updateCar(this.editingCarId, payload);
        this.showFeedback(`Coche "${name}" actualizado.`, 'success');
      } else {
        await this.service.createCar(payload);
        this.showFeedback(`Coche "${name}" añadido al garaje.`, 'success');
      }
      this.carDialog.close();
      await this.onStateChanged();
    } catch (err) {
      this.showFormError(err instanceof Error ? err.message : 'No se pudo guardar el coche.');
    }
  }

  private openConfirm(action: ConfirmAction): void {
    this.pendingConfirm = action;
    if (action.kind === 'maintenance') {
      this.confirmTitleEl.textContent = 'Registrar mantenimiento';
      this.confirmMessageEl.textContent = `¿Poner a cero el contador de vueltas desde mantenimiento para "${action.carName}"? Las vueltas totales acumuladas se conservarán.`;
      this.confirmAcceptBtn.textContent = 'Registrar mantenimiento';
      this.confirmAcceptBtn.className = 'btn btn-primary btn-compact';
    } else if (action.kind === 'clear-records') {
      this.confirmTitleEl.textContent = 'Borrar récords de este coche';
      this.confirmMessageEl.textContent = `¿Borrar todos los récords históricos de "${action.carName}" en todas las pistas? El coche, sus fotos y sus vueltas acumuladas se conservarán intactos.`;
      this.confirmAcceptBtn.textContent = 'Borrar récords';
      this.confirmAcceptBtn.className = 'btn btn-danger-solid btn-compact';
    } else {
      this.confirmTitleEl.textContent = 'Eliminar coche';
      this.confirmMessageEl.textContent = `¿Eliminar "${action.carName}" del garaje? También se eliminarán sus récords asociados.`;
      this.confirmAcceptBtn.textContent = 'Eliminar coche';
      this.confirmAcceptBtn.className = 'btn btn-danger-solid btn-compact';
    }
    this.confirmDialog.showModal();
  }

  private async executePendingConfirm(): Promise<void> {
    const action = this.pendingConfirm;
    if (!action) {
      return;
    }
    try {
      if (action.kind === 'maintenance') {
        await this.service.markMaintenanceDone(action.carId);
        this.showFeedback(`Mantenimiento registrado para "${action.carName}".`, 'success');
      } else if (action.kind === 'clear-records') {
        await this.service.clearCarRecords(action.carId);
        this.showFeedback(`Récords de "${action.carName}" borrados en todas las pistas.`, 'success');
      } else {
        await this.service.deleteCar(action.carId);
        this.showFeedback(`Coche "${action.carName}" eliminado.`, 'success');
      }
      this.confirmDialog.close();
      await this.onStateChanged();
    } catch (err) {
      this.confirmDialog.close();
      this.showFeedback(
        err instanceof Error ? err.message : 'No se pudo completar la operación.',
        'error'
      );
    }
  }

  private async handleExportBackup(): Promise<void> {
    try {
      const snapshot = await this.service.exportSnapshot();
      const json = JSON.stringify(snapshot, null, 2);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const stamp = new Date(snapshot.exportedAt).toISOString().slice(0, 10);
      const link = document.createElement('a');
      link.href = url;
      link.download = `slottimer-garage-backup-${stamp}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      this.showFeedback('Copia de seguridad JSON exportada correctamente.', 'success');
    } catch (err) {
      this.showFeedback(
        err instanceof Error ? err.message : 'Error al exportar la copia de seguridad.',
        'error'
      );
    }
  }

  private async handleImportBackup(file: File): Promise<void> {
    try {
      const text = await file.text();
      const parsed: unknown = JSON.parse(text);
      const imported = await this.service.importSnapshot(parsed);
      await this.onStateChanged();
      this.showFeedback(
        `Copia restaurada: ${imported.drivers.length} pilotos, ${imported.cars.length} coches, ${imported.tracks.length} pistas y ${imported.records.length} récords.`,
        'success'
      );
    } catch (err) {
      this.showFeedback(
        err instanceof Error ? `Backup inválido: ${err.message}` : 'Archivo JSON inválido.',
        'error'
      );
    }
  }

  private showFeedback(message: string, kind: 'success' | 'error'): void {
    this.feedbackEl.textContent = message;
    this.feedbackEl.className = `mgmt-feedback is-${kind}`;
    this.feedbackEl.hidden = false;
  }

  private showFormError(message: string): void {
    this.formErrorEl.textContent = message;
    this.formErrorEl.hidden = false;
  }

  private clearFormError(): void {
    this.formErrorEl.textContent = '';
    this.formErrorEl.hidden = true;
  }

  public destroy(): void {
    this.container.innerHTML = '';
  }
}
