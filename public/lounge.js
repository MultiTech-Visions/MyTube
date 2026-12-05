/**
 * Browser-side Lounge remote session.
 *
 * Owns the channel bookkeeping (sid / gsessionid / aid / rid / ofs), keeps the
 * event stream open, recovers from the usual failures (expired lounge token,
 * dead session id, closed long-poll) and exposes the TV's player state.
 *
 * Events dispatched (CustomEvent, see `detail`):
 *   'status'   connection status changed       { status, detail }
 *   'player'   player state changed            (read remote.player / remote.ad)
 *   'tvqueue'  the TV reported its playlist    (read remote.tvQueue)
 *   'devices'  loungeStatus arrived            (read remote.screenName)
 *   'ad'       ad phase changed                { phase: 'start' | 'skippable' | 'end' }
 *   'error'    a recoverable error happened    { error }
 */
import { api, ApiError } from './api.js';
import { log, eventData } from './debug.js';

const DPAD_KEYS = new Set(['UP', 'DOWN', 'LEFT', 'RIGHT', 'ENTER', 'BACK']);
const QUEUE_COMMANDS = new Set(['addVideo', 'insertVideo', 'removeVideo', 'setPlaylist', 'stopVideo']);

export const PLAYER_STATE = { STOPPED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5, AD: 1081, AD_SKIPPED: 1082 };

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export class Remote extends EventTarget {
  /**
   * @param {object} o
   * @param {string} o.deviceId            stable id for this phone
   * @param {() => string} o.getDeviceName  name shown on the TV
   * @param {() => object|null} o.getScreen { screenId, loungeToken, name, expiration } or null
   * @param {(screen: object) => void} o.setScreen persist a refreshed token
   */
  constructor({ deviceId, getDeviceName, getScreen, setScreen, getAds, getQueue }) {
    super();
    this.getAds = getAds;
    this.getQueue = getQueue || (() => []);
    this.deviceId = deviceId;
    this.getDeviceName = getDeviceName;
    this.getScreen = getScreen;
    this.setScreen = setScreen;

    this.status = 'disconnected';
    this.statusDetail = '';
    this.session = null;
    this.screenName = '';
    this.player = this._emptyPlayer();
    this.ad = this._emptyAd();
    this.tvQueue = { listId: null, videoIds: [], currentIndex: -1 };

    this._generation = 0;
    this._loopId = 0;
    /** Optimistic seek: { target, until } — stale TV reports are ignored until the TV catches up. */
    this._seekHold = null;
    this._seekInFlight = false;
    this._seekNext = null;
    this._streamAbort = null;
    this._chain = Promise.resolve();
  }

  _emptyPlayer() {
    return {
      videoId: null,
      currentTime: 0,
      duration: 0,
      state: PLAYER_STATE.STOPPED,
      listId: null,
      currentIndex: -1,
      updatedAt: Date.now(),
      hasPrevious: false,
      hasNext: false,
      autoplayMode: null,
      volume: null,
      muted: null,
      upNextVideoId: null,
    };
  }

  get connected() {
    return this.status === 'connected';
  }

  _emptyAd() {
    return { active: false, skipEnabled: false, title: '', adVideoId: null, duration: 0, adTime: 0, adAt: 0 };
  }

  /** Seconds the current ad has been playing, from the TV's last report plus wall clock. */
  adElapsed() {
    if (!this.ad.active) return 0;
    return this.ad.adTime + (Date.now() - this.ad.adAt) / 1000;
  }

  _emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  _setStatus(status, detail = '') {
    this.status = status;
    this.statusDetail = detail;
    log('status', `${status}${detail ? ` — ${detail}` : ''}`);
    this._emit('status', { status, detail });
  }

  // ---------------------------------------------------------------------------
  // Connection lifecycle
  // ---------------------------------------------------------------------------

  /** Pairs with a 12-digit code and stores the screen. Does not connect. */
  async pair(code) {
    const screen = await api('/api/lounge/pair', { method: 'POST', body: { code } });
    this.setScreen(screen);
    return screen;
  }

  async _refreshToken() {
    const screen = this.getScreen();
    if (!screen) throw new Error('No TV is paired');
    const fresh = await api('/api/lounge/refresh', { method: 'POST', body: { screenId: screen.screenId } });
    this.setScreen({ ...screen, loungeToken: fresh.loungeToken, expiration: fresh.expiration });
  }

  /** Opens the channel to the paired TV and starts listening for events. */
  async connect() {
    const screen = this.getScreen();
    if (!screen) throw new Error('No TV is paired yet. Enter the TV code first.');
    this._generation += 1;
    const gen = this._generation;
    this._abortStream();
    this._setStatus('connecting');
    try {
      await this._bind(gen);
    } catch (e) {
      if (gen === this._generation) this._setStatus('disconnected', e.message);
      throw e;
    }
  }

  /**
   * Attaches to the server-side TV session (creating it if needed). The
   * server holds the actual connection to the TV and runs the ad engine, so it
   * keeps working while this phone is asleep or in another app.
   */
  async _bind(gen) {
    const screen = this.getScreen();
    const result = await api('/api/remote/attach', {
      method: 'POST',
      body: { screen: { screenId: screen.screenId, loungeToken: screen.loungeToken, name: screen.name }, deviceId: this.deviceId, name: this.getDeviceName(), ads: this.getAds(), queue: this.getQueue() },
    });
    if (gen !== this._generation) return; // superseded by a newer connect/disconnect
    if (result.screen && result.screen.loungeToken !== screen.loungeToken) this.setScreen({ ...screen, ...result.screen });
    const inst = result.instance ? ` on server instance ${result.instance.id} (up ${result.instance.upSeconds} s)` : '';
    if (this._instance && result.instance && this._instance !== result.instance.id) log('error', `server instance changed ${this._instance} → ${result.instance.id}: the TV session was lost with it (Cloud Run restarted or more than one instance)`);
    this._instance = result.instance ? result.instance.id : this._instance;
    log('app', `attached to the server's TV session${inst} (status ${result.status}, ${result.events.length} state events)`);
    this.session = { screenId: screen.screenId, cursor: result.cursor };
    this.player = this._emptyPlayer();
    this.ad = this._emptyAd();
    this.tvQueue = { listId: null, videoIds: [], currentIndex: -1 };
    for (const ev of result.events) this._handleEvent(ev);
    for (const w of result.watched) this._emit('watched', w);
    this._setStatus('connected');
    this._emit('player');
    this._loopId += 1;
    this._streamLoop(gen, this._loopId);
  }

  async _rebind() {
    await this._bind(this._generation);
  }

  /** Disconnect closes the server session too (the TV stops listing this remote). */
  async disconnect() {
    this._generation += 1;
    this._abortStream();
    const session = this.session;
    this.session = null;
    this._setStatus('disconnected');
    if (session) {
      try {
        await api('/api/remote/close', { method: 'POST', body: { screenId: session.screenId } });
      } catch (e) {
        if (!(e instanceof ApiError && e.code === 'SESSION_GONE')) this._emit('error', { error: e });
      }
    }
  }

  _abortStream() {
    if (this._streamAbort) {
      this._streamAbort.abort();
      this._streamAbort = null;
    }
  }

  /** Call when the app returns to the foreground: reopen the stream right away. */
  async resume() {
    if (!this.connected) return;
    this._abortStream();
  }

  /** Pushes changed ad settings to the server session. */
  async updateSettings(ads) {
    if (!this.session) return;
    await api('/api/remote/settings', { method: 'POST', body: { screenId: this.session.screenId, ads } });
  }

  /** Manual dodge (the overlay button). The server does the actual reload. */
  async dodge() {
    if (!this.session) throw new Error('Not connected to the TV');
    return api('/api/remote/dodge', { method: 'POST', body: { screenId: this.session.screenId, queue: this.getQueue() } });
  }

  // ---------------------------------------------------------------------------
  // Event stream (from the server session)
  // ---------------------------------------------------------------------------

  async _streamLoop(gen, loopId) {
    let backoff = 1000;
    const alive = () => gen === this._generation && loopId === this._loopId && this.connected && this.session;
    while (alive()) {
      const abort = new AbortController();
      this._streamAbort = abort;
      try {
        await this._streamOnce(abort.signal);
        backoff = 1000;
      } catch (e) {
        if (abort.signal.aborted) {
          await new Promise((r) => setTimeout(r, 100));
          continue;
        }
        if (!alive()) return;
        const code = e instanceof ApiError ? e.code : null;
        log('error', `event stream failed: ${e.message}`, { code });
        if (code === 'SESSION_GONE') {
          try {
            await this._rebind();
          } catch (inner) {
            this._emit('error', { error: inner });
            this._setStatus('disconnected', inner.message);
          }
          return; // _bind started a new loop
        }
        this._emit('error', { error: e });
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 30000);
      } finally {
        if (this._streamAbort === abort) this._streamAbort = null;
      }
    }
  }

  async _streamOnce(signal) {
    const s = this.session;
    const q = new URLSearchParams({ screenId: s.screenId, cursor: String(s.cursor) });
    const res = await fetch(`/api/remote/events?${q}`, { signal });
    if (!res.ok) {
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch (e) {
        throw new ApiError(res.status, 'BAD_JSON', `Event stream failed with HTTP ${res.status}: ${text.slice(0, 160)}`);
      }
      throw new ApiError(res.status, json.error.code, json.error.message, json.error.detail);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.error) throw new ApiError(502, msg.error.code, msg.error.message, msg.error.detail);
        if (msg.closed) throw new ApiError(404, 'SESSION_GONE', 'The server closed the TV session');
        if (typeof msg.seq === 'number') s.cursor = msg.seq;
        if (msg.ev) this._handleEvent(msg.ev, msg.quiet === true, msg.age);
        else if (msg.watched) this._emit('watched', msg.watched);
        else if (msg.log) log('server', msg.log, msg.data);
        else if (msg.cmd) log('cmd', `${msg.cmd} ok on server (${msg.ms} ms to YouTube)`, msg.params);
        else if (msg.status) {
          if (msg.status !== 'connected') log('status', `server: ${msg.status} ${msg.detail || ''}`);
        } else if (msg.screen) this.setScreen({ ...this.getScreen(), ...msg.screen });
        else if (msg.toast) this._emit('notice', { message: msg.toast });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Commands (relayed through the server session)
  // ---------------------------------------------------------------------------

  /**
   * Playback controls go out at once; queue commands are chained so they reach
   * the server in order (the server spaces them for the Xbox).
   */
  send(name, params = {}) {
    if (!QUEUE_COMMANDS.has(name)) return this._send(name, params, true);
    if (name === 'setPlaylist') {
      // Replaces the whole queue: goes out now; queued edits still waiting are stale and dropped.
      this._queueEpoch = (this._queueEpoch || 0) + 1;
      const p = this._send(name, params, true);
      this._chain = p.catch(() => {});
      return p;
    }
    const epoch = this._queueEpoch || 0;
    const run = () => ((this._queueEpoch || 0) !== epoch ? { ok: true, superseded: true } : this._send(name, params, true));
    const p = this._chain.then(run, run);
    this._chain = p.catch(() => {});
    return p;
  }
  _sendNow(name, params = {}) {
    return this._send(name, params, true);
  }

  async _send(name, params, allowRecover) {
    if (!this.connected || !this.session) {
      log('error', `command ${name} while not connected`, params);
      throw new Error(`Not connected to the TV (tried to send ${name})`);
    }
    const started = Date.now();
    try {
      const result = await api('/api/remote/command', { method: 'POST', body: { screenId: this.session.screenId, name, params } });
      log('cmd', `${name} sent (${Date.now() - started} ms round trip)`, params);
      return result;
    } catch (e) {
      log('error', `${name} failed: ${e.message}`, { params, code: e.code });
      if (e instanceof ApiError && allowRecover && e.code === 'SESSION_GONE') {
        this._abortStream();
        await this._rebind();
        return this._send(name, params, false);
      }
      throw e;
    }
  }

  /**
   * Replaces the TV's playlist with `videoIds`, starting at `index` and
   * `seconds`. The Xbox ignores a setPlaylist that is missing any of these
   * fields, so always send the full set.
   */
  setPlaylist(videoIds, index, seconds) {
    if (!Array.isArray(videoIds) || videoIds.length === 0) throw new Error('setPlaylist needs at least one video');
    if (!(index >= 0 && index < videoIds.length)) throw new Error(`setPlaylist index ${index} out of range`);
    return this.send('setPlaylist', {
      videoId: videoIds[index],
      videoIds: videoIds.join(','),
      currentIndex: index,
      currentTime: Math.max(0, Math.floor(seconds)),
      listId: '',
      params: '',
      playerParams: '',
      audioOnly: 'false',
      prioritizeMobileSenderPlaybackStateOnConnection: 'true',
    });
  }
  addVideo(videoId) {
    return this.send('addVideo', { videoId });
  }
  insertVideo(videoId) {
    return this.send('insertVideo', { videoId });
  }
  removeVideo(videoId) {
    return this.send('removeVideo', { videoId });
  }
  play() {
    this._optimistic({ state: PLAYER_STATE.PLAYING });
    return this.send('play');
  }
  pause() {
    this.player.currentTime = this.estimatedTime();
    this._optimistic({ state: PLAYER_STATE.PAUSED });
    return this.send('pause');
  }

  /** Applies a local state change right away so the UI responds before the TV confirms. */
  _optimistic(patch) {
    Object.assign(this.player, patch, { updatedAt: Date.now() });
    this._emit('player');
  }

  /** Where the playhead is heading: the pending seek target if one is in flight, else the estimate. */
  seekBase() {
    if (this._seekHold && Date.now() < this._seekHold.until) return this._seekHold.target;
    return this.estimatedTime();
  }

  /** Relative seek (+10 / -10). Taps accumulate from the pending target, not from a stale estimate. */
  seekBy(delta) {
    return this.seekTo(this.seekBase() + delta);
  }
  next() {
    return this.send('next');
  }
  previous() {
    return this.send('previous');
  }
  /**
   * Absolute seek. The bar jumps immediately; the command goes out at once,
   * and taps made while it is in flight collapse into one follow-up seek to the
   * latest target, so rapid taps never queue up behind each other.
   */
  seekTo(seconds) {
    const max = this.player.duration > 0 ? this.player.duration - 1 : Infinity;
    const target = Math.max(0, Math.min(max, seconds));
    this._seekHold = { target, until: Date.now() + 4000 };
    this._optimistic({ currentTime: target });
    if (this._seekInFlight) {
      this._seekNext = target;
      return Promise.resolve();
    }
    return this._fireSeek(target);
  }
  async _fireSeek(target) {
    this._seekInFlight = true;
    try {
      await this._sendNow('seekTo', { newTime: Math.floor(target) });
    } finally {
      this._seekInFlight = false;
    }
    if (this._seekNext !== null) {
      const next = this._seekNext;
      this._seekNext = null;
      if (Math.floor(next) !== Math.floor(target)) await this._fireSeek(next);
    }
  }
  /**
   * A controller button press on the TV: UP, DOWN, LEFT, RIGHT, ENTER (A) or BACK (B).
   * The same command the YouTube phone app's on-screen remote sends.
   */
  dpad(key) {
    if (!DPAD_KEYS.has(key)) throw new Error(`Unknown remote key ${key}`);
    return this.send('dpadCommand', { key });
  }
  skipAd() {
    return this.send('skipAd');
  }
  stopVideo() {
    return this.send('stopVideo');
  }
  /**
   * Mute/unmute, always as setVolume with an explicit volume and the muted flag. The Xbox obeys a
   * bare "mute" but ignores a bare "unMute", and unmuting at volume 0 is still silent; either
   * left the TV muted with no way back. Unmuting restores the TV's last audible volume, or 100
   * when that is unknown.
   */
  setMuted(muted) {
    const known = this.player.volume;
    const volume = muted ? (typeof known === 'number' ? known : 100) : (typeof known === 'number' && known > 0 ? known : 100);
    return this.send('setVolume', { volume, muted: muted ? 'true' : 'false' });
  }
  setAutoplay(enabled) {
    return this.send('setAutoplayMode', { autoplayMode: enabled ? 'ENABLED' : 'DISABLED' });
  }
  setVolume(volume) {
    return this.send('setVolume', { volume: Math.max(0, Math.min(100, Math.round(volume))) });
  }
  getNowPlaying() {
    return this.send('getNowPlaying');
  }

  // ---------------------------------------------------------------------------
  // Events from the TV
  // ---------------------------------------------------------------------------

  /** quiet: an answer to the server's keep-awake ping; applied, but not written to the debug log. */
  /** age: ms since the server received the event (0 for live ones); positions are dated accordingly. */
  _handleEvent(ev, quiet = false, age = 0) {
    if (typeof age !== 'number' || !(age >= 0)) throw new Error(`event age must be a number of ms >= 0 (got ${JSON.stringify(age)})`);
    this._eventAt = Date.now() - age;
    if (this.session && typeof ev.id === 'number' && ev.id > this.session.aid) this.session.aid = ev.id;
    const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
    if (ev.name !== 'noop' && !quiet) log('event', `${ev.name} #${ev.id}`, eventData(ev.name, ev.payload));
    const pl = this.player;
    switch (ev.name) {
      case 'noop':
        return;
      case 'nowPlaying': {
        if (typeof p.videoId === 'string' && p.videoId) {
          const sameVideo = pl.videoId === p.videoId;
          pl.videoId = p.videoId;
          if (!(sameVideo && this._holdsSeek(num(p.currentTime)))) pl.currentTime = num(p.currentTime);
          pl.duration = num(p.duration);
          pl.state = p.state === undefined ? pl.state : num(p.state);
          pl.listId = typeof p.listId === 'string' ? p.listId : pl.listId;
          pl.currentIndex = p.currentIndex === undefined ? pl.currentIndex : num(p.currentIndex);
          if (typeof p.mdxExpandedReceiverVideoIdList === 'string') {
            this.tvQueue = { listId: pl.listId, videoIds: p.mdxExpandedReceiverVideoIdList.split(',').filter(Boolean), currentIndex: pl.currentIndex };
            this._emit('tvqueue');
          }
        } else {
          // Empty nowPlaying: the TV is idle (home screen / nothing loaded).
          const keep = { autoplayMode: pl.autoplayMode, volume: pl.volume, muted: pl.muted };
          this.player = { ...this._emptyPlayer(), ...keep };
        }
        this.player.updatedAt = this._eventAt;
        this._adFromState(this.player.state);
        this._emit('player');
        return;
      }
      case 'onStateChange': {
        if (this._holdsSeek(num(p.currentTime))) {
          pl.state = num(p.state);
          this._emit('player');
          return;
        }
        pl.currentTime = num(p.currentTime);
        pl.duration = num(p.duration);
        pl.state = num(p.state);
        pl.updatedAt = this._eventAt;
        this._adFromState(pl.state);
        this._emit('player');
        return;
      }
      case 'playlistModified': {
        // The Xbox sends only listId / firstVideoId / videoId here; the list itself comes with
        // nowPlaying.mdxExpandedReceiverVideoIdList. Only replace what this event carries.
        this.tvQueue = {
          listId: typeof p.listId === 'string' ? p.listId : this.tvQueue.listId,
          videoIds: typeof p.videoIds === 'string' ? p.videoIds.split(',').filter(Boolean) : this.tvQueue.videoIds,
          currentIndex: p.currentIndex === undefined ? this.tvQueue.currentIndex : num(p.currentIndex),
        };
        if (typeof p.listId === 'string') pl.listId = p.listId;
        this._emit('tvqueue');
        return;
      }
      case 'adPlaying': {
        // One adPlaying per ad in a break; a new adVideoId while an ad is already up is the next ad of the pod.
        this._setAd({
          active: true,
          skipEnabled: p.isSkipEnabled === 'true',
          title: typeof p.adTitle === 'string' ? p.adTitle : '',
          adVideoId: typeof p.adVideoId === 'string' ? p.adVideoId : this.ad.adVideoId,
          duration: num(p.duration),
          adTime: num(p.currentTime),
          adAt: this._eventAt,
        });
        this._emit('player');
        return;
      }
      case 'onAdStateChange': {
        // adState "0" = ad over, BUT YouTube also sends adState 0 with currentTime 0 right before an
        // ad starts (iSponsorBlockTV #295); that one is ignored.
        if (p.adState === '0' || p.adState === 'AD_STATE_NONE') {
          if (p.currentTime !== '0') this._setAd(this._emptyAd());
        } else {
          this._setAd({ ...this.ad, active: true, skipEnabled: p.isSkipEnabled === 'true', adTime: num(p.currentTime), adAt: this._eventAt });
        }
        this._emit('player');
        return;
      }
      case 'loungeStatus': {
        let devices = [];
        if (typeof p.devices === 'string' && p.devices) devices = JSON.parse(p.devices);
        const screen = devices.find((d) => d.type === 'LOUNGE_SCREEN');
        if (screen && typeof screen.name === 'string') this.screenName = screen.name;
        this.devices = devices;
        this._emit('devices');
        return;
      }
      case 'loungeScreenDisconnected': {
        this._abortStream();
        this.session = null;
        this._setStatus('disconnected', `The TV disconnected (${typeof p.reason === 'string' ? p.reason : 'no reason given'})`);
        return;
      }
      case 'onVolumeChanged':
        pl.volume = num(p.volume);
        pl.muted = p.muted === 'true';
        this._emit('player');
        return;
      case 'onAutoplayModeChanged':
        pl.autoplayMode = typeof p.autoplayMode === 'string' ? p.autoplayMode : null;
        this._emit('player');
        return;
      case 'onHasPreviousNextChanged':
        pl.hasPrevious = p.hasPrevious === 'true';
        pl.hasNext = p.hasNext === 'true';
        this._emit('player');
        return;
      case 'autoplayUpNext':
        pl.upNextVideoId = typeof p.videoId === 'string' ? p.videoId : null;
        this._emit('player');
        return;
      default:
        // onSubtitlesTrackChanged, onPlaylistModeChanged, onVideoQualityChanged, remoteConnected, ...
        return;
    }
  }

  /** True while a just-sent seek has not been confirmed and this report still shows the old position. */
  _holdsSeek(reported) {
    const h = this._seekHold;
    if (!h) return false;
    if (Date.now() > h.until || Math.abs(reported - h.target) < 2.5) {
      this._seekHold = null; // confirmed (or gave up waiting)
      return false;
    }
    return true;
  }

  _adFromState(state) {
    if (state === PLAYER_STATE.AD) {
      if (!this.ad.active) this._setAd({ ...this._emptyAd(), active: true, adAt: this._eventAt });
    } else if (state === PLAYER_STATE.AD_SKIPPED || state === PLAYER_STATE.PLAYING || state === PLAYER_STATE.PAUSED || state === PLAYER_STATE.ENDED || state === PLAYER_STATE.STOPPED) {
      if (this.ad.active) this._setAd(this._emptyAd());
    }
  }

  /** Single place where ad state changes, so phase transitions are announced exactly once per ad. */
  _setAd(next) {
    const prev = this.ad;
    this.ad = next;
    const newAd = next.active && (!prev.active || (next.adVideoId && prev.adVideoId && next.adVideoId !== prev.adVideoId));
    if (newAd) this._emit('ad', { phase: 'start' });
    if (next.active && (!prev.skipEnabled || newAd) && next.skipEnabled) this._emit('ad', { phase: 'skippable' });
    if (prev.active && !next.active) this._emit('ad', { phase: 'end' });
  }

  /** Estimated playhead now, interpolated while playing. */
  estimatedTime() {
    const pl = this.player;
    if (!pl.videoId) return 0;
    let t = pl.currentTime;
    if (pl.state === PLAYER_STATE.PLAYING && !this.ad.active) t += (Date.now() - pl.updatedAt) / 1000;
    if (pl.duration > 0) t = Math.min(t, pl.duration);
    return Math.max(0, t);
  }
}
