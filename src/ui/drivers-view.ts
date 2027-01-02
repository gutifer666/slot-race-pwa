import type { GarageService, GarageStateBundle } from '../core/garage-service';
import type { Driver } from '../core/garage-types';
import { attachDialogLightDismiss, compressImageFile, escapeHtml } from './image-utils';

export interface DriversViewOptions {
  container: HTMLElement;
  service: GarageService;
  onStateChanged: () => Promise<void>;
}

const BADGE_PRESETS = [
  { label: 'Cian', bg: '#0ea5e9', text: '#031522' },
  { label: 'Naranja', bg: '#fb923c', text: '#1f0d02' },
  { label: 'Rojo F1', bg: '#ef4444', text: '#ffffff' },
  { label: 'Verde', bg: '#22c55e', text: '#042410' },
  { label: 'Amarillo', bg: '#facc15', text: '#1f1600' },
  { label: 'Púrpura', bg: '#a855f7', text: '#ffffff' },
] as const;

/**
 * Vista CRUD de Pilotos: dorsales personalizados con colores, avatar comprimido
 * y estadísticas acumuladas de vueltas, carreras y victorias.
 */
export class DriversView {
  private readonly container: HTMLElement;
  private readonly service: GarageService;
  private readonly onStateChanged: () => Promise<void>;

  private state: GarageStateBundle | null = null;
  private editingDriverId: string | null = null;
  private draftAvatarDataUrl: string | undefined = undefined;
  private pendingDeleteDriver: { id: string; name: string } | null = null;

  private readonly feedbackEl: HTMLDivElement;
  private readonly addBtn: HTMLButtonElement;
  private readonly gridEl: HTMLDivElement;

  private readonly driverDialog: HTMLDialogElement;
  private readonly driverDialogTitle: HTMLHeadingElement;
  private readonly driverForm: HTMLFormElement;
  private readonly inputName: HTMLInputElement;
  private readonly inputShortCode: HTMLInputElement;
  private readonly inputNumber: HTMLInputElement;
  private readonly inputBadgeBg: HTMLInputElement;
  private readonly inputBadgeText: HTMLInputElement;
  private readonly badgePreviewEl: HTMLDivElement;
  private readonly presetsContainer: HTMLDivElement;
  private readonly avatarPreviewEl: HTMLDivElement;
  private readonly inputAvatarCamera: HTMLInputElement;
  private readonly inputAvatarGallery: HTMLInputElement;
  private readonly btnRemoveAvatar: HTMLButtonElement;
  private readonly formErrorEl: HTMLParagraphElement;

  private readonly confirmDialog: HTMLDialogElement;
  private readonly confirmMessageEl: HTMLParagraphElement;
  private readonly confirmDeleteBtn: HTMLButtonElement;

  constructor(options: DriversViewOptions) {
    this.container = options.container;
    this.service = options.service;
    this.onStateChanged = options.onStateChanged;

    this.renderShell();

    this.feedbackEl = this.q<HTMLDivElement>('#drivers-feedback');
    this.addBtn = this.q<HTMLButtonElement>('#drivers-btn-add');
    this.gridEl = this.q<HTMLDivElement>('#drivers-cards-grid');

    this.driverDialog = this.q<HTMLDialogElement>('#driver-edit-dialog');
    this.driverDialogTitle = this.q<HTMLHeadingElement>('#driver-dialog-title');
    this.driverForm = this.q<HTMLFormElement>('#driver-edit-form');
    this.inputName = this.q<HTMLInputElement>('#driver-field-name');
    this.inputShortCode = this.q<HTMLInputElement>('#driver-field-code');
    this.inputNumber = this.q<HTMLInputElement>('#driver-field-number');
    this.inputBadgeBg = this.q<HTMLInputElement>('#driver-field-bg');
    this.inputBadgeText = this.q<HTMLInputElement>('#driver-field-text');
    this.badgePreviewEl = this.q<HTMLDivElement>('#driver-badge-preview');
    this.presetsContainer = this.q<HTMLDivElement>('#driver-color-presets');
    this.avatarPreviewEl = this.q<HTMLDivElement>('#driver-avatar-preview');
    this.inputAvatarCamera = this.q<HTMLInputElement>('#driver-avatar-camera');
    this.inputAvatarGallery = this.q<HTMLInputElement>('#driver-avatar-gallery');
    this.btnRemoveAvatar = this.q<HTMLButtonElement>('#driver-avatar-remove');
    this.formErrorEl = this.q<HTMLParagraphElement>('#driver-form-error');

    this.confirmDialog = this.q<HTMLDialogElement>('#driver-confirm-dialog');
    this.confirmMessageEl = this.q<HTMLParagraphElement>('#driver-confirm-message');
    this.confirmDeleteBtn = this.q<HTMLButtonElement>('#driver-confirm-delete');

    attachDialogLightDismiss(this.driverDialog);
    attachDialogLightDismiss(this.confirmDialog);

    this.bindEvents();
  }

  private renderShell(): void {
    const presetButtons = BADGE_PRESETS.map(
      (p) =>
        `<button type="button" class="color-preset-btn" data-bg="${p.bg}" data-text="${p.text}" style="background:${p.bg};color:${p.text}">${p.label}</button>`
    ).join('');

    this.container.innerHTML = `
      <div class="mgmt-view">
        <div class="mgmt-header">
          <div>
            <h2 class="mgmt-title">Pilotos</h2>
            <p class="mgmt-subtitle">Personaliza dorsales, colores, avatares y consulta el palmarés acumulado.</p>
          </div>
          <div class="mgmt-actions">
            <button id="drivers-btn-add" type="button" class="btn btn-primary btn-compact">+ Añadir Piloto</button>
          </div>
        </div>

        <div id="drivers-feedback" class="mgmt-feedback" role="status" aria-live="polite" hidden></div>

        <div id="drivers-cards-grid" class="entity-grid entity-grid-drivers"></div>

        <dialog id="driver-edit-dialog" class="app-dialog" closedby="any" aria-labelledby="driver-dialog-title">
          <div class="dialog-header">
            <h1 id="driver-dialog-title">Añadir Piloto</h1>
            <form method="dialog">
              <button type="submit" class="btn btn-ghost btn-compact" aria-label="Cerrar diálogo">✕</button>
            </form>
          </div>
          <form id="driver-edit-form" class="dialog-form">
            <div class="dialog-scroll-body">
              <div class="photo-uploader">
              <div id="driver-avatar-preview" class="photo-preview photo-preview-avatar"></div>
              <div class="photo-uploader-actions">
                <label class="btn btn-secondary btn-compact file-trigger">
                  📷 Hacer foto
                  <input id="driver-avatar-camera" type="file" accept="image/*" capture="environment" hidden />
                </label>
                <label class="btn btn-ghost btn-compact file-trigger">
                  🖼️ Fototeca
                  <input id="driver-avatar-gallery" type="file" accept="image/*" hidden />
                </label>
                <button id="driver-avatar-remove" type="button" class="btn btn-ghost btn-compact" hidden>
                  Quitar foto
                </button>
                <span class="photo-hint">Avatar optimizado a máx. 240×240</span>
              </div>
            </div>

            <label class="field">
              <span>Nombre del piloto *</span>
              <input id="driver-field-name" type="text" maxlength="48" required placeholder="Ej. Fernando, Piloto 1" autofocus />
            </label>

            <div class="settings-two-col">
              <label class="field">
                <span>Código corto (máx. 3 letras)</span>
                <input id="driver-field-code" type="text" maxlength="3" placeholder="ALO" />
              </label>
              <label class="field">
                <span>Dorsal (1–999)</span>
                <input id="driver-field-number" type="number" min="1" max="999" step="1" value="1" required />
              </label>
            </div>

            <div class="dorsal-style-box">
              <div class="dorsal-style-top">
                <div class="settings-two-col">
                  <label class="field">
                    <span>Color fondo dorsal</span>
                    <input id="driver-field-bg" type="color" class="color-input" value="#0ea5e9" />
                  </label>
                  <label class="field">
                    <span>Color texto dorsal</span>
                    <input id="driver-field-text" type="color" class="color-input" value="#031522" />
                  </label>
                </div>
                <div id="driver-badge-preview" class="dorsal-preview-wrap"></div>
              </div>
              <div id="driver-color-presets" class="color-presets-row">${presetButtons}</div>
            </div>

            <p id="driver-form-error" class="form-error-msg" role="alert" hidden></p>
            </div>

            <div class="dialog-footer dialog-footer-gap">
              <button type="button" class="btn btn-ghost btn-compact" data-close-driver-dialog>Cancelar</button>
              <button type="submit" class="btn btn-primary btn-compact">Guardar Piloto</button>
            </div>
          </form>
        </dialog>

        <dialog id="driver-confirm-dialog" class="app-dialog app-dialog-sm" closedby="any" aria-labelledby="driver-confirm-title">
          <div class="dialog-header">
            <h1 id="driver-confirm-title">Eliminar piloto</h1>
            <form method="dialog">
              <button type="submit" class="btn btn-ghost btn-compact" aria-label="Cerrar">✕</button>
            </form>
          </div>
          <div class="settings-modal-body">
            <p id="driver-confirm-message" class="confirm-copy"></p>
          </div>
          <div class="dialog-footer dialog-footer-gap">
            <form method="dialog">
              <button type="submit" value="cancel" class="btn btn-ghost btn-compact" autofocus>Cancelar</button>
            </form>
            <button id="driver-confirm-delete" type="button" class="btn btn-danger-solid btn-compact">Eliminar</button>
          </div>
        </dialog>
      </div>
    `;
  }

  private q<T extends HTMLElement>(selector: string): T {
    const el = this.container.querySelector<T>(selector);
    if (!el) {
      throw new Error(`Elemento DOM no encontrado en DriversView: ${selector}`);
    }
    return el;
  }

  private bindEvents(): void {
    this.addBtn.addEventListener('click', () => {
      this.openDriverDialog(null);
    });

    this.gridEl.addEventListener('click', (event) => {
      const btn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>(
        '[data-driver-action]'
      );
      if (!btn || !this.state) {
        return;
      }
      const action = btn.dataset.driverAction;
      const driverId = btn.dataset.driverId;
      const driver = this.state.drivers.find((d) => d.id === driverId);
      if (!driver) {
        return;
      }

      if (action === 'edit') {
        this.openDriverDialog(driver);
      } else if (action === 'delete') {
        this.pendingDeleteDriver = { id: driver.id, name: driver.name };
        this.confirmMessageEl.textContent = `¿Eliminar al piloto "${driver.name}" (#${driver.number})? Si estaba asignado a un carril, se reasignará automáticamente.`;
        this.confirmDialog.showModal();
      }
    });

    this.container
      .querySelector('[data-close-driver-dialog]')
      ?.addEventListener('click', () => this.driverDialog.close());

    const syncPreview = (): void => {
      this.renderBadgePreview();
      if (!this.draftAvatarDataUrl) {
        this.renderAvatarPreview();
      }
    };
    this.inputShortCode.addEventListener('input', syncPreview);
    this.inputNumber.addEventListener('input', syncPreview);
    this.inputBadgeBg.addEventListener('input', syncPreview);
    this.inputBadgeText.addEventListener('input', syncPreview);

    this.presetsContainer.addEventListener('click', (event) => {
      const btn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('.color-preset-btn');
      if (!btn) {
        return;
      }
      if (btn.dataset.bg) {
        this.inputBadgeBg.value = btn.dataset.bg;
      }
      if (btn.dataset.text) {
        this.inputBadgeText.value = btn.dataset.text;
      }
      syncPreview();
    });

    const handleAvatarSelect = async (input: HTMLInputElement): Promise<void> => {
      const file = input.files?.[0];
      input.value = '';
      if (!file) {
        return;
      }
      try {
        this.clearFormError();
        this.draftAvatarDataUrl = await compressImageFile(file, 'avatar');
        this.renderAvatarPreview();
      } catch (err) {
        this.showFormError(
          err instanceof Error ? err.message : 'No se pudo procesar el avatar.'
        );
      }
    };

    this.inputAvatarCamera.addEventListener('change', () => {
      void handleAvatarSelect(this.inputAvatarCamera);
    });
    this.inputAvatarGallery.addEventListener('change', () => {
      void handleAvatarSelect(this.inputAvatarGallery);
    });
    this.btnRemoveAvatar.addEventListener('click', () => {
      this.draftAvatarDataUrl = undefined;
      this.renderAvatarPreview();
    });

    this.driverForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.handleSubmit();
    });

    this.confirmDeleteBtn.addEventListener('click', () => {
      void this.executeDelete();
    });

    this.confirmDialog.addEventListener('close', () => {
      this.confirmDialog.returnValue = '';
      this.pendingDeleteDriver = null;
    });
  }

  public render(state: GarageStateBundle): void {
    this.state = state;
    const canDelete = state.drivers.length > 1;

    this.gridEl.innerHTML = state.drivers
      .map((driver) => {
        const avatarHtml = driver.avatarDataUrl
          ? `<img class="driver-avatar-img" src="${driver.avatarDataUrl}" alt="${escapeHtml(driver.name)}" />`
          : `<span class="driver-avatar-fallback" style="background:${escapeHtml(driver.badgeBg)};color:${escapeHtml(driver.badgeText)}">${escapeHtml(driver.shortCode)}</span>`;

        return `
          <article class="entity-card driver-card">
            <div class="driver-card-top">
              <div class="driver-identity">
                ${avatarHtml}
                <div class="driver-title-group">
                  <h3>${escapeHtml(driver.name)}</h3>
                  <span class="driver-dorsal-pill" style="background:${escapeHtml(driver.badgeBg)};color:${escapeHtml(driver.badgeText)}">
                    #${driver.number} · ${escapeHtml(driver.shortCode)}
                  </span>
                </div>
              </div>
            </div>

            <div class="driver-stats-grid">
              <div class="driver-stat">
                <span class="driver-stat-val">${driver.totalLaps}</span>
                <span class="driver-stat-lbl">Vueltas</span>
              </div>
              <div class="driver-stat">
                <span class="driver-stat-val">${driver.totalRaces}</span>
                <span class="driver-stat-lbl">Carreras</span>
              </div>
              <div class="driver-stat">
                <span class="driver-stat-val">${driver.wins}</span>
                <span class="driver-stat-lbl">Victorias</span>
              </div>
            </div>

            <div class="entity-card-actions">
              <button type="button" class="btn btn-ghost btn-compact" data-driver-action="edit" data-driver-id="${escapeHtml(driver.id)}">
                Editar
              </button>
              <button type="button" class="btn btn-ghost btn-compact btn-danger-text" data-driver-action="delete" data-driver-id="${escapeHtml(driver.id)}"${canDelete ? '' : ' disabled'}>
                Eliminar
              </button>
            </div>
          </article>
        `;
      })
      .join('');
  }

  private openDriverDialog(driver: Driver | null): void {
    this.editingDriverId = driver ? driver.id : null;
    this.draftAvatarDataUrl = driver?.avatarDataUrl;
    this.driverDialogTitle.textContent = driver ? 'Editar Piloto' : 'Añadir Piloto';

    const nextSuggestedNumber =
      driver?.number ?? ((this.state?.drivers.length ?? 0) + 1);

    this.inputName.value = driver?.name ?? '';
    this.inputShortCode.value = driver?.shortCode ?? '';
    this.inputNumber.value = String(nextSuggestedNumber);
    this.inputBadgeBg.value = driver?.badgeBg ?? '#0ea5e9';
    this.inputBadgeText.value = driver?.badgeText ?? '#031522';

    this.clearFormError();
    this.renderBadgePreview();
    this.renderAvatarPreview();
    this.driverDialog.showModal();
  }

  private renderBadgePreview(): void {
    const num = Math.max(1, Math.min(999, Math.round(Number(this.inputNumber.value) || 1)));
    const code = (this.inputShortCode.value.trim() || 'DRV').toUpperCase().slice(0, 3);
    const bg = this.inputBadgeBg.value;
    const text = this.inputBadgeText.value;
    this.badgePreviewEl.innerHTML = `
      <span class="driver-dorsal-pill driver-dorsal-lg" style="background:${escapeHtml(bg)};color:${escapeHtml(text)}">
        #${num} · ${escapeHtml(code)}
      </span>
    `;
  }

  private renderAvatarPreview(): void {
    if (this.draftAvatarDataUrl) {
      this.avatarPreviewEl.innerHTML = `<img src="${this.draftAvatarDataUrl}" alt="Vista previa del avatar" />`;
      this.btnRemoveAvatar.hidden = false;
    } else {
      const code = (this.inputShortCode.value.trim() || 'P').toUpperCase().slice(0, 3);
      const bg = this.inputBadgeBg.value;
      const text = this.inputBadgeText.value;
      this.avatarPreviewEl.innerHTML = `<span class="driver-avatar-fallback driver-avatar-lg" style="background:${escapeHtml(bg)};color:${escapeHtml(text)}">${escapeHtml(code)}</span>`;
      this.btnRemoveAvatar.hidden = true;
    }
  }

  private async handleSubmit(): Promise<void> {
    const name = this.inputName.value.trim();
    if (!name) {
      this.showFormError('El nombre del piloto es obligatorio.');
      return;
    }
    const payload = {
      name,
      shortCode: this.inputShortCode.value.trim() || undefined,
      number: Number(this.inputNumber.value) || 1,
      badgeBg: this.inputBadgeBg.value,
      badgeText: this.inputBadgeText.value,
      avatarDataUrl: this.draftAvatarDataUrl,
    };

    try {
      if (this.editingDriverId) {
        await this.service.updateDriver(this.editingDriverId, payload);
        this.showFeedback(`Piloto "${name}" actualizado.`, 'success');
      } else {
        await this.service.createDriver(payload);
        this.showFeedback(`Piloto "${name}" añadido.`, 'success');
      }
      this.driverDialog.close();
      await this.onStateChanged();
    } catch (err) {
      this.showFormError(err instanceof Error ? err.message : 'No se pudo guardar el piloto.');
    }
  }

  private async executeDelete(): Promise<void> {
    const target = this.pendingDeleteDriver;
    if (!target) {
      return;
    }
    try {
      await this.service.deleteDriver(target.id);
      this.confirmDialog.close();
      this.showFeedback(`Piloto "${target.name}" eliminado.`, 'success');
      await this.onStateChanged();
    } catch (err) {
      this.confirmDialog.close();
      this.showFeedback(
        err instanceof Error ? err.message : 'No se pudo eliminar el piloto.',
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
