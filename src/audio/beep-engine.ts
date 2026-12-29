import type { LaneId } from '../core/sensor-port';

type AudioContextCtor = typeof AudioContext;

interface WindowWithWebkitAudio extends Window {
  webkitAudioContext?: AudioContextCtor;
}

const LANE_FREQUENCIES: Record<LaneId, number> = {
  1: 880, // A5: tono agudo nítido para Carril 1
  2: 520, // ~C5: tono más grave para Carril 2
};

/**
 * Motor de audio ligero basado en Web Audio API.
 * Diseñado para desbloquearse dentro de un gesto de usuario (requisito Safari iOS/iPadOS)
 * y emitir pitidos de baja latencia sin archivos externos.
 */
export class BeepEngine {
  private ctx: AudioContext | null = null;
  private testTimeoutId: number | null = null;

  /**
   * Debe invocarse de forma síncrona dentro de un evento click/tap del usuario
   * para crear y desbloquear el AudioContext en iOS/iPadOS Safari.
   */
  public unlock(): void {
    const ctx = this.ensureContext();
    if (!ctx) {
      return;
    }

    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {
        // Algunos navegadores pueden rechazar si no hubo gesto válido; ignoramos silenciosamente.
      });
    }

    // Dispara un buffer silencioso de 1 muestra para garantizar el desbloqueo en Safari antiguos
    try {
      const silentBuffer = ctx.createBuffer(1, 1, 22050);
      const source = ctx.createBufferSource();
      source.buffer = silentBuffer;
      source.connect(ctx.destination);
      source.start(0);
    } catch {
      // No crítico si el navegador ya está desbloqueado
    }
  }

  public playLanePass(lane: LaneId): void {
    const frequency = LANE_FREQUENCIES[lane];
    this.playTone(frequency, 0.09, lane === 1 ? 'triangle' : 'sine', 0.3);
  }

  public playCalibrationDone(): void {
    const ctx = this.ensureContext();
    if (!ctx) {
      return;
    }
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
    const now = ctx.currentTime;
    this.scheduleTone(ctx, 660, now, 0.065, 'sine', 0.2);
    this.scheduleTone(ctx, 990, now + 0.08, 0.09, 'sine', 0.22);
  }

  public playTestSequence(): void {
    this.unlock();
    if (this.testTimeoutId !== null) {
      window.clearTimeout(this.testTimeoutId);
      this.testTimeoutId = null;
    }
    this.playLanePass(1);
    this.testTimeoutId = window.setTimeout(() => {
      this.playLanePass(2);
      this.testTimeoutId = null;
    }, 240);
  }

  private playTone(
    frequencyHz: number,
    durationSec: number,
    wave: OscillatorType,
    peakGain: number
  ): void {
    const ctx = this.ensureContext();
    if (!ctx) {
      return;
    }
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
    this.scheduleTone(ctx, frequencyHz, ctx.currentTime, durationSec, wave, peakGain);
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
      // Evita interrumpir el bucle de cronometraje si el audio está restringido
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
