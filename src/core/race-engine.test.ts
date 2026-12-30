import { describe, expect, it } from 'vitest';
import { LapFilter } from './lap-filter';
import { RaceEngine } from './race-engine';

describe('RaceEngine', () => {
  it('recorre las transiciones de estado válidas e ignora pasos fuera de RUNNING', () => {
    const engine = new RaceEngine({ mode: 'RACE', targetLaps: 3 });

    expect(engine.getStatus()).toBe('IDLE');
    expect(engine.registerPass({ lane: 1, timestampMs: 1000 }).accepted).toBe(false);
    expect(engine.pause(1000)).toBe(false);
    expect(engine.resume(1000)).toBe(false);

    // IDLE -> COUNTDOWN
    expect(engine.startCountdown()).toBe(true);
    expect(engine.getStatus()).toBe('COUNTDOWN');
    const duringCountdown = engine.registerPass({ lane: 1, timestampMs: 2000 });
    expect(duringCountdown.accepted).toBe(false);
    expect(duringCountdown.reason).toBe('NOT_RUNNING');

    // COUNTDOWN -> RUNNING
    expect(engine.startRace(5000)).toBe(true);
    expect(engine.getStatus()).toBe('RUNNING');
    expect(engine.startCountdown()).toBe(false);

    // RUNNING -> PAUSED -> RUNNING
    expect(engine.pause(7000)).toBe(true);
    expect(engine.getStatus()).toBe('PAUSED');
    expect(engine.registerPass({ lane: 1, timestampMs: 8000 }).reason).toBe('NOT_RUNNING');

    expect(engine.resume(10000)).toBe(true);
    expect(engine.getStatus()).toBe('RUNNING');

    // Reset devuelve a IDLE
    const snap = engine.reset();
    expect(snap.status).toBe('IDLE');
    expect(snap.lanes[1].laps).toBe(0);
    expect(snap.lanes[2].laps).toBe(0);
  });

  it('respeta el periodo de gracia tras GO y calcula correctamente las vueltas en modo RACE', () => {
    const engine = new RaceEngine({
      mode: 'RACE',
      targetLaps: 5,
      startGraceMs: 400,
    });

    engine.startCountdown();
    engine.startRace(10000);

    // Paso accidental justo tras GO (250 ms < 400 ms)
    const tooEarly = engine.registerPass({ lane: 1, timestampMs: 10250 });
    expect(tooEarly.accepted).toBe(false);
    expect(tooEarly.reason).toBe('START_GRACE');
    expect(tooEarly.snapshot.lanes[1].laps).toBe(0);

    // Vuelta 1 válida (3800 ms desde GO)
    const lap1 = engine.registerPass({ lane: 1, timestampMs: 13800 });
    expect(lap1.accepted).toBe(true);
    expect(lap1.lapNumber).toBe(1);
    expect(lap1.lapTimeMs).toBe(3800);
    expect(lap1.isPersonalBest).toBe(true);
    expect(lap1.isSessionFastestLap).toBe(true);
    expect(lap1.isImprovedSessionRecord).toBe(false);

    // Vuelta 2 válida (3400 ms usando delta puro entre marcas del sensor)
    const lap2 = engine.registerPass({ lane: 1, timestampMs: 17200 });
    expect(lap2.accepted).toBe(true);
    expect(lap2.lapNumber).toBe(2);
    expect(lap2.lapTimeMs).toBe(3400);
    expect(lap2.isPersonalBest).toBe(true);
    expect(lap2.isSessionFastestLap).toBe(true);
    expect(lap2.isImprovedSessionRecord).toBe(true);
    expect(lap2.snapshot.lanes[1].totalTimeMs).toBe(7200);
    expect(lap2.snapshot.lanes[1].bestLapMs).toBe(3400);
  });

  it('funciona en modo PRACTICE con salida lanzada y sin límite de vueltas', () => {
    const engine = new RaceEngine({
      mode: 'PRACTICE',
      targetLaps: 2, // ignorado en PRACTICE
    });

    expect(engine.startRace(1000)).toBe(true);

    // Primer paso en carril 1 inicia la vuelta lanzada
    const startPass = engine.registerPass({ lane: 1, timestampMs: 6000 });
    expect(startPass.accepted).toBe(true);
    expect(startPass.isFlyingStart).toBe(true);
    expect(startPass.lapNumber).toBe(0);
    expect(startPass.lapTimeMs).toBeNull();
    expect(startPass.snapshot.lanes[1].hasStartedFlyingLap).toBe(true);

    // Completar 5 vueltas sin que termine la sesión
    let t = 6000;
    for (let i = 1; i <= 5; i += 1) {
      t += 3200;
      const res = engine.registerPass({ lane: 1, timestampMs: t });
      expect(res.accepted).toBe(true);
      expect(res.lapNumber).toBe(i);
      expect(res.lapTimeMs).toBe(3200);
      expect(res.isRaceFinished).toBe(false);
      expect(res.isFinalLap).toBe(false);
    }

    expect(engine.getStatus()).toBe('RUNNING');
  });

  it('calcula mejor vuelta personal, vuelta rápida absoluta y velocidad media a escala 1:43', () => {
    const engine = new RaceEngine({
      mode: 'RACE',
      targetLaps: 10,
      trackLengthMeters: 5.36,
      scaleFactor: 43,
    });

    engine.startRace(0);

    // Carril 1: 4.000 s
    engine.registerPass({ lane: 1, timestampMs: 4000 });
    // Carril 2: 3.600 s -> nueva vuelta rápida absoluta
    const l2Lap1 = engine.registerPass({ lane: 2, timestampMs: 3600 });

    expect(l2Lap1.isSessionFastestLap).toBe(true);
    expect(l2Lap1.isImprovedSessionRecord).toBe(true);
    expect(l2Lap1.snapshot.sessionFastestLapMs).toBe(3600);
    expect(l2Lap1.snapshot.sessionFastestLane).toBe(2);
    expect(l2Lap1.snapshot.lanes[2].isSessionFastestLap).toBe(true);
    expect(l2Lap1.snapshot.lanes[1].isSessionFastestLap).toBe(false);

    // Velocidad a escala 1:43 para 5.36 m en 3.6 s: (5.36 / 3.6) * 3.6 * 43 = 230.48 km/h
    expect(l2Lap1.snapshot.lanes[2].avgScaleSpeedKmh).toBeCloseTo(230.48, 2);

    // Carril 1 mejora con 3.200 s -> roba la vuelta rápida absoluta
    const l1Lap2 = engine.registerPass({ lane: 1, timestampMs: 7200 });
    expect(l1Lap2.isPersonalBest).toBe(true);
    expect(l1Lap2.isSessionFastestLap).toBe(true);
    expect(l1Lap2.isImprovedSessionRecord).toBe(true);
    expect(l1Lap2.snapshot.lanes[1].isSessionFastestLap).toBe(true);
    expect(l1Lap2.snapshot.lanes[2].isSessionFastestLap).toBe(false);
    expect(l1Lap2.snapshot.sessionFastestLapMs).toBe(3200);
  });

  it('calcula posiciones y diferencias en segundos (misma vuelta) y en vueltas (doblado)', () => {
    const engine = new RaceEngine({ mode: 'RACE', targetLaps: 10 });
    engine.startRace(0);

    // Ambos en vuelta 1: Carril 2 pasa en 3500 ms, Carril 1 en 3920 ms (+420 ms)
    engine.registerPass({ lane: 2, timestampMs: 3500 });
    const snapSameLap = engine.registerPass({ lane: 1, timestampMs: 3920 }).snapshot;

    expect(snapSameLap.standings).toEqual([2, 1]);
    expect(snapSameLap.lanes[2].position).toBe(1);
    expect(snapSameLap.lanes[2].gapToLeaderMs).toBe(0);
    expect(snapSameLap.lanes[2].lapsBehind).toBe(0);

    expect(snapSameLap.lanes[1].position).toBe(2);
    expect(snapSameLap.lanes[1].gapToLeaderMs).toBe(420);
    expect(snapSameLap.lanes[1].lapsBehind).toBe(0);

    // Carril 2 completa vueltas 2 y 3 (dobla al Carril 1 por 2 vueltas)
    engine.registerPass({ lane: 2, timestampMs: 7000 });
    const snapLapped = engine.registerPass({ lane: 2, timestampMs: 10400 }).snapshot;

    expect(snapLapped.standings).toEqual([2, 1]);
    expect(snapLapped.lanes[2].laps).toBe(3);
    expect(snapLapped.lanes[1].laps).toBe(1);
    expect(snapLapped.lanes[1].lapsBehind).toBe(2);
    expect(snapLapped.lanes[1].gapToLeaderMs).toBeNull();
  });

  it('descuenta la duración de Bandera Roja (PAUSED) sin distorsionar tiempos de vuelta ni total', () => {
    const engine = new RaceEngine({ mode: 'RACE', targetLaps: 5 });
    engine.startRace(1000);

    // Vuelta 1 normal de 3500 ms (t = 4500)
    expect(engine.registerPass({ lane: 1, timestampMs: 4500 }).lapTimeMs).toBe(3500);

    // A mitad de vuelta 2 (t = 6000) sale Bandera Roja durante 20 segundos (hasta t = 26000)
    expect(engine.pause(6000)).toBe(true);
    expect(engine.registerPass({ lane: 1, timestampMs: 15000 }).accepted).toBe(false);
    expect(engine.resume(26000)).toBe(true);

    // El coche completa la vuelta 2 en t = 28200 -> tiempo real bajo bandera verde:
    // (28200 - 4500) - 20000 = 3700 ms
    const lap2 = engine.registerPass({ lane: 1, timestampMs: 28200 });
    expect(lap2.accepted).toBe(true);
    expect(lap2.lapTimeMs).toBe(3700);
    expect(lap2.snapshot.lanes[1].totalTimeMs).toBe(7200);
    expect(lap2.snapshot.totalPausedMs).toBe(20000);
  });

  it('detecta última vuelta, declara ganador inmediato al alcanzar targetLaps e ignora pasos posteriores', () => {
    const engine = new RaceEngine({ mode: 'RACE', targetLaps: 3 });
    engine.startRace(0);

    const lap1 = engine.registerPass({ lane: 1, timestampMs: 3500 });
    expect(lap1.isFinalLap).toBe(false);
    expect(lap1.isRaceFinished).toBe(false);

    // Al completar vuelta 2 de 3 -> entra en la última vuelta
    const lap2 = engine.registerPass({ lane: 1, timestampMs: 6900 });
    expect(lap2.isFinalLap).toBe(true);
    expect(lap2.isRaceFinished).toBe(false);
    expect(engine.getStatus()).toBe('RUNNING');

    // Al completar vuelta 3 de 3 -> FINISHED con Carril 1 ganador
    const lap3 = engine.registerPass({ lane: 1, timestampMs: 10200 });
    expect(lap3.isFinalLap).toBe(false);
    expect(lap3.isRaceFinished).toBe(true);
    expect(lap3.winnerLane).toBe(1);
    expect(lap3.snapshot.status).toBe('FINISHED');
    expect(lap3.snapshot.winnerLane).toBe(1);

    // Pasos posteriores en cualquier carril quedan ignorados
    const afterFinish = engine.registerPass({ lane: 2, timestampMs: 10500 });
    expect(afterFinish.accepted).toBe(false);
    expect(afterFinish.reason).toBe('NOT_RUNNING');
    expect(afterFinish.snapshot.lanes[2].laps).toBe(0);
  });

  it('rechaza marcas temporales no monotónicas respecto al último paso del carril', () => {
    const engine = new RaceEngine({ mode: 'RACE', targetLaps: 5 });
    engine.startRace(1000);

    expect(engine.registerPass({ lane: 1, timestampMs: 5000 }).accepted).toBe(true);

    const duplicateTs = engine.registerPass({ lane: 1, timestampMs: 5000 });
    expect(duplicateTs.accepted).toBe(false);
    expect(duplicateTs.reason).toBe('NON_MONOTONIC');

    const olderTs = engine.registerPass({ lane: 1, timestampMs: 4200 });
    expect(olderTs.accepted).toBe(false);
    expect(olderTs.reason).toBe('NON_MONOTONIC');
  });

  it('integra consumo de combustible, regla IGNORE_LAPS y repostaje en boxes mediante tick(nowMs)', () => {
    const engine = new RaceEngine({
      mode: 'RACE',
      targetLaps: 10,
      fuel: {
        enabled: true,
        autonomyLaps: 4, // 25 % por vuelta
        fullRefuelTimeSec: 4.0, // 25 % / s
        emptyRule: 'IGNORE_LAPS',
      },
    });
    engine.startRace(0);

    // 4 vueltas agotan el depósito (vuelta 3 dispara LOW_FUEL, vuelta 4 FUEL_EMPTY y cuenta)
    expect(engine.registerPass({ lane: 1, timestampMs: 4000 }).accepted).toBe(true);
    expect(engine.registerPass({ lane: 1, timestampMs: 8000 }).accepted).toBe(true);
    const lap3 = engine.registerPass({ lane: 1, timestampMs: 12000 });
    expect(lap3.accepted).toBe(true);
    expect(lap3.fuelEvents.map((e) => e.type)).toEqual(['LOW_FUEL']);

    const lap4 = engine.registerPass({ lane: 1, timestampMs: 16000 });
    expect(lap4.accepted).toBe(true);
    expect(lap4.lapNumber).toBe(4);
    expect(lap4.fuelEvents.map((e) => e.type)).toEqual(['FUEL_EMPTY']);
    expect(lap4.snapshot.lanes[1].fuel.fuelPct).toBe(0);

    // Vuelta 5 sin gasolina: no cuenta y emite INVALID_LAP_NO_FUEL
    const invalidLap = engine.registerPass({ lane: 1, timestampMs: 20000 });
    expect(invalidLap.accepted).toBe(false);
    expect(invalidLap.reason).toBe('NO_FUEL');
    expect(invalidLap.lapNumber).toBe(4);
    expect(invalidLap.fuelEvents.map((e) => e.type)).toEqual(['INVALID_LAP_NO_FUEL']);

    // Entra en boxes y reposta 4 s (del 0 % al 100 %) usando reloj local del host
    const pitEnter = engine.registerPitEnter({ lane: 1, timestampMs: 21000 }, 21000);
    expect(pitEnter.events.map((e) => e.type)).toEqual(['PIT_STARTED']);

    const midTick = engine.tick(23000);
    expect(midTick.snapshot.lanes[1].fuel.fuelPct).toBeCloseTo(50, 4);

    const fullTick = engine.tick(25000);
    expect(fullTick.events.map((e) => e.type)).toEqual(['FUEL_FULL']);
    expect(fullTick.snapshot.lanes[1].fuel.fuelPct).toBe(100);
    expect(fullTick.snapshot.lanes[1].fuel.pitStopsCount).toBe(1);

    const pitExit = engine.registerPitExit({ lane: 1, timestampMs: 25500 }, 25500);
    expect(pitExit.events.map((e) => e.type)).toEqual(['PIT_ENDED']);

    // Tras repostar, la siguiente vuelta vuelve a contar
    const lap5 = engine.registerPass({ lane: 1, timestampMs: 30000 });
    expect(lap5.accepted).toBe(true);
    expect(lap5.lapNumber).toBe(5);
    expect(lap5.snapshot.lanes[1].fuel.fuelPct).toBeCloseTo(75, 4);
  });

  it('congela el repostaje durante Bandera Roja (PAUSED) y lo reanuda al volver a RUNNING', () => {
    const engine = new RaceEngine({
      mode: 'RACE',
      targetLaps: 10,
      fuel: {
        enabled: true,
        autonomyLaps: 4, // 25 % por vuelta
        fullRefuelTimeSec: 4.0, // 25 % / s
      },
    });
    engine.startRace(0);

    // Dos vueltas -> queda 50 %
    engine.registerPass({ lane: 1, timestampMs: 4000 });
    engine.registerPass({ lane: 1, timestampMs: 8000 });
    expect(engine.getSnapshot().lanes[1].fuel.fuelPct).toBeCloseTo(50, 4);

    // Entra en boxes en t = 9000 (reloj local) y reposta 1 s -> 75 %
    engine.registerPitEnter({ lane: 1, timestampMs: 9000 }, 9000);
    engine.tick(10000);
    expect(engine.getSnapshot().lanes[1].fuel.fuelPct).toBeCloseTo(75, 4);

    // Bandera Roja en t = 10000 durante 15 s (hasta t = 25000)
    expect(engine.pause(10000, 10000)).toBe(true);
    engine.tick(18000);
    engine.tick(25000);
    expect(engine.getSnapshot().lanes[1].fuel.fuelPct).toBeCloseTo(75, 4);

    // Reanuda en t = 25000 y pasa 1 s -> llega al 100 % con FUEL_FULL
    expect(engine.resume(25000, 25000)).toBe(true);
    const full = engine.tick(26000);
    expect(full.events.map((e) => e.type)).toEqual(['FUEL_FULL']);
    expect(full.snapshot.lanes[1].fuel.fuelPct).toBe(100);
  });

  it('gestiona regla DNF: si solo uno abandona el otro puede ganar; si ambos abandonan termina la carrera', () => {
    // Caso 1: Carril 1 abandona por DNF y Carril 2 completa las vueltas para ganar
    const engine1 = new RaceEngine({
      mode: 'RACE',
      targetLaps: 4,
      fuel: {
        enabled: true,
        autonomyLaps: 3,
        fullRefuelTimeSec: 2.0,
        emptyRule: 'DNF',
      },
    });
    engine1.startRace(0);

    // Carril 1 agota sus 3 vueltas y cruza en la 4ª sin repostar -> DNF
    engine1.registerPass({ lane: 1, timestampMs: 3000 });
    engine1.registerPass({ lane: 1, timestampMs: 6000 });
    engine1.registerPass({ lane: 1, timestampMs: 9000 });
    const l1Dnf = engine1.registerPass({ lane: 1, timestampMs: 12000 });
    expect(l1Dnf.accepted).toBe(false);
    expect(l1Dnf.reason).toBe('DNF');
    expect(l1Dnf.fuelEvents.map((e) => e.type)).toEqual(['DNF_NO_FUEL']);
    expect(l1Dnf.isRaceFinished).toBe(false);
    expect(engine1.getStatus()).toBe('RUNNING');

    // Carril 2 hace 2 vueltas, reposta y completa las 4 vueltas ganando
    engine1.registerPass({ lane: 2, timestampMs: 3500 });
    engine1.registerPass({ lane: 2, timestampMs: 7000 });
    engine1.registerPitEnter({ lane: 2, timestampMs: 7500 }, 7500);
    engine1.tick(9500);
    engine1.registerPitExit({ lane: 2, timestampMs: 9600 }, 9600);
    engine1.registerPass({ lane: 2, timestampMs: 13000 });
    const l2Win = engine1.registerPass({ lane: 2, timestampMs: 16500 });
    expect(l2Win.accepted).toBe(true);
    expect(l2Win.isRaceFinished).toBe(true);
    expect(l2Win.winnerLane).toBe(2);

    // Caso 2: Ambos coches quedan en DNF -> carrera finaliza y gana el líder
    const engine2 = new RaceEngine({
      mode: 'RACE',
      targetLaps: 6,
      fuel: {
        enabled: true,
        autonomyLaps: 3,
        emptyRule: 'DNF',
      },
    });
    engine2.startRace(0);

    // Carril 2 hace 3 vueltas más rápido que Carril 1
    engine2.registerPass({ lane: 2, timestampMs: 3000 });
    engine2.registerPass({ lane: 2, timestampMs: 6000 });
    engine2.registerPass({ lane: 2, timestampMs: 9000 });

    engine2.registerPass({ lane: 1, timestampMs: 3500 });
    engine2.registerPass({ lane: 1, timestampMs: 7000 });
    engine2.registerPass({ lane: 1, timestampMs: 10500 });

    // Ambos cruzan sin gasolina -> DNF ambos -> termina y gana Carril 2 (mejor tiempo total)
    expect(engine2.registerPass({ lane: 1, timestampMs: 14000 }).isRaceFinished).toBe(false);
    const doubleDnf = engine2.registerPass({ lane: 2, timestampMs: 14500 });
    expect(doubleDnf.accepted).toBe(false);
    expect(doubleDnf.reason).toBe('DNF');
    expect(doubleDnf.isRaceFinished).toBe(true);
    expect(doubleDnf.winnerLane).toBe(2);
    expect(engine2.getStatus()).toBe('FINISHED');
  });

  it('regresión Bug 1: reiniciar carrera tras configurar cooldownMs = 700 conserva 700 ms y cuenta vueltas separadas por 1000 ms', () => {
    const filter = new LapFilter({ threshold: 40, cooldownMs: 2500 });
    const engine = new RaceEngine({
      mode: 'RACE',
      targetLaps: 10,
      startGraceMs: 400,
    });

    // Usuario cambia cooldown a 700 ms
    filter.updateConfig({ cooldownMs: 700 });
    engine.updateConfig({ startGraceMs: 400 });

    // Primera carrera y reinicio
    engine.startRace(0);
    engine.reset();
    filter.reset();

    // Tras reset(), cooldownMs debe permanecer en 700 ms (nunca volver a 2500 ms)
    expect(filter.getConfig().cooldownMs).toBe(700);
    expect(engine.getConfig().startGraceMs).toBe(400);

    // Nueva carrera con vueltas consecutivas de 1000 ms: todas deben contar 1 a 1
    engine.startRace(10000);

    const pass1 = filter.processSample(1, 70, 11000);
    filter.processSample(1, 5, 11080);
    expect(pass1).not.toBeNull();
    const res1 = engine.registerPass(pass1!);
    expect(res1.accepted).toBe(true);
    expect(res1.lapNumber).toBe(1);
    expect(res1.lapTimeMs).toBe(1000);

    const pass2 = filter.processSample(1, 70, 12000);
    filter.processSample(1, 5, 12080);
    expect(pass2).not.toBeNull();
    const res2 = engine.registerPass(pass2!);
    expect(res2.accepted).toBe(true);
    expect(res2.lapNumber).toBe(2);
    expect(res2.lapTimeMs).toBe(1000);

    const pass3 = filter.processSample(1, 70, 13000);
    filter.processSample(1, 5, 13080);
    expect(pass3).not.toBeNull();
    const res3 = engine.registerPass(pass3!);
    expect(res3.accepted).toBe(true);
    expect(res3.lapNumber).toBe(3);
    expect(res3.lapTimeMs).toBe(1000);
  });

  it('regresión Bug 2 (relojes aislados): PIT_ENTER con timestampMs del iPhone (900000 ms) reposta al 100 % con tick() en reloj local del iPad (1000..6000 ms)', () => {
    const engine = new RaceEngine({
      mode: 'RACE',
      targetLaps: 10,
      fuel: {
        enabled: true,
        autonomyLaps: 4, // 25 % por vuelta
        fullRefuelTimeSec: 4.0, // 25 % / s
      },
    });

    // Salida usando reloj del sensor (~880000 ms), reloj local del iPad aún sin ticks
    engine.startRace(880000);

    // 3 vueltas -> consume 75 % -> queda 25 %
    engine.registerPass({ lane: 1, timestampMs: 884000 });
    engine.registerPass({ lane: 1, timestampMs: 888000 });
    engine.registerPass({ lane: 1, timestampMs: 892000 });
    expect(engine.getSnapshot().lanes[1].fuel.fuelPct).toBeCloseTo(25, 4);

    // Llega PIT_ENTER con timestampMs del iPhone (900000 ms)
    const enterRes = engine.onPitEnter({ lane: 1, timestampMs: 900000 });
    expect(enterRes.events.map((e) => e.type)).toEqual(['PIT_STARTED']);
    expect(enterRes.snapshot.lanes[1].fuel.inPit).toBe(true);

    // El iPad llama a tick() con su reloj local (1000, 2000, 3000, 4000 ms)
    expect(engine.tick(1000).snapshot.lanes[1].fuel.fuelPct).toBeCloseTo(25, 4);
    expect(engine.tick(2000).snapshot.lanes[1].fuel.fuelPct).toBeCloseTo(50, 4);
    expect(engine.tick(3000).snapshot.lanes[1].fuel.fuelPct).toBeCloseTo(75, 4);

    const fullRes = engine.tick(4000);
    expect(fullRes.events.map((e) => e.type)).toEqual(['FUEL_FULL']);
    expect(fullRes.snapshot.lanes[1].fuel.fuelPct).toBe(100);
    expect(fullRes.snapshot.lanes[1].fuel.pitStopsCount).toBe(1);
  });

  it('regresión Bug 2 (0 % + IGNORE_LAPS): cruzar vacío emite INVALID_LAP_NO_FUEL, luego PIT_ENTER reposta desde 0 % y al salir vuelven a contar las vueltas', () => {
    const engine = new RaceEngine({
      mode: 'RACE',
      targetLaps: 10,
      fuel: {
        enabled: true,
        autonomyLaps: 3,
        fullRefuelTimeSec: 3.0, // 33.33 % / s
        emptyRule: 'IGNORE_LAPS',
      },
    });

    engine.startRace(500000, 100);

    // 3 vueltas agotan el depósito al 0 %
    expect(engine.registerPass({ lane: 1, timestampMs: 503000 }).accepted).toBe(true);
    expect(engine.registerPass({ lane: 1, timestampMs: 506000 }).accepted).toBe(true);
    const lap3 = engine.registerPass({ lane: 1, timestampMs: 509000 });
    expect(lap3.accepted).toBe(true);
    expect(lap3.snapshot.lanes[1].fuel.fuelPct).toBe(0);

    // Cruza meta sin gasolina -> vuelta no válida (INVALID_LAP_NO_FUEL)
    const invalidPass = engine.registerPass({ lane: 1, timestampMs: 512000 });
    expect(invalidPass.accepted).toBe(false);
    expect(invalidPass.reason).toBe('NO_FUEL');
    expect(invalidPass.lapNumber).toBe(3);
    expect(invalidPass.fuelEvents.map((e) => e.type)).toEqual(['INVALID_LAP_NO_FUEL']);

    // Se detiene sobre la ROI justo tras ese paso -> PIT_ENTER con reloj del iPhone
    const pitEnter = engine.onPitEnter({ lane: 1, timestampMs: 512700 }, 12000);
    expect(pitEnter.events.map((e) => e.type)).toEqual(['PIT_STARTED']);
    expect(pitEnter.snapshot.lanes[1].fuel.inPit).toBe(true);

    // Reposta desde 0 % durante 3 segundos (reloj local iPad: 12000 -> 15000)
    expect(engine.tick(13500).snapshot.lanes[1].fuel.fuelPct).toBeCloseTo(50, 3);
    const full = engine.tick(15000);
    expect(full.events.map((e) => e.type)).toEqual(['FUEL_FULL']);
    expect(full.snapshot.lanes[1].fuel.fuelPct).toBe(100);
    expect(full.snapshot.lanes[1].fuel.emptyNotified).toBe(false);

    // Sale de boxes -> PIT_EXIT
    const pitExit = engine.onPitExit({ lane: 1, timestampMs: 516000 }, 15300);
    expect(pitExit.events.map((e) => e.type)).toEqual(['PIT_ENDED']);
    expect(pitExit.snapshot.lanes[1].fuel.inPit).toBe(false);

    // Siguiente vuelta tras repostar vuelve a ser válida
    const lap4 = engine.registerPass({ lane: 1, timestampMs: 520000 });
    expect(lap4.accepted).toBe(true);
    expect(lap4.lapNumber).toBe(4);
    expect(lap4.snapshot.lanes[1].fuel.fuelPct).toBeCloseTo(66.6667, 2);
  });
});
