import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import { parseVTT } from './vtt-parser.js';
import { cuesToSegments, cueToSegments } from './titling-engine.js';
import { CasparClient } from './caspar-client.js';
import { createOSCTimeSource } from './osc-time-source.js';
import { createAirboxWatcher } from './pollABOX.js';

const GAP_BEFORE_CLEAR_S = 2;
const TICK_MS = 100;
const HTTP_PORT = (parseInt(process.env.HTTP_PORT, 10) || 8080);
/** Optional shared secret; when set, every HTTP request must send "Authorization: Bearer <token>". */
const HTTP_TOKEN = process.env.HTTP_TOKEN || '';
/** Realtime cues have no known duration, so pages of a too long text advance at this reading speed. */
const REALTIME_CHARS_PER_S = 15;
/** Clear a realtime cue this long after its last page appeared, in case the client never clears it. */
const REALTIME_MAX_CUE_MS = 30000;
/** OSC time unchanged for this long means the file is not playing (paused, or playout left the file). */
const OSC_STALE_MS = 2000;
const SUBTITLE_ROOT = process.env.SUBTITLE_ROOT || '';
const MEDIA_ROOT = process.env.MEDIA_ROOT || '';
const SUBTITLE_ROOT_NORM = SUBTITLE_ROOT.replace(/[\\/]+$/, '');
const MEDIA_ROOT_NORM = MEDIA_ROOT.replace(/[\\/]+$/, '');

/** @type {{ start: number, end: number, lines: string[] }[]} */
let segments = [];
let lastShownSegmentIndex = -1;
let tickTimer = null;

/** True while a realtime cue is displayed. VTT titling has priority, see vttHasPriority(). */
let realtimeActive = false;
let realtimeTimers = [];

/** Last seen OSC time and when it last changed (Date.now()), to detect a stopped clock. */
let lastOscTime = null;
let lastOscChangeWall = 0;

/** "osc" = time from CasparCG OSC; "autonomous" = local clock from startAt (seconds in VTT) */
let timeMode = 'osc';
/** When timeMode === 'autonomous': VTT time at which we started (seconds). */
let autonomousStartAt = 0;
/** When timeMode === 'autonomous': wall-clock ms when we started (Date.now()). */
let autonomousStartWall = 0;

const caspar = new CasparClient({
  host: process.env.CASPAR_HOST || 'localhost',
  port: parseInt(process.env.CASPAR_PORT, 10) || 5250,
  channelLayer: process.env.CASPAR_CHANNEL_LAYER || '1-301',
});

const oscTime = createOSCTimeSource({
  port: parseInt(process.env.OSC_PORT, 10) || 6250,
});

const AUTO_SOURCE = process.env.AUTO_SOURCE || 'osc'; // "osc" (default) or "airbox"

/**
 * Map a media file path (from OSC) to a candidate VTT subtitle path.
 * Example:
 *   MEDIA_ROOT=/mnt/Video
 *   SUBTITLE_ROOT=/mnt/s1/video
 *   media: /mnt/Video/SeriesXY/SeriesXY_S01E01.MXF
 *   -> /mnt/s1/video/SeriesXY/subtitles/SeriesXY_S01E01.vtt
 *
 * Must also work with deeper paths:
 *   media: /mnt/Video/SeriesXY/S01/SeriesXY_S01E01.MXF
 *   -> /mnt/s1/video/SeriesXY/S01/subtitles/SeriesXY_S01E01.vtt
 */
function mapMediaPathToVtt(mediaPath) {
  if (!SUBTITLE_ROOT_NORM || !MEDIA_ROOT_NORM) return null;
  if (typeof mediaPath !== 'string' || !mediaPath) return null;
  const normPath = mediaPath.replace(/\\/g, '/');
  const normMediaRoot = MEDIA_ROOT_NORM.replace(/\\/g, '/');
  if (!normPath.startsWith(normMediaRoot)) return null;

  let rel = normPath.slice(normMediaRoot.length);
  if (rel.startsWith('/')) rel = rel.slice(1);

  const parts = rel.split('/').filter(Boolean);
  if (parts.length < 1) return null;
  const filename = parts[parts.length - 1];
  const base = filename.replace(/\.[^.]+$/, '');
  if (!base) return null;
  const relDir = parts.slice(0, -1).join('/');
  const dirPart = relDir ? `/${relDir}` : '';
  return `${SUBTITLE_ROOT_NORM}${dirPart}/subtitles/${base}.vtt`;
}

let lastAutoVttPath = null;
let currentVttPath = null;
let currentVttIsAuto = false;

/**
 * Common auto-titling logic for both OSC and AirBOX sources.
 *
 * @param {string} mediaPath
 * @param {{ timeMode: 'osc' | 'autonomous', startAt?: number }} options
 */
async function handleAutoTitlingForMedia(mediaPath, options) {
  const vttPath = mapMediaPathToVtt(mediaPath);
  if (!vttPath) {
    if (currentVttIsAuto) {
      stopTitling();
      lastAutoVttPath = null;
      currentVttPath = null;
      currentVttIsAuto = false;
      console.log('[AutoTitling] Stopped titling (no mapping for media)', mediaPath);
    }
    return;
  }
  if (vttPath === lastAutoVttPath) return;
  try {
    await fs.access(vttPath);
  } catch {
    if (currentVttIsAuto) {
      stopTitling();
      lastAutoVttPath = null;
      currentVttPath = null;
      currentVttIsAuto = false;
      console.log('[AutoTitling] Stopped titling (no subtitles for media)', mediaPath);
    }
    return;
  }
  try {
    const result = await loadVTT(vttPath, {
      timeMode: options.timeMode,
      startAt: typeof options.startAt === 'number' ? options.startAt : undefined,
    });
    lastAutoVttPath = vttPath;
    currentVttPath = vttPath;
    currentVttIsAuto = true;
    console.log(
      '[AutoTitling] Loaded subtitles from',
      vttPath,
      'for media',
      mediaPath,
      '- timeMode:',
      result.timeMode,
      'startAt:',
      result.startAt,
      'cues:',
      result.cues
    );
  } catch (err) {
    console.error('[AutoTitling] Failed to load subtitles for', mediaPath, 'from', vttPath, '-', err.message);
  }
}

let airboxWatcher = null;

// Auto titling from OSC file path
if (AUTO_SOURCE === 'osc' && typeof oscTime.onFileChange === 'function') {
  oscTime.onFileChange(async (mediaPath) => {
    await handleAutoTitlingForMedia(mediaPath, { timeMode: 'osc' });
  });
}

// Auto titling from AirBOX via pollABOX (autonomous timing)
if (AUTO_SOURCE === 'airbox') {
  airboxWatcher = createAirboxWatcher();
  airboxWatcher.onFileChange(async ({ mediaPath, elapsed }) => {
    const startAt = typeof elapsed === 'number' && Number.isFinite(elapsed) ? elapsed : 0;
    await handleAutoTitlingForMedia(mediaPath, {
      timeMode: 'autonomous',
      startAt,
    });
  });
}

function startTitling() {
  if (tickTimer) return;
  tickTimer = setInterval(tick, TICK_MS);
}

function stopTitling() {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  lastShownSegmentIndex = -1;
  // Auto titling may stop at any time; it must not clear a realtime cue
  if (!realtimeActive) caspar.clearTitle();
  currentVttPath = null;
  currentVttIsAuto = false;
}

/**
 * Display text immediately, until the next realtime cue, clearRealtime(), VTT takeover or timeout.
 * @param {string} text - non-blank text
 * @returns {number} number of pages the text was split into
 */
function showRealtime(text) {
  realtimeTimers.forEach(clearTimeout);
  text = text.normalize('NFC'); // the encoder only knows precomposed Czech letters
  const pages = cueToSegments({ start: 0, end: text.length / REALTIME_CHARS_PER_S, text });
  realtimeActive = true;
  lastShownSegmentIndex = -1; // any VTT title left on screen is replaced
  caspar.sendTitle(pages[0].lines);
  realtimeTimers = pages
    .slice(1)
    .map((page) => setTimeout(() => caspar.sendTitle(page.lines), page.start * 1000));
  realtimeTimers.push(setTimeout(clearRealtime, pages.at(-1).start * 1000 + REALTIME_MAX_CUE_MS));
  return pages.length;
}

/** Clear the realtime cue, if any. */
function clearRealtime() {
  realtimeTimers.forEach(clearTimeout);
  realtimeTimers = [];
  // Without a realtime cue, leave a title shown by running VTT titling alone
  if (realtimeActive || !tickTimer) caspar.clearTitle();
  realtimeActive = false;
}

function getCurrentTime() {
  if (timeMode === 'autonomous') {
    return autonomousStartAt + (Date.now() - autonomousStartWall) / 1000;
  }
  return oscTime.getTime();
}

/** Whether the OSC clock has stopped. Always false in autonomous mode. */
function isClockStale() {
  if (timeMode !== 'osc') return false;
  const t = oscTime.getTime();
  if (t !== lastOscTime) {
    lastOscTime = t;
    lastOscChangeWall = Date.now();
  }
  return Date.now() - lastOscChangeWall > OSC_STALE_MS;
}

/** VTT titling wins over realtime cues (also in gaps) while its clock runs and it has cues left. */
function vttHasPriority() {
  if (!tickTimer || isClockStale()) return false;
  const t = getCurrentTime();
  return t != null && segments.some((s) => s.end > t);
}

function tick() {
  if (isClockStale()) return; // nothing new to show; also keeps a frozen cue from returning after a realtime one
  if (realtimeActive && vttHasPriority()) clearRealtime();
  const t = getCurrentTime();
  if (t == null) return; // OSC mode and no time yet

  if (!segments.length) {
    if (lastShownSegmentIndex >= 0) {
      caspar.clearTitle();
      lastShownSegmentIndex = -1;
    }
    return;
  }

  let currentIndex = -1;
  for (let i = 0; i < segments.length; i++) {
    if (t >= segments[i].start && t < segments[i].end) {
      currentIndex = i;
      break;
    }
  }

  if (currentIndex >= 0) {
    if (currentIndex !== lastShownSegmentIndex) {
      const seg = segments[currentIndex];
      caspar.sendTitle(seg.lines);
      lastShownSegmentIndex = currentIndex;
    }
    return;
  }

  // Not inside any segment: check if we just left one and whether to clear
  const nextSegmentStart = segments.find((s) => s.start > t)?.start;
  const gapToNext = nextSegmentStart != null ? nextSegmentStart - t : Infinity;
  if (lastShownSegmentIndex >= 0) {
    if (gapToNext > GAP_BEFORE_CLEAR_S) {
      caspar.clearTitle();
      lastShownSegmentIndex = -1;
    }
  }
}

/**
 * @param {string} vttPath
 * @param {{ timeMode?: 'osc' | 'autonomous', startAt?: number }} options
 */
async function loadVTT(vttPath, options = {}) {
  const content = await fs.readFile(vttPath, 'utf-8');
  const cues = parseVTT(content);
  segments = cuesToSegments(cues);
  lastShownSegmentIndex = -1;
  lastOscTime = null;
  lastOscChangeWall = Date.now();

  timeMode = options.timeMode === 'autonomous' ? 'autonomous' : 'osc';
  if (timeMode === 'autonomous') {
    autonomousStartAt = typeof options.startAt === 'number' ? options.startAt : 0;
    autonomousStartWall = Date.now();
  }

  startTitling();
  currentVttPath = vttPath;
  currentVttIsAuto = false;
  return { cues: cues.length, segments: segments.length, timeMode, startAt: timeMode === 'autonomous' ? autonomousStartAt : undefined };
}

function isAuthorized(req) {
  if (!HTTP_TOKEN) return true;
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const hash = (value) => createHash('sha256').update(value).digest();
  return timingSafeEqual(hash(token), hash(HTTP_TOKEN));
}

/**
 * Read the cue text from a realtime request with JSON body { "text": "..." }.
 * @returns {Promise<string>}
 */
async function readRealtimeText(req) {
  req.setEncoding('utf8'); // keeps multi-byte characters split between chunks intact
  let body = '';
  for await (const chunk of req) body += chunk;
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new Error('Invalid JSON');
  }
  if (typeof data?.text !== 'string') throw new Error('Missing text');
  return data.text;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '', `http://${req.headers.host}`);
  res.setHeader('Content-Type', 'application/json');

  if (!isAuthorized(req)) {
    res.statusCode = 401;
    res.setHeader('WWW-Authenticate', 'Bearer');
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/realtime') {
    try {
      const text = await readRealtimeText(req);
      if (text.trim() && vttHasPriority()) {
        res.end(JSON.stringify({ ok: true, displayed: false, message: 'Ignored, VTT titling is running' }));
      } else if (text.trim()) {
        res.end(JSON.stringify({ ok: true, displayed: true, pages: showRealtime(text) }));
      } else {
        clearRealtime();
        res.end(JSON.stringify({ ok: true, message: 'Realtime title cleared' }));
      }
    } catch (err) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (req.method === 'DELETE' && url.pathname === '/realtime') {
    clearRealtime();
    res.end(JSON.stringify({ ok: true, message: 'Realtime title cleared' }));
    return;
  }

  if (req.method === 'POST' && (url.pathname === '/titling' || url.pathname === '/titling/')) {
    let body = '';
    for await (const chunk of req) body += chunk;
    let data;
    try {
      data = JSON.parse(body || '{}');
    } catch {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 'Invalid JSON' }));
      return;
    }
    const vttPath = data.vttPath ?? data.path;
    if (!vttPath || typeof vttPath !== 'string') {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 'Missing vttPath' }));
      return;
    }
    const timeModeOpt = data.timeMode;
    const startAt = data.startAt;
    if (timeModeOpt !== undefined && timeModeOpt !== 'osc' && timeModeOpt !== 'autonomous') {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 'timeMode must be "osc" or "autonomous"' }));
      return;
    }
    try {
      const result = await loadVTT(vttPath, {
        timeMode: timeModeOpt,
        startAt: typeof startAt === 'number' ? startAt : undefined,
      });
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (err) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if ((req.method === 'POST' || req.method === 'DELETE') && url.pathname === '/titling/stop') {
    clearRealtime();
    stopTitling();
    res.statusCode = 200;
    res.end(JSON.stringify({ ok: true, message: 'Titling stopped, title cleared' }));
    return;
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ error: 'Not found' }));
});

caspar.connect();
server.listen(HTTP_PORT, () => {
  console.log('VTT-to-OP47 API listening on http://localhost:' + HTTP_PORT);
  console.log('  POST /titling     body: { "vttPath": "...", "timeMode": "osc"|"autonomous", "startAt": 0 }');
  console.log('  POST /titling/stop  or  DELETE /titling/stop  to stop and clear');
  console.log('  POST /realtime      body: { "text": "..." }  to display text now, empty text to clear');
  console.log('  HTTP auth:', HTTP_TOKEN ? 'Bearer token required' : 'disabled (set HTTP_TOKEN to enable)');
});

process.on('SIGINT', () => {
  clearRealtime();
  stopTitling();
  oscTime.close();
  if (airboxWatcher) airboxWatcher.stop();
  caspar.disconnect();
  server.close();
  process.exit(0);
});
