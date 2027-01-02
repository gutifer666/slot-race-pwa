import {
  computeChampionshipStandings,
  isChampionshipCompleted,
  parsePointsTable,
} from '../core/championship-engine';
import {
  DEFAULT_FASTEST_LAP_BONUS,
  SCORING_PRESETS,
  type Championship,
  type SavedRaceRecord,
  type ScoringPresetId,
} from '../core/championship-types';
import {
  exportChampionshipStandingsToCsv,
  exportRaceToCsv,
} from '../core/csv-exporter';
import type { GarageService, GarageStateBundle } from '../core/garage-service';
import type { Car, Driver } from '../core/garage-types';
import { downloadCsv } from './csv-download';
import { attachDialogLightDismiss, escapeHtml } from './image-utils';

export interface ChampionshipsViewOptions {
  container: HTMLElement;
  service: GarageService;
  onStateChanged: () => Promise<void>;
}

type ConfirmAction =
  | { kind: 'delete-championship'; championshipId: string; name: string }
  | {
      kind: 'remove-round';
      championshipId: string;
      raceId: string;
      roundIndex: number;
      trackName: string;
    }
  | { kind: 'delete-race'; raceId: string; label: string };

function formatLapSec(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) {
    return '—';
  }
  return `${(ms / 1000).toFixed(2)} s`;
}

function formatDateTime(ts: number): string {
  try {
    return new Intl.DateTimeFormat('es-ES', {
      day: '2-digit',
      month: 'short',
      year: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 16).replace('T', ' ');
  }
}

/**
 * Vista de la pestaña «Torneos»: creación y gestión de campeonatos por puntos,
 * tabla de clasificación, rondas disputadas, historial reciente y exportación CSV.
 */
export class ChampionshipsView {
  private readonly container: HTMLElement;
  private readonly service: GarageService;
  private readonly onStateChanged: () => Promise<void>;

  private state: GarageStateBundle | null = null;
  private selectedChampionshipId: string | null = null;
  private pendingConfirm: ConfirmAction | null = null;

  private readonly feedbackEl: HTMLDivElement;
  private readonly newChampBtn: HTMLButtonElement;
  private readonly champListEl: HTMLDivElement;
  private readonly champDetailEl: HTMLDivElement;
  private readonly raceHistoryEl: HTMLDivElement;

  // Modal Nuevo Campeonato
  private readonly createDialog: HTMLDialogElement;
  private readonly createForm: HTMLFormElement;
  private readonly inputName: HTMLInputElement;
  private readonly participantsListEl: HTMLDivElement;
  private readonly toggleOpenRounds: HTMLInputElement;
  private readonly inputTargetRounds: HTMLInputElement;
  private readonly selectPreset: HTMLSelectElement;
  private readonly customPointsField: HTMLLabelElement;
  private readonly inputCustomPoints: HTMLInputElement;
  private readonly inputFastestBonus: HTMLInputElement;
  private readonly createFormError: HTMLParagraphElement;

  // Modal Confirmación
  private readonly confirmDialog: HTMLDialogElement;
  private readonly confirmTitleEl: HTMLHeadingElement;
  private readonly confirmMessageEl: HTMLParagraphElement;
  private readonly confirmAcceptBtn: HTMLButtonElement;

  constructor(options: ChampionshipsViewOptions) {
    this.container = options.container;
    this.service = options.service;
    this.onStateChanged = options.onStateChanged;

    this.renderShell();

    this.feedbackEl = this.q<HTMLDivElement>('#champ-feedback');
    this.newChampBtn = this.q<HTMLButtonElement>('#champ-btn-new');
    this.champListEl = this.q<HTMLDivElement>('#champ-list');
    this.champDetailEl = this.q<HTMLDivElement>('#champ-detail');
    this.raceHistoryEl = this.q<HTMLDivElement>('#champ-race-history');

    this.createDialog = this.q<HTMLDialogElement>('#champ-create-dialog');
    this.createForm = this.q<HTMLFormElement>('#champ-create-form');
    this.inputName = this.q<HTMLInputElement>('#champ-field-name');
    this.participantsListEl = this.q<HTMLDivElement>('#champ-field-participants');
    this.toggleOpenRounds = this.q<HTMLInputElement>('#champ-field-open-rounds');
    this.inputTargetRounds = this.q<HTMLInputElement>('#champ-field-target-rounds');
    this.selectPreset = this.q<HTMLSelectElement>('#champ-field-preset');
    this.customPointsField = this.q<HTMLLabelElement>('#champ-custom-points-field');
    this.inputCustomPoints = this.q<HTMLInputElement>('#champ-field-custom-points');
    this.inputFastestBonus = this.q<HTMLInputElement>('#champ-field-fastest-bonus');
    this.createFormError = this.q<HTMLParagraphElement>('#champ-form-error');

    this.confirmDialog = this.q<HTMLDialogElement>('#champ-confirm-dialog');
    this.confirmTitleEl = this.q<HTMLHeadingElement>('#champ-confirm-title');
    this.confirmMessageEl = this.q<HTMLParagraphElement>('#champ-confirm-message');
    this.confirmAcceptBtn = this.q<HTMLButtonElement>('#champ-confirm-accept');

    attachDialogLightDismiss(this.createDialog);
    attachDialogLightDismiss(this.confirmDialog);

    this.bindEvents();
  }

  private renderShell(): void {
    const presetOptions = SCORING_PRESETS.map(
      (preset) => `<option value="${escapeHtml(preset.id)}">${escapeHtml(preset.label)}</option>`
    ).join('');

    this.container.innerHTML = `
      <div class="mgmt-view">
        <div class="mgmt-header">
          <div>
            <h2 class="mgmt-title">Torneos y Campeonatos</h2>
            <p class="mgmt-subtitle">Ligas por puntos, rondas registradas, historial de carreras y actas CSV.</p>
          </div>
          <div class="mgmt-actions">
            <button id="champ-btn-new" type="button" class="btn btn-primary btn-compact">+ Nuevo Campeonato</button>
          </div>
        </div>

        <div id="champ-feedback" class="mgmt-feedback" role="status" aria-live="polite" hidden></div>

        <div class="champ-workspace">
          <aside class="champ-sidebar" aria-label="Lista de campeonatos">
            <h3 class="champ-section-heading">Campeonatos</h3>
            <div id="champ-list" class="champ-list"></div>
          </aside>

          <section id="champ-detail" class="champ-detail" aria-label="Detalle del campeonato"></section>
        </div>

        <section class="champ-history-section" aria-label="Historial reciente de carreras">
          <div class="champ-history-header">
            <div>
              <h3 class="champ-section-heading">Historial reciente de carreras</h3>
              <p class="mgmt-subtitle">Todas las carreras oficiales finalizadas (Modo Pruebas excluido).</p>
            </div>
          </div>
          <div id="champ-race-history"></div>
        </section>

        <dialog id="champ-create-dialog" class="app-dialog" closedby="any" aria-labelledby="champ-create-title">
          <div class="dialog-header">
            <h1 id="champ-create-title">Nuevo Campeonato</h1>
            <form method="dialog">
              <button type="submit" class="btn btn-ghost btn-compact" aria-label="Cerrar">✕</button>
            </form>
          </div>
          <form id="champ-create-form" class="dialog-form">
            <div class="dialog-scroll-body">
              <label class="field">
                <span>Nombre del campeonato *</span>
                <input id="champ-field-name" type="text" maxlength="64" required placeholder="Ej. Copa Salón Primavera" autofocus />
              </label>

              <fieldset class="champ-fieldset">
                <legend>Pilotos participantes *</legend>
                <div id="champ-field-participants" class="champ-participants-grid"></div>
              </fieldset>

              <div class="settings-two-col">
                <label class="toggle-row" for="champ-field-open-rounds">
                  <span class="toggle-copy">
                    <span class="toggle-title">Torneo abierto</span>
                    <span class="toggle-hint">Sin límite fijo de rondas</span>
                  </span>
                  <input id="champ-field-open-rounds" class="toggle-switch" type="checkbox" role="switch" />
                </label>

                <label class="field">
                  <span>Número de rondas</span>
                  <input id="champ-field-target-rounds" type="number" min="1" max="100" step="1" value="5" />
                </label>
              </div>

              <div class="settings-two-col">
                <label class="field">
                  <span>Baremo de puntos</span>
                  <select id="champ-field-preset" class="field-select">
                    ${presetOptions}
                  </select>
                </label>

                <label class="field">
                  <span>Bono vuelta rápida (pts)</span>
                  <input id="champ-field-fastest-bonus" type="number" min="0" max="20" step="0.5" value="${DEFAULT_FASTEST_LAP_BONUS}" />
                </label>
              </div>

              <label id="champ-custom-points-field" class="field" hidden>
                <span>Puntos personalizados (separados por comas, 1º, 2º, 3º…)</span>
                <input id="champ-field-custom-points" type="text" placeholder="Ej. 12, 8, 5, 3, 1" value="12, 8, 5, 3" />
              </label>

              <p id="champ-form-error" class="form-error-msg" role="alert" hidden></p>
            </div>

            <div class="dialog-footer dialog-footer-gap">
              <button type="button" class="btn btn-ghost btn-compact" data-close-champ-dialog>Cancelar</button>
              <button type="submit" class="btn btn-primary btn-compact">Crear Campeonato</button>
            </div>
          </form>
        </dialog>

        <dialog id="champ-confirm-dialog" class="app-dialog app-dialog-sm" closedby="any" aria-labelledby="champ-confirm-title">
          <div class="dialog-header">
            <h1 id="champ-confirm-title">Confirmar acción</h1>
            <form method="dialog">
              <button type="submit" class="btn btn-ghost btn-compact" aria-label="Cerrar">✕</button>
            </form>
          </div>
          <div class="settings-modal-body">
            <p id="champ-confirm-message" class="confirm-copy"></p>
          </div>
          <div class="dialog-footer dialog-footer-gap">
            <form method="dialog">
              <button type="submit" value="cancel" class="btn btn-ghost btn-compact" autofocus>Cancelar</button>
            </form>
            <button id="champ-confirm-accept" type="button" class="btn btn-danger-solid btn-compact">Confirmar</button>
          </div>
        </dialog>
      </div>
    `;
  }

  private q<T extends HTMLElement>(selector: string): T {
    const el = this.container.querySelector<T>(selector);
    if (!el) {
      throw new Error(`Elemento DOM no encontrado en ChampionshipsView: ${selector}`);
    }
    return el;
  }

  private bindEvents(): void {
    this.newChampBtn.addEventListener('click', () => {
      this.openCreateDialog();
    });

    this.container
      .querySelector('[data-close-champ-dialog]')
      ?.addEventListener('click', () => this.createDialog.close());

    this.toggleOpenRounds.addEventListener('change', () => {
      this.inputTargetRounds.disabled = this.toggleOpenRounds.checked;
    });

    this.selectPreset.addEventListener('change', () => {
      const preset = this.selectPreset.value as ScoringPresetId;
      this.customPointsField.hidden = preset !== 'custom';
    });

    this.createForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.handleCreateSubmit();
    });

    this.champListEl.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      const deleteBtn = target?.closest<HTMLButtonElement>('[data-delete-champ-id]');
      if (deleteBtn && this.state) {
        const id = deleteBtn.dataset.deleteChampId;
        const champ = this.state.championships.find((c) => c.id === id);
        if (champ) {
          this.openConfirm({
            kind: 'delete-championship',
            championshipId: champ.id,
            name: champ.name,
          });
        }
        return;
      }

      const selectBtn = target?.closest<HTMLElement>('[data-select-champ-id]');
      if (selectBtn) {
        const id = selectBtn.dataset.selectChampId;
        if (id) {
          this.selectedChampionshipId = id;
          this.renderList();
          this.renderDetail();
        }
      }
    });

    this.champDetailEl.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      if (!target || !this.state) {
        return;
      }

      const exportStandingsBtn = target.closest<HTMLButtonElement>('[data-export-standings-csv]');
      if (exportStandingsBtn) {
        const champ = this.getSelectedChampionship();
        if (champ) {
          this.exportStandingsCsv(champ);
        }
        return;
      }

      const exportRoundCsvBtn = target.closest<HTMLButtonElement>('[data-round-csv-race-id]');
      if (exportRoundCsvBtn) {
        const raceId = exportRoundCsvBtn.dataset.roundCsvRaceId;
        if (raceId) {
          this.exportSingleRaceCsv(raceId);
        }
        return;
      }

      const removeRoundBtn = target.closest<HTMLButtonElement>('[data-remove-round-race-id]');
      if (removeRoundBtn) {
        const champId = removeRoundBtn.dataset.removeRoundChampId;
        const raceId = removeRoundBtn.dataset.removeRoundRaceId;
        const roundIndex = Number(removeRoundBtn.dataset.removeRoundIndex ?? '1');
        const trackName = removeRoundBtn.dataset.removeRoundTrack ?? 'esta carrera';
        if (champId && raceId) {
          this.openConfirm({
            kind: 'remove-round',
            championshipId: champId,
            raceId,
            roundIndex,
            trackName,
          });
        }
      }
    });

    this.raceHistoryEl.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      if (!target || !this.state) {
        return;
      }

      const csvBtn = target.closest<HTMLButtonElement>('[data-history-csv-race-id]');
      if (csvBtn) {
        const raceId = csvBtn.dataset.historyCsvRaceId;
        if (raceId) {
          this.exportSingleRaceCsv(raceId);
        }
        return;
      }

      const delBtn = target.closest<HTMLButtonElement>('[data-history-delete-race-id]');
      if (delBtn) {
        const raceId = delBtn.dataset.historyDeleteRaceId;
        const label = delBtn.dataset.historyDeleteLabel ?? 'esta carrera';
        if (raceId) {
          this.openConfirm({
            kind: 'delete-race',
            raceId,
            label,
          });
        }
      }
    });

    this.confirmAcceptBtn.addEventListener('click', () => {
      void this.executeConfirm();
    });

    this.confirmDialog.addEventListener('close', () => {
      this.confirmDialog.returnValue = '';
      this.pendingConfirm = null;
    });
  }

  public render(state: GarageStateBundle): void {
    this.state = state;
    if (
      !this.selectedChampionshipId ||
      !state.championships.some((c) => c.id === this.selectedChampionshipId)
    ) {
      const activeFirst = state.championships.find((c) => !isChampionshipCompleted(c));
      this.selectedChampionshipId = activeFirst?.id ?? state.championships[0]?.id ?? null;
    }

    this.renderList();
    this.renderDetail();
    this.renderRaceHistory();
  }

  private getSelectedChampionship(): Championship | null {
    if (!this.state || !this.selectedChampionshipId) {
      return null;
    }
    return this.state.championships.find((c) => c.id === this.selectedChampionshipId) ?? null;
  }

  private buildMaps(): {
    driversMap: Map<string, Driver>;
    carsMap: Map<string, Car>;
    racesMap: Map<string, SavedRaceRecord>;
  } {
    const driversMap = new Map<string, Driver>(
      (this.state?.drivers ?? []).map((d) => [d.id, d])
    );
    const carsMap = new Map<string, Car>((this.state?.cars ?? []).map((c) => [c.id, c]));
    const racesMap = new Map<string, SavedRaceRecord>(
      (this.state?.raceHistory ?? []).map((r) => [r.id, r])
    );
    return { driversMap, carsMap, racesMap };
  }

  private renderList(): void {
    if (!this.state) {
      return;
    }

    if (this.state.championships.length === 0) {
      this.champListEl.innerHTML = `
        <div class="empty-state-card">
          <p>Aún no has creado ningún campeonato.</p>
          <p class="empty-state-hint">Pulsa <strong>+ Nuevo Campeonato</strong> para empezar una liga por puntos.</p>
        </div>
      `;
      return;
    }

    this.champListEl.innerHTML = this.state.championships
      .map((champ) => {
        const isSelected = champ.id === this.selectedChampionshipId;
        const completed = isChampionshipCompleted(champ);
        const roundsText =
          champ.targetRounds !== null
            ? `${champ.roundRaceIds.length} / ${champ.targetRounds} rondas`
            : `${champ.roundRaceIds.length} ${champ.roundRaceIds.length === 1 ? 'ronda' : 'rondas'} · Abierto`;

        return `
          <article class="champ-list-card${isSelected ? ' is-selected' : ''}" data-select-champ-id="${escapeHtml(champ.id)}">
            <div class="champ-list-card-top">
              <strong class="champ-list-name">${escapeHtml(champ.name)}</strong>
              <span class="mini-pill ${completed ? 'mini-pill-warn' : 'mini-pill-info'}">
                ${completed ? 'Completado' : 'Activo'}
              </span>
            </div>
            <div class="champ-list-meta">
              <span>${escapeHtml(roundsText)}</span>
              <span>${champ.participantDriverIds.length} pilotos</span>
            </div>
            <div class="champ-list-actions">
              <button type="button" class="btn btn-ghost btn-compact" data-select-champ-id="${escapeHtml(champ.id)}">
                ${isSelected ? 'Seleccionado' : 'Ver tabla'}
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-compact btn-danger-text"
                data-delete-champ-id="${escapeHtml(champ.id)}"
                aria-label="Eliminar campeonato ${escapeHtml(champ.name)}"
              >
                🗑️
              </button>
            </div>
          </article>
        `;
      })
      .join('');
  }

  private renderDetail(): void {
    const champ = this.getSelectedChampionship();
    if (!this.state || !champ) {
      this.champDetailEl.innerHTML = `
        <div class="empty-state-card">
          <p>Selecciona o crea un campeonato para ver la clasificación y las rondas.</p>
        </div>
      `;
      return;
    }

    const { driversMap, racesMap } = this.buildMaps();
    const standings = computeChampionshipStandings(champ, racesMap);
    const completed = isChampionshipCompleted(champ);
    const champion = completed && standings.length > 0 ? standings[0] : null;
    const championDriver = champion ? driversMap.get(champion.driverId) : null;

    const roundsLabel =
      champ.targetRounds !== null
        ? `${champ.roundRaceIds.length} / ${champ.targetRounds} rondas`
        : `${champ.roundRaceIds.length} rondas (Abierto)`;
    const pointsPreview = champ.pointsTable.join(', ');

    const standingsRows = standings
      .map((entry) => {
        const driver = driversMap.get(entry.driverId);
        const driverCell = driver
          ? `<span class="rh-driver-cell">
              <span class="driver-dorsal-mini" style="background:${escapeHtml(driver.badgeBg)};color:${escapeHtml(driver.badgeText)}">#${driver.number}</span>
              <strong>${escapeHtml(driver.name)}</strong>
            </span>`
          : `<strong>${escapeHtml(entry.driverId)}</strong>`;

        return `
          <tr class="${entry.position === 1 && entry.points > 0 ? 'rh-row-leader' : ''}">
            <th scope="row" class="rh-col-pos">
              <span class="rh-pos-badge${entry.position === 1 && entry.points > 0 ? ' is-first' : ''}">${entry.position}º</span>
            </th>
            <td>${driverCell}</td>
            <td class="rh-col-lap">${entry.racesPlayed}</td>
            <td class="rh-col-lap">${entry.wins}</td>
            <td class="rh-col-lap">${entry.fastestLaps}</td>
            <td class="rh-col-lap">${escapeHtml(formatLapSec(entry.bestLapMs))}</td>
            <td class="rh-col-lap"><strong class="champ-points-val">${entry.points}</strong></td>
          </tr>
        `;
      })
      .join('');

    const roundsHtml =
      champ.roundRaceIds.length === 0
        ? `<div class="empty-state-card">
            <p>Todavía no hay rondas registradas en este campeonato.</p>
            <p class="empty-state-hint">Al terminar una carrera en la pestaña <strong>Carrera</strong>, pulsa <strong>Registrar en Campeonato</strong> desde el podio.</p>
          </div>`
        : `<div class="champ-rounds-list">
            ${champ.roundRaceIds
              .map((raceId, idx) => {
                const race = racesMap.get(raceId);
                if (!race) {
                  return `
                    <div class="champ-round-row">
                      <div class="champ-round-info">
                        <strong>Ronda ${idx + 1}</strong>
                        <span class="text-muted">Carrera eliminada del historial (${escapeHtml(raceId)})</span>
                      </div>
                      <div class="champ-round-actions">
                        <button
                          type="button"
                          class="btn btn-ghost btn-compact btn-danger-text"
                          data-remove-round-champ-id="${escapeHtml(champ.id)}"
                          data-remove-round-race-id="${escapeHtml(raceId)}"
                          data-remove-round-index="${idx + 1}"
                          data-remove-round-track="ronda eliminada"
                        >
                          Quitar ronda
                        </button>
                      </div>
                    </div>
                  `;
                }
                const winner = driversMap.get(race.winnerDriverId);
                const winnerLabel = winner ? winner.name : race.winnerDriverId || `Carril ${race.winnerLane}`;

                return `
                  <div class="champ-round-row">
                    <div class="champ-round-info">
                      <div class="champ-round-title-line">
                        <span class="mini-pill mini-pill-info">Ronda ${idx + 1}</span>
                        <strong>${escapeHtml(race.trackName)}</strong>
                        <span class="champ-round-date">${escapeHtml(formatDateTime(race.finishedAt))}</span>
                      </div>
                      <span class="champ-round-sub">
                        🏆 Ganador: <strong>${escapeHtml(winnerLabel)}</strong> · ${race.targetLaps} vtas · VR: ${escapeHtml(formatLapSec(race.fastestLapMs))}
                      </span>
                    </div>
                    <div class="champ-round-actions">
                      <button
                        type="button"
                        class="btn btn-secondary btn-compact"
                        data-round-csv-race-id="${escapeHtml(race.id)}"
                      >
                        CSV
                      </button>
                      <button
                        type="button"
                        class="btn btn-ghost btn-compact btn-danger-text"
                        data-remove-round-champ-id="${escapeHtml(champ.id)}"
                        data-remove-round-race-id="${escapeHtml(race.id)}"
                        data-remove-round-index="${idx + 1}"
                        data-remove-round-track="${escapeHtml(race.trackName)}"
                      >
                        Quitar ronda
                      </button>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>`;

    this.champDetailEl.innerHTML = `
      ${
        champion
          ? `<div class="champ-winner-banner" role="status">
              <span class="champ-winner-eyebrow">CAMPEONATO COMPLETADO</span>
              <strong>🏆 Campeón: ${escapeHtml(championDriver?.name ?? champion.driverId)} (${champion.points} pts · ${champion.wins} ${champion.wins === 1 ? 'victoria' : 'victorias'})</strong>
            </div>`
          : ''
      }

      <div class="champ-detail-header">
        <div>
          <h3 class="champ-detail-title">${escapeHtml(champ.name)}</h3>
          <p class="champ-detail-meta">
            ${escapeHtml(roundsLabel)} · Puntos: [${escapeHtml(pointsPreview)}] · Vuelta rápida: +${champ.fastestLapBonus} pt
          </p>
        </div>
        <button type="button" class="btn btn-secondary btn-compact" data-export-standings-csv>
          Exportar clasificación CSV
        </button>
      </div>

      <div tabindex="0" role="region" aria-labelledby="champ-standings-caption" class="table-wrapper">
        <table class="rh-table champ-standings-table">
          <caption id="champ-standings-caption" class="sr-only">
            Clasificación de ${escapeHtml(champ.name)}
          </caption>
          <thead>
            <tr>
              <th scope="col">Pos</th>
              <th scope="col">Piloto</th>
              <th scope="col">Carreras</th>
              <th scope="col">Victorias</th>
              <th scope="col">VR</th>
              <th scope="col">Mejor vuelta</th>
              <th scope="col">Puntos</th>
            </tr>
          </thead>
          <tbody>
            ${standingsRows}
          </tbody>
        </table>
      </div>

      <div class="champ-rounds-block">
        <h4 class="champ-subsection-heading">Rondas disputadas (${champ.roundRaceIds.length})</h4>
        ${roundsHtml}
      </div>
    `;
  }

  private renderRaceHistory(): void {
    if (!this.state) {
      return;
    }

    if (this.state.raceHistory.length === 0) {
      this.raceHistoryEl.innerHTML = `
        <div class="empty-state-card">
          <p>Aún no hay carreras guardadas en el historial.</p>
          <p class="empty-state-hint">Las carreras completadas en modo <strong>Carrera</strong> (con Modo Pruebas desactivado) se guardan automáticamente aquí.</p>
        </div>
      `;
      return;
    }

    const { driversMap } = this.buildMaps();

    const rows = this.state.raceHistory
      .map((race) => {
        const winner = driversMap.get(race.winnerDriverId);
        const winnerName = winner?.name ?? race.winnerDriverId ?? `Carril ${race.winnerLane}`;
        const label = `${race.trackName} (${formatDateTime(race.finishedAt)})`;

        return `
          <tr>
            <th scope="row" class="rh-col-date">${escapeHtml(formatDateTime(race.finishedAt))}</th>
            <td><strong>${escapeHtml(race.trackName)}</strong></td>
            <td>🏆 ${escapeHtml(winnerName)}</td>
            <td class="rh-col-lap">${race.targetLaps} vtas (${race.laps.length} reg.)</td>
            <td class="rh-col-lap">${escapeHtml(formatLapSec(race.fastestLapMs))}</td>
            <td class="rh-col-actions">
              <div class="rh-row-action-group">
                <button
                  type="button"
                  class="btn btn-secondary btn-compact"
                  data-history-csv-race-id="${escapeHtml(race.id)}"
                >
                  Exportar CSV
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-compact btn-danger-text"
                  data-history-delete-race-id="${escapeHtml(race.id)}"
                  data-history-delete-label="${escapeHtml(label)}"
                >
                  🗑️
                </button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');

    this.raceHistoryEl.innerHTML = `
      <div tabindex="0" role="region" aria-labelledby="race-history-caption" class="table-wrapper">
        <table class="rh-table champ-history-table">
          <caption id="race-history-caption" class="sr-only">
            Historial reciente de carreras
          </caption>
          <thead>
            <tr>
              <th scope="col">Fecha</th>
              <th scope="col">Pista</th>
              <th scope="col">Ganador</th>
              <th scope="col">Vueltas</th>
              <th scope="col">Mejor vuelta</th>
              <th scope="col">Acciones</th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      </div>
    `;
  }

  private openCreateDialog(): void {
    if (!this.state) {
      return;
    }
    this.inputName.value = '';
    this.toggleOpenRounds.checked = false;
    this.inputTargetRounds.disabled = false;
    this.inputTargetRounds.value = '5';
    this.selectPreset.value = 'duel-2';
    this.customPointsField.hidden = true;
    this.inputCustomPoints.value = '12, 8, 5, 3';
    this.inputFastestBonus.value = String(DEFAULT_FASTEST_LAP_BONUS);
    this.clearFormError();

    this.participantsListEl.innerHTML = this.state.drivers
      .map(
        (driver) => `
          <label class="champ-participant-check">
            <input type="checkbox" name="participantDriverIds" value="${escapeHtml(driver.id)}" checked />
            <span class="driver-dorsal-mini" style="background:${escapeHtml(driver.badgeBg)};color:${escapeHtml(driver.badgeText)}">#${driver.number}</span>
            <span>${escapeHtml(driver.name)}</span>
          </label>
        `
      )
      .join('');

    this.createDialog.showModal();
  }

  private async handleCreateSubmit(): Promise<void> {
    const name = this.inputName.value.trim();
    if (!name) {
      this.showFormError('Introduce un nombre para el campeonato.');
      return;
    }

    const checked = Array.from(
      this.participantsListEl.querySelectorAll<HTMLInputElement>(
        'input[name="participantDriverIds"]:checked'
      )
    ).map((el) => el.value);

    if (checked.length === 0) {
      this.showFormError('Selecciona al menos un piloto participante.');
      return;
    }

    const presetId = this.selectPreset.value as ScoringPresetId;
    let pointsTable: number[];
    try {
      if (presetId === 'custom') {
        pointsTable = parsePointsTable(this.inputCustomPoints.value);
        if (pointsTable.length === 0) {
          this.showFormError('Introduce al menos un valor en el baremo personalizado.');
          return;
        }
      } else {
        const preset = SCORING_PRESETS.find((p) => p.id === presetId) ?? SCORING_PRESETS[0];
        pointsTable = [...preset.pointsTable];
      }
    } catch (err) {
      this.showFormError(err instanceof Error ? err.message : 'Baremo de puntos inválido.');
      return;
    }

    const targetRounds = this.toggleOpenRounds.checked
      ? null
      : Math.max(1, Math.round(Number(this.inputTargetRounds.value) || 5));
    const fastestLapBonus = Math.max(0, Number(this.inputFastestBonus.value) || 0);

    try {
      const created = await this.service.createChampionship({
        name,
        participantDriverIds: checked,
        targetRounds,
        pointsTable,
        fastestLapBonus,
      });
      this.selectedChampionshipId = created.id;
      this.createDialog.close();
      this.showFeedback(`Campeonato "${created.name}" creado.`, 'success');
      await this.onStateChanged();
    } catch (err) {
      this.showFormError(
        err instanceof Error ? err.message : 'No se pudo crear el campeonato.'
      );
    }
  }

  private exportStandingsCsv(champ: Championship): void {
    const { driversMap, racesMap } = this.buildMaps();
    const standings = computeChampionshipStandings(champ, racesMap);
    const csv = exportChampionshipStandingsToCsv(champ, standings, driversMap);
    const stamp = new Date().toISOString().slice(0, 10);
    downloadCsv(`clasificacion-${champ.name}-${stamp}.csv`, csv);
    this.showFeedback(`Clasificación CSV de "${champ.name}" descargada.`, 'success');
  }

  private exportSingleRaceCsv(raceId: string): void {
    const { driversMap, carsMap, racesMap } = this.buildMaps();
    const race = racesMap.get(raceId);
    if (!race) {
      this.showFeedback('No se encontró la carrera en el historial.', 'error');
      return;
    }
    const csv = exportRaceToCsv(race, driversMap, carsMap);
    const stamp = new Date(race.finishedAt).toISOString().slice(0, 10);
    downloadCsv(`carrera-${race.trackName}-${stamp}.csv`, csv);
    this.showFeedback(`Acta CSV de "${race.trackName}" descargada.`, 'success');
  }

  private openConfirm(action: ConfirmAction): void {
    this.pendingConfirm = action;
    if (action.kind === 'delete-championship') {
      this.confirmTitleEl.textContent = 'Eliminar campeonato';
      this.confirmMessageEl.textContent = `¿Eliminar el campeonato "${action.name}"? Las carreras del historial y los récords se conservarán intactos.`;
      this.confirmAcceptBtn.textContent = 'Eliminar campeonato';
    } else if (action.kind === 'remove-round') {
      this.confirmTitleEl.textContent = 'Quitar ronda del torneo';
      this.confirmMessageEl.textContent = `¿Quitar la Ronda ${action.roundIndex} (${action.trackName}) de este campeonato? Los puntos se recalcularán al instante.`;
      this.confirmAcceptBtn.textContent = 'Quitar ronda';
    } else {
      this.confirmTitleEl.textContent = 'Eliminar carrera del historial';
      this.confirmMessageEl.textContent = `¿Eliminar "${action.label}" del historial? Si pertenecía a algún campeonato, se quitará esa ronda y se recalcularán los puntos.`;
      this.confirmAcceptBtn.textContent = 'Eliminar carrera';
    }
    this.confirmDialog.showModal();
  }

  private async executeConfirm(): Promise<void> {
    const action = this.pendingConfirm;
    if (!action) {
      return;
    }
    try {
      if (action.kind === 'delete-championship') {
        await this.service.deleteChampionship(action.championshipId);
        if (this.selectedChampionshipId === action.championshipId) {
          this.selectedChampionshipId = null;
        }
        this.showFeedback(`Campeonato "${action.name}" eliminado.`, 'success');
      } else if (action.kind === 'remove-round') {
        await this.service.removeRoundFromChampionship(action.championshipId, action.raceId);
        this.showFeedback(`Ronda ${action.roundIndex} retirada y puntos recalculados.`, 'success');
      } else {
        await this.service.deleteRaceRecord(action.raceId);
        this.showFeedback('Carrera eliminada del historial.', 'success');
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

  private showFeedback(message: string, kind: 'success' | 'error'): void {
    this.feedbackEl.textContent = message;
    this.feedbackEl.className = `mgmt-feedback is-${kind}`;
    this.feedbackEl.hidden = false;
  }

  private showFormError(message: string): void {
    this.createFormError.textContent = message;
    this.createFormError.hidden = false;
  }

  private clearFormError(): void {
    this.createFormError.textContent = '';
    this.createFormError.hidden = true;
  }

  public destroy(): void {
    this.container.innerHTML = '';
  }
}
