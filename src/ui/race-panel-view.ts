import QRCode from 'qrcode';
import { createBrowserGarageStorage } from '../adapters/indexeddb-storage';
import { KeyboardSimAdapter } from '../adapters/keyboard-sim-adapter';
import { OpticalSensor } from '../adapters/optical-sensor';
import { WebRtcPanelHost } from '../adapters/webrtc-panel-host';
import { RaceAudio } from '../audio/race-audio';
import { isChampionshipCompleted } from '../core/championship-engine';
import type {
  SavedLapEntry,
  SavedRaceParticipant,
  SavedRaceRecord,
} from '../core/championship-types';
import { exportRaceToCsv } from '../core/csv-exporter';
import {
  DEFAULT_FUEL_CONFIG,
  sanitizeFuelConfig,
  type FuelConfig,
  type FuelDomainEvent,
  type FuelEmptyRule,
} from '../core/fuel-model';
import { GarageService, type GarageStateBundle } from '../core/garage-service';
import {
  isCarMaintenanceDue,
  type Car,
  type Driver,
  type Track,
} from '../core/garage-types';
import { LapFilter } from '../core/lap-filter';
import type { CalibrationStateMessage } from '../core/protocol';
import {
  DEFAULT_START_GRACE_MS,
  DEFAULT_TARGET_LAPS,
  DEFAULT_TRACK_LENGTH_METERS,
  RaceEngine,
  type LaneRaceSnapshot,
  type RaceSnapshot,
  type SessionMode,
} from '../core/race-engine';
import { buildRecordHuntTable, evaluateLiveRecordHunt } from '../core/record-hunt';
import {
  LANE_IDS,
  type LaneId,
  type LanePassEvent,
  type LaneSignalReading,
  type PitEvent,
  type SensorConnectionState,
  type SensorMetrics,
  type SensorPort,
  type SensorRuntimeConfig,
  type Unsubscribe,
} from '../core/sensor-port';
import {
  SENSOR_SOURCES,
  isSensorSourceAvailable,
  isSensorSourceType,
  type SensorSourceType,
} from '../core/sensor-source';
import { ChampionshipsView } from './championships-view';
import { downloadCsv } from './csv-download';
import { DriversView } from './drivers-view';
import { GarageView } from './garage-view';
import {
  attachDialogLightDismiss,
  escapeHtml,
  renderCarSilhouetteSvg,
} from './image-utils';
import { RecordHuntView } from './record-hunt-view';
import { RoiOverlay } from './roi-overlay';
import {
  DEFAULT_SENSOR_COOLDOWN_MS,
  DEFAULT_SENSOR_PIT_HOLD_MS,
  DEFAULT_SENSOR_THRESHOLD,
  PIT_HOLD_MAX_MS,
  PIT_HOLD_MIN_MS,
  loadSensorConfig,
  saveSensorConfig,
  type PersistedSensorConfig,
} from './sensor-view';

export interface RacePanelViewOptions {
  container: HTMLElement;
  sourceMode: 'remote' | 'local';
  onBack: () => void;
}

interface PersistedPanelConfig {
  sessionMode: SessionMode;
  targetLaps: number;
  trackLengthMeters: number;
  laneNames: Record<LaneId, string>;
  soundEnabled: boolean;
  voiceEnabled: boolean;
  fuel: FuelConfig;
  sensor: SensorRuntimeConfig;
  sensorSource?: SensorSourceType;
  roomCode?: string;
}

const PANEL_STORAGE_KEY = 'slot-race-pwa:panel-config:v1';
const LAP_PRESETS = [5, 10, 15, 30] as const;
const F1_LIGHT_COUNT = 5;
const F1_LIGHT_STEP_MS = 1000;
const FUEL_UI_RENDER_INTERVAL_MS = 66; // ~15 Hz
const REMOTE_CONFIG_RESYNC_THROTTLE_MS = 1000;

const DEFAULT_PANEL_SENSOR_CONFIG: SensorRuntimeConfig = {
  threshold: DEFAULT_SENSOR_THRESHOLD,
  cooldownMs: DEFAULT_SENSOR_COOLDOWN_MS,
  autoAdapt: true,
  pitHoldMs: DEFAULT_SENSOR_PIT_HOLD_MS,
};

const DEFAULT_PANEL_CONFIG: PersistedPanelConfig = {
  sessionMode: 'RACE',
  targetLaps: DEFAULT_TARGET_LAPS,
  trackLengthMeters: DEFAULT_TRACK_LENGTH_METERS,
  laneNames: {
    1: 'Carril 1',
    2: 'Carril 2',
  },
  soundEnabled: true,
  voiceEnabled: true,
  fuel: { ...DEFAULT_FUEL_CONFIG },
  sensor: { ...DEFAULT_PANEL_SENSOR_CONFIG },
};

function sanitizePanelSensorConfig(
  rawSensor: Partial<SensorRuntimeConfig> | undefined,
  legacyPitHoldMs?: unknown
): SensorRuntimeConfig {
  const threshold =
    typeof rawSensor?.threshold === 'number' && Number.isFinite(rawSensor.threshold)
      ? Math.round(Math.min(150, Math.max(5, rawSensor.threshold)))
      : DEFAULT_PANEL_SENSOR_CONFIG.threshold;
  const cooldownMs =
    typeof rawSensor?.cooldownMs === 'number' && Number.isFinite(rawSensor.cooldownMs)
      ? Math.round(Math.min(10000, Math.max(500, rawSensor.cooldownMs)))
      : DEFAULT_PANEL_SENSOR_CONFIG.cooldownMs;
  const autoAdapt =
    typeof rawSensor?.autoAdapt === 'boolean'
      ? rawSensor.autoAdapt
      : DEFAULT_PANEL_SENSOR_CONFIG.autoAdapt;
  const rawPitHold =
    typeof rawSensor?.pitHoldMs === 'number'
      ? rawSensor.pitHoldMs
      : typeof legacyPitHoldMs === 'number'
        ? legacyPitHoldMs
        : DEFAULT_PANEL_SENSOR_CONFIG.pitHoldMs;
  const pitHoldMs = Number.isFinite(rawPitHold)
    ? Math.round(Math.min(PIT_HOLD_MAX_MS, Math.max(PIT_HOLD_MIN_MS, rawPitHold)))
    : DEFAULT_PANEL_SENSOR_CONFIG.pitHoldMs;

  return {
    threshold,
    cooldownMs,
    autoAdapt,
    pitHoldMs,
  };
}

function loadPanelConfig(): PersistedPanelConfig {
  try {
    const raw = window.localStorage.getItem(PANEL_STORAGE_KEY);
    if (!raw) {
      return structuredClone(DEFAULT_PANEL_CONFIG);
    }
    const parsed = JSON.parse(raw) as Partial<PersistedPanelConfig> & { pitHoldMs?: unknown };
    return {
      sessionMode: parsed.sessionMode === 'PRACTICE' ? 'PRACTICE' : 'RACE',
      targetLaps:
        typeof parsed.targetLaps === 'number' && Number.isFinite(parsed.targetLaps)
          ? Math.max(1, Math.min(999, Math.round(parsed.targetLaps)))
          : DEFAULT_PANEL_CONFIG.targetLaps,
      trackLengthMeters:
        typeof parsed.trackLengthMeters === 'number' && Number.isFinite(parsed.trackLengthMeters)
          ? Math.max(0, Math.min(500, parsed.trackLengthMeters))
          : DEFAULT_PANEL_CONFIG.trackLengthMeters,
      laneNames: {
        1:
          typeof parsed.laneNames?.[1] === 'string' && parsed.laneNames[1].trim()
            ? parsed.laneNames[1].trim().slice(0, 28)
            : DEFAULT_PANEL_CONFIG.laneNames[1],
        2:
          typeof parsed.laneNames?.[2] === 'string' && parsed.laneNames[2].trim()
            ? parsed.laneNames[2].trim().slice(0, 28)
            : DEFAULT_PANEL_CONFIG.laneNames[2],
      },
      soundEnabled:
        typeof parsed.soundEnabled === 'boolean'
          ? parsed.soundEnabled
          : DEFAULT_PANEL_CONFIG.soundEnabled,
      voiceEnabled:
        typeof parsed.voiceEnabled === 'boolean'
          ? parsed.voiceEnabled
          : DEFAULT_PANEL_CONFIG.voiceEnabled,
      fuel: sanitizeFuelConfig(parsed.fuel, DEFAULT_FUEL_CONFIG),
      sensor: sanitizePanelSensorConfig(parsed.sensor, parsed.pitHoldMs),
      sensorSource:
        isSensorSourceType(parsed.sensorSource) && isSensorSourceAvailable(parsed.sensorSource)
          ? parsed.sensorSource
          : undefined,
      roomCode: typeof parsed.roomCode === 'string' ? parsed.roomCode : undefined,
    };
  } catch {
    return structuredClone(DEFAULT_PANEL_CONFIG);
  }
}

function savePanelConfig(config: PersistedPanelConfig): void {
  try {
    window.localStorage.setItem(PANEL_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignorar en modo privado
  }
}

function formatLapMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) {
    return '--.-- s';
  }
  return `${(ms / 1000).toFixed(2)} s`;
}

function formatTotalMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '0:00.00';
  }
  const totalSeconds = ms / 1000;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds - minutes * 60;
  const secStr = seconds.toFixed(2).padStart(5, '0');
  return `${minutes}:${secStr}`;
}

function formatGap(lane: LaneRaceSnapshot, snapshot: RaceSnapshot): { text: string; isLeader: boolean } {
  const hasAnyLap = snapshot.lanes[1].laps > 0 || snapshot.lanes[2].laps > 0;
  if (!hasAnyLap) {
    return { text: 'En parrilla', isLeader: false };
  }
  if (lane.position === 1) {
    return { text: 'LÍDER', isLeader: true };
  }
  if (lane.lapsBehind > 0) {
    const unit = lane.lapsBehind === 1 ? 'vta' : 'vtas';
    return { text: `+${lane.lapsBehind} ${unit}`, isLeader: false };
  }
  if (lane.gapToLeaderMs !== null) {
    return { text: `+${(lane.gapToLeaderMs / 1000).toFixed(2)} s`, isLeader: false };
  }
  return { text: '--', isLeader: false };
}

type PanelTabId = 'race' | 'championships' | 'garage' | 'drivers' | 'records';

interface SensorAdapterBundle {
  port: SensorPort;
  host: WebRtcPanelHost | null;
  localSensor: OpticalSensor | null;
  keyboardAdapter: KeyboardSimAdapter | null;
}

function generateRaceId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `race-${crypto.randomUUID()}`;
  }
  return `race-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function updateRangeProgressVar(input: HTMLInputElement): void {
  const min = Number(input.min);
  const max = Number(input.max);
  const value = Number(input.value);
  const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--progress', `${pct.toFixed(1)}%`);
}

/**
 * Vista principal del Panel de Carrera optimizada para iPad Air M4 en horizontal
 * (y utilizable también en vertical o en Modo Local de 1 dispositivo).
 */
export class RacePanelView {
  private readonly container: HTMLElement;
  private readonly onBack: () => void;

  private panelConfig: PersistedPanelConfig;
  private sensorConfig: SensorRuntimeConfig;
  private localPersistedSensorConfig: PersistedSensorConfig | null = null;
  private activeSensorSource: SensorSourceType;
  private pendingSensorSwitchSource: SensorSourceType | null = null;

  private readonly engine: RaceEngine;
  private readonly audio: RaceAudio;
  private sensorPort: SensorPort | null = null;
  private host: WebRtcPanelHost | null = null;
  private localSensor: OpticalSensor | null = null;
  private keyboardAdapter: KeyboardSimAdapter | null = null;
  private localRoiOverlay: RoiOverlay | null = null;

  // Modo pruebas y grabación vuelta a vuelta (Iteración 4A)
  private testMode = false;
  private currentRaceLaps: SavedLapEntry[] = [];
  private laneHadPitOnCurrentLap: Record<LaneId, boolean> = { 1: false, 2: false };
  private lastFinishedRace: SavedRaceRecord | null = null;
  private lastFinishedRaceWasTestMode = false;

  // Navegación por pestañas y dominio Garaje / Torneos
  private activeTab: PanelTabId = 'race';
  private liveRecordHuntOpen = false;
  private garageService: GarageService | null = null;
  private garageState: GarageStateBundle | null = null;
  private championshipsView: ChampionshipsView | null = null;
  private garageView: GarageView | null = null;
  private driversView: DriversView | null = null;
  private recordHuntView: RecordHuntView | null = null;
  private assigningLane: LaneId = 1;

  // Referencias DOM principales
  private readonly backBtn: HTMLButtonElement;
  private readonly sensorSourceSelect: HTMLSelectElement;
  private readonly sensorStatusBadge: HTMLSpanElement;
  private readonly tabButtons: HTMLButtonElement[];
  private readonly tabRaceLiveDot: HTMLSpanElement;
  private readonly tabPanels: Record<PanelTabId, HTMLElement>;
  private readonly championshipsMountEl: HTMLDivElement;
  private readonly garageMountEl: HTMLDivElement;
  private readonly driversMountEl: HTMLDivElement;
  private readonly recordsMountEl: HTMLDivElement;
  private readonly quickTrackSelect: HTMLSelectElement;
  private readonly testModePillEl: HTMLLabelElement;
  private readonly testModeToggle: HTMLInputElement;
  private readonly testModeBannerEl: HTMLDivElement;
  private readonly keyboardSimBannerEl: HTMLDivElement;
  private readonly liveHuntToggleBtn: HTMLButtonElement;
  private readonly liveHuntPanelEl: HTMLElement;
  private readonly liveHuntTrackNameEl: HTMLElement;
  private readonly liveHuntListEl: HTMLOListElement;
  private readonly laneAssignDialog: HTMLDialogElement;
  private readonly laneAssignTitleEl: HTMLHeadingElement;
  private readonly laneAssignForm: HTMLFormElement;
  private readonly laneAssignDriverSelect: HTMLSelectElement;
  private readonly laneAssignCarSelect: HTMLSelectElement;
  private readonly sensorSwitchDialog: HTMLDialogElement;
  private readonly sensorSwitchMessageEl: HTMLParagraphElement;
  private readonly sensorSwitchConfirmBtn: HTMLButtonElement;
  private readonly pairOrCameraBtn: HTMLButtonElement;
  private readonly calibrateBtn: HTMLButtonElement;
  private readonly voiceToggleBtn: HTMLButtonElement;
  private readonly settingsBtn: HTMLButtonElement;
  private readonly modeRaceBtn: HTMLButtonElement;
  private readonly modePracticeBtn: HTMLButtonElement;
  private readonly lapPresetsContainer: HTMLDivElement;
  private readonly errorBannerEl: HTMLDivElement;

  // Semáforo F1
  private readonly lightsBarEl: HTMLElement;
  private readonly lightEls: HTMLSpanElement[];
  private readonly raceStateBannerEl: HTMLSpanElement;

  // Local camera drawer (visible cuando activeSensorSource === 'local-camera')
  private readonly localCameraDrawerEl: HTMLElement;
  private readonly localVideoEl: HTMLVideoElement;
  private readonly localRoiEl: HTMLDivElement;
  private readonly localToggleCameraBtn: HTMLButtonElement;

  // Podio
  private readonly podiumSectionEl: HTMLElement;
  private readonly podiumWinnerEl: HTMLElement;
  private readonly podiumSummaryEl: HTMLElement;
  private readonly podiumTestModeNoteEl: HTMLParagraphElement;
  private readonly podiumCsvBtn: HTMLButtonElement;
  private readonly podiumChampBoxEl: HTMLDivElement;
  private readonly podiumChampSelect: HTMLSelectElement;
  private readonly podiumRegisterChampBtn: HTMLButtonElement;
  private readonly podiumChampFeedbackEl: HTMLParagraphElement;
  private readonly podiumNewRaceBtn: HTMLButtonElement;

  // Controles inferiores
  private readonly startRaceBtn: HTMLButtonElement;
  private readonly redFlagBtn: HTMLButtonElement;
  private readonly resetRaceBtn: HTMLButtonElement;

  // Modales <dialog>
  private readonly pairingDialog: HTMLDialogElement;
  private readonly pairingCodeEl: HTMLElement;
  private readonly pairingQrCanvas: HTMLCanvasElement;
  private readonly pairingUrlEl: HTMLElement;
  private readonly pairingStatusEl: HTMLElement;
  private readonly pairingCopyBtn: HTMLButtonElement;
  private readonly pairingRegenBtn: HTMLButtonElement;

  private readonly settingsDialog: HTMLDialogElement;
  private readonly settingsSensorHeadingEl: HTMLHeadingElement;
  private readonly inputLane1Name: HTMLInputElement;
  private readonly inputLane2Name: HTMLInputElement;
  private readonly inputTargetLaps: HTMLInputElement;
  private readonly inputTrackLength: HTMLInputElement;
  private readonly toggleSound: HTMLInputElement;
  private readonly toggleVoice: HTMLInputElement;
  private readonly toggleAutoAdapt: HTMLInputElement;
  private readonly sliderThreshold: HTMLInputElement;
  private readonly outputThreshold: HTMLOutputElement;
  private readonly sliderCooldown: HTMLInputElement;
  private readonly outputCooldown: HTMLOutputElement;
  private readonly sliderPitHold: HTMLInputElement;
  private readonly outputPitHold: HTMLOutputElement;
  private readonly sensorSyncNoteEl: HTMLParagraphElement;

  // Ajustes de Combustible y Boxes
  private readonly toggleFuelEnabled: HTMLInputElement;
  private readonly toggleFuelPractice: HTMLInputElement;
  private readonly sliderFuelAutonomy: HTMLInputElement;
  private readonly outputFuelAutonomy: HTMLOutputElement;
  private readonly sliderFuelRefuelSec: HTMLInputElement;
  private readonly outputFuelRefuelSec: HTMLOutputElement;
  private readonly toggleFuelPartial: HTMLInputElement;
  private readonly toggleFuelPace: HTMLInputElement;
  private readonly selectFuelEmptyRule: HTMLSelectElement;

  private readonly laneUi: Record<
    LaneId,
    {
      card: HTMLElement;
      position: HTMLElement;
      carThumb: HTMLElement;
      dorsalBadge: HTMLElement;
      name: HTMLElement;
      carName: HTMLElement;
      maintBadge: HTMLElement;
      assignBtn: HTMLButtonElement;
      gap: HTMLElement;
      dnfBadge: HTMLElement;
      laps: HTMLElement;
      lapsTarget: HTMLElement;
      lastLap: HTMLElement;
      scaleSpeed: HTMLElement;
      bestLap: HTMLElement;
      bestLapCard: HTMLElement;
      vrBadge: HTMLElement;
      fuelBlock: HTMLElement;
      fuelText: HTMLElement;
      pitCount: HTMLElement;
      fuelMeter: HTMLElement;
      fuelBar: HTMLElement;
      pitBanner: HTMLElement;
      noFuelFlash: HTMLElement;
      signalBar: HTMLElement;
      signalThreshold: HTMLElement;
      signalText: HTMLElement;
      flashTimer: number | null;
      noFuelTimer: number | null;
    }
  >;

  private connectionState: SensorConnectionState = 'disconnected';
  private latestMetrics: SensorMetrics = {
    fps: 0,
    width: 0,
    height: 0,
    isCalibrated: false,
  };
  private isRemoteCalibrating = false;
  private localCalibrationRunning = false;
  private localCalibTimerId: number | null = null;
  private countdownTimerIds: number[] = [];
  private lightsOutBannerTimerId: number | null = null;
  private fuelRafId: number | null = null;
  private lastFuelRenderAtMs = 0;
  private lastRemoteConfigResyncAtMs = 0;
  private lastConfirmedRemoteConfig: SensorRuntimeConfig | null = null;
  private wakeLockSentinel: WakeLockSentinel | null = null;
  private destroyed = false;

  private readonly sensorUnsubscribes: Unsubscribe[] = [];

  private readonly handleVisibilityChange = (): void => {
    if (document.visibilityState === 'visible' && !this.destroyed) {
      void this.acquireWakeLock();
    }
  };

  constructor(options: RacePanelViewOptions) {
    this.container = options.container;
    this.onBack = options.onBack;

    this.panelConfig = loadPanelConfig();
    const initialSource: SensorSourceType =
      options.sourceMode === 'local'
        ? 'local-camera'
        : this.panelConfig.sensorSource && isSensorSourceAvailable(this.panelConfig.sensorSource)
          ? this.panelConfig.sensorSource
          : 'webrtc';
    this.activeSensorSource = initialSource;

    if (initialSource === 'local-camera') {
      this.localPersistedSensorConfig = loadSensorConfig();
      this.sensorConfig = {
        threshold: this.localPersistedSensorConfig.threshold,
        cooldownMs: this.localPersistedSensorConfig.cooldownMs,
        autoAdapt: this.localPersistedSensorConfig.autoAdaptLight,
        pitHoldMs: this.localPersistedSensorConfig.pitHoldMs,
      };
    } else {
      // Fuente de verdad única en modo Dual-Device / Teclado: el Panel manda sobre la configuración
      this.sensorConfig = { ...this.panelConfig.sensor };
    }

    this.engine = new RaceEngine({
      mode: this.panelConfig.sessionMode,
      targetLaps: this.panelConfig.targetLaps,
      startGraceMs: Math.min(DEFAULT_START_GRACE_MS, this.sensorConfig.cooldownMs),
      trackLengthMeters: this.panelConfig.trackLengthMeters,
      laneNames: this.panelConfig.laneNames,
      fuel: this.panelConfig.fuel,
    });

    this.audio = new RaceAudio({
      soundEnabled: this.panelConfig.soundEnabled,
      voiceEnabled: this.panelConfig.voiceEnabled,
    });

    this.renderMarkup();

    this.backBtn = this.q<HTMLButtonElement>('#panel-btn-back');
    this.sensorSourceSelect = this.q<HTMLSelectElement>('#panel-sensor-source');
    this.sensorStatusBadge = this.q<HTMLSpanElement>('#panel-sensor-status');
    this.tabButtons = Array.from(
      this.container.querySelectorAll<HTMLButtonElement>('[data-panel-tab]')
    );
    this.tabRaceLiveDot = this.q<HTMLSpanElement>('#panel-tab-race-dot');
    this.tabPanels = {
      race: this.q<HTMLElement>('#panel-tabpanel-race'),
      championships: this.q<HTMLElement>('#panel-tabpanel-championships'),
      garage: this.q<HTMLElement>('#panel-tabpanel-garage'),
      drivers: this.q<HTMLElement>('#panel-tabpanel-drivers'),
      records: this.q<HTMLElement>('#panel-tabpanel-records'),
    };
    this.championshipsMountEl = this.q<HTMLDivElement>('#championships-view-mount');
    this.garageMountEl = this.q<HTMLDivElement>('#garage-view-mount');
    this.driversMountEl = this.q<HTMLDivElement>('#drivers-view-mount');
    this.recordsMountEl = this.q<HTMLDivElement>('#records-view-mount');
    this.quickTrackSelect = this.q<HTMLSelectElement>('#panel-track-select');
    this.testModePillEl = this.q<HTMLLabelElement>('#panel-test-mode-pill');
    this.testModeToggle = this.q<HTMLInputElement>('#panel-test-mode-toggle');
    this.testModeBannerEl = this.q<HTMLDivElement>('#panel-test-mode-banner');
    this.keyboardSimBannerEl = this.q<HTMLDivElement>('#keyboard-sim-banner');
    this.liveHuntToggleBtn = this.q<HTMLButtonElement>('#panel-btn-live-hunt');
    this.liveHuntPanelEl = this.q<HTMLElement>('#live-record-hunt-panel');
    this.liveHuntTrackNameEl = this.q<HTMLElement>('#live-hunt-track-name');
    this.liveHuntListEl = this.q<HTMLOListElement>('#live-hunt-list');
    this.laneAssignDialog = this.q<HTMLDialogElement>('#lane-assign-dialog');
    this.laneAssignTitleEl = this.q<HTMLHeadingElement>('#lane-assign-title');
    this.laneAssignForm = this.q<HTMLFormElement>('#lane-assign-form');
    this.laneAssignDriverSelect = this.q<HTMLSelectElement>('#lane-assign-driver');
    this.laneAssignCarSelect = this.q<HTMLSelectElement>('#lane-assign-car');
    this.sensorSwitchDialog = this.q<HTMLDialogElement>('#sensor-switch-dialog');
    this.sensorSwitchMessageEl = this.q<HTMLParagraphElement>('#sensor-switch-message');
    this.sensorSwitchConfirmBtn = this.q<HTMLButtonElement>('#sensor-switch-confirm');
    this.pairOrCameraBtn = this.q<HTMLButtonElement>('#panel-btn-pair-or-cam');
    this.calibrateBtn = this.q<HTMLButtonElement>('#panel-btn-calibrate');
    this.voiceToggleBtn = this.q<HTMLButtonElement>('#panel-btn-voice');
    this.settingsBtn = this.q<HTMLButtonElement>('#panel-btn-settings');
    this.modeRaceBtn = this.q<HTMLButtonElement>('#panel-mode-race');
    this.modePracticeBtn = this.q<HTMLButtonElement>('#panel-mode-practice');
    this.lapPresetsContainer = this.q<HTMLDivElement>('#panel-lap-presets');
    this.errorBannerEl = this.q<HTMLDivElement>('#panel-error-banner');

    this.lightsBarEl = this.q<HTMLElement>('#f1-lights-bar');
    this.lightEls = Array.from(this.container.querySelectorAll<HTMLSpanElement>('.f1-light'));
    this.raceStateBannerEl = this.q<HTMLSpanElement>('#race-state-banner');

    this.localCameraDrawerEl = this.q<HTMLElement>('#local-camera-drawer');
    this.localVideoEl = this.q<HTMLVideoElement>('#local-camera-video');
    this.localRoiEl = this.q<HTMLDivElement>('#local-roi-overlay');
    this.localToggleCameraBtn = this.q<HTMLButtonElement>('#local-btn-toggle-cam');

    this.podiumSectionEl = this.q<HTMLElement>('#podium-section');
    this.podiumWinnerEl = this.q<HTMLElement>('#podium-winner');
    this.podiumSummaryEl = this.q<HTMLElement>('#podium-summary');
    this.podiumTestModeNoteEl = this.q<HTMLParagraphElement>('#podium-test-mode-note');
    this.podiumCsvBtn = this.q<HTMLButtonElement>('#podium-btn-csv');
    this.podiumChampBoxEl = this.q<HTMLDivElement>('#podium-champ-box');
    this.podiumChampSelect = this.q<HTMLSelectElement>('#podium-champ-select');
    this.podiumRegisterChampBtn = this.q<HTMLButtonElement>('#podium-btn-register-champ');
    this.podiumChampFeedbackEl = this.q<HTMLParagraphElement>('#podium-champ-feedback');
    this.podiumNewRaceBtn = this.q<HTMLButtonElement>('#podium-btn-new-race');

    this.startRaceBtn = this.q<HTMLButtonElement>('#panel-btn-start');
    this.redFlagBtn = this.q<HTMLButtonElement>('#panel-btn-red-flag');
    this.resetRaceBtn = this.q<HTMLButtonElement>('#panel-btn-reset');

    this.pairingDialog = this.q<HTMLDialogElement>('#pairing-dialog');
    this.pairingCodeEl = this.q<HTMLElement>('#pairing-room-code');
    this.pairingQrCanvas = this.q<HTMLCanvasElement>('#pairing-qr-canvas');
    this.pairingUrlEl = this.q<HTMLElement>('#pairing-url');
    this.pairingStatusEl = this.q<HTMLElement>('#pairing-live-status');
    this.pairingCopyBtn = this.q<HTMLButtonElement>('#pairing-btn-copy');
    this.pairingRegenBtn = this.q<HTMLButtonElement>('#pairing-btn-regen');

    this.settingsDialog = this.q<HTMLDialogElement>('#settings-dialog');
    this.settingsSensorHeadingEl = this.q<HTMLHeadingElement>('#setting-sensor-heading');
    this.inputLane1Name = this.q<HTMLInputElement>('#setting-lane-1-name');
    this.inputLane2Name = this.q<HTMLInputElement>('#setting-lane-2-name');
    this.inputTargetLaps = this.q<HTMLInputElement>('#setting-target-laps');
    this.inputTrackLength = this.q<HTMLInputElement>('#setting-track-length');
    this.toggleSound = this.q<HTMLInputElement>('#setting-sound');
    this.toggleVoice = this.q<HTMLInputElement>('#setting-voice');
    this.toggleAutoAdapt = this.q<HTMLInputElement>('#setting-auto-adapt');
    this.sliderThreshold = this.q<HTMLInputElement>('#setting-threshold');
    this.outputThreshold = this.q<HTMLOutputElement>('#setting-threshold-out');
    this.sliderCooldown = this.q<HTMLInputElement>('#setting-cooldown');
    this.outputCooldown = this.q<HTMLOutputElement>('#setting-cooldown-out');
    this.sliderPitHold = this.q<HTMLInputElement>('#setting-pit-hold');
    this.outputPitHold = this.q<HTMLOutputElement>('#setting-pit-hold-out');
    this.sensorSyncNoteEl = this.q<HTMLParagraphElement>('#setting-sensor-note');

    this.toggleFuelEnabled = this.q<HTMLInputElement>('#setting-fuel-enabled');
    this.toggleFuelPractice = this.q<HTMLInputElement>('#setting-fuel-practice');
    this.sliderFuelAutonomy = this.q<HTMLInputElement>('#setting-fuel-autonomy');
    this.outputFuelAutonomy = this.q<HTMLOutputElement>('#setting-fuel-autonomy-out');
    this.sliderFuelRefuelSec = this.q<HTMLInputElement>('#setting-fuel-refuel-sec');
    this.outputFuelRefuelSec = this.q<HTMLOutputElement>('#setting-fuel-refuel-sec-out');
    this.toggleFuelPartial = this.q<HTMLInputElement>('#setting-fuel-partial');
    this.toggleFuelPace = this.q<HTMLInputElement>('#setting-fuel-pace');
    this.selectFuelEmptyRule = this.q<HTMLSelectElement>('#setting-fuel-empty-rule');

    this.laneUi = {
      1: this.bindLaneCard(1),
      2: this.bindLaneCard(2),
    };

    attachDialogLightDismiss(this.pairingDialog);
    attachDialogLightDismiss(this.settingsDialog);
    attachDialogLightDismiss(this.laneAssignDialog);
    attachDialogLightDismiss(this.sensorSwitchDialog);

    this.bindUiEvents();
    this.mountSensorSource(initialSource, false);
    this.syncSettingsControls();
    this.renderSessionModeControls();
    this.renderTestModeState();
    this.renderVoiceButton();
    this.renderRaceSnapshot(this.engine.getSnapshot());
    this.renderSensorStatusBadge();

    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    void this.acquireWakeLock();
    void this.initGarageDomain();
  }

  private renderMarkup(): void {
    const presetButtons = LAP_PRESETS.map(
      (laps) =>
        `<button type="button" class="chip-btn" data-lap-preset="${laps}">${laps}</button>`
    ).join('');

    const sourceOptions = SENSOR_SOURCES.map((meta) => {
      const label = meta.available
        ? meta.label
        : `${meta.label} · ${meta.availabilityNote ?? 'Próximamente'}`;
      const selected = meta.id === this.activeSensorSource ? ' selected' : '';
      const disabled = meta.available ? '' : ' disabled';
      return `<option value="${escapeHtml(meta.id)}"${selected}${disabled}>${escapeHtml(label)}</option>`;
    }).join('');

    this.container.innerHTML = `
      <div class="race-panel-page">
        <header class="panel-top-bar">
          <div class="panel-top-left">
            <button id="panel-btn-back" type="button" class="btn btn-icon-back" aria-label="Volver a inicio">
              ← Inicio
            </button>
            <label class="sensor-source-picker">
              <span class="sr-only">Fuente de sensor</span>
              <select id="panel-sensor-source" class="field-select field-select-compact panel-source-select" aria-label="Fuente de sensor">
                ${sourceOptions}
              </select>
            </label>
            <span id="panel-sensor-status" class="badge badge-conn conn-disconnected" aria-live="polite">
              <span class="status-dot" aria-hidden="true"></span>
              Sensor desconectado
            </span>
          </div>

          <div class="panel-nav-tabs" role="tablist" aria-label="Secciones del Panel">
            <button
              id="panel-tab-btn-race"
              type="button"
              role="tab"
              class="panel-tab-btn"
              data-panel-tab="race"
              aria-selected="true"
              tabindex="0"
            >
              Carrera
              <span id="panel-tab-race-dot" class="tab-live-dot" hidden aria-hidden="true"></span>
            </button>
            <button
              id="panel-tab-btn-championships"
              type="button"
              role="tab"
              class="panel-tab-btn"
              data-panel-tab="championships"
              aria-selected="false"
              tabindex="-1"
            >
              Torneos
            </button>
            <button
              id="panel-tab-btn-garage"
              type="button"
              role="tab"
              class="panel-tab-btn"
              data-panel-tab="garage"
              aria-selected="false"
              tabindex="-1"
            >
              Garaje
            </button>
            <button
              id="panel-tab-btn-drivers"
              type="button"
              role="tab"
              class="panel-tab-btn"
              data-panel-tab="drivers"
              aria-selected="false"
              tabindex="-1"
            >
              Pilotos
            </button>
            <button
              id="panel-tab-btn-records"
              type="button"
              role="tab"
              class="panel-tab-btn"
              data-panel-tab="records"
              aria-selected="false"
              tabindex="-1"
            >
              Caza Récords
            </button>
          </div>

          <div class="panel-top-actions">
            <button id="panel-btn-pair-or-cam" type="button" class="btn btn-secondary btn-compact">
              Emparejar Sensor
            </button>
            <button id="panel-btn-calibrate" type="button" class="btn btn-secondary btn-compact" disabled>
              Calibrar Sensor
            </button>
            <button id="panel-btn-voice" type="button" class="btn btn-ghost btn-compact" aria-pressed="true">
              Voz ON
            </button>
            <button id="panel-btn-settings" type="button" class="btn btn-ghost btn-compact">
              Ajustes
            </button>
          </div>
        </header>

        <div id="panel-error-banner" class="error-banner" role="alert" hidden></div>

        <section id="panel-tabpanel-race" role="tabpanel" aria-labelledby="panel-tab-btn-race" class="panel-tab-section">
          <div class="race-subbar">
            <div class="panel-session-bar" role="group" aria-label="Modo de sesión">
              <div class="segmented-control">
                <button id="panel-mode-race" type="button" class="seg-btn is-active">Carrera</button>
                <button id="panel-mode-practice" type="button" class="seg-btn">Práctica</button>
              </div>
              <div id="panel-lap-presets" class="lap-presets" aria-label="Vueltas rápidas">
                ${presetButtons}
              </div>
            </div>

            <div class="race-subbar-right">
              <label id="panel-test-mode-pill" class="test-mode-toggle" for="panel-test-mode-toggle">
                <input id="panel-test-mode-toggle" class="toggle-switch" type="checkbox" role="switch" />
                <span class="test-mode-label">Modo Pruebas</span>
              </label>
              <label class="quick-track-picker">
                <span class="sr-only">Pista activa</span>
                <select id="panel-track-select" class="field-select field-select-compact" aria-label="Pista activa"></select>
              </label>
              <button
                id="panel-btn-live-hunt"
                type="button"
                class="btn btn-ghost btn-compact"
                aria-expanded="false"
                aria-controls="live-record-hunt-panel"
              >
                🏆 Caza Récords
              </button>
            </div>
          </div>

          <div id="panel-test-mode-banner" class="test-mode-banner" role="status" aria-live="polite" hidden>
            <strong>MODO PRUEBAS · Sin guardar récords</strong> — Las vueltas no se imputan al Garaje, Caza Récords ni al Historial de carreras.
          </div>

          <div id="keyboard-sim-banner" class="keyboard-sim-banner" role="status" hidden>
            ⌨️ <strong>Simulador Teclado activo</strong> · Teclas 1 y 2: toque = vuelta · mantener = boxes
          </div>

          <section id="local-camera-drawer" class="local-camera-drawer" aria-label="Cámara local y ROIs" hidden>
            <div class="local-camera-stage">
              <video id="local-camera-video" playsinline muted autoplay></video>
              <div id="local-roi-overlay" class="roi-overlay"></div>
            </div>
            <div class="local-camera-actions">
              <p class="local-camera-tip">
                Inicia la cámara, arrastra <strong>C1</strong> y <strong>C2</strong> sobre los carriles y pulsa <strong>Calibrar Sensor</strong>.
              </p>
              <button id="local-btn-toggle-cam" type="button" class="btn btn-primary btn-compact">
                Iniciar Cámara
              </button>
            </div>
          </section>

          <section id="f1-lights-bar" class="f1-lights-bar" aria-label="Semáforo de salida F1">
            <div class="f1-lights-group" aria-hidden="true">
              <span class="f1-light" data-light="1"></span>
              <span class="f1-light" data-light="2"></span>
              <span class="f1-light" data-light="3"></span>
              <span class="f1-light" data-light="4"></span>
              <span class="f1-light" data-light="5"></span>
            </div>
            <span id="race-state-banner" class="race-state-banner" aria-live="polite">
              Listo para la salida
            </span>
          </section>

          <section id="podium-section" class="podium-section" aria-live="polite" hidden>
            <div class="podium-card">
              <span class="podium-eyebrow">BANDERA A CUADROS · PODIO FINAL</span>
              <h2 id="podium-winner" class="podium-winner">Ganador: Carril 1</h2>
              <div id="podium-summary" class="podium-summary"></div>
              <p id="podium-test-mode-note" class="podium-test-mode-note" hidden>
                MODO PRUEBAS · Esta carrera no se ha guardado en récords ni en el historial oficial.
              </p>
              <div id="podium-champ-box" class="podium-champ-box" hidden>
                <label class="podium-champ-label">
                  <span class="sr-only">Campeonato activo</span>
                  <select id="podium-champ-select" class="field-select field-select-compact" aria-label="Campeonato activo"></select>
                </label>
                <button id="podium-btn-register-champ" type="button" class="btn btn-secondary btn-compact">
                  Registrar en Campeonato
                </button>
              </div>
              <p id="podium-champ-feedback" class="podium-champ-feedback" role="status" aria-live="polite" hidden></p>
              <div class="podium-actions">
                <button id="podium-btn-csv" type="button" class="btn btn-secondary">
                  Exportar acta CSV
                </button>
                <button id="podium-btn-new-race" type="button" class="btn btn-primary">
                  Preparar Nueva Carrera
                </button>
              </div>
            </div>
          </section>

          <div class="race-workspace">
            <main class="panel-telemetry-grid" aria-label="Telemetría de carrera">
              ${this.renderRaceLaneCard(1)}
              ${this.renderRaceLaneCard(2)}
            </main>

            <aside id="live-record-hunt-panel" class="live-hunt-panel" aria-label="Caza Récords en vivo" hidden>
              <div class="live-hunt-header">
                <div>
                  <span class="live-hunt-eyebrow">CAZA RÉCORDS EN VIVO</span>
                  <h3 id="live-hunt-track-name" class="live-hunt-track">Pista activa</h3>
                </div>
                <button type="button" class="btn btn-ghost btn-compact" data-open-records-tab>
                  Ver tabla →
                </button>
              </div>
              <ol id="live-hunt-list" class="live-hunt-list"></ol>
            </aside>
          </div>

          <footer class="panel-bottom-controls">
            <button id="panel-btn-start" type="button" class="btn btn-start-race">
              Iniciar Carrera
            </button>
            <button id="panel-btn-red-flag" type="button" class="btn btn-red-flag" disabled>
              Bandera Roja
            </button>
            <button id="panel-btn-reset" type="button" class="btn btn-ghost btn-large">
              Reiniciar
            </button>
          </footer>
        </section>

        <section id="panel-tabpanel-championships" role="tabpanel" aria-labelledby="panel-tab-btn-championships" class="panel-tab-section" hidden>
          <div id="championships-view-mount"></div>
        </section>

        <section id="panel-tabpanel-garage" role="tabpanel" aria-labelledby="panel-tab-btn-garage" class="panel-tab-section" hidden>
          <div id="garage-view-mount"></div>
        </section>

        <section id="panel-tabpanel-drivers" role="tabpanel" aria-labelledby="panel-tab-btn-drivers" class="panel-tab-section" hidden>
          <div id="drivers-view-mount"></div>
        </section>

        <section id="panel-tabpanel-records" role="tabpanel" aria-labelledby="panel-tab-btn-records" class="panel-tab-section" hidden>
          <div id="records-view-mount"></div>
        </section>

        <dialog id="lane-assign-dialog" class="app-dialog app-dialog-sm" closedby="any" aria-labelledby="lane-assign-title">
          <div class="dialog-header">
            <h1 id="lane-assign-title">Asignar Carril 1</h1>
            <form method="dialog">
              <button type="submit" class="btn btn-ghost btn-compact" aria-label="Cerrar">✕</button>
            </form>
          </div>
          <form id="lane-assign-form" class="settings-modal-body">
            <label class="field">
              <span>Piloto</span>
              <select id="lane-assign-driver" class="field-select" autofocus></select>
            </label>
            <label class="field">
              <span>Coche</span>
              <select id="lane-assign-car" class="field-select"></select>
            </label>
            <div class="dialog-form-actions">
              <button type="button" class="btn btn-ghost btn-compact" data-close-assign-dialog>Cancelar</button>
              <button type="submit" class="btn btn-primary btn-compact">Aplicar</button>
            </div>
          </form>
        </dialog>

        <dialog id="sensor-switch-dialog" class="app-dialog app-dialog-sm" closedby="any" aria-labelledby="sensor-switch-title">
          <div class="dialog-header">
            <h1 id="sensor-switch-title">Cambiar fuente de sensor</h1>
            <form method="dialog">
              <button type="submit" class="btn btn-ghost btn-compact" aria-label="Cerrar">✕</button>
            </form>
          </div>
          <div class="settings-modal-body">
            <p id="sensor-switch-message" class="confirm-copy"></p>
          </div>
          <div class="dialog-footer dialog-footer-gap">
            <form method="dialog">
              <button type="submit" value="cancel" class="btn btn-ghost btn-compact" autofocus>Cancelar</button>
            </form>
            <button id="sensor-switch-confirm" type="button" class="btn btn-primary btn-compact">Cambiar sensor</button>
          </div>
        </dialog>

        <dialog id="pairing-dialog" class="app-dialog" closedby="any" aria-labelledby="pairing-dialog-title">
          <div class="dialog-header">
            <h1 id="pairing-dialog-title">Emparejar Sensor (iPhone)</h1>
            <form method="dialog">
              <button type="submit" class="btn btn-ghost btn-compact" aria-label="Cerrar diálogo">✕</button>
            </form>
          </div>
          <div class="pairing-modal-body">
            <div class="qr-frame">
              <canvas id="pairing-qr-canvas" width="220" height="220"></canvas>
            </div>
            <div class="pairing-modal-info">
              <span class="pairing-code-label">Código de sala</span>
              <div id="pairing-room-code" class="pairing-code-big">----</div>
              <p id="pairing-live-status" class="pairing-live-status" aria-live="polite">
                Esperando conexión del iPhone…
              </p>
              <p class="pairing-instructions">
                1. Abre la cámara del iPhone y apunta al QR (o entra en Modo Sensor e introduce el código).<br />
                2. Asegúrate de que ambos dispositivos estén en la misma red Wi-Fi.
              </p>
              <code id="pairing-url" class="pairing-url"></code>
              <div class="pairing-modal-actions">
                <button id="pairing-btn-copy" type="button" class="btn btn-secondary btn-compact">
                  Copiar enlace
                </button>
                <button id="pairing-btn-regen" type="button" class="btn btn-ghost btn-compact">
                  Nuevo código
                </button>
              </div>
            </div>
          </div>
        </dialog>

        <dialog id="settings-dialog" class="app-dialog" closedby="any" aria-labelledby="settings-dialog-title">
          <div class="dialog-header">
            <h1 id="settings-dialog-title">Ajustes de Carrera y Sensor</h1>
            <form method="dialog">
              <button type="submit" class="btn btn-ghost btn-compact" aria-label="Cerrar ajustes">✕</button>
            </form>
          </div>
          <div class="settings-modal-body">
            <section class="settings-group">
              <h2>Pilotos y Pista</h2>
              <div class="settings-two-col">
                <label class="field">
                  <span>Nombre Carril 1 (Cian)</span>
                  <input id="setting-lane-1-name" type="text" maxlength="28" value="Carril 1" />
                </label>
                <label class="field">
                  <span>Nombre Carril 2 (Naranja)</span>
                  <input id="setting-lane-2-name" type="text" maxlength="28" value="Carril 2" />
                </label>
              </div>
              <div class="settings-two-col">
                <label class="field">
                  <span>Vueltas de carrera</span>
                  <input id="setting-target-laps" type="number" min="1" max="999" step="1" value="15" />
                </label>
                <label class="field">
                  <span>Longitud de pista (m)</span>
                  <input id="setting-track-length" type="number" min="0" max="500" step="0.01" value="5.36" />
                </label>
              </div>
            </section>

            <section class="settings-group">
              <h2>Audio y Locución</h2>
              <label class="toggle-row" for="setting-sound">
                <span class="toggle-copy">
                  <span class="toggle-title">Efectos de sonido F1</span>
                  <span class="toggle-hint">Semáforo, paso de vuelta, vuelta rápida y meta</span>
                </span>
                <input id="setting-sound" class="toggle-switch" type="checkbox" role="switch" checked />
              </label>
              <label class="toggle-row" for="setting-voice">
                <span class="toggle-copy">
                  <span class="toggle-title">Locución por voz (Español)</span>
                  <span class="toggle-hint">Anuncia vuelta rápida, última vuelta y ganador</span>
                </span>
                <input id="setting-voice" class="toggle-switch" type="checkbox" role="switch" checked />
              </label>
            </section>

            <section class="settings-group">
              <h2>Combustible y Boxes</h2>
              <label class="toggle-row" for="setting-fuel-enabled">
                <span class="toggle-copy">
                  <span class="toggle-title">Simulación de combustible</span>
                  <span class="toggle-hint">Consumo por vuelta y repostaje deteniéndose sobre la ROI</span>
                </span>
                <input id="setting-fuel-enabled" class="toggle-switch" type="checkbox" role="switch" checked />
              </label>

              <label class="toggle-row" for="setting-fuel-practice">
                <span class="toggle-copy">
                  <span class="toggle-title">Activar también en Práctica libre</span>
                  <span class="toggle-hint">Útil para entrenar paradas en boxes sin límite de vueltas</span>
                </span>
                <input id="setting-fuel-practice" class="toggle-switch" type="checkbox" role="switch" />
              </label>

              <div class="slider-group">
                <div class="slider-header">
                  <label for="setting-fuel-autonomy">Autonomía del depósito</label>
                  <output id="setting-fuel-autonomy-out" for="setting-fuel-autonomy">6 vueltas</output>
                </div>
                <input id="setting-fuel-autonomy" type="range" min="3" max="30" step="1" value="6" />
              </div>

              <div class="slider-group">
                <div class="slider-header">
                  <label for="setting-fuel-refuel-sec">Tiempo de llenado completo (0–100 %)</label>
                  <output id="setting-fuel-refuel-sec-out" for="setting-fuel-refuel-sec">5.0 s</output>
                </div>
                <input id="setting-fuel-refuel-sec" type="range" min="2" max="12" step="0.5" value="5" />
              </div>

              <label class="toggle-row" for="setting-fuel-partial">
                <span class="toggle-copy">
                  <span class="toggle-title">Permitir repostaje parcial</span>
                  <span class="toggle-hint">Si está desactivado, salir antes del 100 % anula la recarga</span>
                </span>
                <input id="setting-fuel-partial" class="toggle-switch" type="checkbox" role="switch" checked />
              </label>

              <label class="toggle-row" for="setting-fuel-pace">
                <span class="toggle-copy">
                  <span class="toggle-title">Consumo según ritmo (0.8× – 1.2×)</span>
                  <span class="toggle-hint">Más rápido consume algo más; rodar suave ahorra combustible</span>
                </span>
                <input id="setting-fuel-pace" class="toggle-switch" type="checkbox" role="switch" />
              </label>

              <label class="field">
                <span>Regla con depósito vacío</span>
                <select id="setting-fuel-empty-rule" class="field-select">
                  <option value="IGNORE_LAPS">Ignorar vueltas hasta repostar</option>
                  <option value="DNF">Abandono inmediato (DNF)</option>
                </select>
              </label>
            </section>

            <section class="settings-group">
              <h2 id="setting-sensor-heading">Sensor Óptico</h2>
              <p id="setting-sensor-note" class="settings-note">
                Los ajustes de detección se sincronizan con la fuente de sensor activa.
              </p>
              <label class="toggle-row" for="setting-auto-adapt">
                <span class="toggle-copy">
                  <span class="toggle-title">Adaptación automática de luz</span>
                  <span class="toggle-hint">Absorbe cambios lentos de exposición y sombras</span>
                </span>
                <input id="setting-auto-adapt" class="toggle-switch" type="checkbox" role="switch" checked />
              </label>

              <div class="slider-group">
                <div class="slider-header">
                  <label for="setting-threshold">Umbral de detección (Threshold)</label>
                  <output id="setting-threshold-out" for="setting-threshold">45</output>
                </div>
                <input id="setting-threshold" type="range" min="5" max="150" step="1" value="45" />
              </div>

              <div class="slider-group">
                <div class="slider-header">
                  <label for="setting-cooldown">Cooldown mínimo entre vueltas</label>
                  <output id="setting-cooldown-out" for="setting-cooldown">2500 ms (2.5 s)</output>
                </div>
                <input id="setting-cooldown" type="range" min="500" max="10000" step="100" value="2500" />
              </div>

              <div class="slider-group">
                <div class="slider-header">
                  <label for="setting-pit-hold">Detección de parada en boxes (pitHoldMs)</label>
                  <output id="setting-pit-hold-out" for="setting-pit-hold">600 ms (0.60 s)</output>
                </div>
                <input id="setting-pit-hold" type="range" min="300" max="1500" step="50" value="600" />
              </div>
            </section>
          </div>
          <div class="dialog-footer">
            <form method="dialog">
              <button type="submit" class="btn btn-primary" autofocus>Listo</button>
            </form>
          </div>
        </dialog>
      </div>
    `;
  }

  private renderRaceLaneCard(lane: LaneId): string {
    return `
      <article id="race-card-${lane}" class="race-lane-card lane-${lane}" data-lane="${lane}">
        <div class="race-card-top">
          <div class="race-pos-group">
            <span id="race-lane-${lane}-pos" class="race-position">${lane}º</span>
            <div id="race-lane-${lane}-car-thumb" class="race-car-thumb" aria-hidden="true">
              ${renderCarSilhouetteSvg('race-car-svg')}
            </div>
            <div class="race-driver-block">
              <div class="race-driver-meta-row">
                <span class="race-lane-tag">Carril ${lane}</span>
                <span id="race-lane-${lane}-dorsal" class="driver-dorsal-mini">#${lane}</span>
                <span id="race-lane-${lane}-maint-badge" class="maint-alert-pill" hidden>Mantenimiento</span>
              </div>
              <h2 id="race-lane-${lane}-name" class="race-driver-name">Carril ${lane}</h2>
              <div class="race-car-line">
                <span id="race-lane-${lane}-car" class="race-car-name">Sin coche asignado</span>
                <button
                  id="race-lane-${lane}-assign-btn"
                  type="button"
                  class="btn-inline-change"
                  data-assign-lane="${lane}"
                >
                  Cambiar
                </button>
              </div>
            </div>
          </div>
          <div class="race-top-badges">
            <span id="race-lane-${lane}-dnf-badge" class="race-dnf-badge" hidden>ABANDONO (DNF)</span>
            <span id="race-lane-${lane}-gap" class="race-gap-badge">En parrilla</span>
          </div>
        </div>

        <div class="race-lap-hero">
          <span class="race-lap-label">VUELTAS</span>
          <div class="race-lap-counter">
            <span id="race-lane-${lane}-laps" class="race-lap-number">0</span>
            <span id="race-lane-${lane}-laps-target" class="race-lap-target">/ 15</span>
          </div>
        </div>

        <div class="race-times-grid">
          <div class="race-time-box">
            <span class="race-time-label">Última vuelta</span>
            <span id="race-lane-${lane}-last" class="race-time-value">--.-- s</span>
            <span id="race-lane-${lane}-speed" class="race-speed-value">-- km/h (1:43)</span>
          </div>

          <div id="race-lane-${lane}-best-box" class="race-time-box race-best-box">
            <div class="race-best-header">
              <span class="race-time-label">Mejor vuelta</span>
              <span id="race-lane-${lane}-vr" class="vr-badge" hidden>VR</span>
            </div>
            <span id="race-lane-${lane}-best" class="race-time-value">--.-- s</span>
          </div>
        </div>

        <div id="race-lane-${lane}-fuel-block" class="race-fuel-block">
          <div class="race-fuel-header">
            <span id="race-lane-${lane}-fuel-text" class="race-fuel-text">100 % · ~6.0 vtas</span>
            <span id="race-lane-${lane}-pit-count" class="race-pit-count">Boxes: 0</span>
          </div>
          <div
            id="race-lane-${lane}-fuel-meter"
            class="fuel-meter-track"
            role="meter"
            aria-label="Combustible Carril ${lane}"
            aria-valuemin="0"
            aria-valuemax="100"
            aria-valuenow="100"
          >
            <div id="race-lane-${lane}-fuel-bar" class="fuel-meter-fill fuel-level-high"></div>
          </div>
          <div id="race-lane-${lane}-pit-banner" class="race-pit-banner" role="status" aria-live="polite" hidden></div>
          <div id="race-lane-${lane}-nofuel-flash" class="race-nofuel-flash" role="status" aria-live="assertive" hidden>
            SIN GASOLINA
          </div>
        </div>

        <div class="race-mini-signal" aria-label="Señal en vivo Carril ${lane}">
          <div class="mini-signal-header">
            <span>Señal sensor</span>
            <span id="race-lane-${lane}-signal-text" class="mini-signal-val">0</span>
          </div>
          <div class="meter-track meter-track-slim">
            <div id="race-lane-${lane}-signal-bar" class="meter-fill"></div>
            <div id="race-lane-${lane}-signal-threshold" class="meter-threshold"></div>
          </div>
        </div>
      </article>
    `;
  }

  private q<T extends HTMLElement>(selector: string): T {
    const el = this.container.querySelector<T>(selector);
    if (!el) {
      throw new Error(`Elemento DOM requerido no encontrado en RacePanelView: ${selector}`);
    }
    return el;
  }

  private bindLaneCard(lane: LaneId) {
    return {
      card: this.q<HTMLElement>(`#race-card-${lane}`),
      position: this.q<HTMLElement>(`#race-lane-${lane}-pos`),
      carThumb: this.q<HTMLElement>(`#race-lane-${lane}-car-thumb`),
      dorsalBadge: this.q<HTMLElement>(`#race-lane-${lane}-dorsal`),
      name: this.q<HTMLElement>(`#race-lane-${lane}-name`),
      carName: this.q<HTMLElement>(`#race-lane-${lane}-car`),
      maintBadge: this.q<HTMLElement>(`#race-lane-${lane}-maint-badge`),
      assignBtn: this.q<HTMLButtonElement>(`#race-lane-${lane}-assign-btn`),
      gap: this.q<HTMLElement>(`#race-lane-${lane}-gap`),
      dnfBadge: this.q<HTMLElement>(`#race-lane-${lane}-dnf-badge`),
      laps: this.q<HTMLElement>(`#race-lane-${lane}-laps`),
      lapsTarget: this.q<HTMLElement>(`#race-lane-${lane}-laps-target`),
      lastLap: this.q<HTMLElement>(`#race-lane-${lane}-last`),
      scaleSpeed: this.q<HTMLElement>(`#race-lane-${lane}-speed`),
      bestLap: this.q<HTMLElement>(`#race-lane-${lane}-best`),
      bestLapCard: this.q<HTMLElement>(`#race-lane-${lane}-best-box`),
      vrBadge: this.q<HTMLElement>(`#race-lane-${lane}-vr`),
      fuelBlock: this.q<HTMLElement>(`#race-lane-${lane}-fuel-block`),
      fuelText: this.q<HTMLElement>(`#race-lane-${lane}-fuel-text`),
      pitCount: this.q<HTMLElement>(`#race-lane-${lane}-pit-count`),
      fuelMeter: this.q<HTMLElement>(`#race-lane-${lane}-fuel-meter`),
      fuelBar: this.q<HTMLElement>(`#race-lane-${lane}-fuel-bar`),
      pitBanner: this.q<HTMLElement>(`#race-lane-${lane}-pit-banner`),
      noFuelFlash: this.q<HTMLElement>(`#race-lane-${lane}-nofuel-flash`),
      signalBar: this.q<HTMLElement>(`#race-lane-${lane}-signal-bar`),
      signalThreshold: this.q<HTMLElement>(`#race-lane-${lane}-signal-threshold`),
      signalText: this.q<HTMLElement>(`#race-lane-${lane}-signal-text`),
      flashTimer: null as number | null,
      noFuelTimer: null as number | null,
    };
  }

  /**
   * Fábrica extensible de adaptadores detrás de `SensorPort`.
   * Permite enchufar `Esp32WsAdapter` en la Iteración 4B sin modificar la UI.
   */
  private createSensorAdapter(source: SensorSourceType): SensorAdapterBundle {
    switch (source) {
      case 'webrtc': {
        const host = new WebRtcPanelHost({ roomCode: this.panelConfig.roomCode });
        this.panelConfig.roomCode = host.getRoomCode();
        savePanelConfig(this.panelConfig);
        return {
          port: host,
          host,
          localSensor: null,
          keyboardAdapter: null,
        };
      }

      case 'local-camera': {
        const localCfg = this.localPersistedSensorConfig ?? loadSensorConfig();
        this.localPersistedSensorConfig = localCfg;
        const lapFilter = new LapFilter({
          threshold: this.sensorConfig.threshold,
          cooldownMs: this.sensorConfig.cooldownMs,
          pitHoldMs: this.sensorConfig.pitHoldMs,
        });
        const localSensor = new OpticalSensor({
          videoElement: this.localVideoEl,
          lapFilter,
          rois: localCfg.rois,
          autoAdapt: this.sensorConfig.autoAdapt,
        });
        return {
          port: localSensor,
          host: null,
          localSensor,
          keyboardAdapter: null,
        };
      }

      case 'keyboard-sim': {
        const keyboardAdapter = new KeyboardSimAdapter({
          cooldownMs: this.sensorConfig.cooldownMs,
          pitHoldMs: this.sensorConfig.pitHoldMs,
        });
        return {
          port: keyboardAdapter,
          host: null,
          localSensor: null,
          keyboardAdapter,
        };
      }

      case 'esp32':
        throw new Error('El adaptador ESP32 (Wi-Fi) estará disponible en la Iteración 4B.');
    }
  }

  private teardownCurrentSensor(): void {
    if (this.localCalibTimerId !== null) {
      window.clearTimeout(this.localCalibTimerId);
      this.localCalibTimerId = null;
    }
    this.localCalibrationRunning = false;
    this.isRemoteCalibrating = false;

    for (const unsub of this.sensorUnsubscribes) {
      unsub();
    }
    this.sensorUnsubscribes.length = 0;

    if (this.pairingDialog.open) {
      this.pairingDialog.close();
    }

    this.localRoiOverlay?.destroy();
    this.localRoiOverlay = null;

    this.sensorPort?.stop();
    this.sensorPort = null;
    this.host = null;
    this.localSensor = null;
    this.keyboardAdapter = null;

    this.connectionState = 'disconnected';
    this.lastConfirmedRemoteConfig = null;
    this.latestMetrics = {
      fps: 0,
      width: 0,
      height: 0,
      isCalibrated: false,
    };

    for (const lane of LANE_IDS) {
      this.laneUi[lane].signalBar.style.transform = 'scaleX(0)';
      this.laneUi[lane].signalText.textContent = '0';
    }
  }

  private mountSensorSource(source: SensorSourceType, persistSelection: boolean): void {
    if (!isSensorSourceAvailable(source)) {
      this.sensorSourceSelect.value = this.activeSensorSource;
      return;
    }

    this.clearError();
    this.teardownCurrentSensor();

    const bundle = this.createSensorAdapter(source);
    this.activeSensorSource = source;
    this.sensorPort = bundle.port;
    this.host = bundle.host;
    this.localSensor = bundle.localSensor;
    this.keyboardAdapter = bundle.keyboardAdapter;
    this.sensorSourceSelect.value = source;

    if (persistSelection) {
      this.panelConfig.sensorSource = source;
      savePanelConfig(this.panelConfig);
    }

    if (source === 'local-camera' && this.localPersistedSensorConfig) {
      const localCfg = this.localPersistedSensorConfig;
      this.localRoiOverlay = new RoiOverlay({
        container: this.localRoiEl,
        video: this.localVideoEl,
        initialRois: localCfg.rois,
        onChange: (rois) => {
          localCfg.rois = rois;
          this.localSensor?.setRois(rois);
        },
        onCommit: (rois) => {
          localCfg.rois = rois;
          saveSensorConfig(localCfg);
        },
      });
    }

    this.bindSensorEvents();
    this.updateSensorSourceChrome();

    if (this.host) {
      void this.startRemoteHost();
    } else if (this.keyboardAdapter) {
      void this.keyboardAdapter.start().then(() => {
        if (this.activeSensorSource === 'keyboard-sim' && !this.destroyed) {
          this.connectionState = 'connected';
          this.renderSensorStatusBadge();
        }
      });
    }

    this.renderSensorStatusBadge();
    this.updateSensorSyncNote();
  }

  private updateSensorSourceChrome(): void {
    const source = this.activeSensorSource;
    this.keyboardSimBannerEl.hidden = source !== 'keyboard-sim';
    this.localCameraDrawerEl.hidden = source !== 'local-camera';

    if (source === 'webrtc') {
      this.pairOrCameraBtn.hidden = false;
      this.pairOrCameraBtn.textContent = `Emparejar (${this.host?.getRoomCode() ?? '----'})`;
      this.calibrateBtn.hidden = false;
      this.calibrateBtn.disabled = this.connectionState !== 'connected';
      this.calibrateBtn.textContent = 'Calibrar Sensor';
      this.calibrateBtn.classList.remove('is-success', 'needs-recalibration');
      this.settingsSensorHeadingEl.textContent = 'Sensor Óptico (iPhone WebRTC)';
    } else if (source === 'local-camera') {
      this.pairOrCameraBtn.hidden = false;
      this.pairOrCameraBtn.textContent = 'Cámara Local';
      this.localToggleCameraBtn.textContent = 'Iniciar Cámara';
      this.localToggleCameraBtn.classList.remove('is-running');
      this.localToggleCameraBtn.disabled = false;
      this.calibrateBtn.hidden = false;
      this.calibrateBtn.disabled = true;
      this.calibrateBtn.textContent = 'Calibrar Sensor';
      this.calibrateBtn.classList.remove('is-success', 'needs-recalibration');
      this.settingsSensorHeadingEl.textContent = 'Sensor Óptico (Cámara Local)';
      this.localRoiOverlay?.updateLayout();
    } else {
      this.pairOrCameraBtn.hidden = true;
      this.calibrateBtn.hidden = true;
      this.calibrateBtn.disabled = true;
      this.settingsSensorHeadingEl.textContent = 'Simulador de Teclado (1 / 2)';
    }
  }

  private async startRemoteHost(): Promise<void> {
    if (!this.host) {
      return;
    }
    this.updatePairingModalContent();
    try {
      await this.host.start();
      this.clearError();
      this.updatePairingModalContent();
    } catch {
      this.showError(
        'No se pudo registrar la sala en el servidor de señalización PeerJS. Verifica la conexión Wi-Fi y reintenta.'
      );
    }
  }

  private bindSensorEvents(): void {
    if (!this.sensorPort) {
      return;
    }

    this.sensorUnsubscribes.push(
      this.sensorPort.onPass((event) => {
        this.handleLanePass(event);
      }),
      this.sensorPort.onPitEnter((event) => {
        this.handlePitEnter(event);
      }),
      this.sensorPort.onPitExit((event) => {
        this.handlePitExit(event);
      }),
      this.sensorPort.onSignal((reading) => {
        this.handleSignalReading(reading);
      }),
      this.sensorPort.onMetrics((metrics) => {
        this.latestMetrics = metrics;
        this.renderSensorStatusBadge();
      })
    );

    if (this.sensorPort.onConnectionState && !this.host) {
      this.sensorUnsubscribes.push(
        this.sensorPort.onConnectionState((state) => {
          this.connectionState = state;
          this.renderSensorStatusBadge();
        })
      );
    }

    if (this.host) {
      this.sensorUnsubscribes.push(
        this.host.onConnectionState((state) => {
          this.connectionState = state;
          this.renderSensorStatusBadge();
          this.updatePairingLiveStatus();
          if (state === 'connected') {
            this.calibrateBtn.disabled = false;
            // Al conectar el sensor, el Panel impone inmediatamente su configuración guardada
            this.lastRemoteConfigResyncAtMs = performance.now();
            this.host?.sendConfig(this.sensorConfig);
            if (this.pairingDialog.open) {
              window.setTimeout(() => {
                if (this.connectionState === 'connected' && this.pairingDialog.open) {
                  this.pairingDialog.close();
                }
              }, 900);
            }
          } else {
            this.lastConfirmedRemoteConfig = null;
            this.isRemoteCalibrating = false;
            this.calibrateBtn.disabled = true;
            this.calibrateBtn.textContent = 'Calibrar Sensor';
            this.calibrateBtn.classList.remove('is-success', 'needs-recalibration');
          }
        }),
        this.host.onCalibrationState((msg) => {
          this.handleRemoteCalibrationState(msg);
        }),
        this.host.onRemoteConfig((remoteCfg) => {
          // PROHIBIDO sobrescribir la configuración/sliders del iPad con telemetría periódica.
          // Solo registramos lo confirmado por el sensor y reenviamos CMD_SET_CONFIG si hay desfase.
          this.lastConfirmedRemoteConfig = remoteCfg;
          const matchesPanel =
            remoteCfg.threshold === this.sensorConfig.threshold &&
            remoteCfg.cooldownMs === this.sensorConfig.cooldownMs &&
            remoteCfg.autoAdapt === this.sensorConfig.autoAdapt &&
            remoteCfg.pitHoldMs === this.sensorConfig.pitHoldMs;

          if (!matchesPanel && this.connectionState === 'connected') {
            const now = performance.now();
            if (now - this.lastRemoteConfigResyncAtMs >= REMOTE_CONFIG_RESYNC_THROTTLE_MS) {
              this.lastRemoteConfigResyncAtMs = now;
              this.host?.sendConfig(this.sensorConfig);
            }
          }
          this.renderSensorStatusBadge();
          this.updateSensorSyncNote();
        }),
        this.host.onPitTelemetry((remotePit) => {
          // Red de seguridad: si el sensor reporta un coche parado en boxes durante RUNNING
          // y el Panel aún no lo tenía marcado en boxes (p. ej. paquete perdido o parado antes de GO)
          if (this.engine.getStatus() !== 'RUNNING' || !this.engine.isFuelActive()) {
            return;
          }
          const snap = this.engine.getSnapshot();
          for (const lane of LANE_IDS) {
            const engineInPit = snap.lanes[lane].fuel.inPit;
            const isDnf = snap.lanes[lane].fuel.isDnf;
            if (remotePit[lane] && !engineInPit && !isDnf) {
              this.handlePitEnter({ lane, timestampMs: performance.now() });
            } else if (!remotePit[lane] && engineInPit) {
              this.handlePitExit({ lane, timestampMs: performance.now() });
            }
          }
        }),
        this.host.onRoomCodeChange((roomCode) => {
          this.panelConfig.roomCode = roomCode;
          savePanelConfig(this.panelConfig);
          this.updatePairingModalContent();
        })
      );
    }
  }

  private bindUiEvents(): void {
    this.backBtn.addEventListener('click', () => {
      this.onBack();
    });

    this.sensorSourceSelect.addEventListener('change', () => {
      const next = this.sensorSourceSelect.value;
      if (!isSensorSourceType(next) || !isSensorSourceAvailable(next)) {
        this.sensorSourceSelect.value = this.activeSensorSource;
        return;
      }
      if (next === this.activeSensorSource) {
        return;
      }
      const status = this.engine.getStatus();
      if (status === 'RUNNING' || status === 'COUNTDOWN') {
        this.pendingSensorSwitchSource = next;
        const targetMeta = SENSOR_SOURCES.find((s) => s.id === next);
        this.sensorSwitchMessageEl.textContent = `Hay una sesión en curso. ¿Cambiar ahora el adaptador de sensor a "${targetMeta?.label ?? next}"? Se detendrá el adaptador actual.`;
        this.sensorSwitchDialog.showModal();
        return;
      }
      this.mountSensorSource(next, true);
    });

    this.sensorSwitchConfirmBtn.addEventListener('click', () => {
      const next = this.pendingSensorSwitchSource;
      this.pendingSensorSwitchSource = null;
      this.sensorSwitchDialog.close();
      if (next) {
        this.mountSensorSource(next, true);
      }
    });

    this.sensorSwitchDialog.addEventListener('close', () => {
      if (this.pendingSensorSwitchSource) {
        this.pendingSensorSwitchSource = null;
        this.sensorSourceSelect.value = this.activeSensorSource;
      }
    });

    this.testModeToggle.addEventListener('change', () => {
      this.testMode = this.testModeToggle.checked;
      this.renderTestModeState();
    });

    // Navegación por pestañas (sin destruir RaceEngine ni la sesión activa)
    for (const tabBtn of this.tabButtons) {
      tabBtn.addEventListener('click', () => {
        const tab = tabBtn.dataset.panelTab as PanelTabId | undefined;
        if (tab) {
          this.switchTab(tab);
        }
      });
      tabBtn.addEventListener('keydown', (event) => {
        const idx = this.tabButtons.indexOf(tabBtn);
        if (idx === -1) {
          return;
        }
        let nextIdx = -1;
        if (event.key === 'ArrowRight') {
          nextIdx = (idx + 1) % this.tabButtons.length;
        } else if (event.key === 'ArrowLeft') {
          nextIdx = (idx - 1 + this.tabButtons.length) % this.tabButtons.length;
        } else if (event.key === 'Home') {
          nextIdx = 0;
        } else if (event.key === 'End') {
          nextIdx = this.tabButtons.length - 1;
        }
        if (nextIdx >= 0) {
          event.preventDefault();
          const target = this.tabButtons[nextIdx];
          target.focus();
          const tab = target.dataset.panelTab as PanelTabId | undefined;
          if (tab) {
            this.switchTab(tab);
          }
        }
      });
    }

    this.quickTrackSelect.addEventListener('change', () => {
      const trackId = this.quickTrackSelect.value;
      if (!trackId || !this.garageService) {
        return;
      }
      void this.garageService.setActiveTrack(trackId).then(() => this.refreshGarageState());
    });

    this.liveHuntToggleBtn.addEventListener('click', () => {
      this.liveRecordHuntOpen = !this.liveRecordHuntOpen;
      this.liveHuntPanelEl.hidden = !this.liveRecordHuntOpen;
      this.liveHuntToggleBtn.setAttribute('aria-expanded', String(this.liveRecordHuntOpen));
      this.liveHuntToggleBtn.classList.toggle('is-active-toggle', this.liveRecordHuntOpen);
      if (this.liveRecordHuntOpen) {
        this.renderLiveRecordHunt();
      }
    });

    this.container
      .querySelector('[data-open-records-tab]')
      ?.addEventListener('click', () => this.switchTab('records'));

    for (const laneId of LANE_IDS) {
      this.laneUi[laneId].assignBtn.addEventListener('click', () => {
        this.openLaneAssignDialog(laneId);
      });
    }

    this.container
      .querySelector('[data-close-assign-dialog]')
      ?.addEventListener('click', () => this.laneAssignDialog.close());

    this.laneAssignForm.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!this.garageService) {
        return;
      }
      const driverId = this.laneAssignDriverSelect.value;
      const carId = this.laneAssignCarSelect.value;
      if (!driverId || !carId) {
        return;
      }
      void this.garageService
        .setLaneAssignment(this.assigningLane, { driverId, carId })
        .then(() => {
          this.laneAssignDialog.close();
          return this.refreshGarageState();
        });
    });

    this.pairOrCameraBtn.addEventListener('click', () => {
      if (this.activeSensorSource === 'webrtc') {
        this.openPairingModal();
      } else if (this.activeSensorSource === 'local-camera') {
        this.localCameraDrawerEl.hidden = !this.localCameraDrawerEl.hidden;
        if (!this.localCameraDrawerEl.hidden) {
          this.localRoiOverlay?.updateLayout();
        }
      }
    });

    this.localToggleCameraBtn.addEventListener('click', () => {
      this.audio.unlock();
      void this.toggleLocalCamera();
    });

    this.calibrateBtn.addEventListener('click', () => {
      this.audio.unlock();
      void this.triggerCalibration();
    });

    this.voiceToggleBtn.addEventListener('click', () => {
      this.audio.unlock();
      const next = !this.panelConfig.voiceEnabled;
      this.panelConfig.voiceEnabled = next;
      this.audio.setVoiceEnabled(next);
      this.toggleVoice.checked = next;
      this.renderVoiceButton();
      savePanelConfig(this.panelConfig);
    });

    this.settingsBtn.addEventListener('click', () => {
      this.syncSettingsControls();
      this.settingsDialog.showModal();
    });

    this.modeRaceBtn.addEventListener('click', () => {
      this.setSessionMode('RACE');
    });

    this.modePracticeBtn.addEventListener('click', () => {
      this.setSessionMode('PRACTICE');
    });

    this.lapPresetsContainer.addEventListener('click', (event) => {
      const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-lap-preset]');
      if (!target) {
        return;
      }
      const laps = Number(target.dataset.lapPreset);
      if (Number.isFinite(laps) && laps >= 1) {
        this.setTargetLaps(laps);
      }
    });

    this.startRaceBtn.addEventListener('click', () => {
      // Desbloqueo síncrono obligatorio en Safari iPadOS para AudioContext y SpeechSynthesis
      this.audio.unlock();
      this.handleStartRaceClick();
    });

    this.redFlagBtn.addEventListener('click', () => {
      this.audio.unlock();
      this.handleRedFlagClick();
    });

    this.resetRaceBtn.addEventListener('click', () => {
      this.resetRace();
    });

    this.podiumNewRaceBtn.addEventListener('click', () => {
      this.resetRace();
    });

    this.podiumCsvBtn.addEventListener('click', () => {
      this.exportLastRaceCsv();
    });

    this.podiumRegisterChampBtn.addEventListener('click', () => {
      void this.handleRegisterPodiumRaceInChampionship();
    });

    this.podiumChampSelect.addEventListener('change', () => {
      this.syncPodiumChampionshipControls();
    });

    this.pairingCopyBtn.addEventListener('click', () => {
      if (!this.host) {
        return;
      }
      const url = this.host.getPairingUrl();
      void navigator.clipboard?.writeText(url).then(() => {
        this.pairingCopyBtn.textContent = 'Enlace copiado ✓';
        window.setTimeout(() => {
          this.pairingCopyBtn.textContent = 'Copiar enlace';
        }, 1600);
      });
    });

    this.pairingRegenBtn.addEventListener('click', () => {
      if (!this.host) {
        return;
      }
      void this.host.regenerateRoomCode().then(() => {
        this.updatePairingModalContent();
      });
    });

    // Ajustes en caliente
    const onNameChange = (): void => {
      this.panelConfig.laneNames = {
        1: this.inputLane1Name.value.trim() || 'Carril 1',
        2: this.inputLane2Name.value.trim() || 'Carril 2',
      };
      const snap = this.engine.updateConfig({ laneNames: this.panelConfig.laneNames });
      this.renderRaceSnapshot(snap);
      savePanelConfig(this.panelConfig);
    };
    this.inputLane1Name.addEventListener('input', onNameChange);
    this.inputLane2Name.addEventListener('input', onNameChange);

    this.inputTargetLaps.addEventListener('change', () => {
      const value = Math.max(1, Math.min(999, Math.round(Number(this.inputTargetLaps.value) || 15)));
      this.setTargetLaps(value);
    });

    this.inputTrackLength.addEventListener('change', () => {
      const value = Math.max(0.1, Math.min(500, Number(this.inputTrackLength.value) || 0));
      this.panelConfig.trackLengthMeters = value;
      const snap = this.engine.updateConfig({ trackLengthMeters: value });
      this.renderRaceSnapshot(snap);
      savePanelConfig(this.panelConfig);
      const activeTrack = this.getActiveTrack();
      if (this.garageService && activeTrack) {
        void this.garageService
          .updateTrack(activeTrack.id, { lengthMeters: value })
          .then(() => this.refreshGarageState());
      }
    });

    this.toggleSound.addEventListener('change', () => {
      this.panelConfig.soundEnabled = this.toggleSound.checked;
      this.audio.setSoundEnabled(this.panelConfig.soundEnabled);
      savePanelConfig(this.panelConfig);
    });

    this.toggleVoice.addEventListener('change', () => {
      this.panelConfig.voiceEnabled = this.toggleVoice.checked;
      this.audio.setVoiceEnabled(this.panelConfig.voiceEnabled);
      this.renderVoiceButton();
      savePanelConfig(this.panelConfig);
    });

    this.toggleAutoAdapt.addEventListener('change', () => {
      this.pushSensorConfigChange({ autoAdapt: this.toggleAutoAdapt.checked });
    });

    const onThresholdUpdate = (): void => {
      const threshold = Math.round(Number(this.sliderThreshold.value));
      updateRangeProgressVar(this.sliderThreshold);
      this.outputThreshold.textContent = String(threshold);
      this.pushSensorConfigChange({ threshold });
    };
    this.sliderThreshold.addEventListener('input', onThresholdUpdate);
    this.sliderThreshold.addEventListener('change', onThresholdUpdate);

    const onCooldownUpdate = (): void => {
      const cooldownMs = Math.round(Number(this.sliderCooldown.value));
      updateRangeProgressVar(this.sliderCooldown);
      this.outputCooldown.textContent = `${cooldownMs} ms (${(cooldownMs / 1000).toFixed(1)} s)`;
      this.pushSensorConfigChange({ cooldownMs });
    };
    this.sliderCooldown.addEventListener('input', onCooldownUpdate);
    this.sliderCooldown.addEventListener('change', onCooldownUpdate);

    const onPitHoldUpdate = (): void => {
      const pitHoldMs = Math.round(Number(this.sliderPitHold.value));
      updateRangeProgressVar(this.sliderPitHold);
      this.outputPitHold.textContent = `${pitHoldMs} ms (${(pitHoldMs / 1000).toFixed(2)} s)`;
      this.pushSensorConfigChange({ pitHoldMs });
    };
    this.sliderPitHold.addEventListener('input', onPitHoldUpdate);
    this.sliderPitHold.addEventListener('change', onPitHoldUpdate);

    // Al pulsar "Listo" o cerrar el modal de Ajustes, persistimos y reenviamos la configuración completa
    this.settingsDialog.addEventListener('close', () => {
      this.pushSensorConfigChange({ ...this.sensorConfig });
    });

    // Ajustes de Combustible y Boxes
    const updateFuelSetting = (partial: Partial<FuelConfig>): void => {
      this.panelConfig.fuel = sanitizeFuelConfig(partial, this.panelConfig.fuel);
      savePanelConfig(this.panelConfig);
      const snap = this.engine.updateConfig({ fuel: this.panelConfig.fuel });
      this.syncFuelSettingsControls();
      this.renderRaceSnapshot(snap);
      this.syncRefuelAudio(snap);
    };

    this.toggleFuelEnabled.addEventListener('change', () => {
      updateFuelSetting({ enabled: this.toggleFuelEnabled.checked });
    });

    this.toggleFuelPractice.addEventListener('change', () => {
      updateFuelSetting({ enabledInPractice: this.toggleFuelPractice.checked });
    });

    this.sliderFuelAutonomy.addEventListener('input', () => {
      const autonomyLaps = Math.round(Number(this.sliderFuelAutonomy.value));
      updateRangeProgressVar(this.sliderFuelAutonomy);
      this.outputFuelAutonomy.textContent = `${autonomyLaps} vueltas`;
      updateFuelSetting({ autonomyLaps });
    });

    this.sliderFuelRefuelSec.addEventListener('input', () => {
      const fullRefuelTimeSec = Number(this.sliderFuelRefuelSec.value);
      updateRangeProgressVar(this.sliderFuelRefuelSec);
      this.outputFuelRefuelSec.textContent = `${fullRefuelTimeSec.toFixed(1)} s`;
      updateFuelSetting({ fullRefuelTimeSec });
    });

    this.toggleFuelPartial.addEventListener('change', () => {
      updateFuelSetting({ allowPartialRefuel: this.toggleFuelPartial.checked });
    });

    this.toggleFuelPace.addEventListener('change', () => {
      updateFuelSetting({ paceConsumptionEnabled: this.toggleFuelPace.checked });
    });

    this.selectFuelEmptyRule.addEventListener('change', () => {
      const emptyRule: FuelEmptyRule =
        this.selectFuelEmptyRule.value === 'DNF' ? 'DNF' : 'IGNORE_LAPS';
      updateFuelSetting({ emptyRule });
    });
  }

  private pushSensorConfigChange(partial: Partial<SensorRuntimeConfig>): void {
    this.sensorConfig = sanitizePanelSensorConfig({
      ...this.sensorConfig,
      ...partial,
    });
    this.panelConfig.sensor = { ...this.sensorConfig };
    savePanelConfig(this.panelConfig);

    this.engine.updateConfig({
      startGraceMs: Math.min(DEFAULT_START_GRACE_MS, this.sensorConfig.cooldownMs),
    });

    this.renderMiniThresholdMarks();
    this.renderSensorStatusBadge();
    this.updateSensorSyncNote();

    if (this.host) {
      this.lastRemoteConfigResyncAtMs = performance.now();
      this.host.sendConfig(this.sensorConfig);
    } else if (this.keyboardAdapter) {
      this.keyboardAdapter.updateConfig({
        cooldownMs: this.sensorConfig.cooldownMs,
        pitHoldMs: this.sensorConfig.pitHoldMs,
      });
    } else if (this.localSensor && this.localPersistedSensorConfig) {
      if (partial.threshold !== undefined) {
        this.localSensor.updateFilterConfig({ threshold: this.sensorConfig.threshold });
        this.localPersistedSensorConfig.threshold = this.sensorConfig.threshold;
      }
      if (partial.cooldownMs !== undefined) {
        this.localSensor.updateFilterConfig({ cooldownMs: this.sensorConfig.cooldownMs });
        this.localPersistedSensorConfig.cooldownMs = this.sensorConfig.cooldownMs;
      }
      if (partial.pitHoldMs !== undefined) {
        this.localSensor.updateFilterConfig({ pitHoldMs: this.sensorConfig.pitHoldMs });
        this.localPersistedSensorConfig.pitHoldMs = this.sensorConfig.pitHoldMs;
      }
      if (partial.autoAdapt !== undefined) {
        this.localSensor.setAutoAdapt(this.sensorConfig.autoAdapt);
        this.localPersistedSensorConfig.autoAdaptLight = this.sensorConfig.autoAdapt;
      }
      saveSensorConfig(this.localPersistedSensorConfig);
    }
  }

  private setSessionMode(mode: SessionMode): void {
    if (this.engine.getStatus() === 'RUNNING' || this.engine.getStatus() === 'COUNTDOWN') {
      return;
    }
    this.panelConfig.sessionMode = mode;
    savePanelConfig(this.panelConfig);
    const snap = this.engine.updateConfig({ mode });
    this.renderSessionModeControls();
    this.renderRaceSnapshot(snap);
  }

  private setTargetLaps(laps: number): void {
    this.panelConfig.targetLaps = laps;
    this.inputTargetLaps.value = String(laps);
    savePanelConfig(this.panelConfig);
    const snap = this.engine.updateConfig({ targetLaps: laps });
    this.renderSessionModeControls();
    this.renderRaceSnapshot(snap);
  }

  private handleStartRaceClick(): void {
    const status = this.engine.getStatus();
    if (status === 'RUNNING' || status === 'COUNTDOWN') {
      return;
    }

    if (status === 'FINISHED') {
      this.engine.reset();
    }

    this.resetLapRecordingBuffer();

    if (this.panelConfig.sessionMode === 'PRACTICE') {
      this.cancelCountdownTimers();
      this.clearF1Lights();
      this.engine.startRace(this.getSensorNowMs(), performance.now());
      this.audio.playLightsOut();
      this.raceStateBannerEl.textContent = 'Práctica libre activa';
      this.lightsBarEl.classList.remove('is-red-flag', 'is-countdown');
      this.lightsBarEl.classList.add('is-green');
      this.renderRaceSnapshot(this.engine.getSnapshot());
      this.startFuelLoop();
      return;
    }

    // Modo RACE: secuencia oficial de 5 luces rojas F1 (1 por segundo) -> apagado simultáneo
    this.runF1Countdown();
  }

  private runF1Countdown(): void {
    this.cancelCountdownTimers();
    this.clearF1Lights();
    this.podiumSectionEl.hidden = true;

    if (!this.engine.startCountdown()) {
      return;
    }

    this.lightsBarEl.classList.remove('is-green', 'is-red-flag');
    this.lightsBarEl.classList.add('is-countdown');
    this.raceStateBannerEl.textContent = 'Preparados…';
    this.renderRaceSnapshot(this.engine.getSnapshot());

    for (let i = 0; i < F1_LIGHT_COUNT; i += 1) {
      const timerId = window.setTimeout(() => {
        if (this.destroyed || this.engine.getStatus() !== 'COUNTDOWN') {
          return;
        }
        this.lightEls[i]?.classList.add('is-on');
        this.audio.playCountdownLight();
        this.raceStateBannerEl.textContent = `Semáforo ${i + 1} / ${F1_LIGHT_COUNT}`;
      }, i * F1_LIGHT_STEP_MS);
      this.countdownTimerIds.push(timerId);
    }

    const lightsOutTimerId = window.setTimeout(() => {
      if (this.destroyed || this.engine.getStatus() !== 'COUNTDOWN') {
        return;
      }
      this.clearF1Lights();
      this.lightsBarEl.classList.remove('is-countdown');
      this.lightsBarEl.classList.add('is-green');
      this.raceStateBannerEl.textContent = '¡SALIDA!';

      this.engine.startRace(this.getSensorNowMs(), performance.now());
      this.audio.playLightsOut();
      this.renderRaceSnapshot(this.engine.getSnapshot());
      this.startFuelLoop();

      this.lightsOutBannerTimerId = window.setTimeout(() => {
        if (this.engine.getStatus() === 'RUNNING') {
          this.raceStateBannerEl.textContent = 'Carrera en curso';
        }
        this.lightsOutBannerTimerId = null;
      }, 2200);
    }, F1_LIGHT_COUNT * F1_LIGHT_STEP_MS);

    this.countdownTimerIds.push(lightsOutTimerId);
  }

  private handleRedFlagClick(): void {
    const status = this.engine.getStatus();
    if (status === 'RUNNING') {
      this.stopFuelLoop();
      this.engine.pause(this.getSensorNowMs(), performance.now());
      this.audio.playRedFlag();
      this.lightsBarEl.classList.remove('is-green');
      this.lightsBarEl.classList.add('is-red-flag');
      this.raceStateBannerEl.textContent = 'BANDERA ROJA · Carrera pausada';
      this.renderRaceSnapshot(this.engine.getSnapshot());
    } else if (status === 'PAUSED') {
      this.engine.resume(this.getSensorNowMs(), performance.now());
      this.audio.playLightsOut();
      this.lightsBarEl.classList.remove('is-red-flag');
      this.lightsBarEl.classList.add('is-green');
      this.raceStateBannerEl.textContent = 'Bandera verde · Carrera reanudada';
      this.renderRaceSnapshot(this.engine.getSnapshot());
      this.startFuelLoop();
    }
  }

  private resetRace(): void {
    this.stopFuelLoop();
    this.cancelCountdownTimers();
    this.clearF1Lights();
    this.audio.cancelSpeech();
    this.localSensor?.resetLapFilter();
    this.keyboardAdapter?.reset();
    this.resetLapRecordingBuffer();
    const snap = this.engine.reset();
    this.lightsBarEl.classList.remove('is-green', 'is-red-flag', 'is-countdown');
    this.raceStateBannerEl.textContent =
      this.panelConfig.sessionMode === 'RACE' ? 'Listo para la salida' : 'Listo para práctica libre';
    this.podiumSectionEl.hidden = true;
    for (const lane of LANE_IDS) {
      this.laneUi[lane].noFuelFlash.hidden = true;
      this.laneUi[lane].card.classList.remove('is-nofuel-flash');
      this.localRoiOverlay?.setLaneInPit(lane, false);
    }
    this.renderRaceSnapshot(snap);
  }

  private resetLapRecordingBuffer(): void {
    this.currentRaceLaps = [];
    this.laneHadPitOnCurrentLap = { 1: false, 2: false };
    this.lastFinishedRace = null;
    this.lastFinishedRaceWasTestMode = false;
    this.podiumChampFeedbackEl.hidden = true;
    this.podiumChampFeedbackEl.textContent = '';
  }

  private handlePitEnter(event: PitEvent): void {
    this.localRoiOverlay?.setLaneInPit(event.lane, true);
    const res = this.engine.onPitEnter(event, performance.now());
    if (res.events.some((e) => e.type === 'PIT_STARTED')) {
      this.laneHadPitOnCurrentLap[event.lane] = true;
      const ui = this.laneUi[event.lane];
      if (ui.noFuelTimer !== null) {
        window.clearTimeout(ui.noFuelTimer);
        ui.noFuelTimer = null;
      }
      ui.noFuelFlash.hidden = true;
      ui.card.classList.remove('is-nofuel-flash');
    }
    this.handleFuelEvents(res.events, res.snapshot);
    this.renderFuelSnapshot(res.snapshot);
    this.syncRefuelAudio(res.snapshot);
  }

  private handlePitExit(event: PitEvent): void {
    this.localRoiOverlay?.setLaneInPit(event.lane, false);
    const res = this.engine.onPitExit(event, performance.now());
    this.handleFuelEvents(res.events, res.snapshot);
    this.renderFuelSnapshot(res.snapshot);
    this.syncRefuelAudio(res.snapshot);
  }

  private startFuelLoop(): void {
    this.stopFuelLoop();
    this.lastFuelRenderAtMs = 0;

    const step = (frameNowMs: number): void => {
      if (this.destroyed || this.engine.getStatus() !== 'RUNNING') {
        this.stopFuelLoop();
        return;
      }

      // Reloj estrictamente local del host (iPad): nunca mezclar con reloj del iPhone
      const tickResult = this.engine.tick(performance.now());
      const hasEvents = tickResult.events.length > 0;
      if (hasEvents) {
        this.handleFuelEvents(tickResult.events, tickResult.snapshot);
      }

      if (hasEvents || frameNowMs - this.lastFuelRenderAtMs >= FUEL_UI_RENDER_INTERVAL_MS) {
        this.lastFuelRenderAtMs = frameNowMs;
        this.renderFuelSnapshot(tickResult.snapshot);
      }

      this.syncRefuelAudio(tickResult.snapshot);
      this.fuelRafId = window.requestAnimationFrame(step);
    };

    this.fuelRafId = window.requestAnimationFrame(step);
  }

  private stopFuelLoop(): void {
    if (this.fuelRafId !== null) {
      window.cancelAnimationFrame(this.fuelRafId);
      this.fuelRafId = null;
    }
    this.audio.stopRefuelLoop();
  }

  private syncRefuelAudio(snapshot: RaceSnapshot): void {
    if (!snapshot.fuelActive || snapshot.status !== 'RUNNING') {
      this.audio.stopRefuelLoop();
      return;
    }

    let anyRefueling = false;
    let highestRefuelingPct = 0;

    for (const lane of LANE_IDS) {
      const fuel = snapshot.lanes[lane].fuel;
      if (fuel.inPit && !fuel.isDnf && fuel.fuelPct < 100) {
        anyRefueling = true;
        if (fuel.fuelPct > highestRefuelingPct) {
          highestRefuelingPct = fuel.fuelPct;
        }
      }
    }

    this.audio.updateRefuelLoop(anyRefueling, highestRefuelingPct);
  }

  private handleFuelEvents(events: readonly FuelDomainEvent[], snapshot: RaceSnapshot): void {
    for (const event of events) {
      const driverName = snapshot.lanes[event.lane].name;
      switch (event.type) {
        case 'LOW_FUEL':
          this.audio.playLowFuelAlert();
          this.audio.announceLowFuel(driverName);
          break;
        case 'FUEL_FULL':
          this.audio.playFuelFull();
          this.audio.announceFuelFull(driverName);
          break;
        case 'INVALID_LAP_NO_FUEL':
          this.flashNoFuelWarning(event.lane);
          this.audio.playInvalidLapNoFuel();
          this.audio.announceInvalidLapNoFuel(driverName);
          break;
        case 'DNF_NO_FUEL':
          this.audio.playDnfNoFuel();
          this.audio.announceDnfNoFuel(driverName);
          break;
        case 'FUEL_EMPTY':
        case 'PIT_STARTED':
        case 'PIT_ENDED':
          break;
      }
    }
  }

  private flashNoFuelWarning(lane: LaneId): void {
    const ui = this.laneUi[lane];
    if (ui.noFuelTimer !== null) {
      window.clearTimeout(ui.noFuelTimer);
    }
    ui.noFuelFlash.hidden = false;
    ui.card.classList.remove('is-nofuel-flash');
    void ui.card.offsetWidth;
    ui.card.classList.add('is-nofuel-flash');

    ui.noFuelTimer = window.setTimeout(() => {
      ui.noFuelFlash.hidden = true;
      ui.card.classList.remove('is-nofuel-flash');
      ui.noFuelTimer = null;
    }, 1700);
  }

  private handleLanePass(event: LanePassEvent): void {
    const result = this.engine.registerPass(event);
    if (!result.accepted) {
      if (result.fuelEvents.length > 0) {
        this.renderRaceSnapshot(result.snapshot);
        this.handleFuelEvents(result.fuelEvents, result.snapshot);
        this.syncRefuelAudio(result.snapshot);

        if (result.isRaceFinished && result.winnerLane) {
          this.handleRaceFinished(result.snapshot, result.winnerLane);
        }
      }
      return;
    }

    this.flashLaneCard(result.lane);
    this.renderRaceSnapshot(result.snapshot);

    const driverName = result.snapshot.lanes[result.lane].name;

    if (!result.isFlyingStart && result.lapTimeMs !== null && result.lapTimeMs > 0) {
      if (result.snapshot.config.mode === 'RACE') {
        this.appendSavedLapEntry(result.lane, result.lapNumber, result.lapTimeMs, result.snapshot);
      }
      if (!this.testMode) {
        void this.attributeValidLap(result.lane, result.lapTimeMs, result.isRaceFinished);
      }
    }

    if (result.isRaceFinished) {
      const winnerLane = result.winnerLane ?? result.lane;
      this.handleRaceFinished(result.snapshot, winnerLane);
      return;
    }

    if (result.isFlyingStart) {
      this.audio.playLanePass(result.lane);
      return;
    }

    if (result.isImprovedSessionRecord) {
      this.audio.playFastestLap();
      this.audio.announceFastestLap(driverName);
    } else {
      this.audio.playLanePass(result.lane);
    }

    if (result.isFinalLap) {
      this.audio.announceFinalLap(driverName);
    }

    if (result.fuelEvents.length > 0) {
      this.handleFuelEvents(result.fuelEvents, result.snapshot);
    }
  }

  private appendSavedLapEntry(
    lane: LaneId,
    lapNumber: number,
    lapTimeMs: number,
    snapshot: RaceSnapshot
  ): void {
    const laneSnap = snapshot.lanes[lane];
    const assigned = this.garageState?.assignments[lane];
    const wasInPit = this.laneHadPitOnCurrentLap[lane] || laneSnap.fuel.inPit;
    this.laneHadPitOnCurrentLap[lane] = false;

    const entry: SavedLapEntry = {
      lapNumber,
      lane,
      driverId: assigned?.driverId ?? `lane-${lane}`,
      carId: assigned?.carId ?? `car-lane-${lane}`,
      lapTimeMs,
      scaleSpeedKmh: laneSnap.avgScaleSpeedKmh,
      fuelPctAfter: snapshot.fuelActive ? laneSnap.fuel.fuelPct : null,
      wasInPit,
    };
    this.currentRaceLaps.push(entry);
  }

  private buildSavedRaceRecord(snapshot: RaceSnapshot, winnerLane: LaneId): SavedRaceRecord {
    const activeTrack = this.getActiveTrack();
    const assignments = this.garageState?.assignments;
    const participants: SavedRaceParticipant[] = snapshot.standings.map((laneId, idx) => {
      const laneSnap = snapshot.lanes[laneId];
      const assign = assignments?.[laneId];
      return {
        lane: laneId,
        driverId: assign?.driverId ?? `lane-${laneId}`,
        carId: assign?.carId ?? `car-lane-${laneId}`,
        position: idx + 1,
        laps: laneSnap.laps,
        totalTimeMs: laneSnap.totalTimeMs,
        bestLapMs: laneSnap.bestLapMs,
        pitStopsCount: laneSnap.fuel.pitStopsCount,
        isDnf: snapshot.fuelActive && laneSnap.fuel.isDnf,
      };
    });

    const winnerDriverId = assignments?.[winnerLane]?.driverId ?? `lane-${winnerLane}`;
    const fastestLapDriverId = snapshot.sessionFastestLane
      ? (assignments?.[snapshot.sessionFastestLane]?.driverId ??
        `lane-${snapshot.sessionFastestLane}`)
      : null;

    return {
      id: generateRaceId(),
      finishedAt: Date.now(),
      trackId: activeTrack?.id ?? 'default-track',
      trackName: activeTrack?.name ?? 'Pista activa',
      trackLengthMeters: snapshot.config.trackLengthMeters,
      scaleFactor: snapshot.config.scaleFactor,
      targetLaps: snapshot.config.targetLaps,
      fuelEnabled: snapshot.fuelActive,
      winnerLane,
      winnerDriverId,
      fastestLapMs: snapshot.sessionFastestLapMs,
      fastestLapDriverId,
      participants,
      laps: [...this.currentRaceLaps],
    };
  }

  private handleRaceFinished(snapshot: RaceSnapshot, winnerLane: LaneId): void {
    this.stopFuelLoop();
    const winnerName = snapshot.lanes[winnerLane].name;
    this.lightsBarEl.classList.remove('is-green', 'is-red-flag', 'is-countdown');
    this.raceStateBannerEl.textContent = `¡Carrera terminada! Gana ${winnerName}`;
    this.audio.playRaceFinish();
    this.audio.announceRaceWinner(winnerName);

    if (snapshot.config.mode === 'RACE') {
      const savedRace = this.buildSavedRaceRecord(snapshot, winnerLane);
      this.lastFinishedRace = savedRace;
      this.lastFinishedRaceWasTestMode = this.testMode;
      this.renderPodium(snapshot);
      if (!this.testMode) {
        void this.persistFinishedRace(savedRace, winnerLane);
      }
    } else {
      this.lastFinishedRace = null;
      this.lastFinishedRaceWasTestMode = this.testMode;
      this.renderPodium(snapshot);
    }
  }

  private handleSignalReading(reading: LaneSignalReading): void {
    const ui = this.laneUi[reading.lane];
    const clamped = Math.min(255, Math.max(0, reading.value));
    ui.signalBar.style.transform = `scaleX(${(clamped / 255).toFixed(4)})`;
    ui.signalText.textContent = String(Math.round(clamped));
  }

  private async toggleLocalCamera(): Promise<void> {
    if (!this.localSensor || !this.localToggleCameraBtn) {
      return;
    }

    if (this.localSensor.isRunning()) {
      this.localSensor.stop();
      this.connectionState = 'disconnected';
      this.localToggleCameraBtn.textContent = 'Iniciar Cámara';
      this.localToggleCameraBtn.classList.remove('is-running');
      this.calibrateBtn.disabled = true;
      this.renderSensorStatusBadge();
      return;
    }

    this.clearError();
    this.localToggleCameraBtn.disabled = true;
    this.localToggleCameraBtn.textContent = 'Iniciando…';
    try {
      await this.localSensor.start();
      this.connectionState = 'connected';
      this.localRoiOverlay?.updateLayout();
      this.localToggleCameraBtn.textContent = 'Detener Cámara';
      this.localToggleCameraBtn.classList.add('is-running');
      this.calibrateBtn.disabled = false;
      this.renderSensorStatusBadge();
    } catch (error) {
      this.showError(
        error instanceof Error ? error.message : 'No se pudo iniciar la cámara local.'
      );
      this.localToggleCameraBtn.textContent = 'Iniciar Cámara';
      this.localToggleCameraBtn.classList.remove('is-running');
      this.calibrateBtn.disabled = true;
    } finally {
      this.localToggleCameraBtn.disabled = false;
    }
  }

  private async triggerCalibration(): Promise<void> {
    if (this.host) {
      if (this.isRemoteCalibrating) {
        return;
      }
      this.isRemoteCalibrating = true;
      this.calibrateBtn.disabled = true;
      this.calibrateBtn.textContent = 'Solicitando…';
      try {
        await this.host.calibrate();
      } catch (error) {
        this.showError(
          error instanceof Error ? error.message : 'Error al calibrar el sensor remoto.'
        );
        this.isRemoteCalibrating = false;
        this.calibrateBtn.disabled = this.connectionState !== 'connected';
        this.calibrateBtn.textContent = 'Calibrar Sensor';
      }
      return;
    }

    // Calibración local con cuenta atrás 3..2..1
    if (!this.localSensor || !this.localSensor.isRunning() || this.localCalibrationRunning) {
      return;
    }

    this.localCalibrationRunning = true;
    this.calibrateBtn.disabled = true;
    this.calibrateBtn.classList.remove('is-success', 'needs-recalibration');

    for (let s = 3; s >= 1; s -= 1) {
      if (this.destroyed || !this.localSensor.isRunning()) {
        this.localCalibrationRunning = false;
        return;
      }
      this.calibrateBtn.textContent = `Calibrando ${s}…`;
      await new Promise<void>((resolve) => {
        this.localCalibTimerId = window.setTimeout(() => {
          this.localCalibTimerId = null;
          resolve();
        }, 1000);
      });
    }

    if (this.destroyed || !this.localSensor.isRunning()) {
      this.localCalibrationRunning = false;
      return;
    }

    this.calibrateBtn.textContent = 'Capturando…';
    try {
      await this.localSensor.calibrate();
      this.audio.playCalibrationDone();
      this.calibrateBtn.textContent = 'Calibrado ✓';
      this.calibrateBtn.classList.add('is-success');
      window.setTimeout(() => {
        if (!this.destroyed) {
          this.calibrateBtn.textContent = 'Calibrar Sensor';
          this.calibrateBtn.classList.remove('is-success');
        }
      }, 1800);
    } catch {
      this.calibrateBtn.textContent = 'Calibrar Sensor';
    } finally {
      this.localCalibrationRunning = false;
      this.calibrateBtn.disabled = !this.localSensor.isRunning();
    }
  }

  private handleRemoteCalibrationState(msg: CalibrationStateMessage): void {
    switch (msg.state) {
      case 'countdown':
        this.isRemoteCalibrating = true;
        this.calibrateBtn.disabled = true;
        this.calibrateBtn.classList.remove('is-success', 'needs-recalibration');
        this.calibrateBtn.textContent = `Calibrando ${msg.secondsLeft ?? ''}…`;
        return;

      case 'capturing':
        this.isRemoteCalibrating = true;
        this.calibrateBtn.disabled = true;
        this.calibrateBtn.textContent = 'Capturando…';
        return;

      case 'done':
        this.isRemoteCalibrating = false;
        this.calibrateBtn.disabled = this.connectionState !== 'connected';
        this.calibrateBtn.textContent = 'Calibrado ✓';
        this.calibrateBtn.classList.add('is-success');
        this.calibrateBtn.classList.remove('needs-recalibration');
        this.audio.playCalibrationDone();
        window.setTimeout(() => {
          if (!this.destroyed && !this.isRemoteCalibrating) {
            this.calibrateBtn.textContent = 'Calibrar Sensor';
            this.calibrateBtn.classList.remove('is-success');
          }
        }, 2000);
        return;

      case 'idle':
        this.isRemoteCalibrating = false;
        this.calibrateBtn.disabled = this.connectionState !== 'connected';
        this.calibrateBtn.textContent = 'Calibrar Sensor';
        return;
    }
  }

  private openPairingModal(): void {
    if (!this.pairingDialog || !this.host) {
      return;
    }
    this.updatePairingModalContent();
    this.pairingDialog.showModal();
  }

  private updatePairingModalContent(): void {
    if (!this.host || !this.pairingCodeEl || !this.pairingUrlEl || !this.pairingQrCanvas) {
      return;
    }
    const roomCode = this.host.getRoomCode();
    const pairingUrl = this.host.getPairingUrl();

    this.pairingCodeEl.textContent = roomCode;
    this.pairingUrlEl.textContent = pairingUrl;
    this.pairOrCameraBtn.textContent = `Emparejar (${roomCode})`;
    this.updatePairingLiveStatus();

    void QRCode.toCanvas(this.pairingQrCanvas, pairingUrl, {
      width: 220,
      margin: 2,
      color: {
        dark: '#0b0f17',
        light: '#ffffff',
      },
    });
  }

  private updatePairingLiveStatus(): void {
    if (!this.pairingStatusEl) {
      return;
    }
    switch (this.connectionState) {
      case 'connected':
        this.pairingStatusEl.textContent = '✓ Sensor iPhone conectado y listo.';
        this.pairingStatusEl.className = 'pairing-live-status is-connected';
        break;
      case 'connecting':
      case 'reconnecting':
        this.pairingStatusEl.textContent = 'Conectando con el sensor…';
        this.pairingStatusEl.className = 'pairing-live-status is-connecting';
        break;
      case 'disconnected':
        this.pairingStatusEl.textContent = 'Esperando conexión del iPhone…';
        this.pairingStatusEl.className = 'pairing-live-status';
        break;
    }
  }

  private renderSensorStatusBadge(): void {
    const badge = this.sensorStatusBadge;

    if (this.activeSensorSource === 'keyboard-sim') {
      const running = this.keyboardAdapter?.isRunning() ?? false;
      badge.className = `badge badge-conn ${running ? 'conn-connected' : 'conn-disconnected'}`;
      badge.innerHTML = `<span class="status-dot" aria-hidden="true"></span>${
        running
          ? `Teclado (1/2) · CD ${this.sensorConfig.cooldownMs} ms · Boxes ${this.sensorConfig.pitHoldMs} ms`
          : 'Simulador teclado detenido'
      }`;
      return;
    }

    if (this.activeSensorSource === 'local-camera') {
      const running = this.localSensor?.isRunning() ?? false;
      if (!running) {
        badge.className = 'badge badge-conn conn-disconnected';
        badge.innerHTML = `<span class="status-dot" aria-hidden="true"></span>Cámara local detenida`;
        return;
      }
      const calSuffix = this.latestMetrics.isCalibrated ? 'Calibrada' : 'Sin calibrar';
      badge.className = `badge badge-conn ${this.latestMetrics.isCalibrated ? 'conn-connected' : 'conn-reconnecting'}`;
      badge.innerHTML = `<span class="status-dot" aria-hidden="true"></span>Local · ${this.latestMetrics.fps} FPS · CD ${this.sensorConfig.cooldownMs} ms · ${calSuffix}`;
      this.calibrateBtn.classList.toggle('needs-recalibration', !this.latestMetrics.isCalibrated);
      return;
    }

    if (this.connectionState === 'connected') {
      const latency = this.host?.getLatencyMs();
      const latencyPart = latency !== null && latency !== undefined ? ` · ${latency} ms` : '';
      const activeCooldown = this.lastConfirmedRemoteConfig?.cooldownMs ?? this.sensorConfig.cooldownMs;
      const calPart = this.latestMetrics.isCalibrated ? '' : ' · Sin calibrar';
      const variant = this.latestMetrics.isCalibrated ? 'conn-connected' : 'conn-reconnecting';
      badge.className = `badge badge-conn ${variant}`;
      badge.innerHTML = `<span class="status-dot" aria-hidden="true"></span>Conectado · ${this.latestMetrics.fps} FPS${latencyPart} · CD ${activeCooldown} ms${calPart}`;
      if (!this.isRemoteCalibrating) {
        this.calibrateBtn.classList.toggle('needs-recalibration', !this.latestMetrics.isCalibrated);
      }
    } else if (this.connectionState === 'connecting' || this.connectionState === 'reconnecting') {
      badge.className = 'badge badge-conn conn-reconnecting';
      badge.innerHTML = `<span class="status-dot" aria-hidden="true"></span>Reconectando sensor…`;
    } else {
      badge.className = 'badge badge-conn conn-disconnected';
      badge.innerHTML = `<span class="status-dot" aria-hidden="true"></span>Sensor desconectado`;
    }
  }

  private renderRaceSnapshot(snapshot: RaceSnapshot): void {
    const isRace = snapshot.config.mode === 'RACE';
    const isRunning = snapshot.status === 'RUNNING';
    const isPaused = snapshot.status === 'PAUSED';
    const isCountdown = snapshot.status === 'COUNTDOWN';
    const isFinished = snapshot.status === 'FINISHED';

    for (const laneId of LANE_IDS) {
      const lane = snapshot.lanes[laneId];
      const ui = this.laneUi[laneId];

      ui.position.textContent = `${lane.position}º`;
      ui.name.textContent = lane.name;
      ui.laps.textContent = String(lane.laps);
      ui.lapsTarget.textContent = isRace ? `/ ${snapshot.config.targetLaps}` : 'vtas';
      ui.lastLap.textContent =
        !isRace && lane.laps === 0 && lane.hasStartedFlyingLap
          ? 'En vuelta…'
          : formatLapMs(lane.lastLapMs);

      ui.scaleSpeed.textContent =
        lane.avgScaleSpeedKmh !== null
          ? `${Math.round(lane.avgScaleSpeedKmh)} km/h (1:${snapshot.config.scaleFactor})`
          : snapshot.config.trackLengthMeters > 0
            ? `-- km/h (1:${snapshot.config.scaleFactor})`
            : '';

      ui.bestLap.textContent = formatLapMs(lane.bestLapMs);
      ui.bestLapCard.classList.toggle('is-session-fastest', lane.isSessionFastestLap);
      ui.vrBadge.hidden = !lane.isSessionFastestLap;

      const gapInfo = formatGap(lane, snapshot);
      ui.gap.textContent = gapInfo.text;
      ui.gap.classList.toggle('is-leader', gapInfo.isLeader);

      ui.card.classList.toggle('is-leader-card', lane.position === 1 && (lane.laps > 0 || isFinished));
      ui.card.classList.toggle('is-winner-card', isFinished && snapshot.winnerLane === laneId);
    }

    this.renderFuelSnapshot(snapshot);

    // Estado de botones principales
    this.startRaceBtn.disabled = isRunning || isCountdown || isPaused;
    this.startRaceBtn.textContent = isCountdown
      ? 'Semáforo en marcha…'
      : isFinished
        ? 'Nueva Carrera'
        : isRace
          ? 'Iniciar Carrera'
          : 'Iniciar Práctica';

    this.redFlagBtn.disabled = !isRunning && !isPaused;
    this.redFlagBtn.textContent = isPaused ? 'Reanudar (Bandera Verde)' : 'Bandera Roja';
    this.redFlagBtn.classList.toggle('is-paused', isPaused);

    // Bloquear cambio de modo y reasignación mientras hay carrera o cuenta atrás activa
    const lockModeControls = isRunning || isCountdown || isPaused;
    this.modeRaceBtn.disabled = lockModeControls;
    this.modePracticeBtn.disabled = lockModeControls;
    this.quickTrackSelect.disabled = isRunning || isCountdown;
    for (const laneId of LANE_IDS) {
      this.laneUi[laneId].assignBtn.disabled = isRunning || isCountdown;
    }

    this.tabRaceLiveDot.hidden = !(this.activeTab !== 'race' && (isRunning || isCountdown));

    if (this.liveRecordHuntOpen) {
      this.renderLiveRecordHunt(snapshot);
    }
  }

  private renderFuelSnapshot(snapshot: RaceSnapshot): void {
    const fuelActive = snapshot.fuelActive;

    for (const laneId of LANE_IDS) {
      const lane = snapshot.lanes[laneId];
      const fuel = lane.fuel;
      const ui = this.laneUi[laneId];

      ui.fuelBlock.hidden = !fuelActive;
      ui.dnfBadge.hidden = !(fuelActive && fuel.isDnf);
      ui.card.classList.toggle('is-dnf-card', fuelActive && fuel.isDnf);

      if (!fuelActive) {
        ui.card.classList.remove('is-in-pit-refueling', 'is-in-pit-ready');
        continue;
      }

      const pctClamped = Math.min(100, Math.max(0, fuel.fuelPct));
      const pctRounded = Math.round(pctClamped);

      ui.fuelText.textContent = `${pctRounded} % · ~${fuel.estimatedLapsLeft.toFixed(1)} vtas`;
      ui.pitCount.textContent = `Boxes: ${fuel.pitStopsCount}`;
      ui.fuelMeter.setAttribute('aria-valuenow', String(pctRounded));
      ui.fuelBar.style.transform = `scaleX(${(pctClamped / 100).toFixed(4)})`;

      const levelClass =
        pctClamped > 40
          ? 'fuel-level-high'
          : pctClamped >= 20
            ? 'fuel-level-medium'
            : 'fuel-level-critical';
      ui.fuelBar.className = `fuel-meter-fill ${levelClass}`;

      const isRefueling = fuel.inPit && !fuel.isDnf && pctClamped < 100;
      const isPitReady = fuel.inPit && !fuel.isDnf && pctClamped >= 100;

      ui.card.classList.toggle('is-in-pit-refueling', isRefueling);
      ui.card.classList.toggle('is-in-pit-ready', isPitReady);

      if (isRefueling) {
        ui.pitBanner.hidden = false;
        ui.pitBanner.className = 'race-pit-banner is-refueling';
        ui.pitBanner.textContent = 'EN BOXES · REPOSTANDO';
      } else if (isPitReady) {
        ui.pitBanner.hidden = false;
        ui.pitBanner.className = 'race-pit-banner is-ready';
        ui.pitBanner.textContent = '¡LISTO! ¡SAL!';
      } else {
        ui.pitBanner.hidden = true;
      }
    }
  }

  private renderPodium(snapshot: RaceSnapshot): void {
    const winnerLane = snapshot.winnerLane;
    if (!winnerLane) {
      this.podiumSectionEl.hidden = true;
      return;
    }

    const first = snapshot.lanes[snapshot.standings[0]];
    const second = snapshot.lanes[snapshot.standings[1]];
    const fastestLane = snapshot.sessionFastestLane
      ? snapshot.lanes[snapshot.sessionFastestLane]
      : null;

    this.podiumWinnerEl.textContent = `🏆 Gana ${first.name}`;

    const secondGap =
      second.lapsBehind > 0
        ? `+${second.lapsBehind} ${second.lapsBehind === 1 ? 'vuelta' : 'vueltas'}`
        : second.gapToLeaderMs !== null
          ? `+${(second.gapToLeaderMs / 1000).toFixed(2)} s`
          : `${second.laps} vtas`;

    const firstPitInfo = snapshot.fuelActive ? ` · Boxes: ${first.fuel.pitStopsCount}` : '';
    const secondPitInfo = snapshot.fuelActive ? ` · Boxes: ${second.fuel.pitStopsCount}` : '';
    const firstDnf = snapshot.fuelActive && first.fuel.isDnf ? ' (DNF)' : '';
    const secondDnf = snapshot.fuelActive && second.fuel.isDnf ? ' (DNF)' : '';

    this.podiumSummaryEl.innerHTML = `
      <div class="podium-row podium-first">
        <span class="podium-rank">1º</span>
        <strong>${this.escapeHtml(first.name)}${firstDnf}</strong>
        <span>${first.laps} vtas · ${formatTotalMs(first.totalTimeMs)}${firstPitInfo}</span>
        <span>Mejor: ${formatLapMs(first.bestLapMs)}</span>
      </div>
      <div class="podium-row podium-second">
        <span class="podium-rank">2º</span>
        <strong>${this.escapeHtml(second.name)}${secondDnf}</strong>
        <span>${secondGap}${secondPitInfo}</span>
        <span>Mejor: ${formatLapMs(second.bestLapMs)}</span>
      </div>
      ${
        fastestLane && snapshot.sessionFastestLapMs !== null
          ? `<p class="podium-fastest">Vuelta rápida absoluta: <strong>${this.escapeHtml(fastestLane.name)}</strong> (${formatLapMs(snapshot.sessionFastestLapMs)})</p>`
          : ''
      }
    `;

    this.podiumSectionEl.hidden = false;
    this.podiumTestModeNoteEl.hidden = !this.lastFinishedRaceWasTestMode;
    this.podiumCsvBtn.hidden = !this.lastFinishedRace;
    this.syncPodiumChampionshipControls();
  }

  private renderTestModeState(): void {
    this.testModeToggle.checked = this.testMode;
    this.testModePillEl.classList.toggle('is-active', this.testMode);
    this.testModeBannerEl.hidden = !this.testMode;
  }

  private syncPodiumChampionshipControls(): void {
    const race = this.lastFinishedRace;
    if (!race || this.lastFinishedRaceWasTestMode || !this.garageState) {
      this.podiumChampBoxEl.hidden = true;
      return;
    }

    const activeChamps = this.garageState.championships.filter(
      (champ) => !isChampionshipCompleted(champ)
    );

    if (activeChamps.length === 0) {
      this.podiumChampBoxEl.hidden = true;
      return;
    }

    const prevSelected = this.podiumChampSelect.value;
    this.podiumChampSelect.innerHTML = activeChamps
      .map((champ) => {
        const alreadyRegistered = champ.roundRaceIds.includes(race.id);
        const roundsSuffix =
          champ.targetRounds !== null
            ? ` (${champ.roundRaceIds.length}/${champ.targetRounds})`
            : ` (${champ.roundRaceIds.length} rdas)`;
        return `<option value="${escapeHtml(champ.id)}"${champ.id === prevSelected ? ' selected' : ''}>${escapeHtml(champ.name)}${escapeHtml(roundsSuffix)}${alreadyRegistered ? ' ✓' : ''}</option>`;
      })
      .join('');

    const selectedId = this.podiumChampSelect.value;
    const selectedChamp = activeChamps.find((c) => c.id === selectedId) ?? activeChamps[0];
    const alreadyInSelected = Boolean(selectedChamp?.roundRaceIds.includes(race.id));

    this.podiumRegisterChampBtn.disabled = alreadyInSelected;
    this.podiumRegisterChampBtn.textContent = alreadyInSelected
      ? 'Registrada ✓'
      : 'Registrar en Campeonato';
    this.podiumChampBoxEl.hidden = false;
  }

  private exportLastRaceCsv(): void {
    const race = this.lastFinishedRace;
    if (!race) {
      return;
    }
    const driversMap = new Map<string, Pick<Driver, 'name'>>(
      (this.garageState?.drivers ?? []).map((d) => [d.id, d])
    );
    const carsMap = new Map<string, Pick<Car, 'name'>>(
      (this.garageState?.cars ?? []).map((c) => [c.id, c])
    );
    const csv = exportRaceToCsv(race, driversMap, carsMap);
    const stamp = new Date(race.finishedAt).toISOString().slice(0, 10);
    downloadCsv(`acta-carrera-${race.trackName}-${stamp}.csv`, csv);
  }

  private async handleRegisterPodiumRaceInChampionship(): Promise<void> {
    const race = this.lastFinishedRace;
    const champId = this.podiumChampSelect.value;
    if (!race || !champId || !this.garageService || this.lastFinishedRaceWasTestMode) {
      return;
    }
    try {
      const updated = await this.garageService.registerRaceInChampionship(champId, race.id);
      this.podiumChampFeedbackEl.textContent = `✓ Carrera registrada en "${updated.name}" (${updated.roundRaceIds.length}${updated.targetRounds ? `/${updated.targetRounds}` : ''} rondas).`;
      this.podiumChampFeedbackEl.className = 'podium-champ-feedback is-success';
      this.podiumChampFeedbackEl.hidden = false;
      await this.refreshGarageState();
    } catch (err) {
      this.podiumChampFeedbackEl.textContent =
        err instanceof Error ? err.message : 'No se pudo registrar la carrera en el campeonato.';
      this.podiumChampFeedbackEl.className = 'podium-champ-feedback is-error';
      this.podiumChampFeedbackEl.hidden = false;
    }
  }

  private renderSessionModeControls(): void {
    const isRace = this.panelConfig.sessionMode === 'RACE';
    this.modeRaceBtn.classList.toggle('is-active', isRace);
    this.modePracticeBtn.classList.toggle('is-active', !isRace);
    this.lapPresetsContainer.hidden = !isRace;

    const buttons = this.lapPresetsContainer.querySelectorAll<HTMLButtonElement>('[data-lap-preset]');
    for (const btn of buttons) {
      const val = Number(btn.dataset.lapPreset);
      btn.classList.toggle('is-active', val === this.panelConfig.targetLaps);
    }
  }

  private renderVoiceButton(): void {
    const enabled = this.panelConfig.voiceEnabled;
    this.voiceToggleBtn.textContent = enabled ? 'Voz ON' : 'Voz OFF';
    this.voiceToggleBtn.setAttribute('aria-pressed', String(enabled));
    this.voiceToggleBtn.classList.toggle('is-muted', !enabled);
  }

  private syncSettingsControls(): void {
    this.inputLane1Name.value = this.panelConfig.laneNames[1];
    this.inputLane2Name.value = this.panelConfig.laneNames[2];
    this.inputTargetLaps.value = String(this.panelConfig.targetLaps);
    this.inputTrackLength.value = String(this.panelConfig.trackLengthMeters);
    this.toggleSound.checked = this.panelConfig.soundEnabled;
    this.toggleVoice.checked = this.panelConfig.voiceEnabled;
    this.syncFuelSettingsControls();
    this.syncSensorSlidersFromState();
  }

  private syncFuelSettingsControls(): void {
    const fuel = this.panelConfig.fuel;
    this.toggleFuelEnabled.checked = fuel.enabled;
    this.toggleFuelPractice.checked = fuel.enabledInPractice;
    this.toggleFuelPractice.disabled = !fuel.enabled;
    this.sliderFuelAutonomy.value = String(fuel.autonomyLaps);
    this.outputFuelAutonomy.textContent = `${fuel.autonomyLaps} vueltas`;
    this.sliderFuelRefuelSec.value = String(fuel.fullRefuelTimeSec);
    this.outputFuelRefuelSec.textContent = `${fuel.fullRefuelTimeSec.toFixed(1)} s`;
    this.toggleFuelPartial.checked = fuel.allowPartialRefuel;
    this.toggleFuelPace.checked = fuel.paceConsumptionEnabled;
    this.selectFuelEmptyRule.value = fuel.emptyRule;
    updateRangeProgressVar(this.sliderFuelAutonomy);
    updateRangeProgressVar(this.sliderFuelRefuelSec);
  }

  private syncSensorSlidersFromState(): void {
    this.toggleAutoAdapt.checked = this.sensorConfig.autoAdapt;
    this.sliderThreshold.value = String(this.sensorConfig.threshold);
    this.outputThreshold.textContent = String(this.sensorConfig.threshold);
    this.sliderCooldown.value = String(this.sensorConfig.cooldownMs);
    this.outputCooldown.textContent = `${this.sensorConfig.cooldownMs} ms (${(this.sensorConfig.cooldownMs / 1000).toFixed(1)} s)`;
    this.sliderPitHold.value = String(this.sensorConfig.pitHoldMs);
    this.outputPitHold.textContent = `${this.sensorConfig.pitHoldMs} ms (${(this.sensorConfig.pitHoldMs / 1000).toFixed(2)} s)`;
    updateRangeProgressVar(this.sliderThreshold);
    updateRangeProgressVar(this.sliderCooldown);
    updateRangeProgressVar(this.sliderPitHold);
    this.renderMiniThresholdMarks();
    this.updateSensorSyncNote();
  }

  private updateSensorSyncNote(): void {
    if (this.activeSensorSource === 'keyboard-sim') {
      this.sensorSyncNoteEl.textContent = `Simulador Teclado (teclas 1 y 2): Cooldown ${this.sensorConfig.cooldownMs} ms · Boxes (mantener) ${this.sensorConfig.pitHoldMs} ms.`;
      return;
    }
    if (this.activeSensorSource === 'local-camera') {
      this.sensorSyncNoteEl.textContent =
        'Ajustes aplicados directamente al detector óptico local.';
      return;
    }
    if (this.connectionState !== 'connected') {
      this.sensorSyncNoteEl.textContent =
        `Guardado en el iPad (CD ${this.sensorConfig.cooldownMs} ms): se sincronizará al conectar el iPhone.`;
      return;
    }
    const confirmed = this.lastConfirmedRemoteConfig;
    if (confirmed && confirmed.cooldownMs === this.sensorConfig.cooldownMs) {
      this.sensorSyncNoteEl.textContent =
        `Sincronizado con el iPhone · Cooldown activo: ${confirmed.cooldownMs} ms · Umbral: ${confirmed.threshold} · Boxes: ${confirmed.pitHoldMs} ms.`;
    } else {
      this.sensorSyncNoteEl.textContent =
        `Enviando ajustes al iPhone (Cooldown objetivo: ${this.sensorConfig.cooldownMs} ms)…`;
    }
  }

  private renderMiniThresholdMarks(): void {
    const pct = (this.sensorConfig.threshold / 255) * 100;
    for (const lane of LANE_IDS) {
      this.laneUi[lane].signalThreshold.style.left = `${pct.toFixed(2)}%`;
    }
  }

  private flashLaneCard(lane: LaneId): void {
    const ui = this.laneUi[lane];
    if (ui.flashTimer !== null) {
      window.clearTimeout(ui.flashTimer);
    }
    ui.card.classList.remove('is-flashing');
    void ui.card.offsetWidth;
    ui.card.classList.add('is-flashing');
    ui.flashTimer = window.setTimeout(() => {
      ui.card.classList.remove('is-flashing');
      ui.flashTimer = null;
    }, 360);
  }

  private getSensorNowMs(): number {
    if (this.host) {
      return this.host.getEstimatedSensorNowMs();
    }
    return performance.now();
  }

  private clearF1Lights(): void {
    for (const light of this.lightEls) {
      light.classList.remove('is-on');
    }
  }

  private cancelCountdownTimers(): void {
    for (const id of this.countdownTimerIds) {
      window.clearTimeout(id);
    }
    this.countdownTimerIds.length = 0;

    if (this.lightsOutBannerTimerId !== null) {
      window.clearTimeout(this.lightsOutBannerTimerId);
      this.lightsOutBannerTimerId = null;
    }
  }

  private async acquireWakeLock(): Promise<void> {
    if (!('wakeLock' in navigator) || typeof navigator.wakeLock?.request !== 'function') {
      return;
    }
    if (this.wakeLockSentinel && !this.wakeLockSentinel.released) {
      return;
    }
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (this.destroyed) {
        await sentinel.release();
        return;
      }
      this.wakeLockSentinel = sentinel;
      sentinel.addEventListener('release', () => {
        if (this.wakeLockSentinel === sentinel) {
          this.wakeLockSentinel = null;
        }
      });
    } catch {
      // Ignorar si no es soportado
    }
  }

  private async releaseWakeLock(): Promise<void> {
    const sentinel = this.wakeLockSentinel;
    this.wakeLockSentinel = null;
    if (sentinel && !sentinel.released) {
      try {
        await sentinel.release();
      } catch {
        // Ignorar
      }
    }
  }

  private showError(message: string): void {
    this.errorBannerEl.textContent = message;
    this.errorBannerEl.hidden = false;
  }

  private clearError(): void {
    this.errorBannerEl.textContent = '';
    this.errorBannerEl.hidden = true;
  }

  // =========================================================================
  // Integración Dominio Garaje, Pilotos, Pistas y Caza Récords (Iteración 3)
  // =========================================================================

  private async initGarageDomain(): Promise<void> {
    try {
      const { storage } = await createBrowserGarageStorage();
      if (this.destroyed) {
        return;
      }
      const service = new GarageService(storage);
      this.garageService = service;

      const onStateChanged = async (): Promise<void> => {
        await this.refreshGarageState();
      };

      this.championshipsView = new ChampionshipsView({
        container: this.championshipsMountEl,
        service,
        onStateChanged,
      });
      this.garageView = new GarageView({
        container: this.garageMountEl,
        service,
        onStateChanged,
      });
      this.driversView = new DriversView({
        container: this.driversMountEl,
        service,
        onStateChanged,
      });
      this.recordHuntView = new RecordHuntView({
        container: this.recordsMountEl,
        service,
        onStateChanged,
      });

      const initialState = await service.ensureInitialSeed();
      if (this.destroyed) {
        return;
      }
      this.applyGarageState(initialState);
    } catch {
      // Si falla por completo el dominio de garaje, el cronómetro sigue operativo
    }
  }

  private async refreshGarageState(): Promise<void> {
    if (!this.garageService || this.destroyed) {
      return;
    }
    const state = await this.garageService.getState();
    if (this.destroyed) {
      return;
    }
    this.applyGarageState(state);
  }

  private applyGarageState(state: GarageStateBundle): void {
    this.garageState = state;
    this.syncEngineWithGarage(state);
    this.renderGarageIdentity(state);
    this.renderQuickTrackSelect(state);
    this.championshipsView?.render(state);
    this.garageView?.render(state);
    this.driversView?.render(state);
    this.recordHuntView?.render(state);
    if (!this.podiumSectionEl.hidden) {
      this.syncPodiumChampionshipControls();
    }
    if (this.liveRecordHuntOpen) {
      this.renderLiveRecordHunt();
    }
  }

  private getActiveTrack(): Track | null {
    if (!this.garageState) {
      return null;
    }
    return (
      this.garageState.tracks.find((t) => t.id === this.garageState!.assignments.activeTrackId) ??
      this.garageState.tracks[0] ??
      null
    );
  }

  private getLaneAssignedEntities(
    lane: LaneId,
    state: GarageStateBundle
  ): { driver: Driver | null; car: Car | null } {
    const assign = state.assignments[lane];
    const driver = state.drivers.find((d) => d.id === assign.driverId) ?? null;
    const car = state.cars.find((c) => c.id === assign.carId) ?? null;
    return { driver, car };
  }

  private syncEngineWithGarage(state: GarageStateBundle): void {
    const track = this.getActiveTrack();
    const l1 = this.getLaneAssignedEntities(1, state);
    const l2 = this.getLaneAssignedEntities(2, state);

    const laneNames: Record<LaneId, string> = {
      1: l1.driver?.name ?? this.panelConfig.laneNames[1],
      2: l2.driver?.name ?? this.panelConfig.laneNames[2],
    };

    this.panelConfig.laneNames = laneNames;
    if (track) {
      this.panelConfig.trackLengthMeters = track.lengthMeters;
    }
    savePanelConfig(this.panelConfig);

    const snap = this.engine.updateConfig({
      laneNames,
      trackLengthMeters: track?.lengthMeters ?? this.panelConfig.trackLengthMeters,
      scaleFactor: track?.scaleFactor ?? 43,
    });
    this.renderRaceSnapshot(snap);
  }

  private renderQuickTrackSelect(state: GarageStateBundle): void {
    this.quickTrackSelect.innerHTML = state.tracks
      .map(
        (t) =>
          `<option value="${escapeHtml(t.id)}"${t.id === state.assignments.activeTrackId ? ' selected' : ''}>${escapeHtml(t.name)} (${t.lengthMeters.toFixed(2)} m · 1:${t.scaleFactor})</option>`
      )
      .join('');
  }

  private renderGarageIdentity(state: GarageStateBundle): void {
    for (const laneId of LANE_IDS) {
      const ui = this.laneUi[laneId];
      const { driver, car } = this.getLaneAssignedEntities(laneId, state);

      if (driver) {
        ui.dorsalBadge.textContent = `#${driver.number} ${driver.shortCode}`;
        ui.dorsalBadge.style.backgroundColor = driver.badgeBg;
        ui.dorsalBadge.style.color = driver.badgeText;
        ui.name.textContent = driver.name;
      }

      if (car) {
        ui.carName.textContent = car.name;
        ui.carThumb.innerHTML = car.photoDataUrl
          ? `<img class="race-car-thumb-img" src="${car.photoDataUrl}" alt="${escapeHtml(car.name)}" />`
          : renderCarSilhouetteSvg('race-car-svg');
        ui.maintBadge.hidden = !isCarMaintenanceDue(car);
      } else {
        ui.carName.textContent = 'Sin coche asignado';
        ui.carThumb.innerHTML = renderCarSilhouetteSvg('race-car-svg');
        ui.maintBadge.hidden = true;
      }
    }
  }

  private openLaneAssignDialog(lane: LaneId): void {
    if (!this.garageState) {
      return;
    }
    this.assigningLane = lane;
    this.laneAssignTitleEl.textContent = `Asignar Carril ${lane}`;
    const current = this.garageState.assignments[lane];

    this.laneAssignDriverSelect.innerHTML = this.garageState.drivers
      .map(
        (d) =>
          `<option value="${escapeHtml(d.id)}"${d.id === current.driverId ? ' selected' : ''}>#${d.number} ${escapeHtml(d.name)} (${escapeHtml(d.shortCode)})</option>`
      )
      .join('');

    this.laneAssignCarSelect.innerHTML = this.garageState.cars
      .map(
        (c) =>
          `<option value="${escapeHtml(c.id)}"${c.id === current.carId ? ' selected' : ''}>${escapeHtml(c.name)}${isCarMaintenanceDue(c) ? ' [Mantenimiento]' : ''}</option>`
      )
      .join('');

    this.laneAssignDialog.showModal();
  }

  private renderLiveRecordHunt(snapshot: RaceSnapshot = this.engine.getSnapshot()): void {
    if (!this.garageState) {
      return;
    }
    const track = this.getActiveTrack();
    if (!track) {
      return;
    }

    this.liveHuntTrackNameEl.textContent = `${track.name} · ${track.lengthMeters.toFixed(2)} m`;

    const ranking = buildRecordHuntTable({
      track,
      records: this.garageState.records,
      cars: this.garageState.cars,
      drivers: this.garageState.drivers,
    });

    const l1 = this.getLaneAssignedEntities(1, this.garageState);
    const l2 = this.getLaneAssignedEntities(2, this.garageState);

    const activeLanes: Partial<
      Record<LaneId, { car: Car; driver: Driver | null; sessionBestLapMs: number | null }>
    > = {};
    if (l1.car) {
      activeLanes[1] = {
        car: l1.car,
        driver: l1.driver,
        sessionBestLapMs: snapshot.lanes[1].bestLapMs,
      };
    }
    if (l2.car) {
      activeLanes[2] = {
        car: l2.car,
        driver: l2.driver,
        sessionBestLapMs: snapshot.lanes[2].bestLapMs,
      };
    }

    const entries = evaluateLiveRecordHunt({
      track,
      ranking,
      activeLanes,
      limit: 5,
    });

    if (entries.length === 0) {
      this.liveHuntListEl.innerHTML =
        '<li class="live-hunt-empty">Aún sin récords en esta pista. ¡Completa una vuelta para estrenar la tabla!</li>';
      return;
    }

    this.liveHuntListEl.innerHTML = entries
      .map((entry) => {
        const laneBadges = entry.activeLanes
          .map((lane) => `<span class="live-lane-tag lane-tag-${lane}">C${lane}</span>`)
          .join('');
        const isActive = entry.activeLanes.length > 0;
        const gapStr =
          entry.position === 1 ? 'LÍDER' : `+${(entry.gapToFastestMs / 1000).toFixed(2)} s`;

        return `
          <li class="live-hunt-row${isActive ? ' is-active-car' : ''}${entry.isImprovedInSession ? ' is-improved' : ''}">
            <span class="live-hunt-pos">${entry.position}º</span>
            <div class="live-hunt-main">
              <div class="live-hunt-name-line">
                <strong>${escapeHtml(entry.car.name)}</strong>
                ${laneBadges}
              </div>
              <span class="live-hunt-sub">
                ${escapeHtml(entry.driver?.name ?? '—')} · ${Math.round(entry.scaleSpeedKmh)} km/h
              </span>
            </div>
            <div class="live-hunt-times">
              <span class="live-hunt-lap">${(entry.bestLapMs / 1000).toFixed(2)} s</span>
              <span class="live-hunt-gap">${gapStr}</span>
            </div>
          </li>
        `;
      })
      .join('');
  }

  private async attributeValidLap(
    lane: LaneId,
    lapTimeMs: number,
    isRaceFinished: boolean
  ): Promise<void> {
    if (!this.garageService || this.destroyed) {
      return;
    }
    try {
      const outcome = await this.garageService.recordValidLap({ lane, lapTimeMs });
      if (!outcome || this.destroyed) {
        return;
      }

      if (!isRaceFinished) {
        if (outcome.isNewTrackRecord) {
          this.audio.playTrackRecord();
          this.audio.announceTrackRecord(outcome.car.name);
        } else if (outcome.isNewCarRecord) {
          this.audio.playCarRecord();
        }
      }

      await this.refreshGarageState();
    } catch {
      // No interrumpir el cronometraje ante errores de almacenamiento
    }
  }

  private async persistFinishedRace(
    savedRace: SavedRaceRecord,
    winnerLane: LaneId
  ): Promise<void> {
    if (!this.garageService || this.destroyed) {
      return;
    }
    try {
      await this.garageService.saveRaceRecord(savedRace);
      await this.garageService.recordRaceFinish(winnerLane);
      await this.refreshGarageState();
    } catch {
      // No interrumpir el podio ante errores de almacenamiento
    }
  }

  private switchTab(tab: PanelTabId): void {
    this.activeTab = tab;
    const status = this.engine.getStatus();
    this.tabRaceLiveDot.hidden = !(tab !== 'race' && (status === 'RUNNING' || status === 'COUNTDOWN'));
    for (const btn of this.tabButtons) {
      const isSelected = btn.dataset.panelTab === tab;
      btn.setAttribute('aria-selected', String(isSelected));
      btn.tabIndex = isSelected ? 0 : -1;
    }
    for (const [id, panel] of Object.entries(this.tabPanels) as Array<[PanelTabId, HTMLElement]>) {
      panel.hidden = id !== tab;
    }
    if (tab === 'race' && !this.localCameraDrawerEl.hidden) {
      this.localRoiOverlay?.updateLayout();
    }
    if (tab !== 'race' && this.garageState) {
      // Asegura datos frescos al abrir vistas de gestión
      this.championshipsView?.render(this.garageState);
      this.garageView?.render(this.garageState);
      this.driversView?.render(this.garageState);
      this.recordHuntView?.render(this.garageState);
    }
  }

  private escapeHtml(value: string): string {
    return escapeHtml(value);
  }

  public destroy(): void {
    this.destroyed = true;
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    this.stopFuelLoop();
    this.cancelCountdownTimers();

    for (const lane of LANE_IDS) {
      const timer = this.laneUi[lane].flashTimer;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      const noFuelTimer = this.laneUi[lane].noFuelTimer;
      if (noFuelTimer !== null) {
        window.clearTimeout(noFuelTimer);
      }
    }

    this.teardownCurrentSensor();

    this.championshipsView?.destroy();
    this.garageView?.destroy();
    this.driversView?.destroy();
    this.recordHuntView?.destroy();
    this.audio.destroy();
    void this.releaseWakeLock();
    this.container.innerHTML = '';
  }
}
