import { describe, expect, it } from 'vitest';
import { LaneBackgroundModel } from './background-model';

function makeSolidRgba(r: number, g: number, b: number, pixelCount = 4): Uint8ClampedArray {
  const data = new Uint8ClampedArray(pixelCount * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = 255;
  }
  return data;
}

describe('LaneBackgroundModel', () => {
  it('inicializa baseline temporal en el primer fotograma con delta 0', () => {
    const model = new LaneBackgroundModel();
    const first = model.evaluate(makeSolidRgba(100, 100, 100), 4);

    expect(first).toEqual({
      baselineDelta: 0,
      frameDelta: 0,
      adapted: false,
      initializedBaseline: true,
    });
    expect(model.hasBaseline()).toBe(true);
  });

  it('aplica EMA (0.96 / 0.04) cuando frameDelta < 8 y absorbe cambios lentos de luz', () => {
    const model = new LaneBackgroundModel({
      alpha: 0.04,
      maxFrameDeltaForAdapt: 8,
      autoAdapt: true,
    });

    // Baseline inicial en 100
    model.evaluate(makeSolidRgba(100, 100, 100), 4);

    // Sombra o cambio de exposición lento (+4 por frame < 8)
    const step1 = model.evaluate(makeSolidRgba(104, 104, 104), 4);
    expect(step1.baselineDelta).toBeCloseTo(4, 5);
    expect(step1.frameDelta).toBeCloseTo(4, 5);
    expect(step1.adapted).toBe(true);

    // El baseline debe haberse movido a 100 * 0.96 + 104 * 0.04 = 100.16
    const baselineAfterStep1 = model.getBaseline();
    expect(baselineAfterStep1?.[0]).toBeCloseTo(100.16, 4);

    // Si la iluminación cambia gradualmente a 150 en pasos pequeños y se estabiliza,
    // la señal en reposo vuelve a converger cerca de 0 en lugar de quedarse clavada
    let current = 104;
    for (let f = 0; f < 10; f += 1) {
      current = Math.min(150, current + 5);
      model.evaluate(makeSolidRgba(current, current, current), 4);
    }

    let lastEval = model.evaluate(makeSolidRgba(150, 150, 150), 4);
    for (let f = 0; f < 90; f += 1) {
      lastEval = model.evaluate(makeSolidRgba(150, 150, 150), 4);
    }
    expect(lastEval.baselineDelta).toBeLessThan(2);
    expect(lastEval.adapted).toBe(true);
  });

  it('congela el baseline ante un paso rápido de coche (frameDelta >= 8) manteniendo el pico nítido', () => {
    const model = new LaneBackgroundModel({
      alpha: 0.04,
      maxFrameDeltaForAdapt: 8,
      autoAdapt: true,
    });

    // Pista gris en 100
    model.evaluate(makeSolidRgba(100, 100, 100), 4);

    // Coche blanco rápido entra en la ROI (salto de +110 >= 8)
    const carFrame = model.evaluate(makeSolidRgba(210, 210, 210), 4);
    expect(carFrame.baselineDelta).toBeCloseTo(110, 5);
    expect(carFrame.frameDelta).toBeCloseTo(110, 5);
    expect(carFrame.adapted).toBe(false);

    // El baseline permanece intacto en 100
    expect(model.getBaseline()?.[0]).toBeCloseTo(100, 5);

    // Al salir el coche inmediatamente, la pista vuelve a 100 y la señal vuelve a 0
    const exitFrame = model.evaluate(makeSolidRgba(100, 100, 100), 4);
    expect(exitFrame.baselineDelta).toBeCloseTo(0, 5);
    expect(exitFrame.frameDelta).toBeCloseTo(110, 5);
    expect(exitFrame.adapted).toBe(false);
  });

  it('recupera automáticamente una señal clavada por autoexposición brusca cuando la escena se estabiliza', () => {
    const model = new LaneBackgroundModel({
      alpha: 0.04,
      maxFrameDeltaForAdapt: 8,
      autoAdapt: true,
    });

    model.evaluate(makeSolidRgba(80, 80, 80), 4);

    // Salto brusco de autoexposición a 175 (+95) y se queda estable ahí
    const jump = model.evaluate(makeSolidRgba(175, 175, 175), 4);
    expect(jump.baselineDelta).toBeCloseTo(95, 5);
    expect(jump.adapted).toBe(false);

    // A partir del siguiente frame estático (frameDelta = 0 < 8), EMA absorbe la deriva
    let evalResult = model.evaluate(makeSolidRgba(175, 175, 175), 4);
    expect(evalResult.adapted).toBe(true);

    for (let f = 0; f < 80; f += 1) {
      evalResult = model.evaluate(makeSolidRgba(175, 175, 175), 4);
    }
    expect(evalResult.baselineDelta).toBeLessThan(5);
  });

  it('no modifica el baseline cuando autoAdapt está desactivado (modo baseline fijo)', () => {
    const model = new LaneBackgroundModel({
      alpha: 0.04,
      maxFrameDeltaForAdapt: 8,
      autoAdapt: false,
    });

    model.evaluate(makeSolidRgba(100, 100, 100), 4);

    for (let f = 0; f < 30; f += 1) {
      const res = model.evaluate(makeSolidRgba(105, 105, 105), 4);
      expect(res.adapted).toBe(false);
      expect(res.baselineDelta).toBeCloseTo(5, 5);
    }

    expect(model.getBaseline()?.[0]).toBeCloseTo(100, 5);

    // Al activarlo dinámicamente, comienza a adaptar
    model.setAutoAdapt(true);
    const adaptedRes = model.evaluate(makeSolidRgba(105, 105, 105), 4);
    expect(adaptedRes.adapted).toBe(true);
    expect(model.getBaseline()?.[0]).toBeCloseTo(100.2, 4);
  });

  it('reinicia baseline automáticamente si cambia el tamaño de la ROI (pixelCount)', () => {
    const model = new LaneBackgroundModel();
    model.evaluate(makeSolidRgba(100, 100, 100, 4), 4);

    const resized = model.evaluate(makeSolidRgba(140, 140, 140, 9), 9);
    expect(resized.initializedBaseline).toBe(true);
    expect(resized.baselineDelta).toBe(0);
    expect(model.getBaseline()?.length).toBe(27);
  });

  it('congela la EMA indefinidamente mientras hay un coche parado en boxes (baselineDelta >= threshold * 0.65)', () => {
    const model = new LaneBackgroundModel({
      alpha: 0.04,
      maxFrameDeltaForAdapt: 8,
      autoAdapt: true,
    });
    const threshold = 45; // umbral de ocupación: 45 * 0.65 = 29.25

    // Pista vacía en 100
    model.evaluate(makeSolidRgba(100, 100, 100), 4, threshold);
    expect(model.getBaseline()).toBeInstanceOf(Float32Array);

    // Un coche entra y se detiene sobre la caja (delta = 80 >= 29.25)
    const entry = model.evaluate(makeSolidRgba(180, 180, 180), 4, threshold);
    expect(entry.baselineDelta).toBeCloseTo(80, 5);
    expect(entry.adapted).toBe(false);

    // Coche completamente quieto durante 200 fotogramas (frameDelta = 0 < 8, pero ocupado)
    for (let f = 0; f < 200; f += 1) {
      const stopped = model.evaluate(makeSolidRgba(180, 180, 180), 4, threshold);
      expect(stopped.frameDelta).toBeCloseTo(0, 5);
      expect(stopped.baselineDelta).toBeCloseTo(80, 5);
      expect(stopped.adapted).toBe(false);
    }

    // El baseline permanece intacto en 100 (el coche nunca es absorbido)
    expect(model.getBaseline()?.[0]).toBeCloseTo(100, 5);
  });

  it('reanuda la adaptación EMA en cuanto el coche sale de boxes y el carril queda libre', () => {
    const model = new LaneBackgroundModel({
      alpha: 0.04,
      maxFrameDeltaForAdapt: 8,
      autoAdapt: true,
    });
    const threshold = 45; // ocupación = 29.25

    model.evaluate(makeSolidRgba(100, 100, 100), 4, threshold);

    // Coche detenido 40 frames
    for (let f = 0; f < 40; f += 1) {
      const res = model.evaluate(makeSolidRgba(190, 190, 190), 4, threshold);
      expect(res.adapted).toBe(false);
    }

    // El coche sale y la luz de la pista varió ligeramente a 106 (delta = 6 < 29.25)
    // En el primer frame de salida frameDelta es alto (84 >= 8), así que no adapta aún
    const exitFrame = model.evaluate(makeSolidRgba(106, 106, 106), 4, threshold);
    expect(exitFrame.adapted).toBe(false);
    expect(exitFrame.baselineDelta).toBeCloseTo(6, 5);

    // En el siguiente frame estable con carril libre (frameDelta = 0 < 8 y baselineDelta = 6 < 29.25)
    // la EMA vuelve a adaptarse con precisión Float32Array
    const recovery = model.evaluate(makeSolidRgba(106, 106, 106), 4, threshold);
    expect(recovery.adapted).toBe(true);
    expect(model.getBaseline()?.[0]).toBeCloseTo(100 * 0.96 + 106 * 0.04, 4);
  });

  it('permite calibración manual inmediata (setBaseline) incluso tras congelado por ocupación', () => {
    const model = new LaneBackgroundModel({ autoAdapt: true });
    const threshold = 40;

    model.evaluate(makeSolidRgba(100, 100, 100), 4, threshold);
    for (let f = 0; f < 20; f += 1) {
      expect(model.evaluate(makeSolidRgba(180, 180, 180), 4, threshold).adapted).toBe(false);
    }

    // Calibración manual resetea el baseline inmediatamente a 120
    const manualBaseline = new Float32Array(12).fill(120);
    model.setBaseline(manualBaseline, 4);

    const afterCalib = model.evaluate(makeSolidRgba(122, 122, 122), 4, threshold);
    expect(afterCalib.baselineDelta).toBeCloseTo(2, 5);
    expect(afterCalib.adapted).toBe(true);
  });
});
