import { describe, expect, it } from 'vitest';
import { InMemoryGarageStorage } from '../adapters/memory-storage';
import { GarageService } from './garage-service';
import { isCarMaintenanceDue } from './garage-types';
import {
  buildRecordHuntTable,
  computeRealSpeedKmh,
  computeScaleSpeedKmh,
  evaluateLiveRecordHunt,
} from './record-hunt';

describe('GarageService & RecordHunt', () => {
  it('crea el seed inicial de forma idempotente sin duplicar datos en arranques sucesivos', async () => {
    let clock = 1000;
    const storage = new InMemoryGarageStorage();
    const service = new GarageService(storage, () => {
      clock += 10;
      return clock;
    });

    const first = await service.ensureInitialSeed();
    expect(first.tracks).toHaveLength(1);
    expect(first.tracks[0].name).toBe('Scalextric Compact Speed Race');
    expect(first.tracks[0].lengthMeters).toBe(5.36);
    expect(first.tracks[0].scaleFactor).toBe(43);

    expect(first.drivers).toHaveLength(2);
    expect(first.drivers.map((d) => [d.name, d.shortCode, d.number])).toEqual([
      ['Piloto 1', 'P1', 1],
      ['Piloto 2', 'P2', 2],
    ]);

    expect(first.cars).toHaveLength(2);
    expect(first.cars[0].name).toBe('Audi RS3 Blanco #999');
    expect(first.cars[0].brand).toBe('Audi');
    expect(first.cars[0].manufacturer).toBe('Scalextric Compact');
    expect(first.cars[0].categories).toEqual(['Compact 1:43', 'Turismos']);
    expect(first.cars[0].hasMagnet).toBe(true);
    expect(first.cars[0].maintenanceIntervalLaps).toBe(200);

    expect(first.cars[1].name).toBe('Mercedes-AMG Azul #4');
    expect(first.cars[1].brand).toBe('Mercedes-AMG');
    expect(first.cars[1].categories).toEqual(['Compact 1:43', 'Turismos']);

    expect(first.assignments[1]).toEqual({
      driverId: first.drivers[0].id,
      carId: first.cars[0].id,
    });
    expect(first.assignments[2]).toEqual({
      driverId: first.drivers[1].id,
      carId: first.cars[1].id,
    });
    expect(first.assignments.activeTrackId).toBe(first.tracks[0].id);

    // Modificamos un nombre y volvemos a invocar ensureInitialSeed()
    await service.updateDriver(first.drivers[0].id, { name: 'Carlos Sainz', shortCode: 'SAI' });
    const second = await service.ensureInitialSeed();

    expect(second.tracks).toHaveLength(1);
    expect(second.drivers).toHaveLength(2);
    expect(second.cars).toHaveLength(2);
    expect(second.drivers[0].name).toBe('Carlos Sainz');
    expect(second.drivers[0].shortCode).toBe('SAI');
  });

  it('imputa vueltas a coche y piloto, dispara maintenanceJustReached exactamente en el intervalo y resetea mantenimiento conservando totalLaps', async () => {
    let clock = 5000;
    const storage = new InMemoryGarageStorage();
    const service = new GarageService(storage, () => {
      clock += 1000;
      return clock;
    });

    const seeded = await service.ensureInitialSeed();
    const car1 = seeded.cars[0];
    const driver1 = seeded.drivers[0];

    // Configuramos intervalo de mantenimiento bajo (3 vueltas) para validar la transición exacta
    await service.updateCar(car1.id, { maintenanceIntervalLaps: 3 });

    const lap1 = await service.recordValidLap({ lane: 1, lapTimeMs: 3600 });
    expect(lap1).not.toBeNull();
    expect(lap1!.car.totalLaps).toBe(1);
    expect(lap1!.car.lapsSinceMaintenance).toBe(1);
    expect(lap1!.driver.totalLaps).toBe(1);
    expect(lap1!.maintenanceJustReached).toBe(false);
    expect(lap1!.maintenanceDue).toBe(false);

    const lap2 = await service.recordValidLap({ lane: 1, lapTimeMs: 3500 });
    expect(lap2!.car.lapsSinceMaintenance).toBe(2);
    expect(lap2!.maintenanceJustReached).toBe(false);
    expect(lap2!.maintenanceDue).toBe(false);

    // Vuelta 3 alcanza exactamente maintenanceIntervalLaps = 3 -> maintenanceJustReached === true
    const lap3 = await service.recordValidLap({ lane: 1, lapTimeMs: 3400 });
    expect(lap3!.car.totalLaps).toBe(3);
    expect(lap3!.car.lapsSinceMaintenance).toBe(3);
    expect(lap3!.maintenanceJustReached).toBe(true);
    expect(lap3!.maintenanceDue).toBe(true);
    expect(isCarMaintenanceDue(lap3!.car)).toBe(true);

    // Vuelta 4 sigue vencido, pero ya NO dispara maintenanceJustReached de nuevo
    const lap4 = await service.recordValidLap({ lane: 1, lapTimeMs: 3450 });
    expect(lap4!.car.totalLaps).toBe(4);
    expect(lap4!.car.lapsSinceMaintenance).toBe(4);
    expect(lap4!.maintenanceJustReached).toBe(false);
    expect(lap4!.maintenanceDue).toBe(true);

    // Registrar mantenimiento resetea lapsSinceMaintenance a 0 pero conserva totalLaps = 4
    const maintained = await service.markMaintenanceDone(car1.id);
    expect(maintained.lapsSinceMaintenance).toBe(0);
    expect(maintained.totalLaps).toBe(4);
    expect(maintained.lastMaintenanceAt).toBe(clock);
    expect(isCarMaintenanceDue(maintained)).toBe(false);

    const persistedDriver = await storage.getDriver(driver1.id);
    expect(persistedDriver?.totalLaps).toBe(4);
  });

  it('distingue isNewCarRecord frente a isNewTrackRecord e ignora vueltas más lentas', async () => {
    let clock = 10000;
    const storage = new InMemoryGarageStorage();
    const service = new GarageService(storage, () => {
      clock += 500;
      return clock;
    });

    const seeded = await service.ensureInitialSeed();
    const trackId = seeded.tracks[0].id;

    // 1. Primera vuelta del Audi (3.50 s) -> récord del coche Y récord de pista
    const audiLap1 = await service.recordValidLap({ lane: 1, lapTimeMs: 3500 });
    expect(audiLap1!.isNewCarRecord).toBe(true);
    expect(audiLap1!.isNewTrackRecord).toBe(true);
    expect(audiLap1!.record?.bestLapMs).toBe(3500);

    // 2. Vuelta más lenta del Audi (3.80 s) -> ignorada como récord (pero sí suma vuelta)
    const audiSlow = await service.recordValidLap({ lane: 1, lapTimeMs: 3800 });
    expect(audiSlow!.isNewCarRecord).toBe(false);
    expect(audiSlow!.isNewTrackRecord).toBe(false);
    expect(audiSlow!.car.totalLaps).toBe(2);

    // 3. Primera vuelta del Mercedes (3.70 s, más lento que el Audi) -> récord del coche, NO de pista
    const mercLap1 = await service.recordValidLap({ lane: 2, lapTimeMs: 3700 });
    expect(mercLap1!.isNewCarRecord).toBe(true);
    expect(mercLap1!.isNewTrackRecord).toBe(false);

    // 4. Mercedes mejora a 3.60 s (sigue detrás del Audi 3.50 s) -> récord del coche, NO de pista
    const mercLap2 = await service.recordValidLap({ lane: 2, lapTimeMs: 3600 });
    expect(mercLap2!.isNewCarRecord).toBe(true);
    expect(mercLap2!.isNewTrackRecord).toBe(false);

    // 5. Mercedes baja a 3.35 s -> bate el récord absoluto de pista
    const mercLap3 = await service.recordValidLap({ lane: 2, lapTimeMs: 3350 });
    expect(mercLap3!.isNewCarRecord).toBe(true);
    expect(mercLap3!.isNewTrackRecord).toBe(true);

    // 6. Vuelta inválida (0 o negativa) -> null
    expect(await service.recordValidLap({ lane: 1, lapTimeMs: 0 })).toBeNull();

    // Comprobamos que solo hay un récord persistido por coche en la pista
    const records = await service.listRecords(trackId);
    expect(records).toHaveLength(2);
    expect(records[0].carId).toBe(seeded.cars[1].id);
    expect(records[0].bestLapMs).toBe(3350);
    expect(records[1].carId).toBe(seeded.cars[0].id);
    expect(records[1].bestLapMs).toBe(3500);
  });

  it('incrementa totalRaces en ambos pilotos y wins solo en el ganador al finalizar una carrera', async () => {
    const storage = new InMemoryGarageStorage();
    const service = new GarageService(storage);
    const seeded = await service.ensureInitialSeed();

    await service.recordRaceFinish(2);

    const d1 = await storage.getDriver(seeded.drivers[0].id);
    const d2 = await storage.getDriver(seeded.drivers[1].id);

    expect(d1?.totalRaces).toBe(1);
    expect(d1?.wins).toBe(0);
    expect(d2?.totalRaces).toBe(1);
    expect(d2?.wins).toBe(1);
  });

  it('filtra Caza Récords combinadamente, calcula gapToFastestMs, velocidad a escala 1:43 y proyección en vivo', async () => {
    let clock = 20000;
    const storage = new InMemoryGarageStorage();
    const service = new GarageService(storage, () => {
      clock += 100;
      return clock;
    });

    const seeded = await service.ensureInitialSeed();
    const track = seeded.tracks[0]; // 5.36 m, scaleFactor 43

    // Creamos un tercer coche GT sin imán y con mantenimiento vencido tras 1 vuelta
    const porsche = await service.createCar({
      name: 'Porsche 911 GT3',
      brand: 'Porsche',
      manufacturer: 'Carrera GO',
      scale: '1:43',
      categories: ['Compact 1:43', 'GT'],
      hasMagnet: false,
      maintenanceIntervalLaps: 1,
    });

    // Creamos un cuarto coche Audi sin imán en categoría Turismos
    const audiNoMag = await service.createCar({
      name: 'Audi RS3 Sin Imán',
      brand: 'Audi',
      manufacturer: 'Scalextric Compact',
      scale: '1:43',
      categories: ['Compact 1:43', 'Turismos'],
      hasMagnet: false,
      maintenanceIntervalLaps: 200,
    });

    // Registramos tiempos:
    // - Audi #999 (con imán): 3600 ms
    // - Mercedes #4 (con imán): 3200 ms (Líder absoluto)
    // - Porsche GT3 (sin imán, GT): 4000 ms
    // - Audi Sin Imán (sin imán, Turismos): 3800 ms
    await service.recordValidLap({
      lane: 1,
      lapTimeMs: 3600,
      carId: seeded.cars[0].id,
      driverId: seeded.drivers[0].id,
    });
    await service.recordValidLap({
      lane: 2,
      lapTimeMs: 3200,
      carId: seeded.cars[1].id,
      driverId: seeded.drivers[1].id,
    });
    await service.recordValidLap({
      lane: 1,
      lapTimeMs: 4000,
      carId: porsche.id,
      driverId: seeded.drivers[0].id,
    });
    await service.recordValidLap({
      lane: 2,
      lapTimeMs: 3800,
      carId: audiNoMag.id,
      driverId: seeded.drivers[1].id,
    });

    // Ranking completo sin filtros
    const fullTable = await service.getRecordHuntTable(track.id);
    expect(fullTable.map((r) => [r.position, r.car.name, r.bestLapMs, r.gapToFastestMs])).toEqual([
      [1, 'Mercedes-AMG Azul #4', 3200, 0],
      [2, 'Audi RS3 Blanco #999', 3600, 400],
      [3, 'Audi RS3 Sin Imán', 3800, 600],
      [4, 'Porsche 911 GT3', 4000, 800],
    ]);

    // Velocidad exacta a escala 1:43 para 5.36 m en 3.600 s:
    // real = (5.36 / 3.6) * 3.6 = 5.36 km/h -> escala = 5.36 * 43 = 230.48 km/h
    expect(computeRealSpeedKmh(5.36, 3600)).toBeCloseTo(5.36, 4);
    expect(computeScaleSpeedKmh(5.36, 3600, 43)).toBeCloseTo(230.48, 2);
    expect(fullTable[1].scaleSpeedKmh).toBeCloseTo(230.48, 2);

    // Filtro combinado: categoría Turismos + marca Audi + sin imán
    const combinedFiltered = await service.getRecordHuntTable(track.id, {
      category: 'turismos',
      brand: 'audi',
      hasMagnet: 'no',
    });
    expect(combinedFiltered).toHaveLength(1);
    expect(combinedFiltered[0].car.id).toBe(audiNoMag.id);
    expect(combinedFiltered[0].position).toBe(1);
    expect(combinedFiltered[0].gapToFastestMs).toBe(0);

    // Filtro solo mantenimiento pendiente -> únicamente el Porsche (intervalo 1, 1 vuelta)
    const maintenanceOnly = await service.getRecordHuntTable(track.id, {
      maintenanceNeededOnly: true,
    });
    expect(maintenanceOnly).toHaveLength(1);
    expect(maintenanceOnly[0].car.id).toBe(porsche.id);
    expect(maintenanceOnly[0].maintenanceDue).toBe(true);

    // Proyección en vivo: Audi #999 en Carril 1 hace 3100 ms en sesión y sube al 1er puesto
    const state = await service.getState();
    const ranking = buildRecordHuntTable({
      track,
      records: state.records,
      cars: state.cars,
      drivers: state.drivers,
    });
    const live = evaluateLiveRecordHunt({
      track,
      ranking,
      activeLanes: {
        1: {
          car: state.cars.find((c) => c.id === seeded.cars[0].id)!,
          driver: state.drivers[0],
          sessionBestLapMs: 3100,
        },
        2: {
          car: state.cars.find((c) => c.id === porsche.id)!,
          driver: state.drivers[1],
          sessionBestLapMs: 3500,
        },
      },
      limit: 5,
    });

    expect(live[0].car.id).toBe(seeded.cars[0].id);
    expect(live[0].position).toBe(1);
    expect(live[0].bestLapMs).toBe(3100);
    expect(live[0].activeLanes).toEqual([1]);
    expect(live[0].isImprovedInSession).toBe(true);

    expect(live[1].car.id).toBe(seeded.cars[1].id);
    expect(live[1].gapToFastestMs).toBe(100);

    expect(live[2].car.id).toBe(porsche.id);
    expect(live[2].bestLapMs).toBe(3500);
    expect(live[2].activeLanes).toEqual([2]);
  });

  it('permite borrar un récord erróneo y exportar/importar una copia de seguridad GarageSnapshot completa', async () => {
    const storage1 = new InMemoryGarageStorage();
    const service1 = new GarageService(storage1, () => 99999);
    const seeded = await service1.ensureInitialSeed();
    const trackId = seeded.tracks[0].id;

    // Creamos un récord erróneo de 0.40 s en Carril 1 y uno normal de 3.40 s en Carril 2
    const bogus = await service1.recordValidLap({ lane: 1, lapTimeMs: 400 });
    await service1.recordValidLap({ lane: 2, lapTimeMs: 3400 });

    // Borramos el récord erróneo
    await service1.deleteRecord(bogus!.record!.id);
    const afterDelete = await service1.getRecordHuntTable(trackId);
    expect(afterDelete).toHaveLength(1);
    expect(afterDelete[0].car.id).toBe(seeded.cars[1].id);
    expect(afterDelete[0].bestLapMs).toBe(3400);

    // Exportamos snapshot completo v2
    const snapshot = await service1.exportSnapshot();
    expect(snapshot.version).toBe(2);
    expect(snapshot.exportedAt).toBe(99999);
    expect(snapshot.drivers).toHaveLength(2);
    expect(snapshot.cars).toHaveLength(2);
    expect(snapshot.tracks).toHaveLength(1);
    expect(snapshot.records).toHaveLength(1);
    expect(snapshot.championships).toEqual([]);
    expect(snapshot.raceHistory).toEqual([]);

    // Importamos en una instancia limpia de almacenamiento
    const storage2 = new InMemoryGarageStorage();
    const service2 = new GarageService(storage2);
    await service2.importSnapshot(JSON.parse(JSON.stringify(snapshot)));

    const restored = await service2.getState();
    expect(restored.drivers).toEqual(snapshot.drivers);
    expect(restored.cars).toEqual(snapshot.cars);
    expect(restored.tracks).toEqual(snapshot.tracks);
    expect(restored.records).toEqual(snapshot.records);
    expect(restored.assignments).toEqual(snapshot.assignments);

    // Un JSON con versión no soportada es rechazado sin sobrescribir los datos restaurados
    await expect(service2.importSnapshot({ version: 99, drivers: [] })).rejects.toThrow();
    const stillIntact = await service2.getState();
    expect(stillIntact.records).toHaveLength(1);
  });

  it('soporta los 4 niveles de reseteo de récords manteniendo intactos coches, fotos, pilotos, pistas y campeonatos', async () => {
    let clock = 50000;
    const storage = new InMemoryGarageStorage();
    const service = new GarageService(storage, () => {
      clock += 100;
      return clock;
    });

    const seeded = await service.ensureInitialSeed();
    const track1 = seeded.tracks[0];
    const track2 = await service.createTrack({
      name: 'Circuito Secundario',
      lengthMeters: 6.2,
      scaleFactor: 43,
    });
    const car1 = seeded.cars[0];
    const car2 = seeded.cars[1];
    await service.updateCar(car1.id, { photoDataUrl: 'data:image/jpeg;base64,KEEPME' });

    const champ = await service.createChampionship({
      name: 'Torneo Intacto',
      participantDriverIds: [seeded.drivers[0].id, seeded.drivers[1].id],
      pointsTable: [10, 6],
      targetRounds: 3,
      fastestLapBonus: 1,
    });

    // 4 récords: car1 y car2 en track1 y track2
    const rec1T1 = await service.recordValidLap({
      lane: 1,
      lapTimeMs: 3200,
      trackId: track1.id,
      carId: car1.id,
      driverId: seeded.drivers[0].id,
    });
    await service.recordValidLap({
      lane: 2,
      lapTimeMs: 3400,
      trackId: track1.id,
      carId: car2.id,
      driverId: seeded.drivers[1].id,
    });
    await service.recordValidLap({
      lane: 1,
      lapTimeMs: 4100,
      trackId: track2.id,
      carId: car1.id,
      driverId: seeded.drivers[0].id,
    });
    await service.recordValidLap({
      lane: 2,
      lapTimeMs: 4300,
      trackId: track2.id,
      carId: car2.id,
      driverId: seeded.drivers[1].id,
    });

    expect(await service.listRecords()).toHaveLength(4);

    // Nivel 1: borrar 1 récord individual
    await service.deleteRecord(rec1T1!.record!.id);
    expect(await service.listRecords(track1.id)).toHaveLength(1);
    expect(await service.listRecords()).toHaveLength(3);

    // Nivel 2: borrar todos los récords de un coche en todas las pistas
    await service.clearCarRecords(car2.id);
    const afterCarClear = await service.listRecords();
    expect(afterCarClear).toHaveLength(1);
    expect(afterCarClear[0].carId).toBe(car1.id);
    expect(afterCarClear[0].trackId).toBe(track2.id);

    // Restauramos un récord en track1 para probar nivel 3
    await service.recordValidLap({
      lane: 1,
      lapTimeMs: 3300,
      trackId: track1.id,
      carId: car1.id,
      driverId: seeded.drivers[0].id,
    });
    expect(await service.listRecords()).toHaveLength(2);

    // Nivel 3: resetear pista actual (track1) sin tocar track2
    await service.clearTrackRecords(track1.id);
    expect(await service.listRecords(track1.id)).toHaveLength(0);
    expect(await service.listRecords(track2.id)).toHaveLength(1);

    // Nivel 4: resetear todos los récords globalmente
    await service.clearAllRecords();
    expect(await service.listRecords()).toHaveLength(0);

    // Coches, fotos, pilotos, pistas y campeonatos permanecen 100 % intactos
    const finalState = await service.getState();
    expect(finalState.cars).toHaveLength(2);
    expect(finalState.cars.find((c) => c.id === car1.id)?.photoDataUrl).toBe(
      'data:image/jpeg;base64,KEEPME'
    );
    expect(finalState.drivers).toHaveLength(2);
    expect(finalState.tracks).toHaveLength(2);
    expect(finalState.championships.map((c) => c.id)).toEqual([champ.id]);
  });

  it('importa retrocompatiblemente backups version: 1 inicializando championships y raceHistory vacíos', async () => {
    const storageSource = new InMemoryGarageStorage();
    const serviceSource = new GarageService(storageSource, () => 77777);
    const seeded = await serviceSource.ensureInitialSeed();

    // Simulamos un archivo de copia de seguridad antiguo en formato v1 (sin championships ni raceHistory)
    const legacyV1Backup = {
      version: 1,
      exportedAt: 70000,
      drivers: seeded.drivers,
      cars: seeded.cars,
      tracks: seeded.tracks,
      records: [],
      assignments: seeded.assignments,
    };

    const targetStorage = new InMemoryGarageStorage();
    const targetService = new GarageService(targetStorage);
    const imported = await targetService.importSnapshot(legacyV1Backup);

    expect(imported.version).toBe(2);
    expect(imported.championships).toEqual([]);
    expect(imported.raceHistory).toEqual([]);

    const state = await targetService.getState();
    expect(state.drivers).toHaveLength(2);
    expect(state.cars).toHaveLength(2);
    expect(state.tracks).toHaveLength(1);
    expect(state.championships).toEqual([]);
    expect(state.raceHistory).toEqual([]);
  });
});
