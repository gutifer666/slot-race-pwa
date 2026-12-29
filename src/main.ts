import './styles.css';
import { normalizeRoomCode } from './core/protocol';
import { ModeSelectorView, type AppMode } from './ui/mode-selector';
import { RacePanelView } from './ui/race-panel-view';
import { SensorView } from './ui/sensor-view';

interface ActiveView {
  destroy(): void;
}

type RouteTarget =
  | { view: 'home' }
  | { view: 'panel' }
  | { view: 'sensor'; roomCode: string | null }
  | { view: 'local' };

function parseRouteFromLocation(): RouteTarget {
  const url = new URL(window.location.href);
  const queryMode = url.searchParams.get('mode')?.toLowerCase();
  const rawRoom = url.searchParams.get('room');
  const roomCode = rawRoom ? normalizeRoomCode(rawRoom) : null;

  if (queryMode === 'sensor' || roomCode) {
    return { view: 'sensor', roomCode };
  }
  if (queryMode === 'panel') {
    return { view: 'panel' };
  }
  if (queryMode === 'local') {
    return { view: 'local' };
  }

  const hash = url.hash.replace(/^#\/?/, '').toLowerCase();
  if (hash === 'panel') {
    return { view: 'panel' };
  }
  if (hash === 'sensor') {
    return { view: 'sensor', roomCode: null };
  }
  if (hash === 'local') {
    return { view: 'local' };
  }

  return { view: 'home' };
}

function syncUrlForRoute(route: RouteTarget): void {
  const url = new URL(window.location.href);
  url.searchParams.delete('mode');
  url.searchParams.delete('room');

  switch (route.view) {
    case 'home':
      url.hash = '';
      break;
    case 'panel':
      url.hash = 'panel';
      break;
    case 'local':
      url.hash = 'local';
      break;
    case 'sensor':
      if (route.roomCode) {
        url.searchParams.set('mode', 'sensor');
        url.searchParams.set('room', route.roomCode);
        url.hash = '';
      } else {
        url.hash = 'sensor';
      }
      break;
  }

  window.history.replaceState(null, '', url.toString());
}

class SlotTimerRouter {
  private readonly rootEl: HTMLElement;
  private activeView: ActiveView | null = null;

  constructor(rootEl: HTMLElement) {
    this.rootEl = rootEl;
    window.addEventListener('hashchange', () => {
      this.mountRoute(parseRouteFromLocation(), false);
    });
    this.mountRoute(parseRouteFromLocation(), false);
  }

  private navigateToMode(mode: AppMode): void {
    switch (mode) {
      case 'panel':
        this.mountRoute({ view: 'panel' }, true);
        break;
      case 'sensor':
        this.mountRoute({ view: 'sensor', roomCode: null }, true);
        break;
      case 'local':
        this.mountRoute({ view: 'local' }, true);
        break;
    }
  }

  private navigateHome(): void {
    this.mountRoute({ view: 'home' }, true);
  }

  private mountRoute(route: RouteTarget, updateUrl: boolean): void {
    if (this.activeView) {
      this.activeView.destroy();
      this.activeView = null;
    }

    if (updateUrl) {
      syncUrlForRoute(route);
    }

    document.body.dataset.view = route.view;

    switch (route.view) {
      case 'home':
        this.activeView = new ModeSelectorView({
          container: this.rootEl,
          onSelect: (mode) => this.navigateToMode(mode),
        });
        break;

      case 'panel':
        this.activeView = new RacePanelView({
          container: this.rootEl,
          sourceMode: 'remote',
          onBack: () => this.navigateHome(),
        });
        break;

      case 'local':
        this.activeView = new RacePanelView({
          container: this.rootEl,
          sourceMode: 'local',
          onBack: () => this.navigateHome(),
        });
        break;

      case 'sensor':
        this.activeView = new SensorView({
          container: this.rootEl,
          initialRoomCode: route.roomCode,
          onBack: () => this.navigateHome(),
        });
        break;
    }
  }
}

const appRoot = document.getElementById('app');
if (!appRoot) {
  throw new Error('Contenedor raíz #app no encontrado.');
}

new SlotTimerRouter(appRoot);
