import { mount } from './mount';
import type { Devtools, MountOptions } from './mount';
import { floatingCss } from './styles';

/** The corner the button sits in. The panel docks to the same edge: the bottom or the top. */
export type FloatingPosition = 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right';

/** A database the panel can show: what `mount` takes. Its `title` (or file name) names it in the picker. */
export type FloatingDatabase = MountOptions;

export type FloatingOptions = {
  /** The databases to pick from, the first one shown first. A picker appears when there are several. */
  databases: FloatingDatabase[];
  /** Default: `bottom-right`. */
  position?: FloatingPosition;
  /** Distance of the button from its corner, in pixels, say to clear another tool's button. Default: 16 each. */
  offset?: { x?: number; y?: number };
  /** Height of the panel the first time it opens, in pixels. Default: 45% of the window. */
  height?: number;
  /**
   * Where the panel's state is kept between reloads (open or not, height, database), in
   * `localStorage`. Default: `sqlive-devtools`. `false` keeps nothing.
   */
  storageKey?: string | false;
  /** Open at start, whatever was kept. */
  open?: boolean;
};

export type FloatingDevtools = {
  open(): void;
  close(): void;
  toggle(): void;
  /** The panel on screen, once it has opened a database. */
  readonly current: Devtools | undefined;
  /** Removes the button and the panel, and closes what the panel opened. */
  unmount(): Promise<void>;
};

type Saved = { open?: boolean; height?: number; database?: string };

const MIN_HEIGHT = 120;

const labelOf = (database: FloatingDatabase, index: number) =>
  database.title || ('fileName' in database ? database.fileName : `Database ${index + 1}`);

// Storage may be missing or throw (a private window, blocked site data): the panel then keeps nothing.
const load = (key: string | undefined): Saved => {
  if (!key) return {};
  try {
    return JSON.parse(localStorage.getItem(key) || '{}') || {};
  } catch {
    return {};
  }
};
const save = (key: string | undefined, saved: Saved) => {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(saved));
  } catch {
    // nothing kept
  }
};

/**
 * Shows a button in a corner of the app's page that opens the devtools in a panel docked to the
 * bottom (or top) of the window, over the app, like the devtools of some data libraries. The
 * panel can be resized by its edge, and picks between several databases.
 *
 *     if (import.meta.env.DEV) {
 *       const { mountFloating } = await import('@sqlive/devtools');
 *       mountFloating({ databases: [{ fileName: 'app.sqlite3', worker: startWorker }] });
 *     }
 *
 * The panel opens a database the first time it is shown, joining the app's tabs as `mount` does
 * (the app's own tab included), and keeps it while hidden, so it opens again where it was.
 * Picking another database closes the one shown.
 */
export function mountFloating(options: FloatingOptions): FloatingDevtools {
  const { databases } = options;
  if (!databases.length) throw new Error('mountFloating: no database to show');

  const [edge, side] = (options.position || 'bottom-right').split('-') as ['top' | 'bottom', 'left' | 'right'];
  const key = options.storageKey === false ? undefined : options.storageKey || 'sqlive-devtools';
  const saved = load(key);
  const labels = databases.map(labelOf);
  let selected = Math.max(0, labels.indexOf(saved.database ?? ''));
  let height = saved.height || options.height || Math.round(window.innerHeight * 0.45);
  let isOpen = options.open ?? saved.open ?? false;
  const persist = () => save(key, { open: isOpen, height, database: labels[selected] });

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'sqd-fab';
  button.title = 'Open the SQLive devtools';
  button.textContent = 'SQLive';
  button.style[edge] = `${options.offset?.y ?? 16}px`;
  button.style[side] = `${options.offset?.x ?? 16}px`;

  const panel = document.createElement('div');
  panel.className = 'sqd-float';
  panel.dataset.edge = edge;
  panel.style[edge] = '0';

  const handle = document.createElement('div');
  handle.className = 'sqd-float-resize';
  handle.title = 'Drag to resize';

  const bar = document.createElement('div');
  bar.className = 'sqd-float-bar';
  const name = document.createElement('strong');
  name.textContent = 'SQLive';
  bar.append(name);
  if (databases.length > 1) {
    const picker = document.createElement('select');
    picker.title = 'Database';
    labels.forEach((label, index) => picker.append(new Option(label, String(index), false, index === selected)));
    picker.addEventListener('change', () => {
      selected = Number(picker.value);
      persist();
      void show();
    });
    bar.append(picker);
  }
  const spacer = document.createElement('span');
  spacer.className = 'sqd-float-grow';
  const close = document.createElement('button');
  close.type = 'button';
  close.title = 'Close';
  close.textContent = '×';
  bar.append(spacer, close);

  const body = document.createElement('div');
  body.className = 'sqd-float-body';
  panel.append(handle, bar, body);

  let current: Devtools | undefined;
  // Bumped on every switch: a database that finishes opening after another was picked closes again.
  let generation = 0;
  const show = async () => {
    const mine = ++generation;
    const previous = current;
    current = undefined;
    await previous?.unmount();
    if (mine !== generation) return;
    body.replaceChildren();
    try {
      const devtools = await mount(body, databases[selected]);
      if (mine !== generation) await devtools.unmount();
      else current = devtools;
    } catch {
      // `mount` shows the error in the panel
    }
  };

  const setHeight = (next: number) => {
    height = Math.round(Math.min(Math.max(next, MIN_HEIGHT), window.innerHeight - 40));
    panel.style.height = `${height}px`;
  };
  let opened = false;
  const render = () => {
    panel.hidden = !isOpen;
    button.hidden = isOpen;
    if (isOpen && !opened) {
      opened = true;
      void show();
    }
  };

  handle.addEventListener('pointerdown', (down) => {
    down.preventDefault();
    handle.setPointerCapture(down.pointerId);
    const move = (event: PointerEvent) =>
      setHeight(edge === 'bottom' ? window.innerHeight - event.clientY : event.clientY);
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      persist();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });

  const api: FloatingDevtools = {
    open() {
      isOpen = true;
      persist();
      render();
    },
    close() {
      isOpen = false;
      persist();
      render();
    },
    toggle() {
      if (isOpen) api.close();
      else api.open();
    },
    get current() {
      return current;
    },
    async unmount() {
      generation++;
      const shown = current;
      current = undefined;
      container.remove();
      await shown?.unmount();
    },
  };
  button.addEventListener('click', api.open);
  close.addEventListener('click', api.close);

  // The button and the panel live in a shadow root, out of reach of the page's styles; the devtools
  // inside the panel get one of their own (`mount`).
  const container = document.createElement('div');
  container.className = 'sqd-floating';
  const shadow = container.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = floatingCss;
  shadow.append(style, button, panel);

  setHeight(height);
  document.body.append(container);
  render();
  return api;
}
