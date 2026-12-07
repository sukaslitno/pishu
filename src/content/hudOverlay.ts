import type { AppTheme, AudioLevels, RecordingState } from '../shared/types';
import HUD_STYLES from './hudOverlay.css?raw';

(() => {
  const HOST_ID = 'reel-floating-pill-host';
  const POS_STORAGE_KEY = 'reel_hud_dock';
  const PREFS_STORAGE_KEY = 'reel_preferences';
  const SVG_NS = 'http://www.w3.org/2000/svg';

  type DockEdge = 'bottom' | 'top';

  const win = window as unknown as Record<string, unknown>;
  const existingShow = win.__reelHudShow as (() => void) | undefined;

  if (document.getElementById(HOST_ID)) {
    if (existingShow) {
      existingShow();
    }
    return;
  }

  let state: RecordingState | null = null;
  let levels: AudioLevels = { tab: 0, mic: 0 };
  let dockEdge: DockEdge = 'bottom';
  let offsetX = 0;
  let collapsed = false;
  let dismissed = false;
  let sawActive = false;
  let finishedLabel: string | null = null;

  let timerInterval: number | null = null;
  let autoRemoveTimer: number | null = null;
  let levelPort: chrome.runtime.Port | null = null;

  // Trusted-Types-safe SVG builder (safe on YouTube, Google Meet, Docs, etc.)
  function svgEl(
    tag: string,
    attrs: Record<string, string>,
    children?: SVGElement[],
  ): SVGElement {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
    if (children) {
      for (const child of children) {
        el.appendChild(child);
      }
    }
    return el;
  }

  // Official Font Awesome 6 Solid (fa6-solid) paths
  const fa = (w: number, h: number, vb: number, d: string): SVGElement =>
    svgEl('svg', { width: String(w), height: String(h), viewBox: `0 0 ${vb} 512`, fill: 'currentColor' }, [
      svgEl('path', { d }),
    ]);

  const iconPause = () =>
    fa(11, 11, 320, 'M48 64C21.5 64 0 85.5 0 112v288c0 26.5 21.5 48 48 48h32c26.5 0 48-21.5 48-48V112c0-26.5-21.5-48-48-48zm192 0c-26.5 0-48 21.5-48 48v288c0 26.5 21.5 48 48 48h32c26.5 0 48-21.5 48-48V112c0-26.5-21.5-48-48-48z');

  const iconPlay = () =>
    fa(11, 11, 384, 'M73 39c-14.8-9.1-33.4-9.4-48.5-.9S0 62.6 0 80v352c0 17.4 9.4 33.4 24.5 41.9S58.2 482 73 473l288-176c14.3-8.7 23-24.2 23-41s-8.7-32.2-23-41z');

  const iconMic = (muted: boolean) =>
    muted
      ? fa(14, 12, 640, 'M38.8 5.1C28.4-3.1 13.3-1.2 5.1 9.2s-6.3 25.5 4.1 33.7l592 464c10.4 8.2 25.5 6.3 33.7-4.1s6.3-25.5-4.1-33.7L472.1 344.7c15.2-26 23.9-56.3 23.9-88.7v-40c0-13.3-10.7-24-24-24s-24 10.7-24 24v40c0 21.2-5.1 41.1-14.2 58.7L416 300.8V96c0-53-43-96-96-96s-96 43-96 96v54.3zM344 430.4c20.4-2.8 39.7-9.1 57.3-18.2l-43.1-33.9c-12.1 3.7-24.9 5.7-38.2 5.7c-70.7 0-128-57.3-128-128v-8.7L144.7 210c-.5 1.9-.7 3.9-.7 6v40c0 89.1 66.2 162.7 152 174.4V464h-48c-13.3 0-24 10.7-24 24s10.7 24 24 24h144c13.3 0 24-10.7 24-24s-10.7-24-24-24h-48z')
      : fa(12, 12, 384, 'M192 0c-53 0-96 43-96 96v160c0 53 43 96 96 96s96-43 96-96V96c0-53-43-96-96-96M64 216c0-13.3-10.7-24-24-24s-24 10.7-24 24v40c0 89.1 66.2 162.7 152 174.4V464h-48c-13.3 0-24 10.7-24 24s10.7 24 24 24h144c13.3 0 24-10.7 24-24s-10.7-24-24-24h-48v-33.6c85.8-11.7 152-85.3 152-174.4v-40c0-13.3-10.7-24-24-24s-24 10.7-24 24v40c0 70.7-57.3 128-128 128S64 326.7 64 256z');

  const iconStop = () =>
    fa(9, 9, 384, 'M0 128c0-35.3 28.7-64 64-64h256c35.3 0 64 28.7 64 64v256c0 35.3-28.7 64-64 64H64c-35.3 0-64-28.7-64-64z');

  const iconMinus = () =>
    fa(10, 10, 448, 'M432 256c0 17.7-14.3 32-32 32H48c-17.7 0-32-14.3-32-32s14.3-32 32-32h352c17.7 0 32 14.3 32 32');

  const iconClose = () =>
    fa(9, 9, 384, 'M342.6 150.6c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0L192 210.7L86.6 105.4c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3L146.7 256L41.4 361.4c-12.5 12.5-12.5 32.8 0 45.3s32.8 12.5 45.3 0L192 301.3l105.4 105.3c12.5 12.5 32.8 12.5 45.3 0s12.5-32.8 0-45.3L237.3 256z');

  function clampOffsetX(x: number): number {
    const halfMax = Math.max(0, window.innerWidth / 2 - 120);
    return Math.max(-halfMax, Math.min(halfMax, x));
  }

  function savePosition(): void {
    try {
      chrome.storage.local.set({
        [POS_STORAGE_KEY]: { edge: dockEdge, offsetX: Math.round(offsetX) },
      });
    } catch {
      // Ignore
    }
  }

  function formatDuration(sec: number): string {
    const s = Math.max(0, Math.floor(sec));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const mm = String(mins).padStart(2, '0');
    const ss = String(rem).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function computeElapsed(s: RecordingState): number {
    if (!s.startedAt) return 0;
    const now = s.phase === 'paused' && s.pausedAt ? s.pausedAt : Date.now();
    return Math.max(0, Math.floor((now - s.startedAt - s.accumulatedPausedMs) / 1000));
  }

  function sendMsg(msg: Record<string, unknown>): void {
    try {
      chrome.runtime.sendMessage(msg, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Ignore
    }
  }

  // Create Shadow DOM host
  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText =
    'all:initial;position:fixed;z-index:2147483647;pointer-events:none;left:0;top:0;width:0;height:0;';
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = HUD_STYLES;

  const pill = document.createElement('div');
  pill.className = 'pill is-hidden';
  shadow.appendChild(style);
  shadow.appendChild(pill);

  function applyHudTheme(theme?: AppTheme): void {
    if (theme === 'light') {
      host.setAttribute('data-theme', 'light');
    } else {
      host.removeAttribute('data-theme');
    }
  }

  function applyPosition(): void {
    const margin = 16;
    if (dockEdge === 'top') {
      pill.style.top = `${margin}px`;
      pill.style.bottom = 'auto';
    } else {
      pill.style.bottom = `${margin}px`;
      pill.style.top = 'auto';
    }
    pill.style.transform = `translateX(calc(-50% + ${Math.round(offsetX)}px))`;
  }

  // Load saved dock position & app theme
  try {
    chrome.storage.local.get([POS_STORAGE_KEY, PREFS_STORAGE_KEY], (res) => {
      const saved = res?.[POS_STORAGE_KEY] as { edge?: DockEdge; offsetX?: number } | undefined;
      if (saved?.edge === 'top' || saved?.edge === 'bottom') {
        dockEdge = saved.edge;
      }
      if (typeof saved?.offsetX === 'number' && Number.isFinite(saved.offsetX)) {
        offsetX = clampOffsetX(saved.offsetX);
      }
      const prefs = res?.[PREFS_STORAGE_KEY] as { theme?: AppTheme } | undefined;
      applyHudTheme(prefs?.theme);
      applyPosition();
    });
  } catch {
    // Ignore storage errors
  }

  const onStorageChanged = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ) => {
    if (areaName !== 'local' || !(PREFS_STORAGE_KEY in changes)) return;
    const nextPrefs = changes[PREFS_STORAGE_KEY].newValue as
      | { theme?: AppTheme }
      | undefined;
    applyHudTheme(nextPrefs?.theme);
  };

  try {
    chrome.storage.onChanged.addListener(onStorageChanged);
  } catch {
    // Ignore
  }

  // Dragging with snap to top or bottom edge
  let dragActive = false;
  let dragMoved = false;
  let startX = 0;
  let startY = 0;
  let startOffsetX = 0;

  function onPointerDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button')) return;

    dragActive = true;
    dragMoved = false;
    startX = e.clientX;
    startY = e.clientY;
    startOffsetX = offsetX;
    pill.classList.add('is-dragging');
    pill.setPointerCapture?.(e.pointerId);
  }

  function onPointerMove(e: PointerEvent): void {
    if (!dragActive) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      dragMoved = true;
    }
    offsetX = clampOffsetX(startOffsetX + dx);
    dockEdge = e.clientY < window.innerHeight * 0.45 ? 'top' : 'bottom';
    applyPosition();
  }

  function onPointerUp(e: PointerEvent): void {
    if (!dragActive) return;
    dragActive = false;
    pill.classList.remove('is-dragging');
    try {
      pill.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore
    }
    if (dragMoved) {
      savePosition();
    } else if (collapsed) {
      collapsed = false;
      render();
    }
  }

  pill.addEventListener('pointerdown', onPointerDown);
  pill.addEventListener('pointermove', onPointerMove);
  pill.addEventListener('pointerup', onPointerUp);

  const onResize = () => {
    offsetX = clampOffsetX(offsetX);
    applyPosition();
  };
  window.addEventListener('resize', onResize);

  let timerEl: HTMLElement | null = null;
  let waveEl: HTMLElement | null = null;
  let waveBars: HTMLElement[] = [];

  function updateMeters(): void {
    if (!state || waveBars.length === 0) return;
    const isPaused = state.phase === 'paused';
    const tabVal = !isPaused && state.tabAudioEnabled ? levels.tab : 0;
    const micVal = !isPaused && state.micEnabled && !state.micMuted ? levels.mic : 0;
    const energy = Math.max(tabVal, micVal);

    if (waveEl) {
      waveEl.classList.toggle('is-quiet', isPaused || (!state.tabAudioEnabled && (!state.micEnabled || state.micMuted)));
    }

    const factors = [0.75, 1.25, 1.05, 0.7];
    for (let i = 0; i < waveBars.length; i += 1) {
      const bar = waveBars[i];
      const base = isPaused ? 0.25 : 0.3 + energy * factors[i];
      const clamped = Math.max(0.24, Math.min(1.25, base));
      bar.style.transform = `scaleY(${clamped.toFixed(2)})`;
    }
  }

  function updateTimer(): void {
    if (!state || !timerEl) return;
    timerEl.textContent = formatDuration(computeElapsed(state));
  }

  function clearChildren(el: HTMLElement): void {
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function makeButton(options: {
    icon: SVGElement;
    title: string;
    ariaLabel: string;
    className?: string;
    disabled?: boolean;
    onClick: () => void;
  }): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    if (options.className) btn.className = options.className;
    btn.title = options.title;
    btn.setAttribute('aria-label', options.ariaLabel);
    if (options.disabled) btn.disabled = true;
    btn.appendChild(options.icon);
    btn.addEventListener('click', options.onClick);
    return btn;
  }

  function render(): void {
    timerEl = null;
    waveEl = null;
    waveBars = [];
    clearChildren(pill);

    if (dismissed) {
      pill.classList.add('is-hidden');
      return;
    }

    if (finishedLabel) {
      pill.classList.remove('is-hidden', 'is-collapsed');
      const dot = document.createElement('span');
      dot.className = 'dot is-saved';
      const label = document.createElement('span');
      label.className = 'status-text';
      label.textContent = finishedLabel;
      pill.append(dot, label);
      return;
    }

    if (!state || state.phase === 'idle') {
      pill.classList.add('is-hidden');
      return;
    }

    if (state.phase === 'starting' || state.phase === 'saving') {
      pill.classList.remove('is-hidden', 'is-collapsed');
      const dot = document.createElement('span');
      dot.className = 'dot is-paused';
      const label = document.createElement('span');
      label.className = 'status-text';
      label.textContent = state.phase === 'starting' ? 'Запускаем…' : 'Сохраняем…';
      pill.append(dot, label);
      return;
    }

    pill.classList.remove('is-hidden');
    const isPaused = state.phase === 'paused';
    const elapsedText = formatDuration(computeElapsed(state));

    const dot = document.createElement('span');
    dot.className = `dot ${isPaused ? 'is-paused' : 'is-pulsing'}`;

    const timer = document.createElement('span');
    timer.className = `timer ${isPaused ? 'is-paused' : ''}`;
    timer.textContent = elapsedText;
    timerEl = timer;

    if (collapsed) {
      pill.classList.add('is-collapsed');
      pill.title = 'Нажмите, чтобы развернуть пилюлю';
      pill.append(dot, timer);
      return;
    }

    pill.classList.remove('is-collapsed');
    pill.title = '';

    const micMuted = !state.micEnabled || state.micMuted;

    const dragZone = document.createElement('div');
    dragZone.className = 'drag-zone';
    dragZone.title = 'Перетащите вверх или вниз';

    const wave = document.createElement('span');
    wave.className = 'wave';
    wave.setAttribute('aria-hidden', 'true');
    const bars: HTMLElement[] = [];
    for (let i = 0; i < 4; i += 1) {
      const bar = document.createElement('i');
      bars.push(bar);
      wave.appendChild(bar);
    }
    waveEl = wave;
    waveBars = bars;

    dragZone.append(dot, timer, wave);

    const sep = document.createElement('span');
    sep.className = 'sep';

    const controls = document.createElement('div');
    controls.className = 'controls';

    const pauseBtn = makeButton({
      icon: isPaused ? iconPlay() : iconPause(),
      title: isPaused ? 'Продолжить' : 'Пауза',
      ariaLabel: isPaused ? 'Продолжить' : 'Пауза',
      className: isPaused ? 'is-paused' : undefined,
      onClick: () => sendMsg({ type: 'ui:toggle-pause' }),
    });

    const micBtn = makeButton({
      icon: iconMic(micMuted),
      title: !state.micEnabled
        ? 'Микрофон отключён'
        : state.micMuted
          ? 'Включить микрофон'
          : 'Выключить микрофон',
      ariaLabel: 'Микрофон',
      className: state.micMuted ? 'is-muted' : undefined,
      disabled: !state.micEnabled,
      onClick: () => sendMsg({ type: 'ui:toggle-mic-mute' }),
    });

    const stopBtn = makeButton({
      icon: iconStop(),
      title: 'Остановить и сохранить',
      ariaLabel: 'Остановить',
      className: 'stop',
      onClick: () => sendMsg({ type: 'ui:stop-recording', discard: false }),
    });

    controls.append(pauseBtn, micBtn, stopBtn);

    const subtleGroup = document.createElement('div');
    subtleGroup.className = 'subtle-group';

    const collapseBtn = makeButton({
      icon: iconMinus(),
      title: 'Свернуть',
      ariaLabel: 'Свернуть',
      className: 'subtle',
      onClick: () => {
        collapsed = true;
        render();
      },
    });

    const hideBtn = makeButton({
      icon: iconClose(),
      title: 'Скрыть пилюлю (запись продолжится)',
      ariaLabel: 'Скрыть',
      className: 'subtle',
      onClick: () => {
        dismissed = true;
        sendMsg({ type: 'hud:dismissed' });
        render();
      },
    });

    subtleGroup.append(collapseBtn, hideBtn);

    pill.append(dragZone, sep, controls, subtleGroup);
    updateMeters();
  }

  function connectLevelPort(): void {
    if (levelPort) return;
    try {
      const port = chrome.runtime.connect({ name: 'audio-levels' });
      levelPort = port;
      port.onMessage.addListener((msg: unknown) => {
        if (!msg || typeof msg !== 'object') return;
        const m = msg as Partial<AudioLevels>;
        if (typeof m.tab === 'number' && typeof m.mic === 'number') {
          levels = {
            tab: Math.max(0, Math.min(1, m.tab)),
            mic: Math.max(0, Math.min(1, m.mic)),
          };
          updateMeters();
        }
      });
      port.onDisconnect.addListener(() => {
        if (levelPort === port) {
          levelPort = null;
        }
      });
    } catch {
      // Offscreen may not be open yet
    }
  }

  function disconnectLevelPort(): void {
    if (!levelPort) return;
    try {
      levelPort.disconnect();
    } catch {
      // Ignore
    }
    levelPort = null;
  }

  function applyState(next: RecordingState): void {
    const prevPhase = state?.phase;
    const prevMicMuted = state?.micMuted;
    const prevMicEnabled = state?.micEnabled;
    const prevTabAudio = state?.tabAudioEnabled;
    state = next;

    const active = next.phase === 'recording' || next.phase === 'paused';
    if (active) {
      sawActive = true;
      finishedLabel = null;
      if (autoRemoveTimer !== null) {
        window.clearTimeout(autoRemoveTimer);
        autoRemoveTimer = null;
      }
      connectLevelPort();
      if (timerInterval === null) {
        timerInterval = window.setInterval(updateTimer, 250);
      }
    } else {
      disconnectLevelPort();
      if (timerInterval !== null) {
        window.clearInterval(timerInterval);
        timerInterval = null;
      }
      if (next.phase === 'idle' && sawActive) {
        finishedLabel =
          next.lastNotice?.kind === 'discarded'
            ? 'Удалено'
            : next.lastNotice?.kind === 'pending-opfs'
              ? 'Готово к сохранению'
              : 'Сохранено';
        render();
        if (autoRemoveTimer !== null) {
          window.clearTimeout(autoRemoveTimer);
        }
        autoRemoveTimer = window.setTimeout(() => {
          cleanup();
        }, 1800);
        return;
      }
    }

    if (
      prevPhase !== next.phase ||
      prevMicMuted !== next.micMuted ||
      prevMicEnabled !== next.micEnabled ||
      prevTabAudio !== next.tabAudioEnabled
    ) {
      render();
    } else {
      updateTimer();
    }
  }

  const onMessage = (
    message: unknown,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (resp?: unknown) => void,
  ) => {
    if (!message || typeof message !== 'object') return false;
    const msg = message as { type?: string; state?: RecordingState };
    if (msg.type === 'hud:state' && msg.state) {
      applyState(msg.state);
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'hud:remove') {
      cleanup();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'hud:toggle') {
      if (dismissed) {
        dismissed = false;
        collapsed = false;
        render();
        sendResponse({ open: true });
      } else {
        cleanup();
        sendResponse({ open: false });
      }
      return false;
    }
    return false;
  };

  function cleanup(): void {
    if (timerInterval !== null) {
      window.clearInterval(timerInterval);
      timerInterval = null;
    }
    if (autoRemoveTimer !== null) {
      window.clearTimeout(autoRemoveTimer);
      autoRemoveTimer = null;
    }
    disconnectLevelPort();
    window.removeEventListener('resize', onResize);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onStorageChanged);
    } catch {
      // Ignore
    }
    host.remove();
    delete win.__reelHudCleanup;
    delete win.__reelHudShow;
  }

  win.__reelHudCleanup = cleanup;
  win.__reelHudShow = () => {
    dismissed = false;
    collapsed = false;
    render();
  };

  chrome.runtime.onMessage.addListener(onMessage);
  (document.documentElement || document.body).appendChild(host);
  applyPosition();

  // Fetch initial state from background
  try {
    chrome.runtime.sendMessage(
      { type: 'hud:get-state' },
      (resp: { state?: RecordingState } | undefined) => {
        void chrome.runtime.lastError;
        if (resp?.state) {
          applyState(resp.state);
        }
      },
    );
  } catch {
    // Ignore
  }
})();
