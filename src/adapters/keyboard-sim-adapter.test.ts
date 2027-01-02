import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LanePassEvent, PitEvent } from '../core/sensor-port';
import { KeyboardSimAdapter } from './keyboard-sim-adapter';

interface MockKeyEventInit {
  key: string;
  repeat?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  target?: { tagName?: string; isContentEditable?: boolean } | null;
}

function createMockKeyTarget(): EventTarget & {
  emitKey: (type: 'keydown' | 'keyup', init: MockKeyEventInit) => void;
  emitBlur: () => void;
} {
  const listeners = new Map<string, Set<EventListener>>();

  const mock = {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
      if (!listener || typeof listener !== 'function') {
        return;
      }
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
      if (!listener || typeof listener !== 'function') {
        return;
      }
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(): boolean {
      return true;
    },
    emitKey(type: 'keydown' | 'keyup', init: MockKeyEventInit) {
      const event = {
        type,
        key: init.key,
        repeat: init.repeat ?? false,
        ctrlKey: init.ctrlKey ?? false,
        metaKey: init.metaKey ?? false,
        altKey: init.altKey ?? false,
        target: init.target ?? null,
      } as unknown as Event;
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
    },
    emitBlur() {
      const event = { type: 'blur', target: null } as unknown as Event;
      for (const listener of listeners.get('blur') ?? []) {
        listener(event);
      }
    },
  };

  return mock as unknown as EventTarget & {
    emitKey: (type: 'keydown' | 'keyup', init: MockKeyEventInit) => void;
    emitBlur: () => void;
  };
}

describe('KeyboardSimAdapter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('toque rápido (< pitHoldMs) emite LANE_PASS sin PIT_ENTER ni PIT_EXIT', async () => {
    const target = createMockKeyTarget();
    const adapter = new KeyboardSimAdapter({
      target,
      cooldownMs: 1000,
      pitHoldMs: 600,
      now: () => Date.now(),
    });

    const passes: LanePassEvent[] = [];
    const pitEnters: PitEvent[] = [];
    const pitExits: PitEvent[] = [];

    adapter.onPass((e) => passes.push(e));
    adapter.onPitEnter((e) => pitEnters.push(e));
    adapter.onPitExit((e) => pitExits.push(e));

    await adapter.start();
    expect(adapter.isRunning()).toBe(true);
    expect(adapter.getConnectionState()).toBe('connected');

    target.emitKey('keydown', { key: '1' });
    vi.advanceTimersByTime(250);
    target.emitKey('keyup', { key: '1' });

    // Avanzar más allá de pitHoldMs tras soltar no debe disparar PIT_ENTER
    vi.advanceTimersByTime(1000);

    expect(passes).toHaveLength(1);
    expect(passes[0]).toMatchObject({ lane: 1, passCount: 1, lapTimeMs: null });
    expect(pitEnters).toHaveLength(0);
    expect(pitExits).toHaveLength(0);

    adapter.stop();
  });

  it('mantener >= pitHoldMs emite PIT_ENTER y al soltar emite PIT_EXIT sin generar LANE_PASS extra', async () => {
    const target = createMockKeyTarget();
    const adapter = new KeyboardSimAdapter({
      target,
      cooldownMs: 500,
      pitHoldMs: 600,
      now: () => Date.now(),
    });

    const passes: LanePassEvent[] = [];
    const pitEnters: PitEvent[] = [];
    const pitExits: PitEvent[] = [];

    adapter.onPass((e) => passes.push(e));
    adapter.onPitEnter((e) => pitEnters.push(e));
    adapter.onPitExit((e) => pitExits.push(e));

    await adapter.start();

    target.emitKey('keydown', { key: '2' });
    expect(passes).toHaveLength(1);
    expect(passes[0].lane).toBe(2);

    // Justo antes de pitHoldMs aún no entra en boxes
    vi.advanceTimersByTime(599);
    expect(pitEnters).toHaveLength(0);

    // Al cumplirse 600 ms entra en boxes
    vi.advanceTimersByTime(1);
    expect(pitEnters).toHaveLength(1);
    expect(pitEnters[0].lane).toBe(2);

    // Eventos repeat mientras se mantiene pulsada se ignoran por completo
    target.emitKey('keydown', { key: '2', repeat: true });
    vi.advanceTimersByTime(1500);
    expect(passes).toHaveLength(1);
    expect(pitEnters).toHaveLength(1);

    // Al soltar emite PIT_EXIT y NUNCA un LANE_PASS adicional
    target.emitKey('keyup', { key: '2' });
    expect(pitExits).toHaveLength(1);
    expect(pitExits[0].lane).toBe(2);
    expect(passes).toHaveLength(1);

    adapter.stop();
  });

  it('respeta cooldownMs entre pulsaciones y mantiene independientes los carriles 1 y 2', async () => {
    const target = createMockKeyTarget();
    const adapter = new KeyboardSimAdapter({
      target,
      cooldownMs: 2000,
      pitHoldMs: 600,
      now: () => Date.now(),
    });

    const passes: LanePassEvent[] = [];
    adapter.onPass((e) => passes.push(e));
    await adapter.start();

    // T=0: Carril 1 pasa
    target.emitKey('keydown', { key: '1' });
    target.emitKey('keyup', { key: '1' });

    // T=500ms: Carril 2 pasa inmediatamente (independiente de C1)
    vi.advanceTimersByTime(500);
    target.emitKey('keydown', { key: '2' });
    target.emitKey('keyup', { key: '2' });

    // T=1500ms: Carril 1 rebotado dentro de cooldownMs (2000ms) -> ignorado
    vi.advanceTimersByTime(1000);
    target.emitKey('keydown', { key: '1' });
    target.emitKey('keyup', { key: '1' });

    // T=2000ms: Carril 1 ya cumplió 2000ms -> aceptado con lapTimeMs=2000
    vi.advanceTimersByTime(500);
    target.emitKey('keydown', { key: '1' });
    target.emitKey('keyup', { key: '1' });

    expect(passes).toHaveLength(3);
    expect(passes.map((p) => [p.lane, p.passCount, p.lapTimeMs])).toEqual([
      [1, 1, null],
      [2, 1, null],
      [1, 2, 2000],
    ]);

    adapter.stop();
  });

  it('ignora pulsaciones con foco en input/textarea/select y libera boxes limpiamente en stop()', async () => {
    const target = createMockKeyTarget();
    const adapter = new KeyboardSimAdapter({
      target,
      cooldownMs: 500,
      pitHoldMs: 600,
      now: () => Date.now(),
    });

    const passes: LanePassEvent[] = [];
    const pitEnters: PitEvent[] = [];
    const pitExits: PitEvent[] = [];
    adapter.onPass((e) => passes.push(e));
    adapter.onPitEnter((e) => pitEnters.push(e));
    adapter.onPitExit((e) => pitExits.push(e));

    await adapter.start();

    target.emitKey('keydown', { key: '1', target: { tagName: 'INPUT' } });
    target.emitKey('keydown', { key: '2', target: { tagName: 'TEXTAREA' } });
    target.emitKey('keydown', { key: '1', target: { tagName: 'SELECT' } });
    target.emitKey('keydown', { key: '2', target: { isContentEditable: true } });
    target.emitKey('keydown', { key: '1', metaKey: true });
    expect(passes).toHaveLength(0);

    // Entra en boxes en Carril 1 y luego stop() detiene el adaptador emitiendo PIT_EXIT
    target.emitKey('keydown', { key: '1' });
    vi.advanceTimersByTime(600);
    expect(pitEnters).toHaveLength(1);

    adapter.stop();
    expect(adapter.isRunning()).toBe(false);
    expect(adapter.getConnectionState()).toBe('disconnected');
    expect(pitExits).toHaveLength(1);
    expect(pitExits[0].lane).toBe(1);
  });
});
