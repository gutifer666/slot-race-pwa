import { describe, expect, it } from 'vitest';
import { DEFAULT_FUEL_CONFIG, FuelModel } from './fuel-model';

describe('FuelModel', () => {
  it('inicializa ambos carriles al 100 % con 0 paradas y sin DNF', () => {
    const model = new FuelModel();
    expect(model.getConfig()).toEqual(DEFAULT_FUEL_CONFIG);

    for (const lane of [1, 2] as const) {
      const state = model.getLaneState(lane);
      expect(state.fuelPct).toBe(100);
      expect(state.inPit).toBe(false);
      expect(state.pitStopsCount).toBe(0);
      expect(state.isDnf).toBe(false);
      expect(state.estimatedLapsLeft).toBeCloseTo(6, 4);
    }

    expect(model.isActiveForMode('RACE')).toBe(true);
    expect(model.isActiveForMode('PRACTICE')).toBe(false);
  });

  it('descuenta consumo por vuelta, emite LOW_FUEL una sola vez y FUEL_EMPTY al llegar a 0', () => {
    const model = new FuelModel({
      autonomyLaps: 6,
      reserveThresholdPct: 25,
      emptyRule: 'IGNORE_LAPS',
    });

    // Vueltas 1..4: baja de 100 -> 83.33 -> 66.67 -> 50.00 -> 33.33 (sin avisos)
    for (let lap = 1; lap <= 4; lap += 1) {
      const res = model.consumeForLap(1, lap * 4000, 4000, null);
      expect(res.lapValid).toBe(true);
      expect(res.events).toEqual([]);
    }

    // Vuelta 5: queda en 16.67 % (<= 25 % y < 1.5 vueltas) -> LOW_FUEL
    const lap5 = model.consumeForLap(1, 20000, 4000, null);
    expect(lap5.lapValid).toBe(true);
    expect(lap5.events.map((e) => e.type)).toEqual(['LOW_FUEL']);
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(100 / 6, 3);
    expect(model.getLaneState(1).reserveNotified).toBe(true);

    // Vuelta 6: entra con última gota (16.67 % > 0), la vuelta CUENTA y llega a 0 % -> FUEL_EMPTY
    const lap6 = model.consumeForLap(1, 24000, 4000, null);
    expect(lap6.lapValid).toBe(true);
    expect(lap6.events.map((e) => e.type)).toEqual(['FUEL_EMPTY']);
    expect(model.getLaneState(1).fuelPct).toBe(0);
    expect(model.getLaneState(1).estimatedLapsLeft).toBe(0);

    // Vuelta 7 con depósito vacío -> INVALID_LAP_NO_FUEL y lapValid = false
    const lap7 = model.consumeForLap(1, 28000, 4000, null);
    expect(lap7.lapValid).toBe(false);
    expect(lap7.events.map((e) => e.type)).toEqual(['INVALID_LAP_NO_FUEL']);
  });

  it('dispara LOW_FUEL si quedan menos de 1.5 vueltas estimadas incluso por encima de reserveThresholdPct', () => {
    const model = new FuelModel({
      autonomyLaps: 3, // cada vuelta consume 33.33 %
      reserveThresholdPct: 25,
    });

    // Vuelta 1: queda 66.67 % (2.0 vueltas)
    expect(model.consumeForLap(1, 4000, 4000, null).events).toEqual([]);

    // Vuelta 2: queda 33.33 % (> 25 %, pero 1.0 < 1.5 vueltas) -> LOW_FUEL
    const lap2 = model.consumeForLap(1, 8000, 4000, null);
    expect(lap2.events.map((e) => e.type)).toEqual(['LOW_FUEL']);
  });

  it('aplica consumo proporcional por ritmo en el rango [0.8x, 1.2x] cuando paceConsumptionEnabled está activo', () => {
    const model = new FuelModel({
      autonomyLaps: 10, // consumo base 10 % por vuelta
      paceConsumptionEnabled: true,
    });

    // Vuelta muy rápida (2500 ms vs referencia 4000 ms -> ratio 1.6 -> clamp 1.2x => 12 %)
    const fast = model.consumeForLap(1, 2500, 2500, 4000);
    expect(fast.consumedPct).toBeCloseTo(12, 4);
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(88, 4);

    // Vuelta lenta de ahorro (6000 ms vs referencia 4000 ms -> ratio 0.667 -> clamp 0.8x => 8 %)
    const slow = model.consumeForLap(1, 8500, 6000, 4000);
    expect(slow.consumedPct).toBeCloseTo(8, 4);
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(80, 4);

    // Vuelta igual a la referencia (4000 ms -> 1.0x => 10 %)
    const equal = model.consumeForLap(1, 12500, 4000, 4000);
    expect(equal.consumedPct).toBeCloseTo(10, 4);
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(70, 4);
  });

  it('reposta en tick(nowMs) solo en RUNNING, emite FUEL_FULL una sola vez y cuenta la parada si añadió >= 5 %', () => {
    const model = new FuelModel({
      autonomyLaps: 5, // 20 % por vuelta
      fullRefuelTimeSec: 5.0, // 20 % / s
      allowPartialRefuel: true,
    });
    model.reset(0);

    // Consume 3 vueltas -> queda 40 %
    model.consumeForLap(1, 4000, 4000, null);
    model.consumeForLap(1, 8000, 4000, null);
    model.consumeForLap(1, 12000, 4000, null);
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(40, 4);

    // Entra en boxes en t = 13000
    const enterEvents = model.onPitEnter(1, 13000, 'RUNNING');
    expect(enterEvents.map((e) => e.type)).toEqual(['PIT_STARTED']);
    expect(model.getLaneState(1).inPit).toBe(true);

    // 1.5 s después (t = 14500) -> +30 % => 70 %
    expect(model.tick(14500, 'RUNNING')).toEqual([]);
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(70, 4);

    // Bandera Roja durante 10 s: NO añade combustible aunque el reloj avance
    expect(model.tick(24500, 'PAUSED')).toEqual([]);
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(70, 4);

    // Reanuda y pasan 2 s más (t = 26500): llena al 100 % y emite FUEL_FULL una vez
    const fullEvents = model.tick(26500, 'RUNNING');
    expect(fullEvents.map((e) => e.type)).toEqual(['FUEL_FULL']);
    expect(model.getLaneState(1).fuelPct).toBe(100);
    expect(model.getLaneState(1).pitStopsCount).toBe(1);

    // Ticks adicionales ya lleno no reemiten FUEL_FULL ni duplican pitStopsCount
    expect(model.tick(28000, 'RUNNING')).toEqual([]);
    expect(model.getLaneState(1).pitStopsCount).toBe(1);

    // Sale de boxes
    const exitEvents = model.onPitExit(1, 28500, 'RUNNING');
    expect(exitEvents.map((e) => e.type)).toEqual(['PIT_ENDED']);
    expect(model.getLaneState(1).inPit).toBe(false);
    expect(model.getLaneState(1).pitStopsCount).toBe(1);
  });

  it('descarta la recarga si allowPartialRefuel === false y el coche sale antes del 100 %', () => {
    const model = new FuelModel({
      autonomyLaps: 5, // 20 % por vuelta
      fullRefuelTimeSec: 5.0, // 20 % / s
      allowPartialRefuel: false,
    });
    model.reset(0);

    // Consume 4 vueltas -> queda 20 % (en reserva)
    for (let i = 1; i <= 4; i += 1) {
      model.consumeForLap(1, i * 3000, 3000, null);
    }
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(20, 4);
    expect(model.getLaneState(1).reserveNotified).toBe(true);

    // Entra en boxes y reposta 2 s (+40 % -> 60 %), pero sale antes del 100 %
    model.onPitEnter(1, 13000, 'RUNNING');
    model.tick(15000, 'RUNNING');
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(60, 4);

    const exitEvents = model.onPitExit(1, 15000, 'RUNNING');
    expect(exitEvents.map((e) => e.type)).toEqual(['PIT_ENDED']);
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(20, 4);
    expect(model.getLaneState(1).pitStopsCount).toBe(0);
    expect(model.getLaneState(1).reserveNotified).toBe(true);
  });

  it('permite repostaje parcial cuando allowPartialRefuel === true y reactiva alerta de reserva tras repostar por encima', () => {
    const model = new FuelModel({
      autonomyLaps: 5, // 20 % por vuelta
      fullRefuelTimeSec: 5.0, // 20 % / s
      allowPartialRefuel: true,
      reserveThresholdPct: 25,
    });
    model.reset(0);

    for (let i = 1; i <= 4; i += 1) {
      model.consumeForLap(1, i * 3000, 3000, null);
    }
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(20, 4);
    expect(model.getLaneState(1).reserveNotified).toBe(true);

    // Reposta 2 s (+40 % -> 60 %) y sale
    model.onPitEnter(1, 13000, 'RUNNING');
    model.tick(15000, 'RUNNING');
    model.onPitExit(1, 15000, 'RUNNING');

    expect(model.getLaneState(1).fuelPct).toBeCloseTo(60, 4);
    expect(model.getLaneState(1).pitStopsCount).toBe(1);
    expect(model.getLaneState(1).reserveNotified).toBe(false);

    // Vuelve a bajar a 20 % en 2 vueltas -> debe volver a emitir LOW_FUEL
    expect(model.consumeForLap(1, 19000, 4000, null).events).toEqual([]); // 40 %
    const secondReserve = model.consumeForLap(1, 23000, 4000, null); // 20 %
    expect(secondReserve.events.map((e) => e.type)).toEqual(['LOW_FUEL']);
  });

  it('no cuenta parada en boxes si se añadió menos de 5 % de combustible', () => {
    const model = new FuelModel({ fullRefuelTimeSec: 10.0 }); // 10 % / s
    model.reset(0);
    model.consumeForLap(1, 3000, 3000, null); // baja de 100 %

    model.onPitEnter(1, 4000, 'RUNNING');
    model.tick(4300, 'RUNNING'); // +3 % (< 5 %)
    model.onPitExit(1, 4300, 'RUNNING');

    expect(model.getLaneState(1).pitStopsCount).toBe(0);
  });

  it('marca DNF en regla emptyRule = DNF e ignora pasos y repostajes posteriores', () => {
    const model = new FuelModel({
      autonomyLaps: 3,
      emptyRule: 'DNF',
    });
    model.reset(0);

    // 3 vueltas agotan el depósito
    model.consumeForLap(2, 3000, 3000, null);
    model.consumeForLap(2, 6000, 3000, null);
    model.consumeForLap(2, 9000, 3000, null);
    expect(model.getLaneState(2).fuelPct).toBe(0);

    // Cuarto paso -> DNF_NO_FUEL
    const dnfRes = model.consumeForLap(2, 12000, 3000, null);
    expect(dnfRes.lapValid).toBe(false);
    expect(dnfRes.events.map((e) => e.type)).toEqual(['DNF_NO_FUEL']);
    expect(model.getLaneState(2).isDnf).toBe(true);

    // Pasos posteriores ignorados sin nuevos eventos
    const ignored = model.consumeForLap(2, 15000, 3000, null);
    expect(ignored.lapValid).toBe(false);
    expect(ignored.events).toEqual([]);

    // Intentar entrar en boxes estando en DNF no reposta
    expect(model.onPitEnter(2, 16000, 'RUNNING')).toEqual([]);
    model.tick(20000, 'RUNNING');
    expect(model.getLaneState(2).fuelPct).toBe(0);
  });

  it('reposta correctamente desde 0 % en modo IGNORE_LAPS tras INVALID_LAP_NO_FUEL y limpia flags de reserva/vacío', () => {
    const model = new FuelModel({
      autonomyLaps: 4, // 25 % por vuelta
      fullRefuelTimeSec: 4.0, // 25 % / s
      emptyRule: 'IGNORE_LAPS',
      reserveThresholdPct: 25,
    });
    model.reset();

    // Agota las 4 vueltas hasta 0 %
    for (let i = 1; i <= 4; i += 1) {
      expect(model.consumeForLap(1, i * 3000, 3000, null).lapValid).toBe(true);
    }
    expect(model.getLaneState(1).fuelPct).toBe(0);
    expect(model.getLaneState(1).emptyNotified).toBe(true);

    // Cruza vacío -> INVALID_LAP_NO_FUEL
    const invalid = model.consumeForLap(1, 15000, 3000, null);
    expect(invalid.lapValid).toBe(false);
    expect(invalid.events.map((e) => e.type)).toEqual(['INVALID_LAP_NO_FUEL']);

    // Entra en boxes sin pasar reloj del sensor (solo reloj local en tick)
    const enterEvents = model.onPitEnter(1, undefined, 'RUNNING');
    expect(enterEvents.map((e) => e.type)).toEqual(['PIT_STARTED']);
    expect(model.getLaneState(1).inPit).toBe(true);

    // Primer tick fija el origen del reloj local; ticks siguientes repostan desde 0 %
    expect(model.tick(1000, 'RUNNING')).toEqual([]);
    expect(model.tick(2000, 'RUNNING')).toEqual([]);
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(25, 4);
    expect(model.getLaneState(1).emptyNotified).toBe(false);

    // Al subir por encima de 25 % y >= 1.5 vueltas (>= 37.5 %) se limpia reserveNotified
    expect(model.tick(3000, 'RUNNING')).toEqual([]);
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(50, 4);
    expect(model.getLaneState(1).reserveNotified).toBe(false);

    // Llega al 100 % en t = 5000 -> FUEL_FULL
    const full = model.tick(5000, 'RUNNING');
    expect(full.map((e) => e.type)).toEqual(['FUEL_FULL']);
    expect(model.getLaneState(1).fuelPct).toBe(100);
    expect(model.getLaneState(1).pitStopsCount).toBe(1);

    // Sale de boxes y la siguiente vuelta vuelve a ser válida
    expect(model.onPitExit(1, 5100, 'RUNNING').map((e) => e.type)).toEqual(['PIT_ENDED']);
    expect(model.consumeForLap(1, 22000, 3000, null).lapValid).toBe(true);
    expect(model.getLaneState(1).fuelPct).toBeCloseTo(75, 4);
  });
});
