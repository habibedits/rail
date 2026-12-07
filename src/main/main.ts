import {
  app,
  BaseWindow,
  clipboard,
  desktopCapturer,
  dialog,
  Display,
  Menu,
  Notification,
  globalShortcut,
  powerMonitor,
  ipcMain,
  Rectangle,
  screen,
  session,
  shell,
  systemPreferences,
  View,
  WebContents,
  WebContentsView,
} from 'electron';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { Config, loadConfig, saveConfig } from './config';
import { arcInstalled, importFromArc } from './arcImport';
import { getSecret, setSecret } from './secrets';
import * as ff from './fireflies';
import * as ncal from './notionCal';
import * as focusTimer from './focus';
import * as agentHub from './agents';
import * as gmail from './gmail';
import * as cleanup from './mailCleanup';
import { execFile } from 'node:child_process';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const STRIP_H = 48; // top: the glass tab bar of spaces, pin, hide
const BAR_H = 52; // bottom toolbar of the Claude and Notion panes (back, forward, page, …)
const EDGE_GAP = 8; // the panel floats this far in from the screen's edges
// Space wheel: which space sits in each slice, clockwise from the top. The top
// three (Slack, Claude, Notion) are the quick flick-up ones.
const WHEEL_ORDER = ['claude', 'notion', 'meetings', 'mail', 'focus', 'calendar', 'agents', 'slack'] as const;
const MIN_W = 320; // claude.ai's narrow layout stays usable at this width
const SLIDE_MS = 250;
const HOTKEY = 'Control+`';
const CLEAR = '#00000000'; // Rail's own views: the window's frosted glass shows through

const DEV_URL = process.env.RAIL_DEV_URL;
const PRELOAD_WEB = path.join(__dirname, '../preload/web.js');
const PRELOAD_SHELL = path.join(__dirname, '../preload/shell.js');
const RENDERER_HTML = path.join(__dirname, '../renderer/index.html');

const CLAUDE_URL = 'https://claude.ai';
const NOTION_URL = 'https://app.notion.com';
const SLACK_URL = 'https://app.slack.com/client';
const SLACK_HOSTS = ['slack.com', 'slack-edge.com'];
// Only the Slack client itself stays in the pane; file/canvas/huddle links
// opened in a new tab go to the browser instead of replacing the client.
const SLACK_IN_PANE = ['app.slack.com'];
const CLAUDE_HOSTS = ['claude.ai', 'claude.com', 'anthropic.com'];
const NOTION_HOSTS = ['notion.so', 'notion.com', 'notion.site'];
// Sign-in providers that may open as popups from inside a pane (PRD §7).
const AUTH_HOSTS = ['accounts.google.com', 'appleid.apple.com', 'login.microsoftonline.com'];

// Notion Calendar's web app: its links are not Notion pages.
const CALENDAR_HOSTS = ['calendar.notion.so', 'cron.com'];

const SPACES = [
  { id: 'claude', name: 'Claude' },
  { id: 'notion', name: 'Notion' },
  { id: 'meetings', name: 'Meetings' },
  { id: 'slack', name: 'Slack' },
  { id: 'mail', name: 'Mail' },
  { id: 'calendar', name: 'Calendar' },
  { id: 'agents', name: 'Agents' },
  { id: 'focus', name: 'Focus' }, // always last
] as const;

// Opt-in only: a debugging port exposes logged-in sessions to local processes.
if (process.env.RAIL_DEBUG_PORT) app.commandLine.appendSwitch('remote-debugging-port', process.env.RAIL_DEBUG_PORT);

// Present as a normal stable Chrome so sites serve their usual layouts.
app.userAgentFallback = app.userAgentFallback
  .replace(/\s*Electron\/\S+/i, '')
  .replace(new RegExp(`\\s*${app.getName()}\\/\\S+`, 'i'), '');

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let cfg: Config;
let win: BaseWindow;
let strip: WebContentsView;
let divider: WebContentsView;
let claudeBar: WebContentsView;
let claude: WebContentsView;
let notion: WebContentsView;
let meetings: WebContentsView;
const containers: View[] = [];
const shellIds = new Set<number>();

let active = 0;
let animating = false;
let shown = true;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hostMatches(url: string, hosts: string[]) {
  try {
    const h = new URL(url).hostname;
    return hosts.some((x) => h === x || h.endsWith('.' + x));
  } catch {
    return false;
  }
}

function loadShell(view: WebContentsView, name: string) {
  if (DEV_URL) view.webContents.loadURL(`${DEV_URL}/?view=${name}`);
  else view.webContents.loadFile(RENDERER_HTML, { query: { view: name } });
}

function createShellView(name: string) {
  const view = new WebContentsView({
    webPreferences: { preload: PRELOAD_SHELL, contextIsolation: true, sandbox: true },
  });
  view.setBackgroundColor(CLEAR);
  shellIds.add(view.webContents.id);
  attachKeys(view.webContents);
  attachContextMenu(view.webContents);
  // A shell page whose first load fails (seen right after reinstalling the app)
  // would stay blank: retry a few times, and reload after a renderer crash.
  let tries = 0;
  const retry = () => { if (tries++ < 5) setTimeout(() => !view.webContents.isDestroyed() && loadShell(view, name), 300 * tries); };
  view.webContents.on('did-fail-load', (_e, code, _desc, _url, isMainFrame) => { if (isMainFrame && code !== -3) retry(); });
  view.webContents.on('did-finish-load', () => { if (view.webContents.getURL().startsWith('about:')) retry(); else tries = 0; });
  view.webContents.on('render-process-gone', (_e, d) => { if (d.reason !== 'clean-exit') { tries = 0; retry(); } });
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  view.webContents.on('will-navigate', (e, url) => { // Rail's own UI never navigates away
    e.preventDefault();
    if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url);
  });
  loadShell(view, name);
  return view;
}

function createSiteView(partition: string, url: string, ownHosts: string[], inPaneHosts = ownHosts) {
  const view = new WebContentsView({
    webPreferences: {
      partition,
      preload: PRELOAD_WEB,
      contextIsolation: true,
      sandbox: true,
      spellcheck: true,
    },
  });
  view.setBackgroundColor('#ffffff');
  const wc = view.webContents;
  attachKeys(wc);
  attachContextMenu(wc);
  wireLinks(wc, ownHosts, inPaneHosts);
  wireCrashRecovery(view, url);
  if (DEV_URL) {
    const tag = `[rail:${partition.split(':')[1]}]`;
    wc.on('did-start-navigation', (d) => d.isMainFrame && console.log(tag, 'nav', d.url));
    wc.on('did-fail-load', (_e, code, desc, u, main) => main && console.log(tag, 'fail', code, desc, u));
    wc.on('did-finish-load', () => console.log(tag, 'loaded', wc.getURL()));
  }
  wc.loadURL(url);
  // Right after a relaunch a site's first load can hang before it starts (seen
  // with Slack, whose page then stays blank). Start it again if nothing came.
  let kicks = 0;
  let ready = false;
  wc.on('dom-ready', () => { ready = true; });
  const watchdog = () => {
    if (wc.isDestroyed() || ready) return;
    if (kicks++ < 3) { wc.loadURL(url); setTimeout(watchdog, 12000); }
  };
  setTimeout(watchdog, 12000);
  return view;
}

// Right-click: spelling suggestions and Add to Dictionary on a misspelled word
// (macOS's own spell checker), Cut / Copy / Paste in text fields, and link and
// image items, like a browser. Sites that draw their own menu keep it.
function attachContextMenu(wc: WebContents) {
  wc.on('context-menu', (_e, p) => {
    const items: Electron.MenuItemConstructorOptions[] = [];
    const sep = () => { if (items.length && items[items.length - 1].type !== 'separator') items.push({ type: 'separator' }); };

    if (p.misspelledWord) {
      const guesses = p.dictionarySuggestions.slice(0, 6);
      if (guesses.length) for (const g of guesses) items.push({ label: g, click: () => wc.replaceMisspelling(g) });
      else items.push({ label: 'No Guesses Found', enabled: false });
      sep();
      items.push({ label: `Learn Spelling “${p.misspelledWord}”`, click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) });
      sep();
    }

    if (p.linkURL && /^(https?|mailto):/i.test(p.linkURL)) {
      items.push({ label: 'Open Link in Browser', click: () => void shell.openExternal(p.linkURL) });
      items.push({ label: 'Copy Link', click: () => clipboard.writeText(p.linkURL) });
      sep();
    }

    if (p.isEditable) {
      const f = p.editFlags;
      items.push(
        { label: 'Undo', role: 'undo', enabled: f.canUndo },
        { label: 'Redo', role: 'redo', enabled: f.canRedo },
        { type: 'separator' },
        { label: 'Cut', role: 'cut', enabled: f.canCut },
        { label: 'Copy', role: 'copy', enabled: f.canCopy },
        { label: 'Paste', role: 'paste', enabled: f.canPaste },
        { label: 'Paste and Match Style', role: 'pasteAndMatchStyle', enabled: f.canPaste },
        { label: 'Select All', role: 'selectAll', enabled: f.canSelectAll },
      );
    } else if (p.selectionText.trim()) {
      items.push({ label: 'Copy', role: 'copy' });
      const q = p.selectionText.trim().slice(0, 200);
      items.push({ label: `Search Google for “${q.length > 30 ? q.slice(0, 30) + '…' : q}”`, click: () => void shell.openExternal(`https://www.google.com/search?q=${encodeURIComponent(q)}`) });
    }

    if (p.mediaType === 'image' && p.srcURL) {
      sep();
      items.push({ label: 'Copy Image', click: () => wc.copyImageAt(p.x, p.y) });
    }

    if (DEV_URL) {
      sep();
      items.push({ label: 'Inspect Element', click: () => wc.inspectElement(p.x, p.y) });
    }

    while (items.length && items[items.length - 1].type === 'separator') items.pop();
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });
}

// External links → default browser; same-site new windows → stay in the pane;
// sign-in providers → small popup in the same session.
function wireLinks(wc: WebContents, ownHosts: string[], inPaneHosts: string[]) {
  wc.setWindowOpenHandler(({ url, disposition }) => {
    // A real popup (window.open with features), e.g. Notion/Google sign-in,
    // must stay a popup so it can hand the result back to its opener.
    const isPopup = disposition === 'new-window';
    // A blank popup the site fills in itself, like Slack's "open huddle in a
    // new window": allow it, at a size that suits a call.
    if (isPopup && (url === '' || url === 'about:blank') && hostMatches(wc.getURL(), ownHosts)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: { width: 760, height: 500, minWidth: 360, minHeight: 260, autoHideMenuBar: true, backgroundColor: '#1a1d21' },
      };
    }
    if (hostMatches(url, AUTH_HOSTS) || (isPopup && hostMatches(url, ownHosts))) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: { width: 480, height: 680, autoHideMenuBar: true },
      };
    }
    if (hostMatches(url, inPaneHosts)) {
      wc.loadURL(url);
      return { action: 'deny' };
    }
    if (routeToNotion(wc, url)) return { action: 'deny' };
    if (/^https?:|^mailto:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  wc.on('will-navigate', (e, url) => {
    if (!/^https?:/.test(url)) {
      // Never hand control to another app unasked; notion:// opens in Rail's Notion pane.
      e.preventDefault();
      if (url.startsWith('notion:')) openNotionLink(url);
      else if (/^mailto:|^tel:/.test(url)) shell.openExternal(url);
      return;
    }
    if (hostMatches(url, ownHosts) || hostMatches(url, AUTH_HOSTS)) return;
    e.preventDefault();
    if (!routeToNotion(wc, url)) shell.openExternal(url);
  });
}

// A Notion page link clicked in another pane (Calendar's meeting notes, Slack,
// Claude) opens in Rail's Notion pane instead of the browser.
function routeToNotion(from: WebContents, url: string) {
  if (!notion || from === notion.webContents) return false;
  if (!hostMatches(url, NOTION_HOSTS) || hostMatches(url, CALENDAR_HOSTS)) return false;
  if (!/^https:\/\/(www\.|app\.)?notion\.(so|com)\//.test(url)) return false;
  if (/\/(login|signup|calendarAuth|oauth|auth)\b/i.test(url)) return false;
  showNotionPage(url);
  return true;
}

function wireCrashRecovery(view: WebContentsView, fallbackUrl: string) {
  view.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return;
    console.warn('[rail] pane crashed, reloading', details.reason);
    setTimeout(() => view.webContents.loadURL(fallbackUrl), 500);
  });
  // A failed main-page load (offline at launch, a hiccup right after
  // reinstalling) would leave the pane blank: retry with backoff.
  let tries = 0;
  view.webContents.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3 || tries >= 6) return; // -3 = navigation replaced by another
    tries += 1;
    setTimeout(() => { if (!view.webContents.isDestroyed()) view.webContents.loadURL(url && url.startsWith('http') ? url : fallbackUrl); }, 2000 * tries);
  });
  view.webContents.on('did-finish-load', () => { tries = 0; });
}

// Ctrl+Option+←/→ and Ctrl+1/2 work whenever any part of Rail has focus.
function attachKeys(wc: WebContents) {
  wc.on('before-input-event', (e, input) => {
    if (wheelKey(e, input)) return;
    if (input.type !== 'keyDown') return;
    if (input.control && input.alt && !input.meta) {
      if (input.key === 'ArrowRight') { e.preventDefault(); goTo(active + 1); }
      else if (input.key === 'ArrowLeft') { e.preventDefault(); goTo(active - 1); }
      return;
    }
    if (input.control && !input.alt && !input.meta && !input.shift) {
      const m = /^Digit([1-9])$/.exec(input.code);
      if (m) {
        const i = Number(m[1]) - 1;
        if (i < SPACES.length) { e.preventDefault(); goTo(i); }
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Space wheel: hold the middle mouse button (or, on a trackpad, hold Option),
// nudge toward a space and let go. Picking goes by direction, not distance,
// so a small nudge is enough. A quick click (or a quick Option hold) leaves
// the wheel open so you can click a slice. Esc or the middle cancels; 1–8 pick.
// The main process follows the pointer itself, so it works whichever pane the
// click started in.
// ---------------------------------------------------------------------------

const WHEEL_DEAD = 14; // px the pointer must travel before a slice is picked
const WHEEL_TAP_MS = 350; // let go sooner than this without picking: stays open
const WHEEL_KEY_HOLD_MS = 280; // Option held alone this long opens the wheel

let wheelView: WebContentsView;
let wheel: null | {
  via: 'mouse' | 'key';
  ox: number; oy: number; // screen point the pointer is measured from
  cx: number; cy: number; r: number; // ring center and radius, window content pixels
  openedAt: number;
  sticky: boolean;
  hover: number;
  px: number; py: number;
  timer: NodeJS.Timeout;
} = null;
let optionTimer: NodeJS.Timeout | undefined;

// Once the wheel is drawn on top, macOS stops passing the middle button's
// release to the page underneath, so ask macOS directly: a small helper polls
// the button state and prints "up" when it's let go.
const RELEASE_WATCH = `ObjC.import('AppKit'); function run() { for (let i = 0; i < 3000; i++) { if (($.NSEvent.pressedMouseButtons & 4) === 0) return 'up'; delay(0.016); } return 'timeout'; }`;
let releaseWatch: ChildProcess | null = null;

function watchMiddleRelease() {
  releaseWatch?.kill();
  const p = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', RELEASE_WATCH], { stdio: ['ignore', 'pipe', 'ignore'] });
  releaseWatch = p;
  p.stdout?.on('data', (d) => { if (releaseWatch === p && String(d).includes('up') && wheel?.via === 'mouse') wheelRelease(); });
  p.on('exit', () => { if (releaseWatch === p) releaseWatch = null; });
  p.on('error', () => { if (releaseWatch === p) releaseWatch = null; });
}

// Slice i of the wheel shows space wheelSlots()[i].
const wheelSlots = () => WHEEL_ORDER.map((id) => spaceIndex(id)).filter((i) => i >= 0);

function sendWheel() {
  if (!wheelView || wheelView.webContents.isDestroyed()) return;
  const s = state();
  const slots = wheelSlots();
  wheelView.webContents.send('rail:wheel', wheel
    ? {
        open: true, cx: wheel.cx, cy: wheel.cy, r: wheel.r,
        spaces: slots.map((i) => ({ ...s.spaces[i], index: i })),
        active: slots.indexOf(active), hover: wheel.hover, px: wheel.px, py: wheel.py, sticky: wheel.sticky, via: wheel.via,
      }
    : { open: false });
}

function openWheel(via: 'mouse' | 'key') {
  if (wheel || !shown || !win.isVisible()) return;
  const cur = screen.getCursorScreenPoint();
  const cb = win.getContentBounds();
  const r = Math.max(80, Math.min(138, Math.floor(cb.width / 2) - 16));
  const clamp = (v: number, lo: number, hi: number) => (lo > hi ? (lo + hi) / 2 : Math.min(hi, Math.max(lo, v)));
  const cx = Math.round(clamp(cur.x - cb.x, r + 12, cb.width - r - 12));
  const cy = Math.round(clamp(cur.y - cb.y, STRIP_H + r + 12, cb.height - r - 12));
  wheel = { via, ox: cur.x, oy: cur.y, cx, cy, r, openedAt: Date.now(), sticky: false, hover: -1, px: 0, py: 0, timer: setInterval(trackWheel, 16) };
  wheelView.setBounds({ x: 0, y: 0, width: cb.width, height: cb.height });
  wheelView.setVisible(true);
  sendWheel();
  if (via === 'mouse') watchMiddleRelease();
}

function trackWheel() {
  if (!wheel) return;
  const cur = screen.getCursorScreenPoint();
  const px = cur.x - wheel.ox;
  const py = cur.y - wheel.oy;
  const d = Math.hypot(px, py);
  const n = wheelSlots().length;
  const seg = 360 / n;
  const deg = (Math.atan2(py, px) * 180) / Math.PI + 90 + seg / 2; // 0 = straight up
  let hover = Math.floor((((deg % 360) + 360) % 360) / seg);
  if (wheel.sticky ? d < wheel.r * 0.38 || d > wheel.r + 40 : d < WHEEL_DEAD) hover = -1;
  if (hover === wheel.hover && px === wheel.px && py === wheel.py) return;
  Object.assign(wheel, { hover, px, py });
  sendWheel();
}

// The trigger was let go (middle button up, or Option up).
function wheelRelease() {
  if (!wheel || wheel.sticky) return;
  trackWheel();
  if (wheel.hover >= 0) wheelPick(wheel.hover);
  else if (Date.now() - wheel.openedAt < WHEEL_TAP_MS) {
    // Stay open; from now on the pointer is measured from the ring's center,
    // so the slice under the pointer is the one you get.
    const cb = win.getContentBounds();
    Object.assign(wheel, { sticky: true, ox: cb.x + wheel.cx, oy: cb.y + wheel.cy });
    releaseWatch?.kill();
    releaseWatch = null;
    trackWheel();
    sendWheel();
  } else closeWheel();
}

function wheelClick() {
  if (!wheel) return;
  trackWheel();
  if (wheel.hover >= 0) wheelPick(wheel.hover);
  else closeWheel();
}

// i is a slice of the wheel; the number keys go straight to a space (wheelGo).
function wheelPick(i: number) {
  wheelGo(wheelSlots()[i] ?? active);
}

function wheelGo(space: number) {
  closeWheel();
  if (space !== active) goTo(space);
}

function closeWheel() {
  if (!wheel) return;
  clearInterval(wheel.timer);
  wheel = null;
  releaseWatch?.kill();
  releaseWatch = null;
  wheelView.setVisible(false);
  sendWheel();
  focusActive();
}

// Keys for the wheel. Returns true when the key was used.
function wheelKey(e: Electron.Event, input: Electron.Input) {
  const isAlt = input.key === 'Alt';
  if (input.type === 'keyDown') {
    if (wheel) {
      if (isAlt) return true;
      const m = /^Digit([1-9])$/.exec(input.code);
      if (input.key === 'Escape') { e.preventDefault(); closeWheel(); return true; }
      if (m && Number(m[1]) <= SPACES.length) { e.preventDefault(); wheelGo(Number(m[1]) - 1); return true; }
      if (input.key === 'Enter') { e.preventDefault(); wheelClick(); return true; }
      closeWheel(); // any other key: close, and let the key through
      return false;
    }
    if (isAlt && !input.control && !input.meta && !input.shift && !input.isAutoRepeat && cfg.wheelOption) {
      clearTimeout(optionTimer);
      optionTimer = setTimeout(() => { optionTimer = undefined; openWheel('key'); }, WHEEL_KEY_HOLD_MS);
    } else if (optionTimer) {
      clearTimeout(optionTimer); // Option+key is a shortcut, not a wheel hold
      optionTimer = undefined;
    }
    return false;
  }
  if (input.type === 'keyUp' && isAlt) {
    if (optionTimer) { clearTimeout(optionTimer); optionTimer = undefined; }
    else if (wheel?.via === 'key') wheelRelease();
  }
  return false;
}

// ---------------------------------------------------------------------------
// Docking (M1)
// ---------------------------------------------------------------------------

function dockBounds(display: Display): Rectangle {
  const wa = display.workArea;
  const width = Math.min(wa.width, Math.max(MIN_W, Math.round(wa.width * cfg.widthPct)));
  // Float a little in from the edge, like a sidebar panel, not glued to it.
  return { x: wa.x + wa.width - width - EDGE_GAP, y: wa.y + EDGE_GAP, width, height: wa.height - 2 * EDGE_GAP };
}

function currentDisplay() {
  return screen.getDisplayMatching(win.getBounds());
}

function redock() {
  if (!shown) return;
  win.setBounds(dockBounds(currentDisplay()));
}

function showRail() {
  // Appear on whichever display the pointer is on.
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const target = dockBounds(display);
  win.setBounds({ ...target, x: target.x + target.width + EDGE_GAP });
  win.show();
  win.setBounds(target, true); // native macOS slide
  shown = true;
  focusActive();
}

function hideRail() {
  closeWheel();
  const b = win.getBounds();
  shown = false;
  win.setBounds({ ...b, x: b.x + b.width + EDGE_GAP }, true);
  setTimeout(() => { if (!shown) win.hide(); }, 220);
}

function setPinned(on: boolean) {
  cfg.alwaysOnTop = on;
  win.setAlwaysOnTop(on, 'floating');
  saveConfig(cfg);
  broadcast();
}

// ---------------------------------------------------------------------------
// Layout (M2)
// ---------------------------------------------------------------------------

function size() {
  const b = win.getContentBounds();
  return { w: b.width, h: b.height, ch: b.height - STRIP_H };
}

function layout() {
  const { w, ch } = size();
  strip.setBounds({ x: 0, y: 0, width: w, height: STRIP_H });
  if (!animating) {
    containers.forEach((c, i) => {
      c.setBounds({ x: i === active ? 0 : w, y: STRIP_H, width: w, height: ch });
      c.setVisible(i === active);
    });
  }
  layoutWork(w, ch);
  meetings.setBounds({ x: 0, y: 0, width: w, height: ch });
  slack?.setBounds({ x: 0, y: 0, width: w, height: ch });
  calendar.setBounds({ x: 0, y: 0, width: w, height: ch });
  focusView.setBounds({ x: 0, y: 0, width: w, height: ch });
  agentsView.setBounds({ x: 0, y: 0, width: w, height: ch });
  mailView.setBounds({ x: 0, y: 0, width: w, height: ch });
}

// Claude and Notion each get a whole space; Notion keeps its header bar.
function layoutWork(w: number, h: number) {
  // Claude and Notion keep their toolbar at the bottom, like Safari.
  const page = Math.max(0, h - BAR_H);
  claude.setBounds({ x: 0, y: 0, width: w, height: page });
  claudeBar.setBounds({ x: 0, y: page, width: w, height: BAR_H });
  notion.setBounds({ x: 0, y: 0, width: w, height: page });
  divider.setBounds({ x: 0, y: page, width: w, height: BAR_H });
}

const spaceIndex = (id: (typeof SPACES)[number]['id']) => SPACES.findIndex((sp) => sp.id === id);

// ---------------------------------------------------------------------------
// Notion links (notion://…), e.g. Notion Calendar's "Open meeting note"
// ---------------------------------------------------------------------------

let ready = false;
let pendingNotionLink: string | null = null;

/** notion://www.notion.so/Page-123 → https://www.notion.so/Page-123 (null if not a page link). */
function notionLinkToHttps(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'notion:') return null;
  // notion://www.notion.so/path, notion://notion.so/path, or notion:///path
  const host = /(^|\.)notion\.(so|com|site)$/.test(u.hostname) ? u.hostname : 'www.notion.so';
  const pathPart = /(^|\.)notion\.(so|com|site)$/.test(u.hostname) || !u.hostname ? u.pathname : `/${u.hostname}${u.pathname}`;
  return `https://${host}${pathPart}${u.search}${u.hash}`;
}

function openNotionLink(raw: string) {
  if (!ready) { pendingNotionLink = raw; return; }
  const url = notionLinkToHttps(raw);
  if (url) showNotionPage(url);
}

function showNotionPage(url: string) {
  if (!shown || !win.isVisible()) showRail();
  app.focus({ steal: true });
  goTo(spaceIndex('notion'));
  notion.webContents.loadURL(url);
  notion.webContents.focus();
}

// Must be registered before ready: macOS delivers launch-time links early.
app.on('open-url', (e, url) => {
  e.preventDefault();
  openNotionLink(url);
});


// ---------------------------------------------------------------------------
// Spaces (M3)
// ---------------------------------------------------------------------------

function goTo(index: number) {
  const target = Math.max(0, Math.min(SPACES.length - 1, index));
  if (target === active || animating) return;
  if (SPACES[target].id === 'slack') ensureSlack();

  const { w, ch } = size();
  const from = containers[active];
  const to = containers[target];
  const dir = target > active ? 1 : -1;

  active = target;
  cfg.activeSpace = target;
  saveConfig(cfg);
  broadcast();

  animating = true;
  to.setBounds({ x: dir * w, y: STRIP_H, width: w, height: ch });
  to.setVisible(true);
  const start = Date.now();
  const tick = () => {
    const t = Math.min(1, (Date.now() - start) / SLIDE_MS);
    const e = 1 - Math.pow(1 - t, 3); // ease-out cubic
    from.setBounds({ x: Math.round(-dir * w * e), y: STRIP_H, width: w, height: ch });
    to.setBounds({ x: Math.round(dir * w * (1 - e)), y: STRIP_H, width: w, height: ch });
    if (t < 1) {
      setTimeout(tick, 8);
    } else {
      animating = false;
      layout();
      focusActive();
    }
  };
  tick();
}

function focusActive() {
  const id = SPACES[active].id;
  const wc = id === 'claude' ? claude.webContents
    : id === 'notion' ? notion.webContents
    : id === 'slack' && slack ? slack.webContents
    : id === 'calendar' ? calendar.webContents
    : id === 'focus' ? focusView.webContents
    : id === 'agents' ? agentsView.webContents
    : id === 'mail' ? mailView.webContents
    : meetings.webContents;
  wc.focus();
}

// ---------------------------------------------------------------------------
// Shell <-> main messaging
// ---------------------------------------------------------------------------

function state() {
  return {
    spaces: SPACES.map((s) => ({
      id: s.id,
      name: s.name,
      // no indicator on the Calendar dot (user preference)
      badge: s.id === 'slack' ? slackUnread : s.id === 'agents' ? agentsWaiting : s.id === 'mail' ? mailUnread : 0,
    })),
    active,
    pinned: cfg.alwaysOnTop,
    collapsed: cfg.collapsed,
    notion: notionNavState(),
  };
}

// ---------------------------------------------------------------------------
// Notion navigation: back/forward + a trail of recent pages
// ---------------------------------------------------------------------------

const TRAIL_MAX = 15;
let notionTitle = '';

function notionPageKey(url: string) {
  try {
    const u = new URL(url);
    const peek = u.searchParams.get('p');
    if (peek) return peek;
    const m = u.pathname.match(/([0-9a-f]{32})$/i);
    return m ? m[1] : u.pathname;
  } catch {
    return url;
  }
}

function notionNavState() {
  const wc = notion?.webContents;
  const ok = wc && !wc.isDestroyed();
  return {
    title: notionTitle || 'Notion',
    canBack: !!(ok && wc.navigationHistory.canGoBack()),
    canForward: !!(ok && wc.navigationHistory.canGoForward()),
  };
}

// Reads the open page's title (the peek's, if one is open) from the pane.
async function refreshNotionTrail() {
  const wc = notion?.webContents;
  if (!wc || wc.isDestroyed()) return;
  const url = wc.getURL();
  let title = '';
  try {
    title = await wc.executeJavaScript(`(() => {
      const h = document.querySelector('.notion-peek-renderer h1, .layout-side-peek h1')
        || document.querySelector('.notion-frame h1');
      return (h && h.innerText || document.title || '').trim();
    })()`);
  } catch {}
  title = title.replace(/\s+/g, ' ').replace(/\s*[|–-]\s*Notion$/, '').slice(0, 80);
  notionTitle = title;
  if (title && title !== 'Notion' && hostMatches(url, NOTION_HOSTS) &&
      !/login|signup|redirect|popup|verify|oauth|callback|auth/i.test(url) &&
      !/^https:\/\/(www\.)?notion\.com(\/|$)/.test(url)) {
    const key = notionPageKey(url);
    cfg.notionTrail = [{ url, title }, ...cfg.notionTrail.filter((v) => notionPageKey(v.url) !== key)].slice(0, TRAIL_MAX);
    saveConfig(cfg);
  }
  broadcast();
}

let trailTimer: NodeJS.Timeout | undefined;
function scheduleTrail() {
  clearTimeout(trailTimer);
  trailTimer = setTimeout(refreshNotionTrail, 700); // let Notion render the title
}

function showNotionTrail() {
  const wc = notion.webContents;
  const current = notionPageKey(wc.getURL());
  const items: Electron.MenuItemConstructorOptions[] = cfg.notionTrail.map((v) => ({
    label: v.title,
    type: 'checkbox',
    checked: notionPageKey(v.url) === current,
    click: () => wc.loadURL(v.url),
  }));
  if (items.length === 0) items.push({ label: 'No recent pages yet', enabled: false });
  items.push(
    { type: 'separator' },
    { label: 'Notion Home', click: () => wc.loadURL(NOTION_URL) },
    { label: 'Reload Page', click: () => wc.reload() },
    { label: 'Open in Browser', click: () => paneAction('notion', 'external') },
    { label: 'Open in Notion App', click: () => paneAction('notion', 'app') },
    { type: 'separator' },
    { label: 'Clear Recent Pages', enabled: cfg.notionTrail.length > 0, click: () => { cfg.notionTrail = []; saveConfig(cfg); } },
  );
  const d = divider.getBounds();
  Menu.buildFromTemplate(items).popup({ window: win, x: 60, y: STRIP_H + d.y });
}

// Up / down through Notion's page tree (the Notion header's ↑ and ↓).
// Up = the page this one sits in (the last link in Notion's own breadcrumb).
// Down = pages, meeting notes and linked pages inside this page.
const NOTION_PARENT = `(() => {
  const here = location.pathname.match(/[0-9a-f]{32}/)?.[0];
  const links = [...document.querySelectorAll('.notion-topbar a[href], header a[href]')]
    .filter((a) => { const id = (a.getAttribute('href') || '').match(/[0-9a-f]{32}/)?.[0]; return id && id !== here; });
  const a = links.pop();
  return a ? { url: a.href, title: a.textContent.trim() || 'Parent page' } : null;
})()`;
const NOTION_CHILDREN = `(() => {
  const here = location.pathname.match(/[0-9a-f]{32}/)?.[0];
  const frame = document.querySelector('.notion-frame');
  if (!frame) return [];
  const out = [], seen = new Set([here]);
  const add = (id, title, kind) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({ url: location.origin + '/p/' + id, title: (title || '').replace(/\\s+/g, ' ').trim().slice(0, 70) || 'Untitled', kind });
  };
  for (const b of frame.querySelectorAll('.notion-page-content [class*="notion-collection_view"][data-block-id]')) {
    const t = b.querySelector('[contenteditable], [placeholder]')?.textContent || b.textContent.slice(0, 60);
    add(b.getAttribute('data-block-id').replace(/-/g, ''), t, 'Database');
  }
  for (const a of frame.querySelectorAll('.notion-page-content a[href], .notion-page-block a[href], .notion-alias-block a[href]')) {
    const href = a.getAttribute('href') || '';
    if (!/^\\/|^https:\\/\\/([a-z]+\\.)?notion\\.(so|com)\\//.test(href)) continue; // Notion pages only, not outside links
    const id = href.match(/[0-9a-f]{32}/)?.[0];
    const block = a.closest('[data-block-id]');
    const kind = block?.className.includes('notion-page-block') ? 'Page' : block?.className.includes('alias') ? 'Link' : 'Mention';
    add(id, a.textContent, kind);
  }
  return out.slice(0, 30);
})()`;

async function notionUp() {
  const wc = notion?.webContents;
  if (!wc || wc.isDestroyed()) return;
  const p = await wc.executeJavaScript(NOTION_PARENT).catch(() => null) as { url: string } | null;
  if (p && /^https:\/\/([a-z]+\.)?notion\.(so|com)\//.test(p.url)) wc.loadURL(p.url);
  else shell.beep();
}

async function notionDown() {
  const wc = notion?.webContents;
  if (!wc || wc.isDestroyed()) return;
  const kids = (await wc.executeJavaScript(NOTION_CHILDREN).catch(() => [])) as { url: string; title: string; kind: string }[];
  const ok = kids.filter((k) => /^https:\/\/([a-z]+\.)?notion\.(so|com)\//.test(k.url));
  const items: Electron.MenuItemConstructorOptions[] = ok.length
    ? ok.map((k) => ({ label: k.title, sublabel: k.kind, click: () => wc.loadURL(k.url) }))
    : [{ label: 'No pages inside this one', enabled: false }];
  const d = divider.getBounds();
  Menu.buildFromTemplate(items).popup({ window: win, x: Math.max(0, d.width - 220), y: STRIP_H + d.y });
}

function broadcast() {
  const s = state();
  for (const v of [strip, divider, claudeBar, meetings, mailView]) {
    if (v && !v.webContents.isDestroyed()) v.webContents.send('rail:state', s);
  }
}

type Cmd =
  | { type: 'wheel'; action: 'click' | 'cancel' }
  | { type: 'hello' }
  | { type: 'goto'; index: number }
  | { type: 'pin' }
  | { type: 'hide' }
  | { type: 'pane'; pane: 'claude' | 'notion'; action: 'back' | 'forward' | 'reload' | 'home' | 'new' | 'external' | 'app' }
  | { type: 'notion-trail' }
  | { type: 'notion-up' }
  | { type: 'notion-down' }
  | { type: 'collapse'; pane: 'claude' | 'notion' }
  | { type: 'divider'; phase: 'start' | 'move' | 'reset'; dy?: number };

function handleCmd(cmd: Cmd) {
  switch (cmd.type) {
    case 'hello':
      broadcast();
      break;
    case 'goto':
      goTo(cmd.index);
      break;
    case 'wheel':
      if (cmd.action === 'click') wheelClick();
      else closeWheel();
      break;
    case 'pin':
      setPinned(!cfg.alwaysOnTop);
      break;
    case 'hide':
      hideRail();
      break;
    case 'collapse':
      break;
    case 'pane':
      paneAction(cmd.pane, cmd.action);
      break;
    case 'notion-trail':
      showNotionTrail();
      break;
    case 'notion-up':
      void notionUp();
      break;
    case 'notion-down':
      void notionDown();
      break;
    case 'divider':
      dividerCmd(cmd.phase, cmd.dy ?? 0);
      break;
  }
}

function paneAction(pane: 'claude' | 'notion', action: string) {
  const wc = (pane === 'claude' ? claude : notion)?.webContents;
  if (!wc || wc.isDestroyed()) return;
  const nav = wc.navigationHistory;
  switch (action) {
    case 'back':
      if (nav.canGoBack()) nav.goBack();
      break;
    case 'forward':
      if (nav.canGoForward()) nav.goForward();
      break;
    case 'reload':
      wc.reload();
      break;
    case 'new':
      wc.loadURL(`${CLAUDE_URL}/new`);
      break;
    case 'home':
      wc.loadURL(pane === 'claude' ? CLAUDE_URL : NOTION_URL);
      break;
    case 'external':
      shell.openExternal(wc.getURL());
      break;
    case 'app': {
      // Open the current page in the Notion desktop app.
      const url = wc.getURL().replace(/^https:\/\/(www\.notion\.so|app\.notion\.com)/, 'notion://www.notion.so');
      if (url.startsWith('notion://')) shell.openExternal(url);
      break;
    }
  }
}

function dividerCmd(_phase: 'start' | 'move' | 'reset', _dy: number) {
  // The Notion header no longer resizes anything (Claude and Notion are separate spaces).
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

// Pane factories. If a page destroys its own pane (e.g. a sign-in page calling
// window.close()), rebuild it in place instead of leaving a dead view behind.
function makeClaude(): WebContentsView {
  const view = createSiteView('persist:claude', CLAUDE_URL, CLAUDE_HOSTS);
  view.webContents.once('destroyed', () => rebuildPane('claude', view));
  return view;
}

function makeNotion(): WebContentsView {
  const view = createSiteView('persist:notion', cfg.notionLastUrl ?? NOTION_URL, NOTION_HOSTS);
  // Remember the last Notion page so it reopens on launch.
  const remember = (_e: unknown, url: string) => {
    if (
      hostMatches(url, NOTION_HOSTS) &&
      /^https:/.test(url) &&
      // www.notion.com / notion.com are marketing pages, not workspace pages.
      !/^https:\/\/(www\.)?notion\.com(\/|$)/.test(url) &&
      !/login|signup|redirect|popup|verify|oauth|callback|auth/i.test(url)
    ) {
      cfg.notionLastUrl = url;
      saveConfig(cfg);
    }
  };
  view.webContents.on('did-navigate', remember);
  view.webContents.on('did-navigate-in-page', remember);
  view.webContents.on('did-navigate', scheduleTrail);
  view.webContents.on('did-navigate-in-page', scheduleTrail);
  view.webContents.on('page-title-updated', scheduleTrail);
  view.webContents.once('destroyed', () => rebuildPane('notion', view));
  return view;
}

let quitting = false;
function rebuildPane(pane: 'claude' | 'notion', dead: WebContentsView) {
  if (quitting) return;
  setTimeout(() => {
    if (quitting) return;
    console.warn(`[rail] ${pane} pane was closed by its page; rebuilding`);
    const work = containers[pane === 'claude' ? 0 : 1];
    work.removeChildView(dead);
    if (pane === 'claude') {
      claude = makeClaude();
      work.addChildView(claude, 0);
    } else {
      notion = makeNotion();
      work.addChildView(notion);
    }
    layout();
  }, 50);
}

// ---------------------------------------------------------------------------
// Slack (Space 3). Created on first visit: its web client is heavy.
// ---------------------------------------------------------------------------

let slack: WebContentsView | null = null;
let slackContainer: View;
let slackUnread: number | 'dot' = 0;

function ensureSlack() {
  if (slack) return;
  slack = createSiteView('persist:slack', SLACK_URL, SLACK_HOSTS, SLACK_IN_PANE);
  const view = slack;
  // Slack puts unread state in the tab title: "(3) …" = 3 mentions/DMs,
  // a leading "*" = unread messages without mentions.
  view.webContents.on('page-title-updated', (_e, title) => {
    const m = /^\((\d+)\)/.exec(title.trim());
    const next: number | 'dot' = m ? Number(m[1]) : /^[*!•]/.test(title.trim()) ? 'dot' : 0;
    if (next !== slackUnread) {
      slackUnread = next;
      broadcast();
    }
  });
  view.webContents.once('destroyed', () => {
    if (quitting || slack !== view) return;
    slackContainer.removeChildView(view);
    slack = null;
    slackUnread = 0;
    if (SPACES[active].id === 'slack') setTimeout(() => { ensureSlack(); layout(); }, 50);
  });
  slackContainer.addChildView(view);
  layout();
}

// ---------------------------------------------------------------------------
// Calendar (Space 4): today's Google Calendar events (PRD §6.6), drawn by
// Rail's own UI. Main keeps the events, nudges before meetings and puts a
// countdown on the space's dot.
// ---------------------------------------------------------------------------

let calendar: WebContentsView;
let calendarContainer: View;
let focusView: WebContentsView;

// Focus space (Pomodoro). The timer runs here; the view only displays it.
function focusDone(finished: focusTimer.Phase, next: focusTimer.Phase) {
  if (!Notification.isSupported()) return;
  const mins = focusTimer.snapshot().settings[next];
  const n = new Notification({
    title: finished === 'focus' ? 'Focus session done' : 'Break’s over',
    body: finished === 'focus' ? `Nice work. Take a ${mins}-minute ${next === 'long' ? 'long ' : ''}break.` : `Ready for another ${mins}-minute focus session?`,
    silent: false,
  });
  n.on('click', () => {
    if (!shown || !win.isVisible()) showRail();
    goTo(SPACES.findIndex((sp) => sp.id === 'focus'));
  });
  n.show();
}
let calEvents: ncal.CalEvent[] = [];
let calCalendars: ncal.CalInfo[] = [];
let calError: { message: string; needsSignIn: boolean } | null = null;
let calLoadedDay = '';
// The day the Calendar space shows (0 = today). Today's events stay loaded
// for nudges and the dot's countdown; another day's are kept apart.
let calViewDay = 0;
let calViewEvents: ncal.CalEvent[] = [];
let calBadge: string | 0 = 0;
const nudged = new Set<string>();
const NUDGE_MIN = 5;

const dayKey = () => new Date().toDateString();
const calOn = (key: string) => cfg.calendarsOn[key] ?? calCalendars.find((c) => c.key === key)?.defaultOn ?? true;
const visibleEvents = () => calEvents.filter((e) => calOn(e.calendar));
const todayStart = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };
const viewingOtherDay = () => calViewDay !== 0 && calViewDay !== todayStart();
const anyCalEvent = (id: string) => calEvents.find((x) => x.id === id) ?? calViewEvents.find((x) => x.id === id);

async function loadViewDay() {
  if (!viewingOtherDay() || !ncal.isConnected()) { calViewDay = 0; calViewEvents = []; return; }
  try {
    calViewEvents = (await ncal.dayEvents(calViewDay)).events;
  } catch (err) {
    const c = err instanceof ncal.CalError ? err : null;
    calError = { message: (err as Error).message, needsSignIn: c?.needsSignIn ?? false };
  }
}

async function refreshCalendar() {
  if (!ncal.isConnected()) {
    calEvents = [];
    calCalendars = [];
    calError = null;
  } else {
    try {
      const r = await ncal.todayEvents();
      calEvents = r.events;
      calCalendars = r.calendars;
      calError = null;
      calLoadedDay = dayKey();
    } catch (err) {
      const c = err instanceof ncal.CalError ? err : null;
      calError = { message: (err as Error).message, needsSignIn: c?.needsSignIn ?? false };
    }
  }
  await loadViewDay();
  updateCalBadge();
  calendar?.webContents.send('rail:cal', calSnapshot());
}

function calSnapshot() {
  return {
    connected: ncal.isConnected(),
    day: viewingOtherDay() ? calViewDay : todayStart(),
    events: viewingOtherDay() ? calViewEvents.filter((e) => calOn(e.calendar)) : visibleEvents(),
    calendars: calCalendars.map((c) => ({ ...c, on: calOn(c.key) })),
    error: calError,
  };
}

const countsForNudge = (e: ncal.CalEvent) => !e.allDay && e.response !== 'declined';

// "12m" when the next meeting is within the hour, "now" while one is on.
function updateCalBadge() {
  const now = Date.now();
  let next: string | 0 = 0;
  for (const e of visibleEvents()) {
    if (!countsForNudge(e)) continue;
    if (e.start > now && e.start - now <= 60 * 60 * 1000) {
      next = `${Math.max(1, Math.ceil((e.start - now) / 60000))}m`;
      break;
    }
  }
  if (next !== calBadge) {
    calBadge = next;
    broadcast();
  }
}

function nudge(e: ncal.CalEvent, startingNow: boolean) {
  const time = new Date(e.start).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const n = new Notification({
    title: startingNow ? `Now: ${e.title}` : `In ${NUDGE_MIN} min: ${e.title}`,
    body: e.joinUrl ? `${time} · Click to join` : time,
  });
  n.on('click', () => {
    if (e.joinUrl) void shell.openExternal(e.joinUrl);
    else {
      if (!shown || !win.isVisible()) showRail();
      goTo(SPACES.findIndex((sp) => sp.id === 'calendar'));
    }
  });
  n.show();
}

// Every 20s: nudge 5 min before (and at the start of meetings with a link),
// keep the dot countdown fresh, roll over at midnight.
function calendarTick() {
  if (calLoadedDay && calLoadedDay !== dayKey()) void refreshCalendar();
  const now = Date.now();
  for (const e of visibleEvents()) {
    if (!countsForNudge(e)) continue;
    const soon = `${e.id}@${e.start}:soon`;
    const start = `${e.id}@${e.start}:start`;
    if (!nudged.has(soon) && e.start - now <= NUDGE_MIN * 60000 && e.start - now > 60000) {
      nudged.add(soon);
      nudge(e, false);
    }
    if (!nudged.has(start) && e.joinUrl && now >= e.start && now - e.start < 60000) {
      nudged.add(start);
      nudge(e, true);
    }
  }
  updateCalBadge();
}

type CalReq =
  | { op: 'get' }
  | { op: 'day'; day: number }
  | { op: 'refresh' }
  | { op: 'connect' }
  | { op: 'disconnect' }
  | { op: 'toggle'; key: string }
  | { op: 'open'; url: string }
  | { op: 'move'; id: string; title: string; start: number; end: number }
  | { op: 'edit'; id: string; title: string; start: number; end: number; guests?: string[] }
  | { op: 'add'; calendar: string; title: string; start: number; end: number; guests?: string[] }
  | { op: 'contacts'; q: string }
  | { op: 'notes'; id: string }
  | { op: 'rsvp'; id: string; title: string; response: 'accepted' | 'declined' | 'tentative' };

// Notion files a calendar meeting note as an AI Meeting Notes block inside the
// meeting's page (the database row, with the user's properties). Notion's API
// returns the block's own page. Rail doesn't use the AI block (it's hidden), so
// open the page it sits in: the last link in the top bar's breadcrumb.
const FIND_NOTE_PARENT = `new Promise((done) => {
  const t0 = Date.now();
  const norm = (t) => (t || '').replace(/\\s+/g, ' ').trim().slice(0, 24).toLowerCase();
  const dashed = (id) => id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  const step = () => {
    if (Date.now() - t0 > 8000) return done(null);
    const here = location.pathname.match(/[0-9a-f]{32}/)?.[0];
    const link = [...document.querySelectorAll('.notion-topbar a[href*="/p/"], header a[href*="/p/"]')].pop();
    const id = link?.getAttribute('href').match(/[0-9a-f]{32}/)?.[0];
    const parent = id && id !== here ? link.href : null;
    // Opened on the AI block itself: its own page is that block.
    const root = here && document.querySelector('[data-block-id="' + dashed(here) + '"]');
    if (parent && root && /meeting_note|transcription/.test(root.className)) return done(parent);
    const h1 = document.querySelector('.notion-frame h1, .notion-frame [placeholder="New page"], .notion-frame .notion-page-block');
    const db = '[class*="collection"], .notion-table-view, .notion-board-view, .notion-list-view, .notion-collection-item';
    const ai = [...document.querySelectorAll('.notion-frame [class*="notion-meeting_note"], .notion-frame [aria-label^="More transcri"]')].find((el) => !el.closest(db) && !el.querySelector(db));
    if (parent && ai && !h1) return done(parent);
    if (h1 && link) return done(parent && norm(link.textContent) === norm(h1.textContent) ? parent : null);
    setTimeout(step, 300);
  };
  step();
})`;

async function openNoteParent() {
  const wc = notion.webContents;
  if (wc.isLoading()) await new Promise<void>((r) => wc.once('did-finish-load', () => r()));
  const parent = await wc.executeJavaScript(FIND_NOTE_PARENT).catch(() => null);
  if (typeof parent === 'string' && /^https:\/\/([a-z]+\.)?notion\.(so|com)\//.test(parent)) await wc.loadURL(parent).catch(() => {});
}

// Guest addresses from the Calendar view: lowercase, valid, no repeats, at most 100.
const cleanGuests = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim().toLowerCase()).filter((x) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x) && x.length <= 320))].slice(0, 100) : []);

async function handleCal(req: CalReq): Promise<unknown> {
  switch (req.op) {
    case 'get':
      if (ncal.isConnected() && calLoadedDay !== dayKey()) await refreshCalendar();
      return calSnapshot();
    case 'refresh':
      await refreshCalendar();
      return calSnapshot();
    case 'day': {
      const d = new Date(Number(req.day));
      if (!isFinite(d.getTime())) throw new Error('That isn’t a date.');
      d.setHours(0, 0, 0, 0);
      calViewDay = d.getTime() === todayStart() ? 0 : d.getTime();
      calViewEvents = [];
      calError = null;
      await loadViewDay();
      return calSnapshot();
    }
    case 'connect':
      await ncal.connect();
      app.focus({ steal: true });
      await refreshCalendar();
      return calSnapshot();
    case 'disconnect':
      ncal.disconnect();
      await refreshCalendar();
      return calSnapshot();
    case 'toggle':
      cfg.calendarsOn = { ...cfg.calendarsOn, [req.key]: !calOn(req.key) };
      saveConfig(cfg);
      updateCalBadge();
      return calSnapshot();
    case 'open':
      if (/^https:\/\//.test(req.url)) await shell.openExternal(req.url);
      return calSnapshot();
    case 'move': {
      // Show the new time right away; the refresh confirms it.
      const e = anyCalEvent(req.id);
      if (e) { e.start = req.start; e.end = req.end; }
      calendar.webContents.send('rail:cal', calSnapshot());
      try {
        await ncal.moveEvent(req.id, req.title, req.start, req.end);
      } finally {
        await refreshCalendar();
      }
      return calSnapshot();
    }
    case 'edit': {
      const e = anyCalEvent(req.id);
      if (!e) throw new Error('That event isn’t on this day’s calendar any more.');
      const title = String(req.title ?? '').trim();
      const start = Number(req.start), end = Number(req.end);
      if (!isFinite(start) || !isFinite(end) || end <= start) throw new Error('The end has to be after the start.');
      const change: Parameters<typeof ncal.editEvent>[2] = {};
      if (title && title !== e.title) change.title = title;
      if (start !== e.start || end !== e.end) { change.start = start; change.end = end; }
      if (Array.isArray(req.guests)) {
        // Keep everyone already invited (and you) as they are; add or drop the rest.
        const want = new Set(cleanGuests(req.guests));
        const kept = e.guests.filter((g) => g.self || g.organizer || want.has(g.email));
        const added = [...want].filter((x) => !e.guests.some((g) => g.email === x));
        if (added.length || kept.length !== e.guests.length) {
          change.guests = [...kept.map((g) => ({ email: g.email, optional: g.optional })), ...added.map((email) => ({ email }))];
          if (added.length && !e.joinUrl) change.addCall = true;
        }
      }
      await ncal.editEvent(e.id, e.title, change);
      await refreshCalendar();
      return calSnapshot();
    }
    case 'add':
      await ncal.addEvent(req.calendar, req.title.trim() || 'New event', req.start, req.end, cleanGuests(req.guests));
      await refreshCalendar();
      return calSnapshot();
    case 'contacts':
      return ncal.contacts(String(req.q ?? '').slice(0, 200));
    case 'notes': {
      showNotionPage(await ncal.meetingNote(req.id));
      await openNoteParent();
      return calSnapshot();
    }
    case 'rsvp': {
      const ev = anyCalEvent(req.id);
      if (ev) ev.response = req.response;
      calendar.webContents.send('rail:cal', calSnapshot());
      try {
        await ncal.rsvp(req.id, req.title, req.response);
      } finally {
        await refreshCalendar();
      }
      return calSnapshot();
    }
  }
}

// ---------------------------------------------------------------------------
// Agents: Claude Code sessions on this Mac (see agents.ts). Hooks in
// ~/.claude/settings.json post each step to Rail; Rail answers permission
// prompts and questions when you click in the Agents space.
// ---------------------------------------------------------------------------

let agentsView: WebContentsView;
let agentsWaiting = 0;

function startAgents() {
  agentHub.start({
    dataDir: app.getPath('userData'),
    onChange: (snap) => {
      if (agentsView && !agentsView.webContents.isDestroyed()) agentsView.webContents.send('rail:agents', snap);
      const n = snap.sessions.filter((x) => x.pending).length;
      if (n !== agentsWaiting) { agentsWaiting = n; broadcast(); }
    },
    onAttention: (s) => {
      const looking = shown && win?.isVisible() && SPACES[active].id === 'agents';
      if (looking || !Notification.isSupported()) return;
      const n = new Notification({
        title: s.pending?.kind === 'question' ? `${s.project} has a question` : `${s.project} needs permission`,
        body: s.pending?.kind === 'question' ? s.pending.questions?.[0]?.question ?? '' : s.pending?.title ?? '',
        silent: false,
      });
      n.on('click', () => openAgent(s.id));
      n.show();
    },
  });
}

function openAgent(id: string) {
  if (!shown || !win.isVisible()) showRail();
  goTo(spaceIndex('agents'));
  agentsView.webContents.send('rail:agents-open', id);
}

// Brings back the app the session runs in. Editors open on its folder, which
// focuses the window that has it; terminals just come to the front.
function jumpToAgent(id: string) {
  const t = agentHub.jumpTarget(id);
  if (!t) return;
  const editor = /VS Code|Cursor|Windsurf|Zed/.test(t.host);
  const args = t.bundleId ? ['-b', t.bundleId] : ['-a', t.host === 'VS Code' ? 'Visual Studio Code' : t.host === 'iTerm' ? 'iTerm' : t.host];
  if (editor && t.cwd) args.push(t.cwd);
  execFile('open', args, (err) => { if (err) console.warn('[rail] could not jump to agent', err.message); });
}

async function handleAgents(req: AgentsReq): Promise<unknown> {
  switch (req.op) {
    case 'get': break;
    case 'connect': {
      const { response } = await dialog.showMessageBox({
        type: 'question',
        buttons: ['Connect', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
        message: 'Connect Claude Code to Rail?',
        detail:
          'Rail adds a hook to ~/.claude/settings.json (it keeps a backup next to it). At each step, Claude Code tells Rail what it\u2019s doing; ' +
          'permission prompts and questions wait for your click in Rail, or in Claude Code as usual. ' +
          'Only Rail on this Mac can hear it. If Rail isn\u2019t running, Claude Code works exactly as before. ' +
          'Sessions that are already open pick it up after a restart.',
      });
      if (response === 0) agentHub.installHooks();
      break;
    }
    case 'disconnect': agentHub.uninstallHooks(); break;
    case 'decide': agentHub.decide(req.id, req.pendingId, req.choice, req.message); break;
    case 'answer': agentHub.answer(req.id, req.pendingId, req.answers); break;
    case 'jump': jumpToAgent(req.id); break;
    case 'dismiss': agentHub.dismiss(req.id); break;
    case 'clearEnded': agentHub.clearEnded(); break;
  }
  return agentHub.snapshot();
}

type AgentsReq =
  | { op: 'get' }
  | { op: 'connect' }
  | { op: 'disconnect' }
  | { op: 'decide'; id: string; pendingId: string; choice: 'allow' | 'always' | 'deny'; message?: string }
  | { op: 'answer'; id: string; pendingId: string; answers: Record<string, string> }
  | { op: 'jump'; id: string }
  | { op: 'dismiss'; id: string }
  | { op: 'clearEnded' };

// ---------------------------------------------------------------------------
// Mail: every Gmail account in one feed (see gmail.ts). Silent: new mail only
// changes the count on the Mail tab.
// ---------------------------------------------------------------------------

let mailView: WebContentsView;
let mailUnread = 0;

function startMail() {
  gmail.start({
    isHidden: (email) => cfg.mailHidden.includes(email),
    onChange: (snap) => {
      if (mailView && !mailView.webContents.isDestroyed()) mailView.webContents.send('rail:mail', snap);
      const n = gmail.unreadTotal();
      if (n !== mailUnread) { mailUnread = n; broadcast(); }
    },
  });
  // Inbox clean-up with Claude (see mailCleanup.ts): runs in the background,
  // with a notification when Claude's suggestions are ready.
  cleanup.init({
    dataDir: app.getPath('userData'),
    onChange: (st) => { if (mailView && !mailView.webContents.isDestroyed()) mailView.webContents.send('rail:cleanup', st); },
    onReady: (st) => {
      const looking = shown && win?.isVisible() && SPACES[active].id === 'mail';
      if (looking || !Notification.isSupported()) return;
      const out = st.items.filter((x) => x.action !== 'keep').length;
      const n = new Notification({
        title: 'Inbox clean-up is ready',
        body: out ? `${st.by === 'claude' ? 'Claude' : 'Rail'} suggests clearing out ${out} sender${out === 1 ? '' : 's'}. Review before anything changes.` : 'Nothing looks like clutter.',
        silent: true,
      });
      n.on('click', () => { if (!shown || !win.isVisible()) showRail(); goTo(spaceIndex('mail')); });
      n.show();
    },
  });
}

type MailReq =
  | { op: 'get' }
  | { op: 'refresh' }
  | { op: 'setClient'; id: string; secret: string }
  | { op: 'clearClient' }
  | { op: 'connect' }
  | { op: 'remove'; email: string }
  | { op: 'toggle'; email: string }
  | { op: 'search'; q: string }
  | { op: 'open'; account: string; id: string }
  | { op: 'reply'; account: string; id: string; text: string }
  | { op: 'compose'; account: string; to: string; subject: string; text: string }
  | { op: 'archive' | 'trash'; account: string; id: string }
  | { op: 'senderCount'; account: string; email: string }
  | { op: 'block'; account: string; id: string; email: string; trashAll: boolean; unsubscribe: boolean }
  | { op: 'undo'; undo: gmail.Undo }
  | { op: 'blocked' }
  | { op: 'unblock'; account: string; filterId: string }
  | { op: 'openUrl'; url: string }
  | { op: 'cleanupGet' | 'cleanupStart' | 'cleanupApply' | 'cleanupUndo' | 'cleanupClose' }
  | { op: 'cleanupChoose'; id: string; action: cleanup.CleanupAction };

const str = (v: unknown, max = 2000) => String(v ?? '').slice(0, max);
const gid = (v: unknown) => { const s = str(v, 64); if (!/^[0-9a-zA-Z_-]+$/.test(s)) throw new Error('Bad id'); return s; };

async function handleMail(req: MailReq): Promise<unknown> {
  switch (req.op) {
    case 'get': break;
    case 'refresh': await gmail.refresh(); break;
    case 'setClient': gmail.setClient(str(req.id, 4000), str(req.secret, 200)); break;
    case 'clearClient': gmail.clearClient(); break;
    case 'connect': await gmail.connect(); break;
    case 'remove': gmail.removeAccount(str(req.email, 320)); break;
    case 'toggle': {
      const email = str(req.email, 320);
      cfg.mailHidden = cfg.mailHidden.includes(email) ? cfg.mailHidden.filter((e) => e !== email) : [...cfg.mailHidden, email];
      saveConfig(cfg);
      gmail.changed();
      break;
    }
    case 'search': return gmail.search(str(req.q, 500));
    case 'open': return gmail.open(str(req.account, 320), gid(req.id));
    case 'reply': await gmail.reply(str(req.account, 320), gid(req.id), str(req.text, 100_000)); return true;
    case 'compose': await gmail.compose(str(req.account, 320), str(req.to, 2000), str(req.subject, 500), str(req.text, 100_000)); return true;
    case 'archive': return gmail.archive(str(req.account, 320), gid(req.id));
    case 'trash': return gmail.trash(str(req.account, 320), gid(req.id));
    case 'senderCount': return (await gmail.fromSender(str(req.account, 320), str(req.email, 320))).length;
    case 'block': return gmail.block(str(req.account, 320), gid(req.id), str(req.email, 320), { trashAll: !!req.trashAll, unsubscribe: !!req.unsubscribe });
    case 'undo': {
      const u = req.undo;
      if (!u || !['archive', 'trash', 'block'].includes(u.kind) || !Array.isArray(u.ids)) throw new Error('Nothing to undo');
      const ids = u.ids.slice(0, 200).map(gid);
      const account = str(u.account, 320);
      await gmail.undo(u.kind === 'block' ? { kind: 'block', account, ids, filterId: u.filterId ? gid(u.filterId) : null } : { kind: u.kind, account, ids });
      break;
    }
    case 'blocked': return gmail.blocked();
    case 'unblock': await gmail.unblock(str(req.account, 320), gid(req.filterId)); return gmail.blocked();
    case 'openUrl': if (/^https:\/\//.test(str(req.url))) void shell.openExternal(str(req.url)); return true;
    case 'cleanupGet': return cleanup.snapshot();
    case 'cleanupStart': void cleanup.start(); return cleanup.snapshot();
    case 'cleanupChoose':
      if (!['unsubscribe', 'archive', 'keep'].includes(req.action)) throw new Error('Bad action');
      cleanup.choose(str(req.id, 400), req.action);
      return cleanup.snapshot();
    case 'cleanupApply': void cleanup.apply(); return cleanup.snapshot();
    case 'cleanupUndo': await cleanup.undoAll(); return cleanup.snapshot();
    case 'cleanupClose': cleanup.close(); return cleanup.snapshot();
  }
  return gmail.snapshot();
}

function createWindow() {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  win = new BaseWindow({
    ...dockBounds(display),
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: true,
    roundedCorners: true,
    // Frosted glass behind Rail's own spaces and bars (macOS sidebar material).
    vibrancy: 'sidebar',
    visualEffectState: 'active',
    // A side panel: the first click should act, not just focus the window.
    acceptFirstMouse: true,
    backgroundColor: CLEAR,
    show: false,
  });
  win.setAlwaysOnTop(cfg.alwaysOnTop, 'floating');

  strip = createShellView('strip');
  divider = createShellView('divider');
  meetings = createShellView('meetings');
  const claudeSpace = new View();
  claude = makeClaude();
  claudeSpace.addChildView(claude);
  claudeBar = createShellView('claudebar');
  claudeSpace.addChildView(claudeBar);
  const notionSpace = new View();
  notionSpace.addChildView(divider);
  notion = makeNotion();
  notionSpace.addChildView(notion);

  const meet = new View();
  meet.addChildView(meetings);

  slackContainer = new View();
  calendarContainer = new View();
  calendar = createShellView('calendar');
  calendarContainer.addChildView(calendar);

  const mailContainer = new View();
  mailView = createShellView('mail');
  mailContainer.addChildView(mailView);

  const agentsContainer = new View();
  agentsView = createShellView('agents');
  agentsContainer.addChildView(agentsView);

  const focusContainer = new View();
  focusView = createShellView('focus');
  focusContainer.addChildView(focusView);

  containers.push(claudeSpace, notionSpace, meet, slackContainer, mailContainer, calendarContainer, agentsContainer, focusContainer);
  win.contentView.addChildView(claudeSpace);
  win.contentView.addChildView(notionSpace);
  win.contentView.addChildView(meet);
  win.contentView.addChildView(slackContainer);
  win.contentView.addChildView(mailContainer);
  win.contentView.addChildView(calendarContainer);
  win.contentView.addChildView(agentsContainer);
  win.contentView.addChildView(focusContainer);
  win.contentView.addChildView(strip);
  wheelView = createShellView('wheel'); // the space wheel, on top of everything
  wheelView.setVisible(false);
  win.contentView.addChildView(wheelView);

  active = Math.min(cfg.activeSpace, SPACES.length - 1);
  if (SPACES[active].id === 'slack') ensureSlack();
  layout();
  win.on('resize', layout);
  win.on('blur', () => {
    clearTimeout(optionTimer);
    optionTimer = undefined;
    closeWheel();
  });
  win.show();
  focusActive();
}

async function runArcImport() {
  if (!arcInstalled()) {
    await dialog.showMessageBox({ type: 'info', message: 'Arc doesn\u2019t seem to be installed.' });
    return;
  }
  const { response } = await dialog.showMessageBox({
    type: 'question',
    buttons: ['Import', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: 'Import your Claude, Notion and Slack logins from Arc?',
    detail:
      'Rail copies only the claude.ai, Notion and Slack login cookies from Arc into its own panes. ' +
      'macOS will ask to let Rail use \u201cArc Safe Storage\u201d in your Keychain: click Allow. ' +
      'If you later log out in Arc or a login expires, run this again.',
  });
  if (response !== 0) return;

  try {
    const [c, n, sl] = await importFromArc([
      { session: session.fromPartition('persist:claude'), hosts: CLAUDE_HOSTS },
      { session: session.fromPartition('persist:notion'), hosts: NOTION_HOSTS },
      { session: session.fromPartition('persist:slack'), hosts: ['slack.com'] },
    ]);
    claude.webContents.loadURL(CLAUDE_URL);
    notion.webContents.loadURL(cfg.notionLastUrl ?? NOTION_URL);
    slack?.webContents.loadURL(SLACK_URL);
    const line = (name: string, k: number) => `${name}: ${k ? `${k} cookies` : 'no login found in Arc'}`;
    await dialog.showMessageBox({
      type: c && n && sl ? 'info' : 'warning',
      message: c || n || sl ? 'Logins imported' : 'Nothing to import',
      detail: [line('Claude', c), line('Notion', n), line('Slack', sl)].join('\n'),
    });
  } catch (err) {
    const msg = (err as Error).message;
    await dialog.showMessageBox({
      type: 'error',
      message: 'Couldn\u2019t import from Arc',
      detail: /SecKeychain|could not be found|user canceled|exit code/i.test(msg)
        ? 'Rail wasn\u2019t allowed to read Arc\u2019s Keychain entry. Try again and click Allow.'
        : msg,
    });
  }
}

function buildMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'Rail',
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { label: 'Import Logins from Arc\u2026', click: () => void runArcImport() },
          {
            label: 'Hold Option for Space Wheel',
            type: 'checkbox',
            checked: cfg.wheelOption,
            click: (item) => { cfg.wheelOption = item.checked; saveConfig(cfg); },
          },
          {
            label: 'Open Notion Links in Rail',
            type: 'checkbox',
            enabled: app.isPackaged,
            checked: app.isPackaged && app.isDefaultProtocolClient('notion'),
            click: (item) => {
              if (item.checked) app.setAsDefaultProtocolClient('notion');
              else app.removeAsDefaultProtocolClient('notion');
            },
          },
          {
            label: 'Open at Login',
            type: 'checkbox',
            enabled: app.isPackaged,
            checked: app.isPackaged && app.getLoginItemSettings().openAtLogin,
            click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
          },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      { role: 'editMenu' },
      { role: 'windowMenu' },
    ]),
  );
}

// ---------------------------------------------------------------------------
// Fireflies (Space 2)
// ---------------------------------------------------------------------------

type FFReq =
  | { op: 'status' }
  | { op: 'setKey'; key: string }
  | { op: 'clearKey' }
  | { op: 'list'; search?: string }
  | { op: 'detail'; id: string }
  | { op: 'copy'; id: string; what: 'transcript' | 'link' | 'summary' }
  | { op: 'download'; id: string; format: 'md' | 'txt' }
  | { op: 'claude'; id: string }
  | { op: 'audio'; id: string }
  | { op: 'menu'; id: string }
  | { op: 'active' }
  | { op: 'openUrl'; url: string }
  | { op: 'live'; id: string }
  | { op: 'liveCopy'; id: string; title: string }
  | { op: 'liveClaude'; id: string; title: string };

function ffKey() {
  const key = getSecret('fireflies');
  if (!key) throw new ff.FirefliesError('No Fireflies API key yet.', true);
  return key;
}

async function handleFF(req: FFReq): Promise<unknown> {
  switch (req.op) {
    case 'status':
      return { hasKey: !!getSecret('fireflies') };
    case 'setKey': {
      const key = req.key.trim();
      await ff.validateKey(key);
      setSecret('fireflies', key);
      ff.clearCache();
      return { hasKey: true };
    }
    case 'clearKey':
      setSecret('fireflies', null);
      ff.clearCache();
      return { hasKey: false };
    case 'list':
      return ff.listMeetings(ffKey(), req.search);
    case 'detail':
      return ff.getMeeting(ffKey(), req.id);
    case 'openUrl':
      if (/^https:\/\//.test(req.url)) shell.openExternal(req.url);
      return { done: 'opened' };
    case 'active':
      return ff.activeMeetings(ffKey());
    case 'live':
      return { sentences: await ff.liveTranscript(ffKey(), req.id) };
    case 'liveCopy':
    case 'liveClaude': {
      const sentences = await ff.liveTranscript(ffKey(), req.id);
      if (!sentences?.length) throw new Error('Nothing transcribed yet.');
      if (req.op === 'liveCopy') {
        clipboard.writeText(ff.liveText(req.title, sentences));
        return { done: 'copied' };
      }
      return { done: await sendToClaude(ff.liveClaudePrompt(req.title, sentences)) };
    }
    case 'audio':
      return { url: await ff.getAudioUrl(ffKey(), req.id) };
    case 'menu': {
      // Native dropdown of the less-used actions; runs the pick and returns its result.
      const pick = await new Promise<string | null>((resolve) => {
        const item = (label: string, id: string) => ({ label, click: () => resolve(id) });
        Menu.buildFromTemplate([
          item('Copy transcript', 'copy:transcript'),
          item('Copy summary', 'copy:summary'),
          item('Copy link', 'copy:link'),
          { type: 'separator' },
          item('Download .md', 'download:md'),
          item('Download .txt', 'download:txt'),
          { type: 'separator' },
          item('Open in Fireflies', 'open'),
        ]).popup({ window: win, callback: () => setTimeout(() => resolve(null), 100) });
      });
      if (!pick) return { done: null };
      const [verb, arg] = pick.split(':');
      if (verb === 'copy') return { ...(await handleFF({ op: 'copy', id: req.id, what: arg as 'transcript' })) as object, what: arg };
      if (verb === 'download') return { ...(await handleFF({ op: 'download', id: req.id, format: arg as 'md' })) as object, what: arg };
      const m = await ff.getMeeting(ffKey(), req.id);
      shell.openExternal(m.transcript_url);
      return { done: 'opened' };
    }
    case 'copy': {
      const m = await ff.getMeeting(ffKey(), req.id);
      clipboard.writeText(
        req.what === 'link' ? m.transcript_url : req.what === 'summary' ? ff.summaryMarkdown(m) : ff.transcriptText(m),
      );
      return { done: 'copied' };
    }
    case 'download': {
      const m = await ff.getMeeting(ffKey(), req.id);
      const file = ff.saveMeeting(m, req.format);
      shell.showItemInFolder(file);
      return { done: 'saved', file };
    }
    case 'claude': {
      const m = await ff.getMeeting(ffKey(), req.id);
      return { done: await sendToClaude(ff.claudePrompt(m)) };
    }
  }
}

// Copy, slide to Work, focus Claude's composer and paste. If the composer
// can't be found (claude.ai changed), the text is still on the clipboard.
async function sendToClaude(text: string): Promise<'pasted' | 'copied'> {
  clipboard.writeText(text);
  goTo(spaceIndex('claude'));
  await new Promise((r) => setTimeout(r, SLIDE_MS + 80));
  const wc = claude.webContents;
  wc.focus();
  const focused = await wc
    .executeJavaScript(`(() => {
      const el = document.querySelector('.ProseMirror[contenteditable="true"]')
        || document.querySelector('[contenteditable="true"]');
      if (!el) return false;
      el.focus();
      return document.activeElement === el;
    })()`)
    .catch(() => false);
  if (!focused) return 'copied';
  wc.paste();
  return 'pasted';
}

function allowedPermissions(ses: Electron.Session, extra: string[] = []) {
  // Microphone for Claude voice and Slack huddles; clipboard for copy buttons.
  // Nothing else: no site gets notifications.
  const ok = new Set(['media', 'display-capture', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen', ...extra]);
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(ok.has(permission)));
  allowScreenShare(ses);
}

// Screen sharing and screen recording (Slack huddles and clips, Claude, Notion).
// Electron refuses every getDisplayMedia() request unless the app hands it a
// source, so Rail shows a small native menu: a screen or a window.
function allowScreenShare(ses: Electron.Session) {
  ses.setDisplayMediaRequestHandler((_req, cb) => {
    let done = false;
    const answer = (r: Parameters<typeof cb>[0]) => { if (!done) { done = true; cb(r); } };
    void (async () => {
      const status = systemPreferences.getMediaAccessStatus('screen');
      let sources: Electron.DesktopCapturerSource[] = [];
      try {
        sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
      } catch { /* no permission yet */ }
      if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
        answer({});
        // First time, macOS shows its own prompt; Rail explains only when it was already off.
        if (status === 'denied' || status === 'restricted') screenPermissionHelp();
        return;
      }
      const screens = sources.filter((s) => s.id.startsWith('screen:'));
      const windows = sources.filter((s) => s.id.startsWith('window:') && s.name && !/^Rail$/.test(s.name)).slice(0, 24);
      if (!screens.length && !windows.length) { answer({}); screenPermissionHelp(); return; }
      const pick = (s: Electron.DesktopCapturerSource) => answer({ video: s });
      const menu = Menu.buildFromTemplate([
        { label: 'Share your screen', enabled: false },
        ...screens.map((s, i) => ({ label: screens.length > 1 ? `🖥  Screen ${i + 1}` : '🖥  Entire screen', click: () => pick(s) })),
        ...(windows.length ? [{ type: 'separator' as const }, { label: 'Or one window', enabled: false }] : []),
        ...windows.map((s) => ({ label: `▢  ${s.name.length > 48 ? s.name.slice(0, 47) + '…' : s.name}`, click: () => pick(s) })),
        { type: 'separator' },
        { label: 'Cancel', click: () => answer({}) },
      ]);
      menu.popup({ window: win, callback: () => setTimeout(() => answer({}), 250) });
    })();
  });
}

function pressKey(wc: WebContents, keyCode: string, modifiers: string[] = []) {
  const m = modifiers as Electron.KeyboardInputEvent['modifiers'];
  wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers: m });
  wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers: m });
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Open a Slack conversation through Slack's ⌘K switcher: type the name, wait
// for the results to settle, arrow down to the one with this id, press Enter.
// With no id, run Slack's search for the text instead.
async function slackJump(query: string, id: string) {
  const wc = slack?.webContents;
  if (!wc || !query) return false;
  wc.focus();
  pressKey(wc, 'K', ['meta']);
  await pause(250);
  wc.insertText(query);
  if (!id) { await pause(500); pressKey(wc, 'Return'); return true; }
  const opts = `[...document.querySelectorAll('.c-search_autocomplete [role=option]')]`;
  let last = '';
  let steady = 0;
  for (let i = 0; i < 30; i++) {
    await pause(120);
    const sig: string = await wc.executeJavaScript(`${opts}.map(o => o.dataset.id || '').join(',')`).catch(() => '');
    steady = sig && sig === last ? steady + 1 : 0;
    last = sig;
    if (steady >= 2 && sig.split(',').includes(id)) break;
  }
  if (!last.split(',').includes(id)) return false; // leave Slack's results open to pick from
  for (let i = 0; i < 16; i++) {
    const cur: string = await wc.executeJavaScript(`(${opts}.find(o => o.getAttribute('aria-selected') === 'true')?.dataset.id) || ''`).catch(() => '');
    if (cur === id) { pressKey(wc, 'Return'); return true; }
    pressKey(wc, 'Down');
    await pause(50);
  }
  return false;
}

let permissionHelpShown = 0;
function screenPermissionHelp() {
  if (Date.now() - permissionHelpShown < 4000) return;
  permissionHelpShown = Date.now();
  void dialog.showMessageBox({
    type: 'info',
    message: 'Rail needs Screen Recording permission',
    detail:
      'To share your screen in a huddle or record a clip, turn on Rail in System Settings → Privacy & Security → Screen & System Audio Recording, then quit and reopen Rail.\n\n' +
      'If Rail is already on there, turn it off and on again: each new build of Rail needs it re-approved.',
    buttons: ['Open System Settings', 'Not now'],
    defaultId: 0,
  }).then(({ response }) => {
    if (response === 0) void shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showRail());

  app.whenReady().then(() => {
    cfg = loadConfig();

    allowedPermissions(session.fromPartition('persist:claude'));
    allowedPermissions(session.fromPartition('persist:notion'));
    allowedPermissions(session.fromPartition('persist:slack')); // no notifications: Slack stays silent in Rail
    session.fromPartition('persist:slack').setPermissionCheckHandler((_wc, permission) => permission !== 'notifications');

    // Chess puzzles for the Focus space, from Lichess's public puzzle API
    // (no account; nothing is sent but the difficulty).
    ipcMain.handle('puzzle', async (e, difficulty: string) => {
      if (!shellIds.has(e.sender.id)) return { ok: false, error: 'Not allowed' };
      const d = ['easiest', 'easier', 'normal', 'harder', 'hardest'].includes(difficulty) ? difficulty : 'normal';
      try {
        const res = await fetch(`https://lichess.org/api/puzzle/next?difficulty=${d}`, { headers: { Accept: 'application/json' } });
        if (!res.ok) return { ok: false, error: res.status === 429 ? 'Lichess asked to slow down. Try again in a minute.' : `Lichess error (${res.status}).` };
        const j = await res.json();
        return { ok: true, data: { id: j.puzzle.id, fen: j.puzzle.fen, solution: j.puzzle.solution, rating: j.puzzle.rating, themes: j.puzzle.themes ?? [], lastMove: j.puzzle.lastMove ?? null } };
      } catch {
        return { ok: false, error: 'Can’t reach Lichess. Check your connection.' };
      }
    });
    ipcMain.handle('focus', (e, req: focusTimer.FocusReq) => {
      if (!shellIds.has(e.sender.id)) return null;
      return focusTimer.handle(req);
    });
    ipcMain.handle('cal', async (e, req: CalReq) => {
      if (!shellIds.has(e.sender.id)) return { ok: false, error: 'Not allowed' };
      try {
        return { ok: true, data: await handleCal(req) };
      } catch (err) {
        const c = err instanceof ncal.CalError ? err : null;
        // Debug builds only (opt-in port): include Notion's raw reply for a failed note lookup.
        const detail = process.env.RAIL_DEBUG_PORT && req.op === 'notes' ? ncal.lastNoteReply.slice(0, 4000) : undefined;
        return { ok: false, error: (err as Error).message, needsSignIn: c?.needsSignIn ?? false, detail };
      }
    });

    ipcMain.handle('agents', async (e, req: AgentsReq) => {
      if (!shellIds.has(e.sender.id)) return { ok: false, error: 'Not allowed' };
      try {
        return { ok: true, data: await handleAgents(req) };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    });

    ipcMain.handle('mail', async (e, req: MailReq) => {
      if (!shellIds.has(e.sender.id)) return { ok: false, error: 'Not allowed' };
      try {
        return { ok: true, data: await handleMail(req) };
      } catch (err) {
        return { ok: false, error: (err as Error).message, needsSignIn: err instanceof gmail.MailError ? err.needsSignIn : false };
      }
    });

    ipcMain.on('rail:cmd', (e, cmd: Cmd) => {
      if (!shellIds.has(e.sender.id)) return; // only Rail's own UI may send commands
      handleCmd(cmd);
    });
    ipcMain.handle('ff', async (e, req: FFReq) => {
      if (!shellIds.has(e.sender.id)) return { ok: false, error: 'Not allowed' };
      try {
        return { ok: true, data: await handleFF(req) };
      } catch (err) {
        const fe = err instanceof ff.FirefliesError ? err : null;
        return { ok: false, error: (err as Error).message, auth: fe?.auth ?? false };
      }
    });
    // Slack quick switcher (src/preload/slackSwitcher.ts): open a conversation
    // or a Slack view with real keypresses in Slack's own ⌘K switcher.
    ipcMain.handle('rail:slack-jump', (e, req: { query: string; id: string }) => {
      if (!slack || e.sender !== slack.webContents) return false;
      return slackJump(String(req?.query ?? '').slice(0, 120), String(req?.id ?? '').slice(0, 40));
    });
    ipcMain.on('rail:slack-action', (e, a: string) => {
      if (!slack || e.sender !== slack.webContents) return;
      const keys: Record<string, [string, string[]]> = {
        activity: ['M', ['meta', 'shift']],
        unreads: ['A', ['meta', 'shift']],
        threads: ['T', ['meta', 'shift']],
        compose: ['N', ['meta']],
      };
      const k = keys[a];
      if (k) { slack.webContents.focus(); pressKey(slack.webContents, k[0], k[1]); }
    });

    ipcMain.on('rail:wheel', (_e, sig: string) => {
      if (sig === 'down') { if (wheel) wheelClick(); else openWheel('mouse'); }
      else if (sig === 'up') { if (wheel?.via === 'mouse') wheelRelease(); }
      else if (sig === 'altclick') { clearTimeout(optionTimer); optionTimer = undefined; }
    });
    ipcMain.on('rail:swipe', (_e, dir: number) => {
      if (dir === 1 || dir === -1) goTo(active + dir);
    });

    // The installed app opens at login by default (once; the menu toggles it).
    if (app.isPackaged && !cfg.loginItemInitialized) {
      app.setLoginItemSettings({ openAtLogin: true });
      cfg.loginItemInitialized = true;
      saveConfig(cfg);
    }

    // Notion links (Notion Calendar's "Open meeting note", notion:// links
    // elsewhere) open in Rail's Notion pane. Set once; the Rail menu toggles it.
    if (app.isPackaged && !cfg.notionLinksInitialized) {
      app.setAsDefaultProtocolClient('notion');
      cfg.notionLinksInitialized = true;
      saveConfig(cfg);
    }

    focusTimer.init((snap) => focusView?.webContents.send('rail:focus', snap), focusDone);
    buildMenu();
    createWindow();
    startAgents();
    startMail();
    ready = true;
    void refreshCalendar();
    setInterval(() => void refreshCalendar(), 5 * 60 * 1000);
    setInterval(calendarTick, 20 * 1000);
    powerMonitor.on('resume', () => { void refreshCalendar(); focusTimer.resume(); void gmail.refresh(); });
    if (pendingNotionLink) {
      const link = pendingNotionLink;
      pendingNotionLink = null;
      setTimeout(() => openNotionLink(link), 300);
    }

    screen.on('display-added', redock);
    screen.on('display-removed', redock);
    screen.on('display-metrics-changed', redock);

    if (!globalShortcut.register(HOTKEY, () => (shown && win.isVisible() ? hideRail() : showRail()))) {
      console.warn(`[rail] could not register ${HOTKEY}`);
    }

    app.on('activate', () => { if (!shown) showRail(); });
  });

  app.on('before-quit', () => { quitting = true; });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    if (cfg) saveConfig(cfg, true);
  });

  // Rail lives until ⌘Q; closing a sign-in popup must not quit it.
  app.on('window-all-closed', () => {});
}
