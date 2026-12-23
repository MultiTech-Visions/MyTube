/**
 * Persistent state, kept in the phone's browser (localStorage). The queue and
 * the last known playback position live here so that nothing the TV does can
 * erase them. Corrupt JSON throws on purpose; only a missing key gets its
 * initial value.
 */
import * as watchHistory from './history.js'; // not `history`: that name is the browser's own (pushState, back)

await watchHistory.ready; // the watch history is read synchronously everywhere below and in the app

const KEYS = { hidden: 'mytube.hidden', settings: 'mytube.settings', queue: 'mytube.queue', lastKnown: 'mytube.lastKnown', deviceId: 'mytube.deviceId', videos: 'mytube.videos', taste: 'mytube.taste', profiles: 'mytube.profiles' };

function load(key, initial) {
  const raw = localStorage.getItem(key);
  if (raw === null) return initial;
  return JSON.parse(raw);
}
function save(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function newDeviceId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

let deviceId = localStorage.getItem(KEYS.deviceId);
if (deviceId === null) {
  deviceId = newDeviceId();
  localStorage.setItem(KEYS.deviceId, deviceId);
}

/** Ad strategies. Settings saved before this existed get the defaults once, explicitly. */
export const AD_DEFAULTS = {
  autoSkip: true, // send skipAd the moment the TV says the skip button is enabled
  dodge: false, // once an ad has played dodgeAfter s: reload the video at the saved position, then force a seek
  dodgeAfter: 0, // seconds of ad before the auto-dodge reloads (0 = right away)
  dodgeExit: true, // leave the player (stopVideo) before reloading, like pressing B on the Xbox
  dodgeMax: 2, // give up after this many reloads within one ad break
  dodgeOffset: -2, // where to come back relative to the moment the ad cut in: negative = that many seconds earlier
  captionsOff: true, // turn closed captions off whenever the TV reports them on
  keepAwake: false, // experimental: ping the TV every few seconds while a video is loaded (did not make the Xbox quicker)
  muteAds: false, // mute the TV while an ad plays, unmute after
  sponsorBlock: false, // seek past community-marked sponsor segments (SponsorBlock)
  sponsorCategories: ['sponsor', 'selfpromo', 'interaction'], // which SponsorBlock categories to skip
};

/**
 * Everything MyTube's own picks are tailored by (Tune tab).
 * hideCounts: channelId -> how many of its videos you hid (5 blocks the channel);
 * plays may also carry watched / duration (seconds), the furthest the TV got in the video;
 * hearts: [{ videoId, channelId|null, at }] videos you hearted for this profile, the strongest
 * signal; plays: [{ videoId, channelId|null, at }] newest first; subs/pinned/blocked: channel ids;
 * names / avatars: channelId -> name / icon URL; excluded: videos you marked "don't use"
 * ([{ videoId, channelId|null, at }]): never a starting point, never shown as a pick; keywords: searched for picks; blockedWords: picks whose title or
 * channel contains one are dropped.
 */
const TASTE_DEFAULTS = { hideCounts: {}, hearts: [], plays: [], subs: [], names: {}, avatars: {}, excluded: [], pinned: [], blocked: [], keywords: [], blockedWords: [] };
const FIRST_MIX = 30; // % of Home that is MyTube's own picks, for a profile that has no setting yet
const newTaste = () => ({ ...JSON.parse(JSON.stringify(TASTE_DEFAULTS)), mix: FIRST_MIX, useSubs: true });
/** The main profile keeps the original key, so existing data stays where it is. */
const tasteKey = (id) => (id === 'main' ? KEYS.taste : `${KEYS.taste}.${id}`);
/** Loads one profile's taste; lists added in later versions are added (empty) once. */
function loadTaste(id, firstMix) {
  const taste = load(tasteKey(id), newTaste());
  let changed = false;
  for (const [k, v] of Object.entries(TASTE_DEFAULTS)) {
    if (!(k in taste)) {
      taste[k] = Array.isArray(v) ? [] : {};
      changed = true;
    }
  }
  if (!('mix' in taste)) {
    taste.mix = firstMix;
    changed = true;
  }
  if (!('useSubs' in taste)) {
    taste.useSubs = true; // draw picks from subscribed channels, as before this setting existed
    changed = true;
  }
  if (changed) save(tasteKey(id), taste);
  return taste;
}

export const store = {
  /** Stable id for this phone; the TV uses it to recognise the same remote across reconnects. */
  deviceId,

  settings: load(KEYS.settings, {
    deviceName: 'MyTube Remote',
    cookies: '',
    screen: null, // the TV in use: { screenId, loungeToken, name, expiration }
    screens: [], // every linked TV (the one in use included)
    autoPickTv: true, // with several TVs linked, use whichever is on
    autoConnect: true,
    ads: null, // filled in below
  }),
  saveSettings() {
    save(KEYS.settings, this.settings);
  },
  /** Adds a linked TV or updates it (a refreshed token). The first TV linked becomes the one in use. */
  saveScreen(screen) {
    const st = this.settings;
    const i = st.screens.findIndex((x) => x.screenId === screen.screenId);
    if (i === -1) st.screens.push(screen);
    else st.screens[i] = screen;
    if (!st.screen || st.screen.screenId === screen.screenId) st.screen = screen;
    this.saveSettings();
  },
  /** Makes a linked TV the one in use. */
  useScreen(screenId) {
    const screen = this.settings.screens.find((x) => x.screenId === screenId);
    if (!screen) throw new Error(`No linked TV with id ${screenId}`);
    this.settings.screen = screen;
    this.saveSettings();
  },
  /** Unlinks a TV. If it was the one in use, the first remaining TV takes over (or none). */
  forgetScreen(screenId) {
    const st = this.settings;
    st.screens = st.screens.filter((x) => x.screenId !== screenId);
    if (st.screen && st.screen.screenId === screenId) st.screen = st.screens.length ? st.screens[0] : null;
    this.saveSettings();
  },

  /** items: [{ videoId, title, channel, duration, thumbnail }], currentIndex: -1 when nothing is current. */
  queue: load(KEYS.queue, { items: [], currentIndex: -1 }),
  saveQueue() {
    save(KEYS.queue, this.queue);
  },

  /** Last playback position reported by the TV, so a lost queue can be restored where it was. */
  lastKnown: load(KEYS.lastKnown, { videoId: null, currentTime: 0, duration: 0, at: 0 }),
  saveLastKnown() {
    save(KEYS.lastKnown, this.lastKnown);
  },

  /** Small cache of video metadata by id (titles for queue rows the TV added, etc.). */
  videos: load(KEYS.videos, {}),
  rememberVideo(v) {
    this.videos[v.videoId] = { videoId: v.videoId, title: v.title, channel: v.channel, duration: v.duration, thumbnail: v.thumbnail, ...(v.channelId ? { channelId: v.channelId } : {}), ...(v.channelAvatar ? { channelAvatar: v.channelAvatar } : {}) };
    const ids = Object.keys(this.videos);
    if (ids.length > 400) for (const id of ids.slice(0, ids.length - 400)) delete this.videos[id];
    save(KEYS.videos, this.videos);
  },
  video(videoId) {
    return this.videos[videoId];
  },

  /**
   * What MyTube's own recommendations are built from: videos that played or were queued
   * (newest first) and the subscription list as last seen while the login worked.
   */
  taste: null, // the active profile's taste; loaded below, once settings exist
  /**
   * Profiles for MyTube's own picks: each has its own taste (keywords, blocks, pins, the videos
   * picks start from, the mix). Plays are recorded into the active one only.
   */
  profiles: load(KEYS.profiles, { active: 'main', list: [{ id: 'main', name: 'Main' }] }),
  saveProfiles() {
    save(KEYS.profiles, this.profiles);
  },
  profileName() {
    return this.profiles.list.find((p) => p.id === this.profiles.active).name;
  },
  switchProfile(id) {
    if (!this.profiles.list.some((p) => p.id === id)) throw new Error(`No profile ${id}`);
    this.saveTaste();
    this.profiles.active = id;
    this.saveProfiles();
    this.taste = loadTaste(id, FIRST_MIX);
  },
  /** copy: start from the active profile's lists instead of empty ones (known channels are always carried over). */
  createProfile(name, copy) {
    if (this.profiles.list.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw new Error(`There is already a profile called "${name}"`);
    const id = `p${Date.now().toString(36)}`;
    const cur = this.taste;
    const taste = copy ? JSON.parse(JSON.stringify(cur)) : { ...newTaste(), subs: cur.subs.slice(), names: { ...cur.names }, avatars: { ...cur.avatars }, mix: cur.mix };
    save(tasteKey(id), taste);
    this.profiles.list.push({ id, name });
    this.switchProfile(id);
    return id;
  },
  renameProfile(id, name) {
    if (this.profiles.list.some((p) => p.id !== id && p.name.toLowerCase() === name.toLowerCase())) throw new Error(`There is already a profile called "${name}"`);
    this.profiles.list.find((p) => p.id === id).name = name;
    this.saveProfiles();
  },
  deleteProfile(id) {
    if (this.profiles.list.length === 1) throw new Error('This is the only profile; it cannot be deleted');
    if (id === 'main') throw new Error('The Main profile cannot be deleted (reset it instead)');
    if (this.profiles.active === id) this.switchProfile('main');
    this.profiles.list = this.profiles.list.filter((p) => p.id !== id);
    this.saveProfiles();
    localStorage.removeItem(tasteKey(id));
  },
  /** A profile's taste, whether or not it is the active one. */
  tasteOf(profileId) {
    return profileId === this.profiles.active ? this.taste : loadTaste(profileId, FIRST_MIX);
  },
  /** Hearts (or un-hearts) a video for one profile. A hearted video leaves that profile's "don't use" list. */
  setHeart(profileId, video, on) {
    const taste = this.tasteOf(profileId);
    taste.hearts = taste.hearts.filter((h) => h.videoId !== video.videoId);
    if (on) {
      taste.hearts.unshift({ videoId: video.videoId, channelId: video.channelId ? video.channelId : null, at: Date.now() });
      taste.excluded = taste.excluded.filter((x) => x.videoId !== video.videoId);
      if (video.channelId && video.channel) taste.names[video.channelId] = video.channel;
      if (video.channelId && video.channelAvatar) taste.avatars[video.channelId] = video.channelAvatar;
    }
    save(tasteKey(profileId), taste);
  },
  resetTaste() {
    const keep = this.taste.mix;
    this.taste = { ...newTaste(), mix: keep, useSubs: this.taste.useSubs };
    this.saveTaste();
  },
  saveTaste() {
    save(tasteKey(this.profiles.active), this.taste);
  },
  /** channelId / channelName may be null when the TV started a video this phone knows nothing about. */
  recordPlay(videoId, channelId, channelName, channelAvatar) {
    if (this.taste.excluded.some((x) => x.videoId === videoId)) return; // marked "don't use"
    if (channelId && channelAvatar) this.taste.avatars[channelId] = channelAvatar;
    const before = this.taste.plays.find((p) => p.videoId === videoId);
    const plays = this.taste.plays.filter((p) => p.videoId !== videoId);
    // A later report without the channel must not erase a channel learned earlier.
    plays.unshift({ ...(before ? before : {}), videoId, channelId: channelId || (before ? before.channelId : null), at: Date.now() });
    // The profile keeps its newest 150 as starting points for picks; the full record of what was
    // watched is the history, which has no limit.
    this.taste.plays = plays.slice(0, 150);
    if (channelId && channelName) this.taste.names[channelId] = channelName;
    this.saveTaste();
    watchHistory.note({ videoId, at: Date.now(), channelId: channelId || (before ? before.channelId : null) });
  },
  /** How far the TV got in a video (from the server). Only ever raises the stored value. */
  noteWatched(videoId, seconds, duration) {
    watchHistory.note({ videoId, at: Date.now(), watched: seconds, duration });
    const play = this.taste.plays.find((p) => p.videoId === videoId);
    if (!play) return;
    if (typeof play.watched === 'number' && play.watched >= seconds) return;
    play.watched = seconds;
    play.duration = duration;
    this.saveTaste();
  },
  rememberSubs(channels) {
    // The subscription list is a fact about the account, not a preference: every profile gets it.
    this.saveTaste();
    for (const p of this.profiles.list) {
      const taste = p.id === this.profiles.active ? this.taste : loadTaste(p.id, FIRST_MIX);
      taste.subs = channels.map((c) => c.channelId);
      for (const c of channels) {
        if (c.title) taste.names[c.channelId] = c.title;
        if (c.avatar) taste.avatars[c.channelId] = c.avatar;
      }
      save(tasteKey(p.id), taste);
    }
  },

  /** Videos removed from recommendations; filtered out of Home even if YouTube sends them again. */
  hidden: load(KEYS.hidden, []),
  hide(videoId) {
    if (this.hidden.includes(videoId)) return;
    this.hidden.push(videoId);
    if (this.hidden.length > 2000) this.hidden.splice(0, this.hidden.length - 2000);
    save(KEYS.hidden, this.hidden);
  },
  unhide(videoId) {
    const i = this.hidden.indexOf(videoId);
    if (i === -1) return;
    this.hidden.splice(i, 1);
    save(KEYS.hidden, this.hidden);
  },

  /**
   * Videos you marked "already watched": kept off Home, Subs and Search like hidden ones, but
   * not a negative signal (no hide count against the channel). They are entries of the watch
   * history (history.js) flagged `off`; one history for all profiles.
   */
  markSeen(videoId) {
    watchHistory.note({ videoId, at: Date.now(), off: true });
  },
  unmarkSeen(videoId) {
    watchHistory.note({ videoId, off: false });
  },
  /** Every video that must not be listed as a suggestion: hidden or marked already watched. */
  offFeed() {
    return [...this.hidden, ...watchHistory.offIds()];
  },

  async clearAll() {
    for (const k of Object.keys(localStorage)) if (k.startsWith('mytube.')) localStorage.removeItem(k);
    await watchHistory.wipe();
  },
};

// The mix used to be one setting for everything; it now belongs to each profile. The first load
// hands the saved value to the profile and drops the old setting.
store.taste = loadTaste(store.profiles.active, 'feedMix' in store.settings ? store.settings.feedMix : FIRST_MIX);
if ('feedMix' in store.settings) {
  delete store.settings.feedMix;
  store.saveSettings();
}

// Left behind by the removed "Send to TV screen" feature.
if ('castCode' in store.settings) {
  delete store.settings.castCode;
  store.saveSettings();
}

if (store.settings.ads === null || store.settings.ads === undefined) {
  store.settings.ads = { ...AD_DEFAULTS };
  store.saveSettings();
} else {
  // A setting added in a later version gets its default once; existing choices are kept.
  let changed = false;
  for (const [k, v] of Object.entries(AD_DEFAULTS)) {
    if (!(k in store.settings.ads)) {
      store.settings.ads[k] = Array.isArray(v) ? [...v] : v;
      changed = true;
    }
  }
  if (changed) store.saveSettings();
}

// Keep-awake shipped switched on for a few days; the Xbox log showed it does not help, so it is
// switched off once on phones that got it that way. Turning it on again afterwards sticks.
if (!store.settings.keepAwakeOffOnce) {
  store.settings.ads.keepAwake = false;
  store.settings.keepAwakeOffOnce = true;
  store.saveSettings();
}

// The return position used to be 2 s PAST the ad's cut-in, which could skip a moment of the video.
// It is moved once to 2 s BEFORE it; a value chosen afterwards in the Ads settings sticks.
if (!store.settings.dodgeBackOnce) {
  store.settings.ads.dodgeOffset = -2;
  store.settings.dodgeBackOnce = true;
  store.saveSettings();
}

// The watch history used to be only each profile's newest 150 plays plus a separate "already
// watched" list. Both are copied into the unlimited history once; the old list is then dropped.
if (!store.settings.historyMovedOnce) {
  const old = [];
  for (const p of store.profiles.list) {
    for (const play of store.tasteOf(p.id).plays) {
      old.push({ videoId: play.videoId, at: play.at, channelId: play.channelId, ...(typeof play.watched === 'number' ? { watched: play.watched, duration: play.duration } : {}) });
    }
  }
  const oldSeen = localStorage.getItem('mytube.seen');
  if (oldSeen !== null) for (const videoId of JSON.parse(oldSeen)) old.push({ videoId, off: true });
  await watchHistory.noteMany(old); // stored for certain before the old list is dropped
  localStorage.removeItem('mytube.seen');
  store.settings.historyMovedOnce = true;
  store.saveSettings();
}

// Several TVs can be linked now. Settings saved before that hold a single TV, which becomes the
// first (and only) entry of the list.
if (!('screens' in store.settings)) {
  store.settings.screens = store.settings.screen ? [store.settings.screen] : [];
  store.settings.autoPickTv = true;
  store.saveSettings();
}
