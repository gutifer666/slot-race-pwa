import { describe, expect, it } from 'vitest';
import { LapFilter } from './lap-filter';

describe('LapFilter', () => {
  it('detecta el primer paso con lapTimeMs = null incluso con timestamp inicial menor que cooldownMs', () => {
    const filter = new LapFilter({ threshold: 30, cooldownMs: 2500 });

    expect(filter.processSample(1, 29.9, 100)).toBeNull();

    const firstPass = filter.processSample(1, 30, 150);
    expect(firstPass).toEqual({
      lane: 1,
      timestampMs: 150,
      passCount: 1,
      lapTimeMs: null,
      signal: 30,
    });
    expect(filter.getLaneState(1).isActive).toBe(true);
  });

  it('calcula correctamente lapTimeMs en vueltas consecutivas y respeta el límite exacto del cooldown', () => {
    const filter = new LapFilter({ threshold: 30, cooldownMs: 2500 });

    const pass1 = filter.processSample(1, 65, 1000);
    expect(pass1?.passCount).toBe(1);
    expect(pass1?.lapTimeMs).toBeNull();

    // Baja por debajo de histéresis (30 * 0.7 = 21) para rearmar
    expect(filter.processSample(1, 10, 1050)).toBeNull();
    expect(filter.getLaneState(1).isActive).toBe(false);

    // Justo en el borde exacto: 1000 + 2500 = 3500 ms
    const pass2 = filter.processSample(1, 52, 3500);
    expect(pass2).toEqual({
      lane: 1,
      timestampMs: 3500,
      passCount: 2,
      lapTimeMs: 2500,
      signal: 52,
    });

    // Tercera vuelta más larga
    expect(filter.processSample(1, 5, 3600)).toBeNull();
    const pass3 = filter.processSample(1, 48, 6920);
    expect(pass3).toEqual({
      lane: 1,
      timestampMs: 6920,
      passCount: 3,
      lapTimeMs: 3420,
      signal: 48,
    });
  });

  it('ignora rebotes dentro del cooldown sin extender la ventana para la siguiente vuelta válida', () => {
    const filter = new LapFilter({ threshold: 30, cooldownMs: 2500 });

    expect(filter.processSample(1, 80, 1000)?.passCount).toBe(1);

    // Cae y rebota a los 200 ms y a los 1500 ms (ambos dentro del cooldown de 2500 ms)
    expect(filter.processSample(1, 5, 1040)).toBeNull();
    expect(filter.processSample(1, 55, 1200)).toBeNull();
    expect(filter.processSample(1, 8, 1260)).toBeNull();
    expect(filter.processSample(1, 60, 2500)).toBeNull();
    expect(filter.processSample(1, 6, 2560)).toBeNull();

    // Un paso real en t = 3500 (2500 ms después del paso válido en t = 1000) debe disparar
    const pass2 = filter.processSample(1, 70, 3500);
    expect(pass2).toEqual({
      lane: 1,
      timestampMs: 3500,
      passCount: 2,
      lapTimeMs: 2500,
      signal: 70,
    });
  });

  it('evita disparos múltiples si un coche se queda detenido sobre el sensor aplicando histéresis (0.7)', () => {
    const filter = new LapFilter({ threshold: 30, cooldownMs: 2500 });

    // El coche entra en la ROI y se detiene encima
    expect(filter.processSample(2, 75, 1000)?.passCount).toBe(1);

    // Señal permanece alta o fluctúa por encima del umbral de liberación (21) durante 10 segundos
    expect(filter.processSample(2, 70, 2000)).toBeNull();
    expect(filter.processSample(2, 22, 4000)).toBeNull(); // > 21, sigue activo
    expect(filter.processSample(2, 65, 5000)).toBeNull(); // no debe disparar aunque venció el cooldown
    expect(filter.processSample(2, 21, 7000)).toBeNull(); // exactamente 21 (no < 21), sigue activo
    expect(filter.processSample(2, 50, 9000)).toBeNull();
    expect(filter.getLaneState(2).isActive).toBe(true);

    // El coche abandona la ROI: cae por debajo de 21 durante >= pitExitDebounceMs (150 ms)
    expect(filter.processSample(2, 20.9, 9500)).toBeNull();
    expect(filter.processSample(2, 15, 9650)).toBeNull();
    expect(filter.getLaneState(2).isActive).toBe(false);

    // Nuevo paso legítimo
    const pass2 = filter.processSample(2, 42, 11000);
    expect(pass2).toEqual({
      lane: 2,
      timestampMs: 11000,
      passCount: 2,
      lapTimeMs: 10000,
      signal: 42,
    });
  });

  it('no genera disparo fantasma al expirar el cooldown si el coche volvió a quedar parado durante el cooldown', () => {
    const filter = new LapFilter({ threshold: 30, cooldownMs: 2500 });

    expect(filter.processSample(1, 60, 1000)?.passCount).toBe(1);
    expect(filter.processSample(1, 4, 1050)).toBeNull();

    // Entra durante el cooldown y se queda detenido más allá de t = 3500
    expect(filter.processSample(1, 55, 2000)).toBeNull();
    expect(filter.processSample(1, 54, 3600)).toBeNull();
    expect(filter.processSample(1, 56, 5000)).toBeNull();

    expect(filter.getLaneState(1).passCount).toBe(1);
  });

  it('gestiona pasos simultáneos en carril 1 y carril 2 de forma totalmente independiente', () => {
    const filter = new LapFilter({ threshold: 30, cooldownMs: 2000 });

    // Paso exactamente simultáneo en ambos carriles
    const lane1Pass1 = filter.processSample(1, 50, 1000);
    const lane2Pass1 = filter.processSample(2, 58, 1000);

    expect(lane1Pass1).toEqual({
      lane: 1,
      timestampMs: 1000,
      passCount: 1,
      lapTimeMs: null,
      signal: 50,
    });
    expect(lane2Pass1).toEqual({
      lane: 2,
      timestampMs: 1000,
      passCount: 1,
      lapTimeMs: null,
      signal: 58,
    });

    // Carril 1 se queda parado sobre el sensor; carril 2 sale y completa vuelta
    expect(filter.processSample(1, 45, 2000)).toBeNull();
    expect(filter.processSample(2, 5, 1100)).toBeNull();

    const lane1DuringStop = filter.processSample(1, 52, 3400);
    const lane2Pass2 = filter.processSample(2, 62, 3400);

    expect(lane1DuringStop).toBeNull();
    expect(lane2Pass2).toEqual({
      lane: 2,
      timestampMs: 3400,
      passCount: 2,
      lapTimeMs: 2400,
      signal: 62,
    });
  });

  it('permite actualizar threshold y cooldownMs en caliente sin perder el estado de vueltas', () => {
    const filter = new LapFilter({ threshold: 40, cooldownMs: 3000 });

    expect(filter.processSample(1, 45, 1000)?.passCount).toBe(1);
    expect(filter.processSample(1, 10, 1100)).toBeNull();

    // Reducimos umbral y cooldown
    filter.updateConfig({ threshold: 20, cooldownMs: 1500 });

    const pass2 = filter.processSample(1, 25, 2600);
    expect(pass2).toEqual({
      lane: 1,
      timestampMs: 2600,
      passCount: 2,
      lapTimeMs: 1600,
      signal: 25,
    });
  });

  it('reinicia contadores y estado correctamente con reset()', () => {
    const filter = new LapFilter({ threshold: 30, cooldownMs: 2500 });

    expect(filter.processSample(1, 60, 1000)?.passCount).toBe(1);
    expect(filter.processSample(2, 60, 1000)?.passCount).toBe(1);

    filter.reset();

    expect(filter.getLaneState(1)).toEqual({
      phase: 'CLEAR',
      isActive: false,
      isInPit: false,
      lastPassTimestampMs: null,
      passCount: 0,
      occupiedSinceMs: null,
      pitExitSinceMs: null,
      lastPitExitMs: null,
    });
    expect(filter.getLaneState(2)).toEqual({
      phase: 'CLEAR',
      isActive: false,
      isInPit: false,
      lastPassTimestampMs: null,
      passCount: 0,
      occupiedSinceMs: null,
      pitExitSinceMs: null,
      lastPitExitMs: null,
    });

    // Tras reiniciar, el siguiente paso vuelve a ser el primero (lapTimeMs = null)
    const freshPass = filter.processSample(1, 55, 1200);
    expect(freshPass).toEqual({
      lane: 1,
      timestampMs: 1200,
      passCount: 1,
      lapTimeMs: null,
      signal: 55,
    });
  });

  it('no dispara si llega una marca temporal igual o anterior a la última válida', () => {
    const filter = new LapFilter({ threshold: 30, cooldownMs: 500 });

    expect(filter.processSample(1, 50, 2000)?.passCount).toBe(1);
    expect(filter.processSample(1, 5, 2050)).toBeNull();

    expect(filter.processSample(1, 55, 2000)).toBeNull();
    expect(filter.processSample(1, 55, 1500)).toBeNull();
  });

  it('distingue un paso rápido normal de una parada sostenida en boxes (CLEAR -> OCCUPIED -> IN_PIT -> CLEAR)', () => {
    const filter = new LapFilter({
      threshold: 40,
      cooldownMs: 2500,
      pitHoldMs: 600,
      pitExitDebounceMs: 150,
      pitExitGuardMs: 300,
    });

    // Paso rápido normal (dura 120 ms < 600 ms): emite LANE_PASS pero nunca PIT_ENTER
    const fastEnter = filter.evaluateSample(1, 70, 1000);
    expect(fastEnter.passEvent?.passCount).toBe(1);
    expect(fastEnter.pitTransition).toBeNull();
    expect(fastEnter.phase).toBe('OCCUPIED');

    const fastMid = filter.evaluateSample(1, 55, 1100);
    expect(fastMid.pitTransition).toBeNull();
    expect(fastMid.phase).toBe('OCCUPIED');

    const fastExit = filter.evaluateSample(1, 10, 1120);
    expect(fastExit.pitTransition).toBeNull();
    expect(fastExit.phase).toBe('CLEAR');

    // Siguiente vuelta: el coche frena y se detiene sobre la caja
    const pitStopEntry = filter.evaluateSample(1, 68, 4000);
    expect(pitStopEntry.passEvent?.passCount).toBe(2);
    expect(pitStopEntry.phase).toBe('OCCUPIED');

    // A los 599 ms todavía no entra en IN_PIT
    const almostPit = filter.evaluateSample(1, 30, 4599); // 30 >= 40 * 0.7 (28)
    expect(almostPit.pitTransition).toBeNull();
    expect(almostPit.phase).toBe('OCCUPIED');

    // A los 600 ms entra en IN_PIT y emite PIT_ENTER
    const pitEnter = filter.evaluateSample(1, 30, 4600);
    expect(pitEnter.passEvent).toBeNull();
    expect(pitEnter.phase).toBe('IN_PIT');
    expect(pitEnter.pitTransition).toEqual({
      type: 'PIT_ENTER',
      event: { lane: 1, timestampMs: 4600 },
    });
    expect(filter.getLaneState(1).isInPit).toBe(true);

    // Sale de boxes: señal baja durante 150 ms continuos -> PIT_EXIT
    expect(filter.evaluateSample(1, 5, 9000).phase).toBe('IN_PIT');
    expect(filter.evaluateSample(1, 5, 9149).phase).toBe('IN_PIT');

    const pitExit = filter.evaluateSample(1, 5, 9150);
    expect(pitExit.passEvent).toBeNull();
    expect(pitExit.phase).toBe('CLEAR');
    expect(pitExit.pitTransition).toEqual({
      type: 'PIT_EXIT',
      event: { lane: 1, timestampMs: 9150 },
    });
    expect(filter.getLaneState(1).isInPit).toBe(false);
  });

  it('ignora micro-parpadeos o vibraciones mientras el coche está en IN_PIT', () => {
    const filter = new LapFilter({
      threshold: 40,
      cooldownMs: 2500,
      pitHoldMs: 600,
      pitExitDebounceMs: 150,
    });

    filter.evaluateSample(1, 60, 1000);
    expect(filter.evaluateSample(1, 60, 1600).pitTransition?.type).toBe('PIT_ENTER');

    // Breve caída de señal de 100 ms (< 150 ms) seguida de recuperación: sigue en IN_PIT
    expect(filter.evaluateSample(1, 10, 2000).phase).toBe('IN_PIT');
    expect(filter.evaluateSample(1, 10, 2100).phase).toBe('IN_PIT');
    expect(filter.evaluateSample(1, 50, 2110).phase).toBe('IN_PIT');

    // Nueva caída de 120 ms tampoco debe sacar de boxes
    expect(filter.evaluateSample(1, 8, 2500).phase).toBe('IN_PIT');
    expect(filter.evaluateSample(1, 8, 2620).phase).toBe('IN_PIT');
    expect(filter.evaluateSample(1, 45, 2630).phase).toBe('IN_PIT');
    expect(filter.getLaneState(1).isInPit).toBe(true);

    // Solo al bajar >= 150 ms continuos sale de IN_PIT
    expect(filter.evaluateSample(1, 5, 3000).phase).toBe('IN_PIT');
    const exit = filter.evaluateSample(1, 5, 3150);
    expect(exit.pitTransition?.type).toBe('PIT_EXIT');
    expect(exit.phase).toBe('CLEAR');
  });

  it('aplica guarda post-salida (pitExitGuardMs = 300 ms) para evitar vueltas fantasma al acelerar desde boxes', () => {
    const filter = new LapFilter({
      threshold: 40,
      cooldownMs: 2500,
      pitHoldMs: 600,
      pitExitDebounceMs: 150,
      pitExitGuardMs: 300,
    });

    // Entra y para en boxes 5 segundos (el cooldown de 2.5 s ya venció dentro de boxes)
    expect(filter.evaluateSample(1, 70, 1000).passEvent?.passCount).toBe(1);
    expect(filter.evaluateSample(1, 70, 1600).pitTransition?.type).toBe('PIT_ENTER');

    // Sale de boxes en t = 6150
    filter.evaluateSample(1, 5, 6000);
    const exit = filter.evaluateSample(1, 5, 6150);
    expect(exit.pitTransition?.type).toBe('PIT_EXIT');

    // Pico residual de sombra/alerón a los 100 ms y 299 ms de salir -> IGNORADO
    const ghost1 = filter.evaluateSample(1, 80, 6250);
    expect(ghost1.passEvent).toBeNull();
    expect(ghost1.phase).toBe('CLEAR');

    const ghost2 = filter.evaluateSample(1, 80, 6449);
    expect(ghost2.passEvent).toBeNull();
    expect(ghost2.phase).toBe('CLEAR');
    expect(filter.getLaneState(1).passCount).toBe(1);

    // Tras superar los 300 ms de guarda, un nuevo paso sí cuenta
    const realLap = filter.evaluateSample(1, 75, 9500);
    expect(realLap.passEvent?.passCount).toBe(2);
    expect(realLap.passEvent?.lapTimeMs).toBe(8500);
  });

  it('emite PIT_EXIT al calibrar (forceClear) o resetear (reset) si un carril estaba en IN_PIT', () => {
    const filter = new LapFilter({ threshold: 40, cooldownMs: 2500, pitHoldMs: 600 });

    filter.evaluateSample(1, 70, 1000);
    filter.evaluateSample(1, 70, 1600);
    expect(filter.getLaneState(1).phase).toBe('IN_PIT');

    // Calibración fuerza CLEAR devolviendo PIT_EXIT pero preservando passCount
    const calibExits = filter.forceClear(1, 2000);
    expect(calibExits).toEqual([{ lane: 1, timestampMs: 2000 }]);
    expect(filter.getLaneState(1).phase).toBe('CLEAR');
    expect(filter.getLaneState(1).passCount).toBe(1);

    // Volvemos a entrar en boxes en carril 2 y probamos reset()
    filter.evaluateSample(2, 70, 3000);
    filter.evaluateSample(2, 70, 3600);
    expect(filter.getLaneState(2).phase).toBe('IN_PIT');

    const resetExits = filter.reset(undefined, 4000);
    expect(resetExits).toEqual([{ lane: 2, timestampMs: 4000 }]);
    expect(filter.getLaneState(2).phase).toBe('CLEAR');
    expect(filter.getLaneState(2).passCount).toBe(0);
  });
});
