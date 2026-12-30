import type { LaneId } from '../core/sensor-port';

type AudioContextCtor = typeof AudioContext;

interface WindowWithWebkitAudio extends Window {
  webkitAudioContext?: AudioContextCtor;
}

interface SpeechQueueItem {
  readonly text: string;
  readonly priority: 'normal' | 'high';
}

export interface RaceAudioOptions {
  soundEnabled?: boolean;
  voiceEnabled?: boolean;
}

const MAX_SPEECH_QUEUE = 2;
const REFUEL_PULSE_INTERVAL_MS = 300;
const REFUEL_FREQ_MIN_HZ = 320;
const REFUEL_FREQ_MAX_HZ = 880;

/**
 * Motor de audio y locución para el Panel de Carrera (iPadOS Safari compatible).
 * - Sintetiza tonos de semáforo F1, paso de carril, vuelta rápida, bandera roja y meta.
 * - Gestiona una cola acotada de locución en español (es-ES) mediante Web Speech API.
 */
export class RaceAudio {
  private ctx: AudioContext | null = null;
  private soundEnabled: boolean;
  private voiceEnabled: boolean;

  private speechUnlocked = false;
  private isSpeaking = false;
  private readonly speechQueue: SpeechQueueItem[] = [];
  private spanishVoice: SpeechSynthesisVoice | null = null;
  private speechFallbackTimerId: number | null = null;
  private refuelTimerId: number | null = null;
  private refuelFuelPct = 0;

  private readonly handleVoicesChanged = (): void => {
    this.selectSpanishVoice();
  };

  constructor(options: RaceAudioOptions = {}) {
    this.soundEnabled = options.soundEnabled ?? true;
    this.voiceEnabled = options.voiceEnabled ?? true;

    if (this.hasSpeechSynthesis()) {
      this.selectSpanishVoice();
      window.speechSynthesis.addEventListener?.('voiceschanged', this.handleVoicesChanged);
    }
  }

  public isSoundEnabled(): boolean {
    return this.soundEnabled;
  }

  public setSoundEnabled(enabled: boolean): void {
    this.soundEnabled = enabled;
    if (!enabled) {
      this.stopRefuelLoop();
    }
  }

  public isVoiceEnabled(): boolean {
    return this.voiceEnabled;
  }

  public setVoiceEnabled(enabled: boolean): void {
    this.voiceEnabled = enabled;
    if (!enabled) {
      this.cancelSpeech();
    }
  }

  /**
   * Debe llamarse de forma síncrona dentro de un gesto del usuario (ej. click en "Iniciar Carrera")
   * para desbloquear AudioContext y window.speechSynthesis en Safari iPadOS/iOS.
   */
  public unlock(): void {
    const ctx = this.ensureContext();
    if (ctx) {
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => undefined);
      }
      try {
        const silentBuffer = ctx.createBuffer(1, 1, 22050);
        const source = ctx.createBufferSource();
        source.buffer = silentBuffer;
        source.connect(ctx.destination);
        source.start(0);
      } catch {
        // Ya desbloqueado o restringido
      }
    }

    if (!this.speechUnlocked && this.hasSpeechSynthesis()) {
      this.speechUnlocked = true;
      try {
        this.selectSpanishVoice();
        const primer = new SpeechSynthesisUtterance(' ');
        primer.lang = 'es-ES';
        primer.volume = 0;
        primer.rate = 2;
        window.speechSynthesis.speak(primer);
      } catch {
        // Ignorar si el navegador bloquea el desbloqueo silencioso
      }
    }
  }

  public playCountdownLight(): void {
    if (!this.soundEnabled) {
      return;
    }
    this.playTone(440, 0.16, 'sine', 0.28);
  }

  public playLightsOut(): void {
    if (!this.soundEnabled) {
      return;
    }
    const ctx = this.prepareContext();
    if (!ctx) {
      return;
    }
    const now = ctx.currentTime;
    this.scheduleTone(ctx, 880, now, 0.36, 'triangle', 0.36);
    this.scheduleTone(ctx, 1320, now, 0.24, 'sine', 0.16);
  }

  public playLanePass(lane: LaneId): void {
    if (!this.soundEnabled) {
      return;
    }
    const freq = lane === 1 ? 880 : 520;
    this.playTone(freq, 0.085, lane === 1 ? 'triangle' : 'sine', 0.28);
  }

  public playFastestLap(): void {
    if (!this.soundEnabled) {
      return;
    }
    const ctx = this.prepareContext();
    if (!ctx) {
      return;
    }
    const now = ctx.currentTime;
    this.scheduleTone(ctx, 784, now, 0.09, 'triangle', 0.24);
    this.scheduleTone(ctx, 987.77, now + 0.08, 0.09, 'triangle', 0.26);
    this.scheduleTone(ctx, 1318.5, now + 0.16, 0.18, 'triangle', 0.3);
  }

  public playCarRecord(): void {
    if (!this.soundEnabled) {
      return;
    }
    const ctx = this.prepareContext();
    if (!ctx) {
      return;
    }
    const now = ctx.currentTime;
    this.scheduleTone(ctx, 880, now, 0.08, 'triangle', 0.24);
    this.scheduleTone(ctx, 1174.66, now + 0.085, 0.15, 'triangle', 0.28);
  }

  public playTrackRecord(): void {
    if (!this.soundEnabled) {
      return;
    }
    const ctx = this.prepareContext();
    if (!ctx) {
      return;
    }
    const now = ctx.currentTime;
    this.scheduleTone(ctx, 659.25, now, 0.08, 'triangle', 0.26);
    this.scheduleTone(ctx, 880, now + 0.08, 0.08, 'triangle', 0.28);
    this.scheduleTone(ctx, 1174.66, now + 0.16, 0.09, 'triangle', 0.3);
    this.scheduleTone(ctx, 1567.98, now + 0.25, 0.26, 'triangle', 0.34);
  }

  public playRedFlag(): void {
    if (!this.soundEnabled) {
      return;
    }
    const ctx = this.prepareContext();
    if (!ctx) {
      return;
    }
    const now = ctx.currentTime;
    this.scheduleTone(ctx, 520, now, 0.16, 'sawtooth', 0.18);
    this.scheduleTone(ctx, 370, now + 0.18, 0.24, 'sawtooth', 0.2);
  }

  public playRaceFinish(): void {
    if (!this.soundEnabled) {
      return;
    }
    const ctx = this.prepareContext();
    if (!ctx) {
      return;
    }
    const now = ctx.currentTime;
    this.scheduleTone(ctx, 523.25, now, 0.11, 'triangle', 0.28);
    this.scheduleTone(ctx, 659.25, now + 0.11, 0.11, 'triangle', 0.28);
    this.scheduleTone(ctx, 783.99, now + 0.22, 0.12, 'triangle', 0.3);
    this.scheduleTone(ctx, 1046.5, now + 0.35, 0.38, 'triangle', 0.34);
  }

  public playCalibrationDone(): void {
    if (!this.soundEnabled) {
      return;
    }
    const ctx = this.prepareContext();
    if (!ctx) {
      return;
    }
    const now = ctx.currentTime;
    this.scheduleTone(ctx, 660, now, 0.07, 'sine', 0.2);
    this.scheduleTone(ctx, 990, now + 0.085, 0.11, 'sine', 0.24);
  }

  /**
   * Mantiene o detiene el pulso rítmico ascendente de repostaje (~300 ms, 320..880 Hz).
   * Se detiene limpiamente al salir de boxes, llenar al 100 %, pausar, reiniciar o silenciar.
   */
  public updateRefuelLoop(active: boolean, fuelPct: number): void {
    if (!active || !this.soundEnabled) {
      this.stopRefuelLoop();
      return;
    }

    this.refuelFuelPct = Math.min(99, Math.max(0, fuelPct));

    if (this.refuelTimerId === null) {
      this.playRefuelPulse(this.refuelFuelPct);
      this.refuelTimerId = window.setInterval(() => {
        if (!this.soundEnabled) {
          this.stopRefuelLoop();
          return;
        }
        this.playRefuelPulse(this.refuelFuelPct);
      }, REFUEL_PULSE_INTERVAL_MS);
    }
  }

  public stopRefuelLoop(): void {
    if (this.refuelTimerId !== null) {
      window.clearInterval(this.refuelTimerId);
      this.refuelTimerId = null;
    }
  }

  private playRefuelPulse(fuelPct: number): void {
    if (!this.soundEnabled) {
      return;
    }
    const clamped = Math.min(99, Math.max(0, fuelPct));
    const freqHz =
      REFUEL_FREQ_MIN_HZ + (clamped / 99) * (REFUEL_FREQ_MAX_HZ - REFUEL_FREQ_MIN_HZ);
    this.playTone(freqHz, 0.065, 'sine', 0.19);
  }

  public playLowFuelAlert(): void {
    if (!this.soundEnabled) {
      return;
    }
    const ctx = this.prepareContext();
    if (!ctx) {
      return;
    }
    const now = ctx.currentTime;
    this.scheduleTone(ctx, 660, now, 0.085, 'triangle', 0.25);
    this.scheduleTone(ctx, 660, now + 0.125, 0.095, 'triangle', 0.27);
  }

  public playFuelFull(): void {
    if (!this.soundEnabled) {
      return;
    }
    const ctx = this.prepareContext();
    if (!ctx) {
      return;
    }
    const now = ctx.currentTime;
    this.scheduleTone(ctx, 880, now, 0.09, 'triangle', 0.28);
    this.scheduleTone(ctx, 1318.5, now + 0.09, 0.22, 'triangle', 0.34);
  }

  public playInvalidLapNoFuel(): void {
    if (!this.soundEnabled) {
      return;
    }
    const ctx = this.prepareContext();
    if (!ctx) {
      return;
    }
    const now = ctx.currentTime;
    this.scheduleTone(ctx, 230, now, 0.14, 'sawtooth', 0.17);
    this.scheduleTone(ctx, 175, now + 0.15, 0.2, 'sawtooth', 0.19);
  }

  public playDnfNoFuel(): void {
    if (!this.soundEnabled) {
      return;
    }
    const ctx = this.prepareContext();
    if (!ctx) {
      return;
    }
    const now = ctx.currentTime;
    this.scheduleTone(ctx, 330, now, 0.14, 'sawtooth', 0.18);
    this.scheduleTone(ctx, 247, now + 0.15, 0.16, 'sawtooth', 0.18);
    this.scheduleTone(ctx, 165, now + 0.32, 0.28, 'sawtooth', 0.2);
  }

  public announceFastestLap(driverName: string): void {
    this.enqueueSpeech(`¡Vuelta rápida, ${driverName}!`, 'normal');
  }

  public announceTrackRecord(carName: string): void {
    this.enqueueSpeech(`¡Nuevo récord del circuito para ${carName}!`, 'normal');
  }

  public announceCarRecord(carName: string): void {
    this.enqueueSpeech(`Nuevo récord personal para ${carName}`, 'normal');
  }

  public announceFinalLap(driverName: string): void {
    this.enqueueSpeech(`Última vuelta para ${driverName}`, 'normal');
  }

  public announceRaceWinner(driverName: string): void {
    this.enqueueSpeech(`Carrera terminada, gana ${driverName}`, 'high');
  }

  public announceLowFuel(driverName: string): void {
    this.enqueueSpeech(`Reserva de combustible, ${driverName}`, 'normal');
  }

  public announceFuelFull(driverName: string): void {
    this.enqueueSpeech(`Depósito lleno, ${driverName}`, 'normal');
  }

  public announceInvalidLapNoFuel(driverName: string): void {
    this.enqueueSpeech(`Sin gasolina, ${driverName}, vuelta no válida`, 'normal');
  }

  public announceDnfNoFuel(driverName: string): void {
    this.enqueueSpeech(`${driverName} abandona sin combustible`, 'normal');
  }

  public cancelSpeech(): void {
    this.speechQueue.length = 0;
    this.isSpeaking = false;
    this.clearSpeechFallbackTimer();
    if (this.hasSpeechSynthesis()) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignorar errores en navegadores con soporte parcial
      }
    }
  }

  public destroy(): void {
    this.stopRefuelLoop();
    this.cancelSpeech();
    if (this.hasSpeechSynthesis()) {
      window.speechSynthesis.removeEventListener?.('voiceschanged', this.handleVoicesChanged);
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }

  private enqueueSpeech(text: string, priority: 'normal' | 'high'): void {
    if (!this.voiceEnabled || !this.hasSpeechSynthesis()) {
      return;
    }

    if (priority === 'high') {
      this.cancelSpeech();
      this.speechQueue.push({ text, priority });
      this.drainSpeechQueue();
      return;
    }

    // Evitar mensajes duplicados consecutivos o saturar la cola
    if (this.speechQueue.some((item) => item.text === text)) {
      return;
    }
    if (this.speechQueue.length >= MAX_SPEECH_QUEUE) {
      this.speechQueue.shift();
    }

    this.speechQueue.push({ text, priority });
    if (!this.isSpeaking) {
      this.drainSpeechQueue();
    }
  }

  private drainSpeechQueue(): void {
    if (!this.voiceEnabled || !this.hasSpeechSynthesis()) {
      this.speechQueue.length = 0;
      this.isSpeaking = false;
      return;
    }

    const next = this.speechQueue.shift();
    if (!next) {
      this.isSpeaking = false;
      return;
    }

    this.isSpeaking = true;
    const utterance = new SpeechSynthesisUtterance(next.text);
    utterance.lang = 'es-ES';
    utterance.rate = 1.05;
    utterance.pitch = 1.0;
    if (this.spanishVoice) {
      utterance.voice = this.spanishVoice;
    }

    let finished = false;
    const onDone = (): void => {
      if (finished) {
        return;
      }
      finished = true;
      this.clearSpeechFallbackTimer();
      this.isSpeaking = false;
      this.drainSpeechQueue();
    };

    utterance.onend = onDone;
    utterance.onerror = onDone;

    // Salvaguarda para Safari iOS donde onend a veces no dispara si el audio se interrumpe
    this.clearSpeechFallbackTimer();
    this.speechFallbackTimerId = window.setTimeout(onDone, 5500);

    try {
      window.speechSynthesis.speak(utterance);
    } catch {
      onDone();
    }
  }

  private clearSpeechFallbackTimer(): void {
    if (this.speechFallbackTimerId !== null) {
      window.clearTimeout(this.speechFallbackTimerId);
      this.speechFallbackTimerId = null;
    }
  }

  private hasSpeechSynthesis(): boolean {
    return (
      typeof window !== 'undefined' &&
      'speechSynthesis' in window &&
      typeof SpeechSynthesisUtterance !== 'undefined'
    );
  }

  private selectSpanishVoice(): void {
    if (!this.hasSpeechSynthesis()) {
      return;
    }
    const voices = window.speechSynthesis.getVoices();
    if (!voices || voices.length === 0) {
      return;
    }
    const exactEs = voices.find((v) => v.lang.toLowerCase() === 'es-es');
    const anyEs = voices.find((v) => v.lang.toLowerCase().startsWith('es'));
    this.spanishVoice = exactEs ?? anyEs ?? null;
  }

  private playTone(
    frequencyHz: number,
    durationSec: number,
    wave: OscillatorType,
    peakGain: number
  ): void {
    const ctx = this.prepareContext();
    if (!ctx) {
      return;
    }
    this.scheduleTone(ctx, frequencyHz, ctx.currentTime, durationSec, wave, peakGain);
  }

  private prepareContext(): AudioContext | null {
    const ctx = this.ensureContext();
    if (!ctx) {
      return null;
    }
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
    return ctx;
  }

  private scheduleTone(
    ctx: AudioContext,
    frequencyHz: number,
    startTime: number,
    durationSec: number,
    wave: OscillatorType,
    peakGain: number
  ): void {
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = wave;
      osc.frequency.setValueAtTime(frequencyHz, startTime);

      const attackSec = 0.006;
      const endTime = startTime + durationSec;

      gain.gain.setValueAtTime(0.0001, startTime);
      gain.gain.linearRampToValueAtTime(peakGain, startTime + attackSec);
      gain.gain.exponentialRampToValueAtTime(0.0001, endTime);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(startTime);
      osc.stop(endTime + 0.01);
    } catch {
      // Evita interrumpir el cronometraje si el navegador restringe el audio
    }
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) {
      return this.ctx;
    }
    const AudioCtor =
      window.AudioContext ?? (window as WindowWithWebkitAudio).webkitAudioContext;
    if (!AudioCtor) {
      return null;
    }
    this.ctx = new AudioCtor();
    return this.ctx;
  }
}
