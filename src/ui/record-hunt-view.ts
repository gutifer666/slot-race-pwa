import { exportRecordHuntToCsv } from '../core/csv-exporter';
import type { GarageService, GarageStateBundle } from '../core/garage-service';
import {
  DEFAULT_TRACK_LENGTH_M,
  DEFAULT_TRACK_SCALE_FACTOR,
  type Track,
} from '../core/garage-types';
import {
  buildRecordHuntTable,
  extractUniqueBrands,
  extractUniqueCategories,
  type MagnetFilter,
  type RecordHuntRow,
} from '../core/record-hunt';
import { downloadCsv } from './csv-download';
import {
  attachDialogLightDismiss,
  compressImageFile,
  escapeHtml,
  renderCarSilhouetteSvg,
} from './image-utils';

export interface RecordHuntViewOptions {
  container: HTMLElement;
  service: GarageService;
  onStateChanged: () => Promise<void>;
}

type PendingResetAction =
  | { kind: 'single'; id: string; carName: string; lapLabel: string }
  | { kind: 'car'; carId: string; carName: string }
  | { kind: 'track'; trackId: string; trackName: string }
  | { kind: 'all' };

function formatLapSec(ms: number): string {
  return `${(ms / 1000).toFixed(2)} s`;
}

function formatGapSec(gapMs: number, position: number): string {
  if (position === 1 || gapMs <= 0) {
    return 'Líder';
  }
  return `+${(gapMs / 1000).toFixed(2)} s`;
}

function formatShortDate(ts: number): string {
  try {
    return new Intl.DateTimeFormat('es-ES', {
      day: '2-digit',
      month: 'short',
      year: '2-digit',
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 10);
  }
}

/**
 * Vista de Tabla de Caza Récords por pista con selector/gestor de pistas,
 * filtros combinables, velocidad a escala y borrado seguro de récords falsos.
 */
export class RecordHuntView {
  private readonly container: HTMLElement;
  private readonly service: GarageService;
  private readonly onStateChanged: () => Promise<void>;

  private state: GarageStateBundle | null = null;
  private filterCategory = '';
  private filterBrand = '';
  private filterMagnet: MagnetFilter = 'all';
  private filterMaintOnly = false;

  private editingTrackId: string | null = null;
  private draftTrackPhoto: string | undefined = undefined;
  private pendingReset: PendingResetAction | null = null;
  private currentRows: RecordHuntRow[] = [];

  private readonly feedbackEl: HTMLDivElement;
  private readonly trackSelect: HTMLSelectElement;
  private readonly trackMetaEl: HTMLSpanElement;
  private readonly editTrackBtn: HTMLButtonElement;
  private readonly addTrackBtn: HTMLButtonElement;
  private readonly exportCsvBtn: HTMLButtonElement;
  private readonly resetTrackBtn: HTMLButtonElement;
  private readonly resetAllBtn: HTMLButtonElement;

  private readonly selectCategory: HTMLSelectElement;
  private readonly selectBrand: HTMLSelectElement;
  private readonly selectMagnet: HTMLSelectElement;
  private readonly toggleMaintOnly: HTMLInputElement;

  private readonly tableContainerEl: HTMLDivElement;

  // Modal Pista
  private readonly trackDialog: HTMLDialogElement;
  private readonly trackDialogTitle: HTMLHeadingElement;
  private readonly trackForm: HTMLFormElement;
  private readonly inputTrackName: HTMLInputElement;
  private readonly inputTrackLength: HTMLInputElement;
  private readonly inputTrackScale: HTMLInputElement;
  private readonly trackPhotoPreview: HTMLDivElement;
  private readonly inputTrackPhotoCam: HTMLInputElement;
  private readonly inputTrackPhotoGal: HTMLInputElement;
  private readonly btnRemoveTrackPhoto: HTMLButtonElement;
  private readonly btnDeleteTrack: HTMLButtonElement;
  private readonly trackFormError: HTMLParagraphElement;

  // Modal Borrar / Resetear Récords
  private readonly confirmDialog: HTMLDialogElement;
  private readonly confirmTitleEl: HTMLHeadingElement;
  private readonly confirmMessageEl: HTMLParagraphElement;
  private readonly confirmDeleteBtn: HTMLButtonElement;

  constructor(options: RecordHuntViewOptions) {
    this.container = options.container;
    this.service = options.service;
    this.onStateChanged = options.onStateChanged;

    this.renderShell();

    this.feedbackEl = this.q<HTMLDivElement>('#rh-feedback');
    this.trackSelect = this.q<HTMLSelectElement>('#rh-track-select');
    this.trackMetaEl = this.q<HTMLSpanElement>('#rh-track-meta');
    this.editTrackBtn = this.q<HTMLButtonElement>('#rh-btn-edit-track');
    this.addTrackBtn = this.q<HTMLButtonElement>('#rh-btn-add-track');
    this.exportCsvBtn = this.q<HTMLButtonElement>('#rh-btn-export-csv');
    this.resetTrackBtn = this.q<HTMLButtonElement>('#rh-btn-reset-track');
    this.resetAllBtn = this.q<HTMLButtonElement>('#rh-btn-reset-all');

    this.selectCategory = this.q<HTMLSelectElement>('#rh-filter-category');
    this.selectBrand = this.q<HTMLSelectElement>('#rh-filter-brand');
    this.selectMagnet = this.q<HTMLSelectElement>('#rh-filter-magnet');
    this.toggleMaintOnly = this.q<HTMLInputElement>('#rh-filter-maint');

    this.tableContainerEl = this.q<HTMLDivElement>('#rh-table-container');

    this.trackDialog = this.q<HTMLDialogElement>('#rh-track-dialog');
    this.trackDialogTitle = this.q<HTMLHeadingElement>('#rh-track-dialog-title');
    this.trackForm = this.q<HTMLFormElement>('#rh-track-form');
    this.inputTrackName = this.q<HTMLInputElement>('#track-field-name');
    this.inputTrackLength = this.q<HTMLInputElement>('#track-field-length');
    this.inputTrackScale = this.q<HTMLInputElement>('#track-field-scale');
    this.trackPhotoPreview = this.q<HTMLDivElement>('#track-photo-preview');
    this.inputTrackPhotoCam = this.q<HTMLInputElement>('#track-photo-camera');
    this.inputTrackPhotoGal = this.q<HTMLInputElement>('#track-photo-gallery');
    this.btnRemoveTrackPhoto = this.q<HTMLButtonElement>('#track-photo-remove');
    this.btnDeleteTrack = this.q<HTMLButtonElement>('#track-btn-delete');
    this.trackFormError = this.q<HTMLParagraphElement>('#track-form-error');

    this.confirmDialog = this.q<HTMLDialogElement>('#rh-confirm-dialog');
    this.confirmTitleEl = this.q<HTMLHeadingElement>('#rh-confirm-title');
    this.confirmMessageEl = this.q<HTMLParagraphElement>('#rh-confirm-message');
    this.confirmDeleteBtn = this.q<HTMLButtonElement>('#rh-confirm-delete');

    attachDialogLightDismiss(this.trackDialog);
    attachDialogLightDismiss(this.confirmDialog);

    this.bindEvents();
  }

  private renderShell(): void {
    this.container.innerHTML = `
      <div class="mgmt-view">
        <div class="mgmt-header">
          <div>
            <h2 class="mgmt-title">Caza Récords por Pista</h2>
            <p class="mgmt-subtitle">Clasificación histórica de vuelta rápida, diferencias y velocidad a escala.</p>
          </div>
          <div class="track-selector-bar">
            <label class="track-select-label">
              <span>Pista activa</span>
              <select id="rh-track-select" class="field-select"></select>
            </label>
            <span id="rh-track-meta" class="badge">-- m · 1:43</span>
            <button id="rh-btn-edit-track" type="button" class="btn btn-ghost btn-compact">Editar Pista</button>
            <button id="rh-btn-add-track" type="button" class="btn btn-primary btn-compact">+ Nueva Pista</button>
            <button id="rh-btn-export-csv" type="button" class="btn btn-secondary btn-compact">Exportar CSV</button>
            <button id="rh-btn-reset-track" type="button" class="btn btn-ghost btn-compact btn-danger-text">Resetear pista</button>
            <button id="rh-btn-reset-all" type="button" class="btn btn-ghost btn-compact btn-danger-text">Resetear todos los récords</button>
          </div>
        </div>

        <div id="rh-feedback" class="mgmt-feedback" role="status" aria-live="polite" hidden></div>

        <div class="filter-bar" role="region" aria-label="Filtros de récords">
          <label class="filter-field">
            <span>Categoría</span>
            <select id="rh-filter-category" class="field-select">
              <option value="">Todas</option>
            </select>
          </label>
          <label class="filter-field">
            <span>Marca</span>
            <select id="rh-filter-brand" class="field-select">
              <option value="">Todas</option>
            </select>
          </label>
          <label class="filter-field">
            <span>Imán</span>
            <select id="rh-filter-magnet" class="field-select">
              <option value="all">Todos</option>
              <option value="yes">Con imán</option>
              <option value="no">Sin imán</option>
            </select>
          </label>
          <label class="filter-toggle" for="rh-filter-maint">
            <input id="rh-filter-maint" class="toggle-switch" type="checkbox" role="switch" />
            <span>Solo mantenimiento</span>
          </label>
        </div>

        <div id="rh-table-container"></div>

        <dialog id="rh-track-dialog" class="app-dialog" closedby="any" aria-labelledby="rh-track-dialog-title">
          <div class="dialog-header">
            <h1 id="rh-track-dialog-title">Nueva Pista</h1>
            <form method="dialog">
              <button type="submit" class="btn btn-ghost btn-compact" aria-label="Cerrar diálogo">✕</button>
            </form>
          </div>
          <form id="rh-track-form" class="dialog-form">
            <div class="dialog-scroll-body">
              <div class="photo-uploader">
              <div id="track-photo-preview" class="photo-preview photo-preview-vehicle"></div>
              <div class="photo-uploader-actions">
                <label class="btn btn-secondary btn-compact file-trigger">
                  📷 Foto pista
                  <input id="track-photo-camera" type="file" accept="image/*" capture="environment" hidden />
                </label>
                <label class="btn btn-ghost btn-compact file-trigger">
                  🖼️ Fototeca
                  <input id="track-photo-gallery" type="file" accept="image/*" hidden />
                </label>
                <button id="track-photo-remove" type="button" class="btn btn-ghost btn-compact" hidden>
                  Quitar foto
                </button>
              </div>
            </div>

            <label class="field">
              <span>Nombre de la pista *</span>
              <input id="track-field-name" type="text" maxlength="64" required placeholder="Ej. Circuito GP Salón" autofocus />
            </label>

            <div class="settings-two-col">
              <label class="field">
                <span>Cuerda / Longitud (m)</span>
                <input id="track-field-length" type="number" min="0.5" max="500" step="0.01" value="${DEFAULT_TRACK_LENGTH_M}" required />
              </label>
              <label class="field">
                <span>Factor de escala (43 = 1:43, 32 = 1:32)</span>
                <input id="track-field-scale" type="number" min="1" max="200" step="1" value="${DEFAULT_TRACK_SCALE_FACTOR}" required />
              </label>
            </div>

            <p id="track-form-error" class="form-error-msg" role="alert" hidden></p>
            </div>

            <div class="dialog-footer dialog-footer-split">
              <button id="track-btn-delete" type="button" class="btn btn-ghost btn-compact btn-danger-text" hidden>
                Eliminar pista
              </button>
              <div class="dialog-footer-actions">
                <button type="button" class="btn btn-ghost btn-compact" data-close-track-dialog>Cancelar</button>
                <button type="submit" class="btn btn-primary btn-compact">Guardar Pista</button>
              </div>
            </div>
          </form>
        </dialog>

        <dialog id="rh-confirm-dialog" class="app-dialog app-dialog-sm" closedby="any" aria-labelledby="rh-confirm-title">
          <div class="dialog-header">
            <h1 id="rh-confirm-title">Borrar récord</h1>
            <form method="dialog">
              <button type="submit" class="btn btn-ghost btn-compact" aria-label="Cerrar">✕</button>
            </form>
          </div>
          <div class="settings-modal-body">
            <p id="rh-confirm-message" class="confirm-copy"></p>
          </div>
          <div class="dialog-footer dialog-footer-gap">
            <form method="dialog">
              <button type="submit" value="cancel" class="btn btn-ghost btn-compact" autofocus>Cancelar</button>
            </form>
            <button id="rh-confirm-delete" type="button" class="btn btn-danger-solid btn-compact">Borrar récord</button>
          </div>
        </dialog>
      </div>
    `;
  }

  private q<T extends HTMLElement>(selector: string): T {
    const el = this.container.querySelector<T>(selector);
    if (!el) {
      throw new Error(`Elemento DOM no encontrado en RecordHuntView: ${selector}`);
    }
    return el;
  }

  private bindEvents(): void {
    this.trackSelect.addEventListener('change', () => {
      const nextTrackId = this.trackSelect.value;
      if (!nextTrackId) {
        return;
      }
      void this.service.setActiveTrack(nextTrackId).then(() => this.onStateChanged());
    });

    this.addTrackBtn.addEventListener('click', () => {
      this.openTrackDialog(null);
    });

    this.editTrackBtn.addEventListener('click', () => {
      const active = this.getActiveTrack();
      if (active) {
        this.openTrackDialog(active);
      }
    });

    this.exportCsvBtn.addEventListener('click', () => {
      this.handleExportCsv();
    });

    this.resetTrackBtn.addEventListener('click', () => {
      const active = this.getActiveTrack();
      if (!active) {
        return;
      }
      this.openResetConfirm({
        kind: 'track',
        trackId: active.id,
        trackName: active.name,
      });
    });

    this.resetAllBtn.addEventListener('click', () => {
      this.openResetConfirm({ kind: 'all' });
    });

    this.selectCategory.addEventListener('change', () => {
      this.filterCategory = this.selectCategory.value;
      this.renderTable();
    });

    this.selectBrand.addEventListener('change', () => {
      this.filterBrand = this.selectBrand.value;
      this.renderTable();
    });

    this.selectMagnet.addEventListener('change', () => {
      const val = this.selectMagnet.value;
      this.filterMagnet = val === 'yes' || val === 'no' ? val : 'all';
      this.renderTable();
    });

    this.toggleMaintOnly.addEventListener('change', () => {
      this.filterMaintOnly = this.toggleMaintOnly.checked;
      this.renderTable();
    });

    this.tableContainerEl.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      const singleBtn = target?.closest<HTMLButtonElement>('[data-delete-record-id]');
      if (singleBtn) {
        const id = singleBtn.dataset.deleteRecordId;
        const carName = singleBtn.dataset.recordCar ?? 'este coche';
        const lapLabel = singleBtn.dataset.recordLap ?? '';
        if (id) {
          this.openResetConfirm({ kind: 'single', id, carName, lapLabel });
        }
        return;
      }

      const carBtn = target?.closest<HTMLButtonElement>('[data-clear-car-records-id]');
      if (carBtn) {
        const carId = carBtn.dataset.clearCarRecordsId;
        const carName = carBtn.dataset.clearCarName ?? 'este coche';
        if (carId) {
          this.openResetConfirm({ kind: 'car', carId, carName });
        }
      }
    });

    this.container
      .querySelector('[data-close-track-dialog]')
      ?.addEventListener('click', () => this.trackDialog.close());

    const handlePhoto = async (input: HTMLInputElement): Promise<void> => {
      const file = input.files?.[0];
      input.value = '';
      if (!file) {
        return;
      }
      try {
        this.clearTrackError();
        this.draftTrackPhoto = await compressImageFile(file, 'vehicle');
        this.renderTrackPhotoPreview();
      } catch (err) {
        this.showTrackError(err instanceof Error ? err.message : 'Error al comprimir foto.');
      }
    };

    this.inputTrackPhotoCam.addEventListener('change', () => void handlePhoto(this.inputTrackPhotoCam));
    this.inputTrackPhotoGal.addEventListener('change', () => void handlePhoto(this.inputTrackPhotoGal));
    this.btnRemoveTrackPhoto.addEventListener('click', () => {
      this.draftTrackPhoto = undefined;
      this.renderTrackPhotoPreview();
    });

    this.trackForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.handleTrackSubmit();
    });

    this.btnDeleteTrack.addEventListener('click', () => {
      void this.handleDeleteTrack();
    });

    this.confirmDeleteBtn.addEventListener('click', () => {
      void this.executeResetAction();
    });

    this.confirmDialog.addEventListener('close', () => {
      this.confirmDialog.returnValue = '';
      this.pendingReset = null;
    });
  }

  public render(state: GarageStateBundle): void {
    this.state = state;
    this.populateTrackSelector(state);
    this.populateFilters(state);
    this.renderTable();
  }

  private getActiveTrack(): Track | null {
    if (!this.state) {
      return null;
    }
    return (
      this.state.tracks.find((t) => t.id === this.state!.assignments.activeTrackId) ??
      this.state.tracks[0] ??
      null
    );
  }

  private populateTrackSelector(state: GarageStateBundle): void {
    const activeId = state.assignments.activeTrackId;
    this.trackSelect.innerHTML = state.tracks
      .map(
        (t) =>
          `<option value="${escapeHtml(t.id)}"${t.id === activeId ? ' selected' : ''}>${escapeHtml(t.name)}</option>`
      )
      .join('');

    const activeTrack = this.getActiveTrack();
    if (activeTrack) {
      this.trackMetaEl.textContent = `${activeTrack.lengthMeters.toFixed(2)} m · 1:${activeTrack.scaleFactor}`;
    }
  }

  private populateFilters(state: GarageStateBundle): void {
    const categories = extractUniqueCategories(state.cars);
    const brands = extractUniqueBrands(state.cars);

    if (this.filterCategory && !categories.includes(this.filterCategory)) {
      this.filterCategory = '';
    }
    if (this.filterBrand && !brands.includes(this.filterBrand)) {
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

    this.selectMagnet.value = this.filterMagnet;
    this.toggleMaintOnly.checked = this.filterMaintOnly;
  }

  private renderTable(): void {
    if (!this.state) {
      return;
    }
    const track = this.getActiveTrack();
    if (!track) {
      this.tableContainerEl.innerHTML = '';
      return;
    }

    const rows = buildRecordHuntTable({
      track,
      records: this.state.records,
      cars: this.state.cars,
      drivers: this.state.drivers,
      filter: {
        category: this.filterCategory || undefined,
        brand: this.filterBrand || undefined,
        hasMagnet: this.filterMagnet,
        maintenanceNeededOnly: this.filterMaintOnly,
      },
    });
    this.currentRows = rows;
    this.exportCsvBtn.disabled = rows.length === 0;

    if (rows.length === 0) {
      this.tableContainerEl.innerHTML = `
        <div class="empty-state-card">
          <p>Aún no hay récords registrados para <strong>${escapeHtml(track.name)}</strong> con los filtros actuales.</p>
          <p class="empty-state-hint">Completa vueltas en la pestaña <strong>Carrera</strong> para registrar tiempos automáticamente.</p>
        </div>
      `;
      return;
    }

    const bodyRows = rows
      .map((row) => {
        const thumb = row.car.photoDataUrl
          ? `<img class="rh-car-thumb" src="${row.car.photoDataUrl}" alt="${escapeHtml(row.car.name)}" />`
          : `<span class="rh-car-thumb rh-car-thumb-placeholder">${renderCarSilhouetteSvg('rh-car-svg')}</span>`;

        const driverHtml = row.driver
          ? `<span class="rh-driver-cell">
              <span class="driver-dorsal-mini" style="background:${escapeHtml(row.driver.badgeBg)};color:${escapeHtml(row.driver.badgeText)}">#${row.driver.number}</span>
              <span>${escapeHtml(row.driver.name)}</span>
            </span>`
          : '<span class="text-muted">—</span>';

        const lapStr = formatLapSec(row.bestLapMs);
        const gapStr = formatGapSec(row.gapToFastestMs, row.position);
        const speedStr = `${Math.round(row.scaleSpeedKmh)} km/h`;

        return `
          <tr class="${row.position === 1 ? 'rh-row-leader' : ''}">
            <th scope="row" class="rh-col-pos">
              <span class="rh-pos-badge${row.position === 1 ? ' is-first' : ''}">${row.position}º</span>
            </th>
            <td class="rh-col-car">
              <div class="rh-car-cell">
                ${thumb}
                <div class="rh-car-info">
                  <strong>${escapeHtml(row.car.name)}</strong>
                  <span class="rh-car-sub">
                    ${escapeHtml(row.car.brand || row.car.manufacturer)} · ${row.car.hasMagnet ? 'Imán' : 'Sin imán'}
                    ${row.maintenanceDue ? ' · <span class="rh-maint-flag">Mantenimiento</span>' : ''}
                  </span>
                </div>
              </div>
            </td>
            <td class="rh-col-driver">${driverHtml}</td>
            <td class="rh-col-lap"><strong>${lapStr}</strong></td>
            <td class="rh-col-gap"><span class="rh-gap-pill${row.position === 1 ? ' is-leader' : ''}">${gapStr}</span></td>
            <td class="rh-col-speed">${speedStr} <span class="rh-scale-tag">(1:${track.scaleFactor})</span></td>
            <td class="rh-col-date">${escapeHtml(formatShortDate(row.record.achievedAt))}</td>
            <td class="rh-col-actions">
              <div class="rh-row-action-group">
                <button
                  type="button"
                  class="btn btn-ghost btn-compact btn-danger-text"
                  data-delete-record-id="${escapeHtml(row.record.id)}"
                  data-record-car="${escapeHtml(row.car.name)}"
                  data-record-lap="${escapeHtml(lapStr)}"
                  title="Borrar este récord individual"
                  aria-label="Borrar récord de ${escapeHtml(row.car.name)}"
                >
                  🗑️
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-compact btn-danger-text"
                  data-clear-car-records-id="${escapeHtml(row.car.id)}"
                  data-clear-car-name="${escapeHtml(row.car.name)}"
                  title="Borrar todos los récords de este coche en todas las pistas"
                >
                  Todos coche
                </button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');

    this.tableContainerEl.innerHTML = `
      <div tabindex="0" role="region" aria-labelledby="record-hunt-caption" class="table-wrapper">
        <table class="rh-table">
          <caption id="record-hunt-caption" class="sr-only">
            Tabla de Caza Récords de ${escapeHtml(track.name)}
          </caption>
          <thead>
            <tr>
              <th scope="col">Pos</th>
              <th scope="col">Coche</th>
              <th scope="col">Piloto</th>
              <th scope="col">Mejor vuelta</th>
              <th scope="col">Diferencia</th>
              <th scope="col">Vel. a escala</th>
              <th scope="col">Fecha</th>
              <th scope="col">Acción</th>
            </tr>
          </thead>
          <tbody>
            ${bodyRows}
          </tbody>
        </table>
      </div>
    `;
  }

  private openTrackDialog(track: Track | null): void {
    this.editingTrackId = track ? track.id : null;
    this.draftTrackPhoto = track?.photoDataUrl;
    this.trackDialogTitle.textContent = track ? 'Editar Pista' : 'Nueva Pista';

    this.inputTrackName.value = track?.name ?? '';
    this.inputTrackLength.value = String(track?.lengthMeters ?? DEFAULT_TRACK_LENGTH_M);
    this.inputTrackScale.value = String(track?.scaleFactor ?? DEFAULT_TRACK_SCALE_FACTOR);

    const canDelete = Boolean(track && (this.state?.tracks.length ?? 0) > 1);
    this.btnDeleteTrack.hidden = !canDelete;

    this.clearTrackError();
    this.renderTrackPhotoPreview();
    this.trackDialog.showModal();
  }

  private renderTrackPhotoPreview(): void {
    if (this.draftTrackPhoto) {
      this.trackPhotoPreview.innerHTML = `<img src="${this.draftTrackPhoto}" alt="Foto de la pista" />`;
      this.btnRemoveTrackPhoto.hidden = false;
    } else {
      this.trackPhotoPreview.innerHTML = `<span class="track-photo-placeholder">Circuito</span>`;
      this.btnRemoveTrackPhoto.hidden = true;
    }
  }

  private async handleTrackSubmit(): Promise<void> {
    const name = this.inputTrackName.value.trim();
    if (!name) {
      this.showTrackError('Introduce el nombre de la pista.');
      return;
    }
    const lengthMeters = Number(this.inputTrackLength.value);
    const scaleFactor = Number(this.inputTrackScale.value);

    try {
      if (this.editingTrackId) {
        await this.service.updateTrack(this.editingTrackId, {
          name,
          lengthMeters,
          scaleFactor,
          photoDataUrl: this.draftTrackPhoto,
        });
        this.showFeedback(`Pista "${name}" actualizada.`, 'success');
      } else {
        const created = await this.service.createTrack({
          name,
          lengthMeters,
          scaleFactor,
          photoDataUrl: this.draftTrackPhoto,
        });
        await this.service.setActiveTrack(created.id);
        this.showFeedback(`Pista "${name}" creada y activada.`, 'success');
      }
      this.trackDialog.close();
      await this.onStateChanged();
    } catch (err) {
      this.showTrackError(err instanceof Error ? err.message : 'No se pudo guardar la pista.');
    }
  }

  private async handleDeleteTrack(): Promise<void> {
    if (!this.editingTrackId) {
      return;
    }
    try {
      await this.service.deleteTrack(this.editingTrackId);
      this.trackDialog.close();
      this.showFeedback('Pista eliminada.', 'success');
      await this.onStateChanged();
    } catch (err) {
      this.showTrackError(err instanceof Error ? err.message : 'No se pudo eliminar la pista.');
    }
  }

  private handleExportCsv(): void {
    const track = this.getActiveTrack();
    if (!track || this.currentRows.length === 0) {
      this.showFeedback('No hay récords en la vista actual para exportar.', 'error');
      return;
    }
    const csv = exportRecordHuntToCsv(track, this.currentRows);
    const stamp = new Date().toISOString().slice(0, 10);
    downloadCsv(`caza-records-${track.name}-${stamp}.csv`, csv);
    this.showFeedback(`CSV de Caza Récords para "${track.name}" descargado.`, 'success');
  }

  private openResetConfirm(action: PendingResetAction): void {
    this.pendingReset = action;
    switch (action.kind) {
      case 'single':
        this.confirmTitleEl.textContent = 'Borrar récord individual';
        this.confirmMessageEl.textContent = `¿Borrar el récord de ${action.lapLabel} de "${action.carName}" en esta pista? Esta acción es útil para limpiar tiempos falsos por accidente.`;
        this.confirmDeleteBtn.textContent = 'Borrar récord';
        break;
      case 'car':
        this.confirmTitleEl.textContent = 'Borrar récords del coche';
        this.confirmMessageEl.textContent = `¿Borrar todos los récords de "${action.carName}" en todas las pistas? El coche, sus fotos y su contador de vueltas permanecerán intactos.`;
        this.confirmDeleteBtn.textContent = 'Borrar récords del coche';
        break;
      case 'track':
        this.confirmTitleEl.textContent = 'Resetear pista actual';
        this.confirmMessageEl.textContent = `¿Vaciar todos los récords registrados en la pista "${action.trackName}"? La pista, los coches, los pilotos y los campeonatos se conservarán intactos.`;
        this.confirmDeleteBtn.textContent = 'Resetear pista';
        break;
      case 'all':
        this.confirmTitleEl.textContent = 'Resetear todos los récords';
        this.confirmMessageEl.textContent =
          '¿Vaciar la tabla histórica de récords de TODAS las pistas? Todos los coches, fotos, pilotos, pistas y campeonatos permanecerán intactos.';
        this.confirmDeleteBtn.textContent = 'Resetear todos los récords';
        break;
    }
    this.confirmDialog.showModal();
  }

  private async executeResetAction(): Promise<void> {
    const target = this.pendingReset;
    if (!target) {
      return;
    }
    try {
      if (target.kind === 'single') {
        await this.service.deleteRecord(target.id);
        this.showFeedback(`Récord de "${target.carName}" borrado.`, 'success');
      } else if (target.kind === 'car') {
        await this.service.clearCarRecords(target.carId);
        this.showFeedback(
          `Todos los récords de "${target.carName}" han sido borrados.`,
          'success'
        );
      } else if (target.kind === 'track') {
        await this.service.clearTrackRecords(target.trackId);
        this.showFeedback(`Récords de la pista "${target.trackName}" reseteados.`, 'success');
      } else {
        await this.service.clearAllRecords();
        this.showFeedback(
          'Todos los récords históricos han sido reseteados (garaje y torneos intactos).',
          'success'
        );
      }
      this.confirmDialog.close();
      await this.onStateChanged();
    } catch (err) {
      this.confirmDialog.close();
      this.showFeedback(
        err instanceof Error ? err.message : 'No se pudieron borrar los récords.',
        'error'
      );
    }
  }

  private showFeedback(message: string, kind: 'success' | 'error'): void {
    this.feedbackEl.textContent = message;
    this.feedbackEl.className = `mgmt-feedback is-${kind}`;
    this.feedbackEl.hidden = false;
  }

  private showTrackError(message: string): void {
    this.trackFormError.textContent = message;
    this.trackFormError.hidden = false;
  }

  private clearTrackError(): void {
    this.trackFormError.textContent = '';
    this.trackFormError.hidden = true;
  }

  public destroy(): void {
    this.container.innerHTML = '';
  }
}
