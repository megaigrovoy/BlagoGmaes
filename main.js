import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import { RtmPoseClient } from './src/rtm/client.js';
import { FRUIT_STEM_BY_EMOJI, HINTS, LETTERS, VOICE_LANGS, WORDS, voiceKey } from './src/voice/lines.js';
import { PlayerTracker } from './src/tracking/playerTracker.js';
import { PoseWorkerClient } from './src/pose/poseWorkerClient.js';
import { PositionHintScheduler, evaluatePlayerPosition } from './src/tracking/positionHints.js';

/** Совпадает с dependencies в package.json — не @latest, стабильнее кэш CDN */
const MEDIAPIPE_TASKS_VISION_WASM_VER = '0.10.34';

const STORAGE_SFX_OFF = 'neon-ninja-sfx-off';
const STORAGE_MUSIC_OFF = 'neon-ninja-music-off';
const STORAGE_PLAYER_COUNT = 'neon-ninja-player-count';
const STORAGE_UI_LANG = 'neon-ninja-ui-lang';
const STORAGE_OBJECT_SPEED = 'neon-ninja-object-speed';
const STORAGE_CAMERA = 'neon-ninja-camera';

/**
 * Скорость полёта предметов — множитель времени их физики (траектория та же, просто медленнее).
 * Прежняя скорость = fast (1.0): дети не успевали, поэтому по умолчанию normal.
 */
const OBJECT_SPEEDS = { slow: 0.5, normal: 0.7, fast: 1.0 };

function loadObjectSpeedPreference() {
    const raw = localStorage.getItem(STORAGE_OBJECT_SPEED);
    return Object.prototype.hasOwnProperty.call(OBJECT_SPEEDS, raw) ? raw : 'normal';
}

function loadUiLangPreference() {
    const raw = localStorage.getItem(STORAGE_UI_LANG);
    return VOICE_LANGS.includes(raw) ? raw : 'ru';
}

function loadPlayerCountPreference() {
    const raw = localStorage.getItem(STORAGE_PLAYER_COUNT);
    return raw === '1' ? 1 : 2;
}

/** ru | en | el — сохраняется в localStorage при переключении языка */
let uiLang = loadUiLangPreference();

/** 1 или 2 — как numPoses у PoseLandmarker */
let playerModeCount = loadPlayerCountPreference();

/** slow | normal | fast — настройка в меню */
let objectSpeedSetting = loadObjectSpeedPreference();

/**
 * Бонус «замедление»: улитка, вылетает иногда вместе с обычным предметом (продукты, цифры, буквы).
 * Разрезал — всё летит медленнее SLOWMO_FACTOR раз на SLOWMO_DURATION_MS. Улетела — без штрафа.
 */
const SLOWMO_BONUS_EMOJI = '🐌';
const SLOWMO_BONUS_COLOR = '#7df9ff';
const SLOWMO_FACTOR = 0.5;
const SLOWMO_DURATION_MS = 7000;
/** Последние мс замедления скорость плавно возвращается к обычной */
const SLOWMO_EASE_OUT_MS = 900;
const SLOWMO_BONUS_MIN_GAP_MS = 15000;
const SLOWMO_BONUS_CHANCE = 0.15;
const SLOWMO_BONUS_MODES = new Set(['fruit', 'number', 'letter']);
/** Date.now(), до которого действует замедление */
let slowMoUntil = 0;
let lastSlowMoBonusSpawnAt = 0;

/** Множитель времени для предметов: настройка скорости × действующий бонус */
function objectTimeScale(nowMs) {
    let k = OBJECT_SPEEDS[objectSpeedSetting] ?? OBJECT_SPEEDS.normal;
    const left = slowMoUntil - nowMs;
    if (left > 0) {
        const ease = left < SLOWMO_EASE_OUT_MS ? left / SLOWMO_EASE_OUT_MS : 1;
        k *= 1 - (1 - SLOWMO_FACTOR) * ease;
    }
    return k;
}

/** Добавьте ?perf=1 к URL — в консоли раз в ~2.5 с среднее время кадра (поиск фризов на проде) */
const DEBUG_FRAME_PERF =
    typeof location !== 'undefined' && new URLSearchParams(location.search).get('perf') === '1';

/**
 * ?pose=rtm — экспериментальный пайплайн YOLOX → ByteTrack/OC-SORT → RTMPose (src/rtm, Web Worker + ONNX Runtime Web).
 * &rtm=m — RTMPose-m вместо -s. Модели: `npm run fetch:rtm`. Если не поднялся — откат на MediaPipe.
 */
const URL_PARAMS = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
let poseBackend = URL_PARAMS.get('pose') === 'rtm' ? 'rtm' : 'mediapipe';
const RTM_POSE_MODEL = URL_PARAMS.get('rtm') === 'm' ? 'm' : 's';
/** @type {RtmPoseClient | null} */
let rtmClient = null;

/** Профиль трекинга: Android — CPU-делегат, интерполяция 30→120 Гц, мягче пороги (см. mobile-tracking-fix.md) */
function detectTrackTuning() {
    const ua = navigator.userAgent || '';
    const android = /Android/i.test(ua);
    const iphone = /iPhone|iPod/i.test(ua);
    const mobile =
        android ||
        iphone ||
        (navigator.maxTouchPoints > 0 &&
            Math.min(window.screen?.width ?? 9999, window.screen?.height ?? 9999) < 820);
    return {
        android,
        mobile,
        /** Интерполяция display-landmarks между кадрами камеры на высокочастотных экранах */
        interpolatePose: android || iphone
    };
}
const trackTuning = detectTrackTuning();

/**
 * Облегчённые эффекты на телефонах: без размытых теней у частиц (shadowBlur на каждый из ~60 элементов
 * удара — главный расход отрисовки) и не чаще 60 кадров/с на экранах 90–120 Гц.
 * Переопределение: ?fx=low | ?fx=high
 */
const LOW_FX = URL_PARAMS.get('fx') === 'low' || (URL_PARAMS.get('fx') !== 'high' && trackTuning.mobile);
const RENDER_FRAME_MS = 1000 / 60;

/**
 * Увеличение кадра камеры относительно «весь кадр виден» (вписан в экран с полосами):
 *  - 1        — весь кадр 4:3; на горизонтальном телефоне (~2.16:1) поле почти квадратное, широкие полосы;
 *  - 1.2      — по умолчанию на телефонах: поле ~16:10, полосы уже, видно ~83% высоты кадра
 *               (на весь экран с обрезкой было ~62%) — игрокам всё ещё не нужно отходить далеко;
 *  - Infinity — на весь экран с обрезкой (как на ПК).
 * Игровое поле = видимая часть кадра, поэтому предметы никогда не летят над полосами.
 * Переопределение: ?fit=full (1) | ?fit=cover | ?fit=1.3 (любое число ≥ 1)
 */
const FRAME_ZOOM = (() => {
    const v = URL_PARAMS.get('fit');
    if (v === 'cover') return Infinity;
    if (v === 'full') return 1;
    const n = parseFloat(v);
    if (Number.isFinite(n) && n >= 1) return n;
    return trackTuning.mobile ? 1.2 : Infinity;
})();
/** Камера в 4:3 (полная матрица), когда кадр показывается не на весь экран */
const FRAME_PREFER_4_3 = FRAME_ZOOM < Infinity;

/** ?zoom=0 — не трогать зум камеры (проверить, не он ли тормозит заднюю камеру на Android) */
const CAMERA_WIDEST_ZOOM = URL_PARAMS.get('zoom') !== '0';

/** front | back — какой камерой снимать игроков (back = самая широкая задняя, для игры с телевизором) */
let cameraFacing = localStorage.getItem(STORAGE_CAMERA) === 'back' ? 'back' : 'front';
/** Выбор камеры в меню — только на устройствах с сенсорным экраном (у ПК обычно одна камера) */
const CAMERA_CHOICE_AVAILABLE = (navigator.maxTouchPoints || 0) > 0;
/** Накопленное время с последнего отрисованного кадра (для ограничения 60 кадр/с) */
let renderBudgetMs = 0;
let lastRafMs = 0;

/** Звуки резов */
let soundEffectsEnabled = true;
/** Фоновая музыка в меню и в игре */
let musicEnabled = true;

function loadPersistedSettings() {
    soundEffectsEnabled = localStorage.getItem(STORAGE_SFX_OFF) !== '1';
    musicEnabled = localStorage.getItem(STORAGE_MUSIC_OFF) !== '1';
    const sfxCb = document.getElementById('opt-sound-off');
    const musicCb = document.getElementById('opt-music-off');
    if (sfxCb) sfxCb.checked = !soundEffectsEnabled;
    if (musicCb) musicCb.checked = !musicEnabled;
}

/** URL звука разреза на каждый эмодзи (6 файлов на 10 типов — часть клипов переиспользуется). */
const sliceSoundUrlByEmoji = {
    '🍌': new URL('./src/assets/sounds/Sound Of Fruit Slice.mp3', import.meta.url).href,
    '🍎': new URL('./src/assets/sounds/Sound Of Fruit Slice 2.mp3', import.meta.url).href,
    '🍉': new URL('./src/assets/sounds/Sound Of Fruit Slice 3.mp3', import.meta.url).href,
    '🍊': new URL('./src/assets/sounds/Sound Of Fruit Slice 4.mp3', import.meta.url).href,
    '🍗': new URL('./src/assets/sounds/Sound Of Meat Slice.mp3', import.meta.url).href,
    '🥩': new URL('./src/assets/sounds/Sound Of Meat Slice2.mp3', import.meta.url).href,
    '🥦': new URL('./src/assets/sounds/Sound Of Fruit Slice 2.mp3', import.meta.url).href,
    '🥬': new URL('./src/assets/sounds/Sound Of Fruit Slice.mp3', import.meta.url).href,
    '🍆': new URL('./src/assets/sounds/Sound Of Fruit Slice 3.mp3', import.meta.url).href,
    '🍅': new URL('./src/assets/sounds/Sound Of Fruit Slice 3.mp3', import.meta.url).href
};

const SLICE_SFX_FALLBACK_POOL = [...new Set(Object.values(sliceSoundUrlByEmoji))].filter(Boolean);
let sliceSfxRot = 0;

function playSliceSoundForTarget(fruit) {
    if (fruit.levelMode === 'fruit' && fruit.emoji && sliceSoundUrlByEmoji[fruit.emoji]) {
        playSliceSound(fruit.emoji);
        return;
    }
    if (!SLICE_SFX_FALLBACK_POOL.length) return;
    const url = SLICE_SFX_FALLBACK_POOL[sliceSfxRot++ % SLICE_SFX_FALLBACK_POOL.length];
    playOneShotSfx(url, 0.88);
}

function playSliceSound(emoji) {
    if (!soundEffectsEnabled) return;
    playOneShotSfx(sliceSoundUrlByEmoji[emoji], 0.88);
}

/**
 * Вся озвучка: src/assets/sounds/voice/<lang>/<category>/<key>.mp3 (тексты — src/voice/lines.js).
 * category: letters | numbers | fruit | board | praise | win | words.
 * VOICE_URLS[lang][category][key] = url; ключи в NFC (имена файлов на macOS бывают в NFD).
 */
const VOICE_URLS = {};
for (const [path, href] of Object.entries(
    import.meta.glob('./src/assets/sounds/voice/*/*/*.mp3', { eager: true, query: '?url', import: 'default' })
)) {
    const m = path.match(/voice\/([^/]+)\/([^/]+)\/([^/]+)\.mp3$/);
    if (!m) continue;
    const [, lang, category, key] = m;
    ((VOICE_URLS[lang] ??= {})[category] ??= {})[key.normalize('NFC')] = href;
}

function voiceMap(category, lang = uiLang) {
    return VOICE_URLS[lang]?.[category] ?? {};
}

function voiceUrl(category, key, lang = uiLang) {
    return key == null ? null : voiceMap(category, lang)[String(key).normalize('NFC')] ?? null;
}

function voiceUrlsOfLang(lang) {
    return Object.values(VOICE_URLS[lang] ?? {}).flatMap((m) => Object.values(m));
}

function spawnVoiceUrlResolve(emoji) {
    return voiceUrl('fruit', FRUIT_STEM_BY_EMOJI[emoji]);
}

/** Картинка слова (режим слов) — имя файла = слово: кот.png / cat.png (images/words/ru|en, png|jpg|jpeg|webp) */
const ruWordImageByText = Object.fromEntries(
    Object.entries(
        import.meta.glob('./src/assets/images/words/ru/*.{png,jpg,jpeg,webp,PNG,JPG,JPEG,WEBP}', {
            eager: true,
            query: '?url',
            import: 'default'
        })
    ).map(([path, href]) => [path.replace(/^.*\//, '').replace(/\.[^.]+$/, '').toLowerCase(), href])
);
const enWordImageByText = Object.fromEntries(
    Object.entries(
        import.meta.glob('./src/assets/images/words/en/*.{png,jpg,jpeg,webp,PNG,JPG,JPEG,WEBP}', {
            eager: true,
            query: '?url',
            import: 'default'
        })
    ).map(([path, href]) => [path.replace(/^.*\//, '').replace(/\.[^.]+$/, '').toLowerCase(), href])
);
/** Для греческого картинок пока нет — показывается эмодзи слова */
const WORD_IMAGES_BY_LANG = { ru: ruWordImageByText, en: enWordImageByText };

function wordImageUrl(word) {
    if (!word) return null;
    return WORD_IMAGES_BY_LANG[uiLang]?.[String(word).toLowerCase()] || null;
}

/** Прогрев картинок слов текущего языка — чтобы первый показ был без задержки */
function preloadWordImages() {
    for (const u of Object.values(WORD_IMAGES_BY_LANG[uiLang] ?? {})) {
        const im = new Image();
        im.src = u;
    }
}

function pickRandomUrl(arr) {
    return arr && arr.length ? arr[Math.floor(Math.random() * arr.length)] : null;
}

/** Голосовая похвала на серию — рандом из набора текущего языка */
function playPraiseSound() {
    if (!soundEffectsEnabled) return;
    const u = pickRandomUrl(Object.values(voiceMap('praise')));
    if (u) playOneShotSfx(u, 1.0);
}

/** «Удар рукой!» / «Удар ногой!» при появлении доски в соответствующей зоне */
function playBoardHintSound(strikeKind) {
    if (!soundEffectsEnabled) return;
    const u = voiceUrl('board', strikeKind);
    if (u) playOneShotSfx(u, 1.0);
}

/** «Замедление!» при срезе бонуса */
function playBonusSound(kind) {
    if (!soundEffectsEnabled) return;
    const u = voiceUrl('bonus', kind);
    if (u) playOneShotSfx(u, 1.0);
}

/** Фраза победы на экране победы */
function playWinSound() {
    if (!soundEffectsEnabled) return;
    const u = pickRandomUrl(Object.values(voiceMap('win')));
    if (u) playOneShotSfx(u, 1.0);
}

/** Озвучка собранного слова целиком */
function playWordSound(word) {
    if (!soundEffectsEnabled || !word) return;
    const u = voiceUrl('words', voiceKey(word));
    if (u) playOneShotSfx(u, 1.0);
}

function playSpawnVoice(emoji) {
    if (!soundEffectsEnabled) return;
    const url = spawnVoiceUrlResolve(emoji);
    if (!url) return;
    playOneShotSfx(url, 0.95);
}

/** Озвучка буквы при появлении — по языку UI */
function playLetterSpawnSound(char) {
    if (!soundEffectsEnabled || !char) return;
    const url = voiceUrl('letters', voiceKey(char));
    if (!url) return;
    playOneShotSfx(url, 0.95);
}

/** Озвучка цифры при появлении (1 … 10) */
function playNumberSpawnSound(n) {
    if (!soundEffectsEnabled || !Number.isFinite(n)) return;
    const url = voiceUrl('numbers', Math.floor(n));
    if (!url) return;
    playOneShotSfx(url, 0.95);
}

/** Числовые уровни: по кругу только 1 … NUMBER_SPAWN_CYCLE_MAX (озвучка — voice/<lang>/numbers) */
const NUMBER_SPAWN_CYCLE_MAX = 10;

const MENU_MUSIC_URL = new URL('./src/assets/sounds/menu.mp3', import.meta.url).href;
/** Фоновые треки в игре — все .mp3 из src/assets/sounds/OST */
const GAME_BG_TRACKS = Object.values(
    import.meta.glob('./src/assets/sounds/OST/*.mp3', { eager: true, query: '?url', import: 'default' })
);

/** Декодированные буферы для SFX: на iPad/WebKit второй HTMLAudio часто молчит, пока играет музыка */
const sfxAudioBufferByUrl = new Map();
const sfxAudioBufferPromiseByUrl = new Map();

function getOrCreateSfxContext() {
    try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        if (!window.__ninjaAudioCtx) window.__ninjaAudioCtx = new AC();
        return window.__ninjaAudioCtx;
    } catch (_) {
        return null;
    }
}

function ensureSfxAudioBuffer(ctx, url) {
    if (!url || !ctx) return Promise.reject(new Error('no ctx/url'));
    const hit = sfxAudioBufferByUrl.get(url);
    if (hit) return Promise.resolve(hit);
    const inflight = sfxAudioBufferPromiseByUrl.get(url);
    if (inflight) return inflight;
    const p = fetch(url)
        .then((r) => r.arrayBuffer())
        .then((ab) => ctx.decodeAudioData(ab))
        .then((buf) => {
            sfxAudioBufferByUrl.set(url, buf);
            sfxAudioBufferPromiseByUrl.delete(url);
            return buf;
        })
        .catch((e) => {
            sfxAudioBufferPromiseByUrl.delete(url);
            throw e;
        });
    sfxAudioBufferPromiseByUrl.set(url, p);
    return p;
}

function playDecodedSfx(ctx, buffer, volume) {
    if (ctx.state === 'suspended') void ctx.resume();
    const src = ctx.createBufferSource();
    const gain = ctx.createGain();
    gain.gain.value = volume;
    src.buffer = buffer;
    src.connect(gain);
    gain.connect(ctx.destination);
    src.start(0);
}

function playOneShotSfx(url, volume) {
    if (!soundEffectsEnabled || !url) return;
    const ctx = window.__ninjaAudioCtx || getOrCreateSfxContext();
    const ready = ctx && sfxAudioBufferByUrl.get(url);
    if (ctx && ready) {
        try {
            playDecodedSfx(ctx, ready, volume);
        } catch (_) {
            fallbackHtmlOneShot(url, volume);
        }
        return;
    }
    if (ctx) {
        void ensureSfxAudioBuffer(ctx, url)
            .then((buf) => {
                if (!soundEffectsEnabled) return;
                try {
                    playDecodedSfx(ctx, buf, volume);
                } catch (_) {
                    fallbackHtmlOneShot(url, volume);
                }
            })
            .catch(() => fallbackHtmlOneShot(url, volume));
        return;
    }
    fallbackHtmlOneShot(url, volume);
}

function fallbackHtmlOneShot(url, volume) {
    const a = new Audio(url);
    a.volume = volume;
    void a.play().catch(() => {});
}

/**
 * На проде (CDN, холодный кэш) одновременная подгрузка всех OST + параллельный decodeAudioData для SFX
 * даёт рывки главного потока; локально кэш/диск маскирует это.
 */
function preloadHtmlAudioUrl(url) {
    if (!url) return;
    const a = new Audio();
    a.preload = 'auto';
    a.src = url;
    void a.load();
}

function scheduleStaggeredOstPreload() {
    const tracks = GAME_BG_TRACKS.filter(Boolean);
    if (!tracks.length) return;
    let i = 0;
    const step = () => {
        if (i >= tracks.length) return;
        preloadHtmlAudioUrl(tracks[i++]);
        setTimeout(step, 120);
    };
    const kick = () => step();
    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(kick, { timeout: 1800 });
    } else {
        setTimeout(kick, 400);
    }
}

/**
 * Декодирует набор URL в буферы параллельно с ограничением «в полёте».
 * Параллель (вместо строго серийного 16 мс) на iPad готовит озвучку в разы быстрее,
 * а лимит concurrency не даёт decodeAudioData «забить» главный поток.
 * ensureSfxAudioBuffer дедуплицирует — повторные вызовы по тем же URL дешёвые.
 */
function warmSfxBuffers(urls, concurrency = 6) {
    const ctx = getOrCreateSfxContext();
    if (!ctx) return Promise.resolve();
    const queue = [...new Set(urls)].filter((u) => u && !sfxAudioBufferByUrl.has(u));
    if (!queue.length) return Promise.resolve();
    let idx = 0;
    const worker = async () => {
        while (idx < queue.length) {
            const u = queue[idx++];
            try {
                await ensureSfxAudioBuffer(ctx, u);
            } catch (_) {}
        }
    };
    const n = Math.max(1, Math.min(concurrency, queue.length));
    return Promise.all(Array.from({ length: n }, () => worker()));
}

/** Звуки, нужные конкретному уровню в текущем языке (срезы + озвучка режима) — для приоритетного прогрева */
function currentLevelSfxUrls(cfg) {
    const urls = [...SLICE_SFX_FALLBACK_POOL];
    /** Похвала и фразы победы нужны в любом режиме */
    urls.push(...Object.values(voiceMap('praise')), ...Object.values(voiceMap('win')), ...Object.values(voiceMap('hint')));
    if (SLOWMO_BONUS_MODES.has(cfg?.mode)) urls.push(...Object.values(voiceMap('bonus')));
    if (cfg?.mode === 'fruit') {
        urls.push(...Object.values(voiceMap('fruit')));
    } else if (cfg?.mode === 'letter') {
        urls.push(...Object.values(voiceMap('letters')));
    } else if (cfg?.mode === 'number') {
        urls.push(...Object.values(voiceMap('numbers')));
    } else if (cfg?.mode === 'word') {
        urls.push(...Object.values(voiceMap('letters')), ...Object.values(voiceMap('words')));
    } else if (cfg?.mode === 'board') {
        urls.push(...Object.values(voiceMap('board')));
    }
    return urls.filter(Boolean);
}

/**
 * Фоновой прогрев на загрузке: срезы + озвучка ТОЛЬКО текущего языка, без слов (их греет режим слов).
 * Раньше декодировались все ~430 файлов трёх языков — в памяти это 80–160 МБ PCM; на телефонах
 * давление на память и паузы сборщика мусора давали фризы.
 */
function essentialSfxUrls(lang) {
    const cats = VOICE_URLS[lang] ?? {};
    const voice = Object.entries(cats)
        .filter(([category]) => category !== 'words')
        .flatMap(([, map]) => Object.values(map));
    return [...new Set([...SLICE_SFX_FALLBACK_POOL, ...voice])].filter(Boolean);
}

/** Освободить декодированную озвучку других языков (после смены языка) */
function evictVoiceBuffersExcept(lang) {
    for (const other of VOICE_LANGS) {
        if (other === lang) continue;
        for (const u of voiceUrlsOfLang(other)) sfxAudioBufferByUrl.delete(u);
    }
}

function warmSfxAudioBuffersYielding() {
    void warmSfxBuffers(essentialSfxUrls(uiLang), 3);
}

/** Ранняя загрузка/декод mp3 — иначе первый рез/озвучка на проде ждёт сеть/декодер */
function preloadGameAudio() {
    if (soundEffectsEnabled) {
        /** Декодируем сразу в буферы (fetch внутри ensureSfxAudioBuffer прогреет и HTTP-кэш).
         *  Сотни new Audio() на iOS не плодим — там лимит на медиа-элементы. */
        warmSfxAudioBuffersYielding();
    }
    if (musicEnabled) {
        preloadHtmlAudioUrl(MENU_MUSIC_URL);
        scheduleStaggeredOstPreload();
    }
}

/** База WASM с того же origin, что и страница (npm run prepare:wasm → public/mediapipe-wasm) */
function getMediapipeWasmUrl() {
    let base = import.meta.env.BASE_URL || '/';
    if (!base.endsWith('/')) base += '/';
    return new URL('mediapipe-wasm', window.location.origin + base).href;
}

/**
 * iOS / iPad Chrome (WebKit): нужен реальный play() по жесту; data:-WAV часто молчит.
 * Цепочка mp3 с того же origin + сброс AudioContext.
 */
let htmlAudioUnlocked = false;
let audioUnlockBusy = false;

function resumeSharedAudioContext() {
    const ctx = getOrCreateSfxContext();
    if (ctx && ctx.state === 'suspended') void ctx.resume();
}

function tryUnlockAudioOnUserGesture() {
    if (htmlAudioUnlocked || audioUnlockBusy) return;
    audioUnlockBusy = true;
    resumeSharedAudioContext();

    const srcs = [sliceSoundUrlByEmoji['🍌'], sliceSoundUrlByEmoji['🍎'], MENU_MUSIC_URL];

    const playSrcAt = (i) => {
        if (i >= srcs.length) return Promise.reject(new Error('no unlock src'));
        const a = new Audio();
        a.preload = 'auto';
        a.src = srcs[i];
        a.volume = 0.04;
        try {
            a.load();
        } catch (_) {}
        return a
            .play()
            .then(() => {
                try {
                    a.pause();
                    a.src = '';
                } catch (_) {}
            })
            .catch(() => playSrcAt(i + 1));
    };

    const busyTimer = setTimeout(() => {
        audioUnlockBusy = false;
    }, 3000);
    void playSrcAt(0)
        .then(() => {
            htmlAudioUnlocked = true;
        })
        .catch(() => {})
        .finally(() => {
            clearTimeout(busyTimer);
            audioUnlockBusy = false;
        });
}

let menuMusicAudio = null;
let gameMusicAudio = null;
let gameMusicOnEnded = null;
/** Перемешанный порядок OST на сессию игры */
let gameMusicPlaylist = [];
let gameMusicPlaylistIndex = 0;

function shuffleArrayInPlace(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
}

function getMenuMusicAudio() {
    if (!menuMusicAudio) {
        menuMusicAudio = new Audio(MENU_MUSIC_URL);
        menuMusicAudio.loop = true;
        menuMusicAudio.volume = 0.52;
    }
    return menuMusicAudio;
}

function playMenuMusic() {
    if (!musicEnabled) return;
    void getMenuMusicAudio().play().catch(() => {});
}

function pauseMenuMusic() {
    if (menuMusicAudio) {
        menuMusicAudio.pause();
        menuMusicAudio.currentTime = 0;
    }
}

function stopGameMusic() {
    if (gameMusicAudio && gameMusicOnEnded) {
        gameMusicAudio.removeEventListener('ended', gameMusicOnEnded);
    }
    if (gameMusicAudio) {
        gameMusicAudio.pause();
        gameMusicAudio = null;
    }
    gameMusicOnEnded = null;
}

function playGameMusicTrackAt(index) {
    if (!musicEnabled) {
        stopGameMusic();
        return;
    }
    stopGameMusic();
    if (!gameMusicPlaylist.length) return;
    gameMusicPlaylistIndex = ((index % gameMusicPlaylist.length) + gameMusicPlaylist.length) % gameMusicPlaylist.length;
    const url = gameMusicPlaylist[gameMusicPlaylistIndex];
    const a = new Audio(url);
    a.volume = 0.46;
    gameMusicOnEnded = () => {
        gameMusicPlaylistIndex = (gameMusicPlaylistIndex + 1) % gameMusicPlaylist.length;
        playGameMusicTrackAt(gameMusicPlaylistIndex);
    };
    a.addEventListener('ended', gameMusicOnEnded);
    gameMusicAudio = a;
    void a.play().catch(() => {});
}

function startGameMusicPlaylist() {
    pauseMenuMusic();
    if (!musicEnabled || !GAME_BG_TRACKS.length) return;
    gameMusicPlaylist = [...GAME_BG_TRACKS];
    shuffleArrayInPlace(gameMusicPlaylist);
    gameMusicPlaylistIndex = 0;
    playGameMusicTrackAt(0);
}

const video = document.getElementById('webcam');
const canvasElement = document.getElementById('game-canvas');
const canvasCtx = canvasElement.getContext('2d');
const scoreDisplay = document.getElementById('score-display');
const slowMoIndicatorEl = document.getElementById('slowmo-indicator');
const loadingElement = document.getElementById('loading');
const mainMenu = document.getElementById('main-menu');
const levelGrid = document.getElementById('level-grid');
const hudGame = document.getElementById('hud-game');
const levelDisplay = document.getElementById('level-display');
const btnBackMenu = document.getElementById('btn-back-menu');
const comboDisplay = document.getElementById('combo-display');
const wordProgressEl = document.getElementById('word-progress');
const wordRevealEl = document.getElementById('word-reveal');
const wordRevealImg = document.getElementById('word-reveal-img');
const wordRevealEmoji = document.getElementById('word-reveal-emoji');
const wordRevealText = document.getElementById('word-reveal-text');
const winOverlay = document.getElementById('win-overlay');
const winStarsEl = document.getElementById('win-stars');
const winTitleEl = document.getElementById('win-title');
const winScoreEl = document.getElementById('win-score');
const btnWinNext = document.getElementById('btn-win-next');
const btnWinMenu = document.getElementById('btn-win-menu');
const winAutoTimerEl = document.getElementById('win-auto-timer');
const winAutoRingEl = document.getElementById('win-auto-ring-progress');
const winAutoCountdownEl = document.getElementById('win-auto-countdown');
const winAutoHintEl = document.getElementById('win-auto-hint');

let poseLandmarker;
let visionTasksResolver = null;
let mediapipePoseDelegate = 'CPU';
let currentPoseResults = null;
let lastVideoTime = -1;

/**
 * Новый кадр камеры. Для потока с камеры video.currentTime растёт непрерывно, а не скачком на кадр,
 * поэтому сравнение currentTime срабатывало на каждом кадре отрисовки — и один и тот же кадр камеры
 * распознавался по нескольку раз (лишняя нагрузка: на Android CPU-воркер работал без передышки).
 * requestVideoFrameCallback сообщает о каждом реальном кадре; без него — запасной путь по currentTime.
 */
let videoFrameSeq = 0;
let lastTakenFrameSeq = -1;
let lastVideoFrameCbMs = 0;

function startVideoFrameWatch() {
    if (typeof video.requestVideoFrameCallback !== 'function') return;
    const onFrame = () => {
        videoFrameSeq++;
        lastVideoFrameCbMs = performance.now();
        video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
}

/** Колбэки кадров приходят (видео играет и браузер их поддерживает) */
function videoFrameWatchAlive() {
    return lastVideoFrameCbMs > 0 && performance.now() - lastVideoFrameCbMs < 500;
}

function hasNewVideoFrame() {
    return videoFrameWatchAlive() ? videoFrameSeq !== lastTakenFrameSeq : video.currentTime !== lastVideoTime;
}

function markVideoFrameTaken() {
    lastTakenFrameSeq = videoFrameSeq;
    lastVideoTime = video.currentTime;
}
/** Монотонный timestamp для detectForVideo (Android иногда откатывает video.currentTime) */
let lastDetectTsMs = -1;
/** Интерполяция display-landmarks между кадрами камеры (~30 fps → 120 Hz rAF) */
const posePrevTargetByKey = new Map();
const poseTargetByKey = new Map();
const poseDisplayByKey = new Map();
const displayPersonOrder = [];
let poseFrameTsPrev = -1;
let poseFrameTsCurr = -1;
let poseFrameIntervalMs = 33.33;
/** performance.now() в момент последнего commitPoseTargetsFromFrame — для lerp между кадрами камеры */
let poseFrameCommitPerfMs = 0;
let score = 0;
let fruits = [];
/** Статичные доски-мишени (режим board): разбиваются ударом руки или ноги */
let boards = [];
/** Чередование зон: высоко (рука) ↔ низко (нога) — предсказуемо для детей */
let nextBoardStrikeKind = 'hand';
/** Предыдущие экранные точки стоп/лодыжек по ключу `${personKey}:${lmIdx}` — для сегментов удара ногой */
let prevFootPointByKey = new Map();
let particles = [];
let isPlaying = false;

/** Серия (комбо): растёт за каждый успешный рез, обнуляется на промах */
let comboStreak = 0;
let comboBest = 0;
/** Прогресс уровня и точность для звёзд */
let levelGoodHits = 0;
let levelBadEvents = 0;
let levelComplete = false;
/** Всплывающие надписи («Серия x3», «Молодец!») и кратковременная вспышка экрана */
let floatingTexts = [];
let screenFlash = 0;
/** Салют на экране победы */
let winBurstTimer = 0;

/** Очко за каждый множитель серии (растёт по мере серии) */
function comboMultiplier() {
    return Math.min(5, 1 + Math.floor(comboStreak / 5));
}

/** Детские слова по языку UI — src/voice/lines.js (там же эмодзи и произношение) */
const WORD_EMOJI = Object.fromEntries(
    Object.values(WORDS).flatMap((list) => list.map(([word, emoji]) => [word, emoji]))
);

function wordEmoji(word) {
    return word ? WORD_EMOJI[String(word).toUpperCase()] || null : null;
}

function wordListForUiLang() {
    return (WORDS[uiLang] ?? WORDS.ru).map(([word]) => word);
}

/** Состояние режима слов */
let wordQueue = [];
let wordQueueIndex = 0;
let currentWord = '';
let wordProgress = 0;
let wordsCompleted = 0;
/** Пауза с показом картинки собранного слова */
let wordRevealActive = false;
let wordRevealTimer = 0;
/** Показ собранного слова: слово звучит ~1 с, потом ещё пауза, чтобы ребёнок успел его услышать и увидеть */
const WORD_REVEAL_MS = 3200;
/**
 * Пауза после реза (или вылета) буквы перед следующей. Без неё следующая буква появлялась сразу
 * и резалась случайно — рукой, которая просто опускалась после прошлого удара.
 */
const WORD_LETTER_GAP_MS = 1300;
/** Date.now(), раньше которого новая буква слова не вылетает */
let wordNextLetterAt = 0;

function resetWordState() {
    wordQueue = [...wordListForUiLang()];
    shuffleArrayInPlace(wordQueue);
    wordQueueIndex = 0;
    wordProgress = 0;
    wordsCompleted = 0;
    currentWord = wordQueue[0] || '';
}

function advanceToNextWord() {
    wordQueueIndex = (wordQueueIndex + 1) % Math.max(1, wordQueue.length);
    currentWord = wordQueue[wordQueueIndex] || '';
    wordProgress = 0;
}

/** В режиме слов выпадает только следующая нужная буква — без отвлекающих, чтобы не путать детей */
function pickWordSpawnChar() {
    const need = currentWord[wordProgress];
    if (need) return need;
    const alphabet = letterAlphabetForUiLang();
    return alphabet[Math.floor(Math.random() * alphabet.length)];
}

/** Всплывающая надпись, поднимается и затухает; компенсирует CSS-зеркало canvas (как буквы) */
class FloatingText {
    constructor(x, y, text, color) {
        this.x = x;
        this.y = y;
        this.text = text;
        this.color = color || '#00f3ff';
        this.life = 1;
        this.vy = -1.4;
        this.scale = 0.6;
    }
    update(dt = 1) {
        this.y += this.vy * dt;
        this.vy *= 0.96;
        this.scale += (1 - this.scale) * 0.18 * dt;
        this.life -= 0.018 * dt;
    }
    draw(ctx) {
        const a = Math.max(0, this.life);
        if (a <= 0) return;
        const { minSide } = gameLayout;
        const fontPx = Math.max(26, minSide * 0.06) * this.scale;
        ctx.save();
        ctx.translate(this.x, this.y);
        ctx.scale(-1, 1); // компенсация CSS scaleX(-1)
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = `900 ${fontPx}px "Outfit", "Segoe UI", system-ui, sans-serif`;
        ctx.globalAlpha = a;
        ctx.lineWidth = Math.max(4, fontPx * 0.14);
        ctx.strokeStyle = 'rgba(8,10,20,0.8)';
        ctx.strokeText(this.text, 0, 0);
        ctx.shadowColor = this.color;
        ctx.shadowBlur = fontPx * 0.5;
        ctx.fillStyle = this.color;
        ctx.fillText(this.text, 0, 0);
        ctx.restore();
    }
}

function spawnComboText(x, y, color) {
    const mult = comboMultiplier();
    let label;
    if (comboStreak > 0 && comboStreak % 5 === 0) {
        label = `${t('praiseCombo')} x${mult}!`;
    } else if (mult > 1) {
        label = `x${mult}`;
    } else {
        return;
    }
    floatingTexts.push(new FloatingText(x, y, label, color));
}

function juiceBurst(x, y, color, dots, sparks) {
    particles.push(new SliceBurst(x, y, color));
    for (let p = 0; p < dots; p++) particles.push(new Particle(x, y, color, 'dot'));
    for (let p = 0; p < sparks; p++) particles.push(new Particle(x, y, color, 'spark'));
}

function updateComboHud() {
    if (!comboDisplay) return;
    if (comboStreak >= 2) {
        comboDisplay.textContent = `${t('comboLabel')} x${comboMultiplier()} · ${comboStreak}`;
        comboDisplay.classList.remove('is-hidden');
        comboDisplay.classList.remove('combo-pop');
        void comboDisplay.offsetWidth; // перезапуск CSS-анимации
        comboDisplay.classList.add('combo-pop');
    } else {
        comboDisplay.classList.add('is-hidden');
    }
}

function registerGoodHit(fruit, points) {
    comboStreak += 1;
    if (comboStreak > comboBest) comboBest = comboStreak;
    levelGoodHits += 1;
    score += points * comboMultiplier();
    scoreDisplay.innerText = formatScore(score);
    updateComboHud();
    spawnComboText(fruit.x, fruit.y - fruit.radius * 0.6, fruit.color);
    if (comboStreak > 0 && comboStreak % 5 === 0) {
        playPraiseSound();
        screenFlash = Math.max(screenFlash, 0.22);
    } else {
        screenFlash = Math.max(screenFlash, 0.1);
    }
}

function breakCombo() {
    if (comboStreak > 0) {
        comboStreak = 0;
        updateComboHud();
    }
}

function updateWordHud() {
    if (!wordProgressEl) return;
    if (getCurrentLevelConfig().mode !== 'word') {
        wordProgressEl.classList.add('is-hidden');
        return;
    }
    wordProgressEl.classList.remove('is-hidden');
    wordProgressEl.innerHTML = '';
    const prompt = document.createElement('span');
    prompt.className = 'word-prompt';
    prompt.textContent = `${t('wordPrompt')}:`;
    wordProgressEl.appendChild(prompt);
    for (let i = 0; i < currentWord.length; i++) {
        const slot = document.createElement('span');
        slot.className = 'word-slot' + (i < wordProgress ? ' is-filled' : '');
        slot.textContent = currentWord[i];
        wordProgressEl.appendChild(slot);
    }
}

function showWordReveal(word) {
    if (!wordRevealEl) return;
    /** Приоритет — картинка (если положили файл), иначе подходящий эмодзи */
    const url = wordImageUrl(word);
    const emoji = url ? null : wordEmoji(word);
    if (wordRevealImg) {
        if (url) {
            wordRevealImg.src = url;
            wordRevealImg.alt = word;
            wordRevealImg.classList.remove('is-hidden');
        } else {
            wordRevealImg.removeAttribute('src');
            wordRevealImg.classList.add('is-hidden');
        }
    }
    if (wordRevealEmoji) {
        if (emoji) {
            wordRevealEmoji.textContent = emoji;
            wordRevealEmoji.classList.remove('is-hidden');
        } else {
            wordRevealEmoji.textContent = '';
            wordRevealEmoji.classList.add('is-hidden');
        }
    }
    if (wordRevealText) wordRevealText.textContent = word;
    wordRevealEl.classList.remove('is-hidden');
}

function hideWordReveal() {
    wordRevealEl?.classList.add('is-hidden');
}

function clearWordReveal() {
    if (wordRevealTimer) {
        clearTimeout(wordRevealTimer);
        wordRevealTimer = 0;
    }
    wordRevealActive = false;
    hideWordReveal();
}

function onWordCompleted(fruit) {
    wordsCompleted += 1;
    playWordSound(currentWord);
    floatingTexts.push(new FloatingText(fruit.x, fruit.y - fruit.radius, currentWord, '#76ff03'));
    score += 50 * comboMultiplier();
    scoreDisplay.innerText = formatScore(score);
    screenFlash = Math.max(screenFlash, 0.28);

    /** Пауза: показываем картинку собранного слова, спавн/рез на это время выключены */
    const cfg = getCurrentLevelConfig();
    const isLast = wordsCompleted >= (cfg.wordGoal || 3);
    const finishedWord = currentWord;
    wordRevealActive = true;
    showWordReveal(finishedWord);
    if (wordRevealTimer) clearTimeout(wordRevealTimer);
    wordRevealTimer = setTimeout(() => {
        wordRevealTimer = 0;
        wordRevealActive = false;
        hideWordReveal();
        if (isLast) {
            completeLevel();
            return;
        }
        /** Чистим оставшиеся буквы предыдущего слова — следующее начинаем «с нуля» */
        fruits.length = 0;
        advanceToNextWord();
        updateWordHud();
        lastSpawnTime = Date.now();
    }, WORD_REVEAL_MS);
}

function checkLevelGoal() {
    const cfg = getCurrentLevelConfig();
    if (cfg.mode === 'word') return;
    if (!levelComplete && cfg.goal && levelGoodHits >= cfg.goal) {
        completeLevel();
    }
}

/** Рез засчитан: комбо, очки, режим слов, «сок» */
function handleSliceScoring(fruit) {
    playSliceSoundForTarget(fruit);
    if (fruit.bonus === 'slowmo') {
        activateSlowMo(fruit);
        return;
    }
    if (fruit.levelMode === 'word') {
        wordNextLetterAt = Date.now() + WORD_LETTER_GAP_MS;
        const need = currentWord[wordProgress];
        if (need && fruit.glyphChar === need) {
            wordProgress += 1;
            registerGoodHit(fruit, 10);
            juiceBurst(fruit.x, fruit.y, fruit.color, 26 + comboMultiplier() * 6, 16);
            updateWordHud();
            if (wordProgress >= currentWord.length) onWordCompleted(fruit);
        } else {
            /** Неверная буква — мягко: без штрафа и без сброса серии (детский режим) */
            juiceBurst(fruit.x, fruit.y, 'rgba(185,195,215,1)', 8, 4);
        }
        return;
    }
    registerGoodHit(fruit, 10);
    const extra = Math.min(18, comboMultiplier() * 4);
    juiceBurst(fruit.x, fruit.y, fruit.color, 26 + extra, 16);
    checkLevelGoal();
}

/** Бонус «замедление» срезан: без очков и серии — просто всё замедляется */
function activateSlowMo(fruit) {
    slowMoUntil = Date.now() + SLOWMO_DURATION_MS;
    playBonusSound('slowmo');
    floatingTexts.push(new FloatingText(fruit.x, fruit.y - fruit.radius, t('slowMoBonus'), SLOWMO_BONUS_COLOR));
    juiceBurst(fruit.x, fruit.y, SLOWMO_BONUS_COLOR, 34, 20);
    screenFlash = Math.max(screenFlash, 0.24);
}

function shouldSpawnSlowMoBonus(levelCfg, nowMs) {
    return (
        SLOWMO_BONUS_MODES.has(levelCfg.mode) &&
        nowMs >= slowMoUntil &&
        nowMs - lastSlowMoBonusSpawnAt >= SLOWMO_BONUS_MIN_GAP_MS &&
        !fruits.some((f) => f.bonus && !f.isSliced) &&
        Math.random() < SLOWMO_BONUS_CHANCE
    );
}

let slowMoIndicatorShown = '';

/** HUD: «🐌 5» пока действует замедление; DOM трогаем только при смене секунды */
function updateSlowMoIndicator(nowMs) {
    if (!slowMoIndicatorEl) return;
    const left = slowMoUntil - nowMs;
    const label = left > 0 ? `${SLOWMO_BONUS_EMOJI} ${Math.ceil(left / 1000)}` : '';
    if (label === slowMoIndicatorShown) return;
    slowMoIndicatorShown = label;
    slowMoIndicatorEl.textContent = label;
    slowMoIndicatorEl.classList.toggle('is-hidden', !label);
}

function resetSlowMo() {
    slowMoUntil = 0;
    lastSlowMoBonusSpawnAt = Date.now();
    updateSlowMoIndicator(Date.now());
}

/** Предмет улетел вниз несрезанным */
function handleMiss() {
    if (getCurrentLevelConfig().mode === 'word') {
        wordNextLetterAt = Date.now() + WORD_LETTER_GAP_MS;
        return; // букв много — не штрафуем
    }
    levelBadEvents += 1;
    breakCombo();
    score = Math.max(0, score - MISS_PENALTY);
    scoreDisplay.innerText = formatScore(score);
}

function computeStars() {
    const attempts = levelGoodHits + levelBadEvents;
    const acc = attempts > 0 ? levelGoodHits / attempts : 1;
    if (acc >= 0.9) return 3;
    if (acc >= 0.7) return 2;
    return 1;
}

function completeLevel() {
    if (levelComplete) return;
    levelComplete = true;
    comboDisplay?.classList.add('is-hidden');
    playWinSound();
    winBurstTimer = 0;
    showWinOverlay(computeStars());
}

const WIN_AUTO_NEXT_MS = 4000;
/** Длина окружности SVG-кольца (r=28) для визуального таймера автоперехода */
const WIN_AUTO_RING_C = 2 * Math.PI * 28;
let autoNextLevelTimer = 0;
let autoNextCountdownRaf = 0;
let autoNextDeadline = 0;

function clearAutoNextLevelTimer() {
    if (autoNextLevelTimer) {
        clearTimeout(autoNextLevelTimer);
        autoNextLevelTimer = 0;
    }
    if (autoNextCountdownRaf) {
        cancelAnimationFrame(autoNextCountdownRaf);
        autoNextCountdownRaf = 0;
    }
    autoNextDeadline = 0;
    winAutoTimerEl?.classList.add('is-hidden');
    winAutoHintEl?.classList.add('is-hidden');
    if (winAutoRingEl) winAutoRingEl.style.strokeDashoffset = '0';
}

function updateAutoNextVisual() {
    if (!autoNextDeadline) return;
    const remain = Math.max(0, autoNextDeadline - performance.now());
    const ratio = remain / WIN_AUTO_NEXT_MS;
    if (winAutoRingEl) {
        winAutoRingEl.style.strokeDashoffset = String(WIN_AUTO_RING_C * (1 - ratio));
    }
    if (winAutoCountdownEl) {
        winAutoCountdownEl.textContent = String(Math.max(1, Math.ceil(remain / 1000)));
    }
    if (remain > 0) {
        autoNextCountdownRaf = requestAnimationFrame(updateAutoNextVisual);
    } else if (winAutoCountdownEl) {
        winAutoCountdownEl.textContent = '0';
    }
}

function scheduleAutoNextLevel() {
    clearAutoNextLevelTimer();
    autoNextDeadline = performance.now() + WIN_AUTO_NEXT_MS;
    if (winAutoHintEl) winAutoHintEl.textContent = t('winAutoHint');
    winAutoTimerEl?.classList.remove('is-hidden');
    winAutoHintEl?.classList.remove('is-hidden');
    if (winAutoCountdownEl) winAutoCountdownEl.textContent = String(Math.ceil(WIN_AUTO_NEXT_MS / 1000));
    updateAutoNextVisual();
    autoNextLevelTimer = setTimeout(() => {
        autoNextLevelTimer = 0;
        if (isPlaying && levelComplete) goToNextLevel();
    }, WIN_AUTO_NEXT_MS);
}

function goToNextLevel() {
    clearAutoNextLevelTimer();
    tryUnlockAudioOnUserGesture();
    hideWinOverlay();
    startLevel(nextLevelIndexInsideMode(currentLevelIndex, selectedGameMode));
}

function showWinOverlay(stars) {
    if (winStarsEl) {
        winStarsEl.innerHTML = '';
        for (let i = 0; i < 3; i++) {
            const s = document.createElement('span');
            s.className = 'win-star' + (i < stars ? ' is-on' : '');
            s.textContent = '⭐';
            winStarsEl.appendChild(s);
        }
    }
    if (winTitleEl) winTitleEl.textContent = t('winTitle');
    if (winScoreEl) winScoreEl.textContent = `${t('winScoreLabel')}: ${score} · ${t('comboMax')}: ${comboBest}`;
    if (btnWinNext) {
        btnWinNext.textContent = t('winNextLevel');
        btnWinNext.classList.remove('is-hidden');
    }
    if (btnWinMenu) btnWinMenu.textContent = t('winToMenu');
    winOverlay?.classList.remove('is-hidden');
    scheduleAutoNextLevel();
}

function hideWinOverlay() {
    clearAutoNextLevelTimer();
    winOverlay?.classList.add('is-hidden');
}

/**
 * mode: fruit — эмодзи; letter — кириллица/латиница по языку UI; number — 1–10 по кругу; word — собрать слово.
 * goal — сколько объектов нужно срезать, чтобы пройти уровень; word: wordGoal — сколько слов собрать.
 */
const LEVELS = [
    { mode: 'fruit', maxConcurrent: 1, spawnIntervalMs: 2200, goal: 12 },
    { mode: 'fruit', maxConcurrent: 2, spawnIntervalMs: 1900, goal: 18 },
    { mode: 'fruit', maxConcurrent: 3, spawnIntervalMs: 1550, goal: 22 },
    { mode: 'number', maxConcurrent: 1, spawnIntervalMs: 2200, goal: 12 },
    { mode: 'number', maxConcurrent: 2, spawnIntervalMs: 1900, goal: 18 },
    { mode: 'number', maxConcurrent: 3, spawnIntervalMs: 1550, goal: 22 },
    { mode: 'word', maxConcurrent: 3, spawnIntervalMs: 1500, wordGoal: 12 },
    { mode: 'word', maxConcurrent: 4, spawnIntervalMs: 1350, wordGoal: 18 },
    { mode: 'word', maxConcurrent: 4, spawnIntervalMs: 1200, wordGoal: 22 },
    { mode: 'board', maxConcurrent: 1, spawnIntervalMs: 1100, goal: 20 },
    { mode: 'board', maxConcurrent: 2, spawnIntervalMs: 950, goal: 30 },
    { mode: 'board', maxConcurrent: 3, spawnIntervalMs: 800, goal: 40 }
];

/** Кадров подряд без пересечения с предметом, чтобы снова считать «новый вход» (трекинг мерцает на границе круга) */
const CONTACT_EXIT_DEBOUNCE_FRAMES = 7;
/** Штраф за предмет, улетевший вниз несрезанным (симметрично +10 за рез) */
const MISS_PENALTY = 10;
let currentLevelIndex = 0;
let selectedGameMode = 'fruit';
const MENU_GAME_MODES = ['fruit', 'number', 'word', 'board'];

function levelIndicesForMode(mode) {
    const out = [];
    for (let i = 0; i < LEVELS.length; i++) {
        if (LEVELS[i].mode === mode) out.push(i);
    }
    return out;
}

function firstLevelIndexForMode(mode) {
    const list = levelIndicesForMode(mode);
    return list.length ? list[0] : 0;
}

function nextLevelIndexInsideMode(currentIndex, mode) {
    const list = levelIndicesForMode(mode);
    if (!list.length) return 0;
    const at = list.indexOf(currentIndex);
    if (at < 0) return list[0];
    return list[(at + 1) % list.length];
}

function getCurrentLevelConfig() {
    return LEVELS[currentLevelIndex];
}

const I18N = {
    ru: {
        tierProducts: 'Продукты',
        tierLetters: 'Буквы',
        tierNumbers: 'Цифры',
        tierWords: 'Слова',
        tierBoards: 'Доски',
        hudAtOnce: '',
        comboLabel: 'Серия',
        comboMax: 'Макс. серия',
        wordPrompt: 'Собери слово',
        winTitle: 'Уровень пройден!',
        winScoreLabel: 'Счёт',
        winNextLevel: 'Дальше',
        winAutoHint: 'Следующий уровень через',
        winReplay: 'Ещё раз',
        winToMenu: 'Меню',
        praiseGreat: 'Молодец!',
        praiseSuper: 'Супер!',
        praiseWow: 'Вот это да!',
        praiseCombo: 'Серия',
        hudGoal: 'Цель',
        scorePrefix: 'Счёт: ',
        menuHeading: 'Выберите тип игры',
        menuHint: 'Сложность внутри выбранного типа меняется автоматически: 1 → 2 → 3.',
        quickSettingsAria: 'Язык, звук, музыка и число игроков',
        langLabel: 'Язык',
        playersOnCamera: 'Количество игроков',
        gamesGallery: 'Галерея игр',
        gamesGalleryAria: 'Перейти в галерею игр Blago Games',
        playersOneAria: 'Один игрок',
        playersTwoAria: 'Два игрока',
        speedLabel: 'Скорость',
        cameraLabel: 'Камера',
        camera_front: 'Фронтальная',
        camera_back: 'Задняя широкая',
        cameraBackHint: 'Задняя камера — для игры с телевизором: экран телефона смотрит от игроков.',
        speed_slow: 'Медленно',
        speed_normal: 'Обычно',
        speed_fast: 'Быстро',
        slowMoBonus: 'Замедление!',
        soundInGame: 'Звуки в игре',
        soundOffAria: 'Отключить звуки в игре',
        musicTitle: 'Музыка',
        musicDesc: 'Меню и игра',
        musicOffAria: 'Отключить музыку',
        fullscreenEnter: 'На весь экран',
        fullscreenExit: 'Свернуть',
        fullscreenEnterAria: 'Развернуть на весь экран',
        fullscreenExitAria: 'Выйти из полноэкранного режима',
        a2hsTitle: 'Игра на весь экран',
        a2hsSteps:
            '<li>Нажмите <b>«Поделиться»</b> <span class="a2hs-icon">⬆︎</span> внизу экрана Safari</li><li>Выберите <b>«На экран „Домой“»</b></li><li>Откройте игру с иконки на экране «Домой» — она запустится на весь экран</li>',
        a2hsClose: 'Понятно',
        backToMenu: 'Меню',
        loadingModels: 'Загрузка моделей…',
        errorTitle: 'Не удалось запустить игру.',
        errorHintGeneric:
            'Откройте консоль браузера (F12 → Console) и при необходимости пришлите текст ошибки.',
        errorHintCameraBlocked:
            'Браузер заблокировал камеру для этого сайта. Нажмите на значок замка слева от адреса → разрешите камеру, обновите страницу.',
        errorHintNoCamera:
            'Камера не найдена. Проверьте, что она подключена и не занята другим приложением.',
        errorHintTimeout:
            'Камера не успела запуститься. Отключите режим эмуляции устройства в DevTools (или выберите реальное устройство с камерой), закройте другие программы, использующие камеру, и обновите страницу.'
    },
    en: {
        tierProducts: 'Products',
        tierLetters: 'Letters',
        tierNumbers: 'Numbers',
        tierWords: 'Words',
        tierBoards: 'Boards',
        hudAtOnce: 'at once',
        comboLabel: 'Combo',
        comboMax: 'Best combo',
        wordPrompt: 'Spell the word',
        winTitle: 'Level complete!',
        winScoreLabel: 'Score',
        winNextLevel: 'Next',
        winAutoHint: 'Next level in',
        winReplay: 'Replay',
        winToMenu: 'Menu',
        praiseGreat: 'Great!',
        praiseSuper: 'Super!',
        praiseWow: 'Wow!',
        praiseCombo: 'Combo',
        hudGoal: 'Goal',
        scorePrefix: 'Score: ',
        menuHeading: 'Choose game type',
        menuHint: 'Difficulty inside the selected type progresses automatically: 1 → 2 → 3.',
        quickSettingsAria: 'Language, sound, music and number of players',
        langLabel: 'Language',
        playersOnCamera: 'Number of players',
        gamesGallery: 'Game gallery',
        gamesGalleryAria: 'Go to Blago Games gallery',
        playersOneAria: 'One player',
        playersTwoAria: 'Two players',
        speedLabel: 'Speed',
        cameraLabel: 'Camera',
        camera_front: 'Front',
        camera_back: 'Back wide',
        cameraBackHint: 'Back camera is for playing on a TV: the phone screen faces away from the players.',
        speed_slow: 'Slow',
        speed_normal: 'Normal',
        speed_fast: 'Fast',
        slowMoBonus: 'Slow motion!',
        soundInGame: 'Game sounds',
        soundOffAria: 'Mute game sounds',
        musicTitle: 'Music',
        musicDesc: 'Menu and game',
        musicOffAria: 'Mute music',
        fullscreenEnter: 'Fullscreen',
        fullscreenExit: 'Exit fullscreen',
        fullscreenEnterAria: 'Enter fullscreen',
        fullscreenExitAria: 'Exit fullscreen',
        a2hsTitle: 'Play in full screen',
        a2hsSteps:
            '<li>Tap <b>Share</b> <span class="a2hs-icon">⬆︎</span> at the bottom of Safari</li><li>Choose <b>Add to Home Screen</b></li><li>Open the game from the Home Screen icon — it starts in full screen</li>',
        a2hsClose: 'Got it',
        backToMenu: 'Menu',
        loadingModels: 'Loading models…',
        errorTitle: 'Could not start the game.',
        errorHintGeneric: 'Open the browser console (F12 → Console) and send the error text if needed.',
        errorHintCameraBlocked:
            'The browser blocked camera access for this site. Use the lock icon next to the address bar → allow camera, then refresh.',
        errorHintNoCamera: 'No camera found. Check that it is connected and not used by another app.',
        errorHintTimeout:
            'The camera did not start in time. Turn off device emulation in DevTools (or pick a real camera), close other apps using the camera, and refresh.'
    },
    el: {
        tierProducts: 'Τρόφιμα',
        tierLetters: 'Γράμματα',
        tierNumbers: 'Αριθμοί',
        tierWords: 'Λέξεις',
        tierBoards: 'Σανίδες',
        hudAtOnce: 'ταυτόχρονα',
        comboLabel: 'Σερί',
        comboMax: 'Καλύτερο σερί',
        wordPrompt: 'Φτιάξε τη λέξη',
        winTitle: 'Το επίπεδο ολοκληρώθηκε!',
        winScoreLabel: 'Πόντοι',
        winNextLevel: 'Επόμενο',
        winAutoHint: 'Επόμενο επίπεδο σε',
        winReplay: 'Ξανά',
        winToMenu: 'Μενού',
        praiseGreat: 'Μπράβο!',
        praiseSuper: 'Τέλεια!',
        praiseWow: 'Ουάου!',
        praiseCombo: 'Σερί',
        hudGoal: 'Στόχος',
        scorePrefix: 'Πόντοι: ',
        menuHeading: 'Διάλεξε παιχνίδι',
        menuHint: 'Η δυσκολία μέσα στο παιχνίδι αυξάνεται αυτόματα: 1 → 2 → 3.',
        quickSettingsAria: 'Γλώσσα, ήχος, μουσική και αριθμός παικτών',
        langLabel: 'Γλώσσα',
        playersOnCamera: 'Αριθμός παικτών',
        gamesGallery: 'Συλλογή παιχνιδιών',
        gamesGalleryAria: 'Μετάβαση στη συλλογή παιχνιδιών Blago Games',
        playersOneAria: 'Ένας παίκτης',
        playersTwoAria: 'Δύο παίκτες',
        speedLabel: 'Ταχύτητα',
        cameraLabel: 'Κάμερα',
        camera_front: 'Μπροστινή',
        camera_back: 'Πίσω ευρεία',
        cameraBackHint: 'Η πίσω κάμερα είναι για παιχνίδι με τηλεόραση: η οθόνη του κινητού κοιτάζει αντίθετα από τους παίκτες.',
        speed_slow: 'Αργά',
        speed_normal: 'Κανονικά',
        speed_fast: 'Γρήγορα',
        slowMoBonus: 'Αργή κίνηση!',
        soundInGame: 'Ήχοι παιχνιδιού',
        soundOffAria: 'Σίγαση ήχων παιχνιδιού',
        musicTitle: 'Μουσική',
        musicDesc: 'Μενού και παιχνίδι',
        musicOffAria: 'Σίγαση μουσικής',
        fullscreenEnter: 'Πλήρης οθόνη',
        fullscreenExit: 'Έξοδος από πλήρη οθόνη',
        fullscreenEnterAria: 'Πλήρης οθόνη',
        fullscreenExitAria: 'Έξοδος από πλήρη οθόνη',
        a2hsTitle: 'Παιχνίδι σε πλήρη οθόνη',
        a2hsSteps:
            '<li>Πάτησε <b>Κοινοποίηση</b> <span class="a2hs-icon">⬆︎</span> κάτω στο Safari</li><li>Διάλεξε <b>Προσθήκη στην οθόνη Αφετηρίας</b></li><li>Άνοιξε το παιχνίδι από το εικονίδιο — θα ξεκινήσει σε πλήρη οθόνη</li>',
        a2hsClose: 'Εντάξει',
        backToMenu: 'Μενού',
        loadingModels: 'Φόρτωση μοντέλων…',
        errorTitle: 'Το παιχνίδι δεν μπόρεσε να ξεκινήσει.',
        errorHintGeneric:
            'Άνοιξε την κονσόλα του browser (F12 → Console) και στείλε το κείμενο του σφάλματος αν χρειαστεί.',
        errorHintCameraBlocked:
            'Ο browser μπλόκαρε την κάμερα για αυτή τη σελίδα. Πάτησε το λουκέτο δίπλα στη διεύθυνση → επίτρεψε την κάμερα και ανανέωσε τη σελίδα.',
        errorHintNoCamera:
            'Δεν βρέθηκε κάμερα. Έλεγξε ότι είναι συνδεδεμένη και δεν τη χρησιμοποιεί άλλη εφαρμογή.',
        errorHintTimeout:
            'Η κάμερα δεν ξεκίνησε εγκαίρως. Κλείσε άλλες εφαρμογές που χρησιμοποιούν την κάμερα και ανανέωσε τη σελίδα.'
    }
};

function t(key) {
    const pack = I18N[uiLang];
    if (pack && Object.prototype.hasOwnProperty.call(pack, key)) return pack[key];
    return I18N.en[key] ?? key;
}

function pluralSimultaneousRu(n) {
    const n100 = n % 100;
    const n10 = n % 10;
    if (n100 >= 11 && n100 <= 14) return `${n} объектов`;
    if (n10 === 1) return `${n} объект`;
    if (n10 >= 2 && n10 <= 4) return `${n} объекта`;
    return `${n} объектов`;
}

/** Греческий: 1 αντικείμενο, остальные — αντικείμενα */
function pluralSimultaneousEl(n) {
    return n === 1 ? `${n} αντικείμενο` : `${n} αντικείμενα`;
}

function pluralSimultaneousEn(n) {
    return n === 1 ? `${n} object` : `${n} objects`;
}

function levelTierTitle(levelIndex) {
    const cfg = LEVELS[levelIndex];
    if (!cfg) return '';
    /** Порядковый номер внутри своей категории — не зависит от состава LEVELS */
    let sub = 0;
    for (let i = 0; i <= levelIndex; i++) {
        if (LEVELS[i].mode === cfg.mode) sub++;
    }
    const name =
        cfg.mode === 'fruit'
            ? t('tierProducts')
            : cfg.mode === 'letter'
            ? t('tierLetters')
            : cfg.mode === 'number'
            ? t('tierNumbers')
            : cfg.mode === 'board'
            ? t('tierBoards')
            : t('tierWords');
    return `${name} ${sub}`;
}

function formatHudLevelLine(levelIndex, maxConcurrent) {
    const title = levelTierTitle(levelIndex);
    const cfg = LEVELS[levelIndex];
    if (cfg?.mode === 'word' || cfg?.mode === 'board') return title;
    if (uiLang === 'en') {
        return `${title} · ${pluralSimultaneousEn(maxConcurrent)} ${t('hudAtOnce')}`.trim();
    }
    if (uiLang === 'el') {
        return `${title} · ${pluralSimultaneousEl(maxConcurrent)} ${t('hudAtOnce')}`.trim();
    }
    return `${title} · одновременно ${pluralSimultaneousRu(maxConcurrent)}`;
}

function formatScore(n) {
    return `${t('scorePrefix')}${n}`;
}

function buildLevelGrid() {
    if (!levelGrid) return;
    levelGrid.innerHTML = '';
    MENU_GAME_MODES.forEach((mode) => {
        const i = firstLevelIndexForMode(mode);
        const cfg = LEVELS[i];
        if (!cfg) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'level-btn';
        btn.innerHTML = `<span class="level-title">${levelTierTitle(i).replace(/\s+\d+$/, '')}</span>`;
        btn.addEventListener('click', () => {
            selectedGameMode = mode;
            startLevel(firstLevelIndexForMode(mode));
        });
        levelGrid.appendChild(btn);
    });
}

function setUiLang(lang) {
    if (!VOICE_LANGS.includes(lang)) return;
    const changed = lang !== uiLang;
    uiLang = lang;
    if (changed) {
        evictVoiceBuffersExcept(lang);
        if (soundEffectsEnabled && window.__ninjaAudioCtx) warmSfxAudioBuffersYielding();
    }
    localStorage.setItem(STORAGE_UI_LANG, lang);
    document.documentElement.lang = lang;
    applyUiTranslations();
}

function applyUiTranslations() {
    const mh = document.getElementById('menu-heading');
    if (mh) mh.textContent = t('menuHeading');
    const hint = document.getElementById('menu-hint');
    if (hint) hint.textContent = t('menuHint');
    const mq = document.getElementById('menu-quick-settings');
    if (mq) mq.setAttribute('aria-label', t('quickSettingsAria'));
    const ml = document.getElementById('menu-lang-label');
    if (ml) ml.textContent = t('langLabel');
    const mpl = document.getElementById('menu-player-label');
    if (mpl) mpl.textContent = t('playersOnCamera');
    const msl = document.getElementById('menu-speed-label');
    if (msl) msl.textContent = t('speedLabel');
    const mcl = document.getElementById('menu-camera-label');
    if (mcl) mcl.textContent = t('cameraLabel');
    const mch = document.getElementById('menu-camera-hint');
    if (mch) mch.textContent = t('cameraBackHint');
    for (const facing of ['front', 'back']) {
        document.getElementById(`wrap-opt-camera-${facing}`)?.setAttribute('aria-label', t(`camera_${facing}`));
        const txt = document.getElementById(`opt-camera-${facing}-text`);
        if (txt) txt.textContent = `${facing === 'front' ? '🤳' : '📷'} ${t(`camera_${facing}`)}`;
    }
    for (const speed of Object.keys(OBJECT_SPEEDS)) {
        document.getElementById(`wrap-opt-speed-${speed}`)?.setAttribute('aria-label', t(`speed_${speed}`));
        const radio = document.getElementById(`opt-speed-${speed}`);
        if (radio) radio.checked = objectSpeedSetting === speed;
    }
    const wpl = document.getElementById('wrap-opt-players-1');
    const wpr = document.getElementById('wrap-opt-players-2');
    if (wpl) wpl.setAttribute('aria-label', t('playersOneAria'));
    if (wpr) wpr.setAttribute('aria-label', t('playersTwoAria'));
    const mgl = document.getElementById('menu-games-gallery-label');
    const mga = document.getElementById('menu-games-gallery');
    if (mgl) mgl.textContent = t('gamesGallery');
    if (mga) mga.setAttribute('aria-label', t('gamesGalleryAria'));
    const st = document.getElementById('menu-opt-sound-title');
    if (st) st.textContent = t('soundInGame');
    const mt = document.getElementById('menu-opt-music-title');
    if (mt) mt.textContent = t('musicTitle');
    const md = document.getElementById('menu-opt-music-desc');
    if (md) md.textContent = t('musicDesc');
    const sfx = document.getElementById('opt-sound-off');
    if (sfx) sfx.setAttribute('aria-label', t('soundOffAria'));
    const mus = document.getElementById('opt-music-off');
    if (mus) mus.setAttribute('aria-label', t('musicOffAria'));
    const lt = document.getElementById('loading-text');
    if (lt) lt.textContent = t('loadingModels');
    if (btnBackMenu) btnBackMenu.textContent = t('backToMenu');
    for (const lang of VOICE_LANGS) {
        const radio = document.getElementById(`opt-lang-${lang}`);
        if (radio) radio.checked = uiLang === lang;
    }
    syncFullscreenButton();
    buildLevelGrid();
    if (scoreDisplay) scoreDisplay.innerText = formatScore(isPlaying ? score : 0);
    if (isPlaying) {
        const cfg = getCurrentLevelConfig();
        if (levelDisplay) levelDisplay.textContent = formatHudLevelLine(currentLevelIndex, cfg.maxConcurrent);
        if (scoreDisplay) scoreDisplay.innerText = formatScore(score);
    }
}

function showMainMenu() {
    isPlaying = false;
    resetSlowMo();
    resetPositionHints();
    levelComplete = false;
    stopGameMusic();
    clearWordReveal();
    hideWinOverlay();
    comboDisplay?.classList.add('is-hidden');
    wordProgressEl?.classList.add('is-hidden');
    mainMenu.classList.remove('is-hidden');
    hudGame.classList.add('is-hidden');
    fruits.length = 0;
    boards.length = 0;
    particles.length = 0;
    floatingTexts = [];
    screenFlash = 0;
    prevFingertipsByKey.clear();
    prevFootPointByKey.clear();
    handKeyLastSeenMs.clear();
    tipVelocityByKey.clear();
    canvasCtx.clearRect(0, 0, canvasElement.width, canvasElement.height);
    /** Полноэкранный canvas под меню всё равно участвует в композитинге — убираем из дерева отрисовки */
    canvasElement.style.visibility = "hidden";
    /** В меню кадр камеры не нужен — меньше декодер/GPU, плавнее CSS */
    void video.pause();
    playMenuMusic();
}

function startLevel(levelIndex) {
    tryUnlockAudioOnUserGesture();
    currentLevelIndex = Math.max(0, Math.min(LEVELS.length - 1, levelIndex));
    const cfg = getCurrentLevelConfig();
    selectedGameMode = cfg.mode || selectedGameMode;
    /** Приоритетно декодируем озвучку именно этого уровня и языка — чтобы звук был с первого спавна */
    if (soundEffectsEnabled) void warmSfxBuffers(currentLevelSfxUrls(cfg), 8);
    score = 0;
    scoreDisplay.innerText = formatScore(score);
    levelDisplay.textContent = formatHudLevelLine(currentLevelIndex, cfg.maxConcurrent);
    fruits.length = 0;
    boards.length = 0;
    particles.length = 0;
    floatingTexts = [];
    screenFlash = 0;
    prevFootPointByKey.clear();
    comboStreak = 0;
    comboBest = 0;
    levelGoodHits = 0;
    levelBadEvents = 0;
    levelComplete = false;
    winBurstTimer = 0;
    clearWordReveal();
    hideWinOverlay();
    comboDisplay?.classList.add('is-hidden');
    if (cfg.mode === 'number') sequentialSpawnNumber = 1;
    if (cfg.mode === 'letter') sequentialLetterIndex = 0;
    if (cfg.mode === 'word') {
        resetWordState();
        updateWordHud();
        preloadWordImages();
    } else {
        wordProgressEl?.classList.add('is-hidden');
    }
    if (cfg.mode === 'board') nextBoardStrikeKind = 'hand';
    resetSlowMo();
    resetPositionHints();
    lastSpawnTime = Date.now();
    lastFrameTime = performance.now();
    resetPoseDisplayState();
    mainMenu.classList.add('is-hidden');
    hudGame.classList.remove('is-hidden');
    canvasElement.style.visibility = "";
    isPlaying = true;
    void video.play().catch(() => {});
    /** Музыка и первый кадр — в microtask после unlock play(), иначе iOS Chrome иногда глушит первый HTMLAudio */
    queueMicrotask(() => {
        startGameMusicPlaylist();
        ensureGameLoop();
    });
}

btnBackMenu.addEventListener('click', () => showMainMenu());

btnWinNext?.addEventListener('click', () => goToNextLevel());

btnWinMenu?.addEventListener('click', () => {
    hideWinOverlay();
    showMainMenu();
});

/**
 * Fullscreen API: на ПК и iPad/Android Chrome работает; на iPhone Safari — нет (там путь через PWA).
 * Кнопка показывается только в меню; во время игры она лишний раз отвлекает.
 */
const gameContainer = document.getElementById('game-container');
const btnFullscreen = document.getElementById('btn-fullscreen');
const btnFullscreenLabel = btnFullscreen?.querySelector('.btn-fullscreen-label');

/** iPhone/iPod: Fullscreen API веб-страницам не дают — только запуск с экрана «Домой» (standalone) */
const IS_IOS_PHONE = /iPhone|iPod/i.test(navigator.userAgent || '');

function isStandaloneApp() {
    return navigator.standalone === true || !!window.matchMedia?.('(display-mode: standalone), (display-mode: fullscreen)').matches;
}

const addToHomeOverlay = document.getElementById('a2hs-overlay');

function showAddToHomeHint(show) {
    if (!addToHomeOverlay) return;
    addToHomeOverlay.classList.toggle('is-hidden', !show);
    if (show) {
        document.getElementById('a2hs-title').textContent = t('a2hsTitle');
        document.getElementById('a2hs-steps').innerHTML = t('a2hsSteps');
        document.getElementById('a2hs-close').textContent = t('a2hsClose');
    }
}

addToHomeOverlay?.addEventListener('click', () => showAddToHomeHint(false));

function isFullscreenSupported() {
    const el = gameContainer || document.documentElement;
    return !!(
        document.fullscreenEnabled ||
        document.webkitFullscreenEnabled ||
        el.requestFullscreen ||
        el.webkitRequestFullscreen
    );
}

function getCurrentFullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
}

async function enterFullscreen() {
    const el = gameContainer || document.documentElement;
    try {
        if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: 'hide' });
        else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
    } catch (_) {}
}

async function exitFullscreen() {
    try {
        if (document.exitFullscreen) await document.exitFullscreen();
        else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    } catch (_) {}
}

function syncFullscreenButton() {
    if (!btnFullscreen) return;
    const isFs = !!getCurrentFullscreenElement();
    btnFullscreen.classList.toggle('is-active', isFs);
    if (btnFullscreenLabel) {
        btnFullscreenLabel.textContent = isFs ? t('fullscreenExit') : t('fullscreenEnter');
    }
    btnFullscreen.setAttribute('aria-label', isFs ? t('fullscreenExitAria') : t('fullscreenEnterAria'));
}

/** На iPhone без API показываем кнопку, если игра открыта не с экрана «Домой»: по нажатию — инструкция */
const fullscreenViaHomeScreen = !isFullscreenSupported() && IS_IOS_PHONE && !isStandaloneApp();

if (btnFullscreen) {
    if (isFullscreenSupported() || fullscreenViaHomeScreen) btnFullscreen.hidden = false;
    btnFullscreen.addEventListener('click', () => {
        if (fullscreenViaHomeScreen) showAddToHomeHint(true);
        else if (getCurrentFullscreenElement()) void exitFullscreen();
        else void enterFullscreen();
    });
    document.addEventListener('fullscreenchange', syncFullscreenButton);
    document.addEventListener('webkitfullscreenchange', syncFullscreenButton);
    syncFullscreenButton();
}

/** Автозапуск после загрузки часто блокируется — тап по панели (не по кнопке уровня) включает меню */
mainMenu.addEventListener(
    'pointerdown',
    (e) => {
        if (isPlaying) return;
        tryUnlockAudioOnUserGesture();
        if (e.target?.closest?.('.menu-main-controls')) return;
        if (e.target?.closest?.('.level-btn')) return;
        if (e.target?.closest?.('.menu-player-row')) return;
        playMenuMusic();
    },
    { capture: true }
);

/** iPad / iOS Chrome: touchstart + touchend — часть сборок открывает аудио только на одном из них */
mainMenu.addEventListener(
    'touchstart',
    () => {
        if (!isPlaying) tryUnlockAudioOnUserGesture();
    },
    { capture: true, passive: true }
);
mainMenu.addEventListener(
    'touchend',
    () => {
        if (!isPlaying) tryUnlockAudioOnUserGesture();
    },
    { capture: true, passive: true }
);

const optSoundOff = document.getElementById('opt-sound-off');
const optMusicOff = document.getElementById('opt-music-off');
if (optSoundOff) {
    optSoundOff.addEventListener('change', () => {
        soundEffectsEnabled = !optSoundOff.checked;
        if (soundEffectsEnabled) localStorage.removeItem(STORAGE_SFX_OFF);
        else localStorage.setItem(STORAGE_SFX_OFF, '1');
    });
}
if (optMusicOff) {
    optMusicOff.addEventListener('change', () => {
        musicEnabled = !optMusicOff.checked;
        if (musicEnabled) {
            localStorage.removeItem(STORAGE_MUSIC_OFF);
            if (!isPlaying) playMenuMusic();
        } else {
            localStorage.setItem(STORAGE_MUSIC_OFF, '1');
            pauseMenuMusic();
            stopGameMusic();
        }
    });
}

const optPlayers1 = document.getElementById('opt-players-1');
const optPlayers2 = document.getElementById('opt-players-2');

function syncPlayerCountRadios() {
    if (!optPlayers1 || !optPlayers2) return;
    optPlayers1.checked = playerModeCount === 1;
    optPlayers2.checked = playerModeCount === 2;
}

function poseModelUrl(variant) {
    return `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_${variant}/float16/latest/pose_landmarker_${variant}.task`;
}

/**
 * GPU — везде, кроме Android: там GPU-делегат на части устройств (Adreno/Samsung) путает
 * ориентацию кадра и стороны тела (mobile-tracking-fix.md). iPhone раньше тоже попадал под CPU,
 * хотя у него этой проблемы нет — как у iPad.
 */
function poseDelegateOrder() {
    /** ?delegate=gpu|cpu — проверить другой делегат на конкретном устройстве */
    const forced = URL_PARAMS.get('delegate');
    if (forced === 'gpu') return ['GPU', 'CPU'];
    if (forced === 'cpu') return ['CPU', 'GPU'];
    return trackTuning.android ? ['CPU', 'GPU'] : ['GPU', 'CPU'];
}

function poseLandmarkerOptions() {
    return {
        numPoses: playerModeCount === 1 ? 1 : 2,
        /** Мягче пороги: при частичном перекрытии игрок не теряется; дубли и выбросы отсекает трекер игроков */
        minPoseDetectionConfidence: 0.4,
        minPosePresenceConfidence: trackTuning.mobile ? 0.3 : 0.4,
        minTrackingConfidence: trackTuning.mobile ? 0.3 : 0.4
    };
}

/** Распознавание поз в Web Worker (src/pose/) — главный поток не ждёт модель. ?poseWorker=0 — по-старому */
let poseWorkerClient = null;

async function initPoseWorker() {
    if (URL_PARAMS.get('poseWorker') === '0' || typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') {
        return false;
    }
    /**
     * Android/Chrome: кадр в воркер как VideoFrame — обёртка над кадром без копирования; createImageBitmap
     * из <video> там заметно дороже. На iOS остаётся ImageBitmap (проверено, работает ровно).
     * Переопределение: ?frame=videoframe|bitmap
     */
    const frameMode = URL_PARAMS.get('frame');
    const useVideoFrame =
        typeof VideoFrame !== 'undefined' && (frameMode === 'videoframe' || (frameMode !== 'bitmap' && trackTuning.android));
    const client = new PoseWorkerClient({ useVideoFrame });
    try {
        const variant = poseModelVariant();
        await client.init({
            wasmBase: getMediapipeWasmUrl(),
            modelUrl: poseModelUrl(variant),
            delegates: poseDelegateOrder(),
            options: poseLandmarkerOptions()
        });
        poseWorkerClient = client;
        mediapipePoseDelegate = client.delegate;
        console.info(
            `[MediaPipe] pose в воркере: ${client.delegate}, model=${variant}, numPoses=${playerModeCount === 1 ? 1 : 2}, кадр=${useVideoFrame ? 'VideoFrame' : 'ImageBitmap'}, mobile=${trackTuning.mobile}, lowFx=${LOW_FX}`
        );
        return true;
    } catch (e) {
        console.warn('[MediaPipe] воркер не поднялся — распознавание в главном потоке:', e);
        client.close();
        return false;
    }
}

/**
 * Модель BlazePose: full (точнее точки, увереннее находит второго человека, реже путает игроков)
 * везде, где считает GPU; lite — там, где по умолчанию CPU (Android): full для него слишком тяжёлая.
 * Переопределение: ?model=lite|full|heavy
 */
function poseModelVariant() {
    const forced = URL_PARAMS.get('model');
    if (forced === 'lite' || forced === 'full' || forced === 'heavy') return forced;
    return poseDelegateOrder()[0] === 'CPU' ? 'lite' : 'full';
}

async function createPoseLandmarkerInstance() {
    const vision = visionTasksResolver;
    if (!vision) {
        console.warn('[NeonNinjaCat] createPoseLandmarkerInstance: vision resolver not ready');
        return;
    }
    const np = playerModeCount === 1 ? 1 : 2;
    const variant = poseModelVariant();
    const poseOpts = (delegate) => ({
        baseOptions: { modelAssetPath: poseModelUrl(variant), delegate },
        runningMode: 'VIDEO',
        ...poseLandmarkerOptions()
    });

    const delegateOrder = poseDelegateOrder();
    let lastErr;
    for (const delegate of delegateOrder) {
        try {
            poseLandmarker = await PoseLandmarker.createFromOptions(vision, poseOpts(delegate));
            mediapipePoseDelegate = delegate;
            console.info(
                `[MediaPipe] pose: ${mediapipePoseDelegate}, model=${variant}, numPoses=${np}, mobile=${trackTuning.mobile} — если CPU, игра тяжелее; в DevTools отключите throttling.`
            );
            return;
        } catch (e) {
            lastErr = e;
            console.warn(`PoseLandmarker ${delegate} failed:`, e);
        }
    }
    throw lastErr ?? new Error('PoseLandmarker init failed');
}

function resetPoseDisplayState() {
    posePrevTargetByKey.clear();
    poseTargetByKey.clear();
    poseDisplayByKey.clear();
    displayPersonOrder.length = 0;
    resetPlayerTracks();
    lastDetectTsMs = -1;
    poseFrameTsPrev = -1;
    poseFrameTsCurr = -1;
    poseFrameIntervalMs = 33.33;
    poseFrameCommitPerfMs = 0;
}

async function recreatePoseLandmarker() {
    if (poseWorkerClient) {
        poseWorkerClient.setOptions({ numPoses: playerModeCount === 1 ? 1 : 2 });
        poseWorkerClient.reset();
        lastVideoTime = -1;
        lastTakenFrameSeq = -1;
        resetPoseDisplayState();
        return;
    }
    if (rtmClient) {
        rtmClient.setMaxPlayers(playerModeCount === 1 ? 1 : 2);
        rtmClient.reset();
        lastVideoTime = -1;
        lastTakenFrameSeq = -1;
        resetPoseDisplayState();
        return;
    }
    if (!visionTasksResolver) return;
    if (poseLandmarker) {
        try {
            poseLandmarker.close();
        } catch (_) {}
        poseLandmarker = null;
    }
    lastVideoTime = -1;
    lastTakenFrameSeq = -1;
    currentPoseResults = null;
    resetPoseDisplayState();
    await createPoseLandmarkerInstance();
}

function applyPlayerModeFromUi(userInitiated) {
    const next = optPlayers1?.checked ? 1 : 2;
    if (userInitiated && next === playerModeCount) return;
    playerModeCount = next;
    localStorage.setItem(STORAGE_PLAYER_COUNT, String(playerModeCount));
    syncPlayerCountRadios();
    if (userInitiated) void recreatePoseLandmarker();
}

optPlayers1?.addEventListener('change', () => {
    if (optPlayers1.checked) applyPlayerModeFromUi(true);
});
optPlayers2?.addEventListener('change', () => {
    if (optPlayers2.checked) applyPlayerModeFromUi(true);
});

{
    const row = document.getElementById('menu-camera-row');
    if (row) row.hidden = !CAMERA_CHOICE_AVAILABLE;
    for (const facing of ['front', 'back']) {
        const radio = document.getElementById(`opt-camera-${facing}`);
        radio?.addEventListener('change', () => {
            if (radio.checked) void switchCamera(facing);
        });
    }
    syncCameraRadios();
}

for (const speed of Object.keys(OBJECT_SPEEDS)) {
    const radio = document.getElementById(`opt-speed-${speed}`);
    radio?.addEventListener('change', () => {
        if (!radio.checked) return;
        objectSpeedSetting = speed;
        localStorage.setItem(STORAGE_OBJECT_SPEED, speed);
    });
}

for (const lang of VOICE_LANGS) {
    const radio = document.getElementById(`opt-lang-${lang}`);
    radio?.addEventListener('change', () => {
        if (radio.checked) setUiLang(lang);
    });
}

loadPersistedSettings();
syncPlayerCountRadios();
applyUiTranslations();

// Geometry configuration
const POSE_CONNECTIONS = PoseLandmarker.POSE_CONNECTIONS;

// Resize canvas to match window completely
/** Logical game size (matches canvas buffer; avoids 100vh vs innerHeight stretch on mobile) */
let gameLayout = { w: 800, h: 600, minSide: 600 };

/**
 * Потолок длинной стороны **буфера** canvas (не CSS). На широком мониторе / Responsive DevTools
 * иначе 2000+ px → тяжёлый fill+тени и заметные фризы при hand на CPU.
 */
const MAX_CANVAS_LONG_EDGE_PX = 1280;
let loggedCanvasBufferCap = false;

function readViewportSize() {
    const vv = window.visualViewport;
    const w = Math.max(1, Math.floor(vv?.width ?? window.innerWidth));
    const h = Math.max(1, Math.floor(vv?.height ?? window.innerHeight));
    return { w, h };
}

/** Последние применённые размеры (окно + кадр камеры) — без лишнего сброса canvas */
let lastResizeKey = '';

/**
 * Прямоугольник игрового поля в окне: кадр камеры, увеличенный в FRAME_ZOOM раз относительно
 * «вписан целиком», но не крупнее «на весь экран»; что не влезло в окно — обрезается.
 */
function playAreaRect(vw, vh) {
    const camW = video.videoWidth;
    const camH = video.videoHeight;
    if (FRAME_ZOOM === Infinity || !camW || !camH) return { x: 0, y: 0, w: vw, h: vh };
    const contain = Math.min(vw / camW, vh / camH);
    const cover = Math.max(vw / camW, vh / camH);
    const s = Math.min(cover, contain * FRAME_ZOOM);
    const w = Math.max(1, Math.min(vw, Math.round(camW * s)));
    const h = Math.max(1, Math.min(vh, Math.round(camH * s)));
    return { x: Math.floor((vw - w) / 2), y: Math.floor((vh - h) / 2), w, h };
}

function resizeCanvas() {
    const { w: vw, h: vh } = readViewportSize();
    const key = `${vw}x${vh}:${video.videoWidth}x${video.videoHeight}`;
    if (key === lastResizeKey) return;
    lastResizeKey = key;

    const area = playAreaRect(vw, vh);
    let iw = area.w;
    let ih = area.h;
    const longEdge = Math.max(iw, ih);
    if (longEdge > MAX_CANVAS_LONG_EDGE_PX) {
        const s = MAX_CANVAS_LONG_EDGE_PX / longEdge;
        iw = Math.max(1, Math.floor(area.w * s));
        ih = Math.max(1, Math.floor(area.h * s));
    }

    if ((iw < area.w || ih < area.h) && !loggedCanvasBufferCap) {
        loggedCanvasBufferCap = true;
        console.info(
            `[NeonNinjaCat] буфер canvas ограничен ${iw}×${ih} px (окно ${vw}×${vh}) — иначе полный размер сильно грузит GPU/CPU`
        );
    }

    gameLayout.w = iw;
    gameLayout.h = ih;
    gameLayout.minSide = Math.min(iw, ih);

    canvasElement.width = iw;
    canvasElement.height = ih;
    canvasElement.style.width = `${area.w}px`;
    canvasElement.style.height = `${area.h}px`;
    canvasElement.style.left = `${area.x}px`;
    canvasElement.style.top = `${area.y}px`;

    const gc = document.getElementById('game-container');
    if (gc) {
        gc.style.width = `${vw}px`;
        gc.style.height = `${vh}px`;
    }
    document.documentElement.style.height = `${vh}px`;
    document.body.style.height = `${vh}px`;
    document.documentElement.style.width = `${vw}px`;
    document.body.style.width = `${vw}px`;
}

/** Частые события visualViewport (адресная строка, зум) иначе десятки раз сбрасывают canvas */
let resizeCanvasDebounce = 0;
function scheduleResizeCanvas() {
    /** Во время игры отложенный ресайз ломает попадание координат → «пропадают» кисти */
    if (isPlaying) {
        clearTimeout(resizeCanvasDebounce);
        resizeCanvasDebounce = 0;
        resizeCanvas();
        return;
    }
    clearTimeout(resizeCanvasDebounce);
    resizeCanvasDebounce = setTimeout(() => {
        resizeCanvasDebounce = 0;
        resizeCanvas();
    }, 110);
}

window.addEventListener('resize', scheduleResizeCanvas);
window.visualViewport?.addEventListener('resize', scheduleResizeCanvas);
/** Размер кадра камеры известен только после старта потока (и меняется при смене камеры) */
video.addEventListener('loadedmetadata', resizeCanvas);
video.addEventListener('resize', resizeCanvas);
resizeCanvas();

function stopVideoTracks() {
    const s = video.srcObject;
    if (s && typeof s.getTracks === "function") {
        s.getTracks().forEach((t) => t.stop());
    }
    video.srcObject = null;
}

/** Дождаться готовности video: размеры/кадр (иначе Chrome может дать Timeout starting video source). */
function waitForVideoReady(el, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
        if (el.readyState >= 2 && el.videoWidth > 0) {
            resolve();
            return;
        }
        let done = false;
        const finish = (ok) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            el.removeEventListener("loadedmetadata", onMeta);
            el.removeEventListener("loadeddata", onData);
            el.removeEventListener("canplay", onPlay);
            if (ok) resolve();
            else reject(new Error("Video metadata timeout"));
        };
        const onMeta = () => {
            if (el.videoWidth > 0) finish(true);
        };
        const onData = () => finish(true);
        const onPlay = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        el.addEventListener("loadedmetadata", onMeta);
        el.addEventListener("loadeddata", onData);
        el.addEventListener("canplay", onPlay);
    });
}

/**
 * Наборы ограничений по убыванию желательности. На телефонах — 4:3: матрица камеры 4:3, а 16:9 — это
 * обрезка верха и низа (ноги игроков «выпадают» раньше). На ПК — 16:9 под широкий монитор.
 */
function cameraConstraintSets(facing) {
    const fm = facing === 'back' ? { facingMode: { ideal: 'environment' } } : { facingMode: 'user' };
    const sets = [];
    /**
     * Разрешение на скорость распознавания почти не влияет: оно идёт в воркере, а MediaPipe всё равно
     * уменьшает кадр до 256×256. Раньше на Android было 640×480 (распознавание шло в главном потоке) —
     * картинка выглядела мыльной. Частоту ограничиваем 30 кадр/с: больше распознаванию не нужно.
     */
    const fps = trackTuning.android ? { frameRate: { ideal: 30, max: 30 } } : {};
    if (FRAME_PREFER_4_3) {
        sets.push({ video: { width: { ideal: 1280 }, height: { ideal: 960 }, aspectRatio: { ideal: 4 / 3 }, ...fps, ...fm } });
    }
    sets.push(
        { video: { width: { ideal: 1280 }, height: { ideal: 720 }, ...fps, ...fm } },
        { video: { width: { ideal: 640 }, height: { ideal: 480 }, ...fps, ...fm } },
        { video: fm },
        { video: true }
    );
    return sets;
}

/** Самый широкий зум (меньше 1 — широкоугольный режим), если браузер даёт им управлять */
async function applyWidestZoom(track) {
    if (!CAMERA_WIDEST_ZOOM) return null;
    try {
        const caps = track.getCapabilities?.();
        if (!caps?.zoom || !Number.isFinite(caps.zoom.min)) return null;
        const cur = track.getSettings?.().zoom ?? 1;
        if (caps.zoom.min < cur - 1e-3) await track.applyConstraints({ advanced: [{ zoom: caps.zoom.min }] });
        return caps.zoom.min;
    } catch (_) {
        return null;
    }
}

/** Задняя сверхширокая камера по названию (iPhone: «Back Ultra Wide Camera»; Android обычно не подписывает) */
async function findUltraWideBackCamera(currentId) {
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const hit = devices.find(
            (d) => d.kind === 'videoinput' && d.deviceId !== currentId && /ultra|сверхшир|0[.,]5/i.test(d.label)
        );
        return hit?.deviceId ?? null;
    } catch (_) {
        return null;
    }
}

async function openCameraStream(constraints) {
    stopVideoTracks();
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    video.srcObject = stream;
    await waitForVideoReady(video, 25000);
    await video.play();
    return stream.getVideoTracks()[0];
}

/** Что открыто — для ?perf=1 и разбора проблем на конкретном телефоне */
let cameraInfo = '';

async function setupWebcam(facing = cameraFacing) {
    const nav = window.navigator;
    if (!nav.mediaDevices?.getUserMedia) {
        throw new Error("Webcam not supported.");
    }

    video.muted = true;
    video.setAttribute("playsinline", "");
    video.setAttribute("autoplay", "");

    let lastErr;
    for (const constraints of cameraConstraintSets(facing)) {
        try {
            let track = await openCameraStream(constraints);
            if (facing === 'back') {
                const ultra = await findUltraWideBackCamera(track.getSettings?.().deviceId);
                if (ultra) {
                    const { facingMode, ...size } = constraints.video === true ? {} : constraints.video;
                    try {
                        track = await openCameraStream({ video: { ...size, deviceId: { exact: ultra } } });
                    } catch (e) {
                        console.warn('Ultra-wide camera failed, keeping default back camera:', e);
                        track = await openCameraStream(constraints);
                    }
                }
            }
            const zoom = await applyWidestZoom(track);
            const camFps = track.getSettings?.().frameRate;
            cameraInfo = `${facing} «${track.label || '?'}» ${video.videoWidth}×${video.videoHeight}${
                camFps ? ` @${Math.round(camFps)}fps` : ''
            }${zoom != null ? `, zoom ${zoom}` : CAMERA_WIDEST_ZOOM ? '' : ', zoom не трогали'}`;
            console.info(
                `[NeonNinjaCat] камера: ${cameraInfo}, кадр: ${FRAME_ZOOM === Infinity ? 'на весь экран' : `×${FRAME_ZOOM}`}`
            );
            resizeCanvas();
            return;
        } catch (e) {
            lastErr = e;
            console.warn("Webcam attempt failed:", constraints, e);
            stopVideoTracks();
        }
    }
    throw lastErr ?? new Error("Could not open webcam");
}

/** Смена камеры из меню; если задней нет или она не открылась — возвращаемся к фронтальной */
let cameraSwitching = false;

async function switchCamera(facing) {
    if (cameraSwitching || facing === cameraFacing) return;
    cameraSwitching = true;
    const prev = cameraFacing;
    try {
        await setupWebcam(facing);
        cameraFacing = facing;
        localStorage.setItem(STORAGE_CAMERA, facing);
    } catch (e) {
        console.warn('Camera switch failed:', e);
        try {
            await setupWebcam(prev);
        } catch (_) {}
    } finally {
        cameraSwitching = false;
        syncCameraRadios();
        /** Новая камера — новые люди в кадре: сбрасываем позы, но не время кадров (VIDEO mode требует роста) */
        const keepTs = lastDetectTsMs;
        resetPoseDisplayState();
        lastDetectTsMs = keepTs;
        lastVideoTime = -1;
        lastTakenFrameSeq = -1;
        if (!isPlaying) void video.pause();
    }
}

function syncCameraRadios() {
    for (const facing of ['front', 'back']) {
        const radio = document.getElementById(`opt-camera-${facing}`);
        if (radio) radio.checked = cameraFacing === facing;
    }
}

async function initializeRtmPose() {
    try {
        rtmClient = new RtmPoseClient({ maxPlayers: playerModeCount === 1 ? 1 : 2, poseModel: RTM_POSE_MODEL });
        await rtmClient.init();
        console.info(`[NeonNinjaCat] RTM pose (${RTM_POSE_MODEL}): ${rtmClient.backend}`);
        return true;
    } catch (e) {
        console.warn('[NeonNinjaCat] RTM-пайплайн не поднялся — откат на MediaPipe. Модели: npm run fetch:rtm', e);
        rtmClient?.worker?.terminate();
        rtmClient = null;
        poseBackend = 'mediapipe';
        return false;
    }
}

async function initializeModels() {
    if ((poseBackend === 'rtm' && (await initializeRtmPose())) || (poseBackend !== 'rtm' && (await initPoseWorker()))) {
        preloadGameAudio();
        loadingElement.classList.remove('visible');
        showMainMenu();
        return;
    }
    let vision;
    const wasmLocal = getMediapipeWasmUrl();
    let visionWasmSource = 'same-origin';
    try {
        vision = await FilesetResolver.forVisionTasks(wasmLocal);
    } catch (e) {
        console.warn('MediaPipe wasm с этого сайта не открылся, fallback CDN:', e);
        visionWasmSource = 'jsdelivr-fallback';
        vision = await FilesetResolver.forVisionTasks(
            `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_TASKS_VISION_WASM_VER}/wasm`
        );
    }
    console.info(`[NeonNinjaCat] MediaPipe WASM: ${visionWasmSource} ← ${wasmLocal}`);

    visionTasksResolver = vision;
    await createPoseLandmarkerInstance();

    preloadGameAudio();

    loadingElement.classList.remove('visible');
    showMainMenu();
}

// Game Objects
const fruitEmojiTextures = {};

function initFruitTextures() {
    const emojis = ['🍌', '🍎', '🍉', '🍊', '🍗', '🥩', '🥦', '🥬', '🍆', '🍅', SLOWMO_BONUS_EMOJI];
    const size = 600; // max size matching largest fruit radius
    for(let e of emojis) {
        const c = document.createElement('canvas');
        c.width = size;
        c.height = size;
        const ctx = c.getContext('2d');
        ctx.font = `${size * 0.8}px Arial`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(e, size / 2, size / 2 + 10); // Slight vertical offset to center better
        fruitEmojiTextures[e] = { canvas: c, size: size };
    }
}
initFruitTextures();

/** Алфавит буквенных уровней по языку UI — src/voice/lines.js */
function letterAlphabetForUiLang() {
    return (LETTERS[uiLang] ?? LETTERS.ru).map(([ch]) => ch);
}

const GLYPH_NEON_COLORS = [
    '#ffe135', '#ff0800', '#fc3a52', '#ffa500', '#ffcc80', '#76ff03', '#00e5ff',
    '#651fff', '#ff00ea', '#00f3ff', '#e53935', '#8bc34a', '#9c27b0'
];

const glyphTextureCache = new Map();

/** Буквы/цифры на экране крупнее продуктов */
const GLYPH_RADIUS_SCALE = 1.5;
const GLYPH_RADIUS_CAP_PX = 240;

function glyphFontPx(label, canvasSize) {
    const len = label.length;
    if (len >= 3) return canvasSize * 0.37;
    if (len === 2) return canvasSize * 0.46;
    return canvasSize * 0.58;
}

/** Числовые уровни: следующее число по порядку 1 → NUMBER_SPAWN_CYCLE_MAX → 1 … */
let sequentialSpawnNumber = 1;
/** Буквенные уровни: следующая буква по алфавиту (кириллица или A–Z по языку UI) */
let sequentialLetterIndex = 0;

/** Буквы и цифры: только небольшой наклон и лёгкое качание (без полного оборота и «нечитаемых» углов) */
const GLYPH_MAX_TILT_RAD = (14 * Math.PI) / 180;
const GLYPH_ROT_SPEED_RANGE = 0.008;

function parseGlyphHex(hex) {
    const h = (hex || '#00f3ff').replace('#', '');
    if (h.length === 3) {
        return {
            r: parseInt(h[0] + h[0], 16),
            g: parseInt(h[1] + h[1], 16),
            b: parseInt(h[2] + h[2], 16)
        };
    }
    if (h.length === 6) {
        return {
            r: parseInt(h.slice(0, 2), 16),
            g: parseInt(h.slice(2, 4), 16),
            b: parseInt(h.slice(4, 6), 16)
        };
    }
    return { r: 0, g: 243, b: 255 };
}

function clampByte(v) {
    return Math.max(0, Math.min(255, Math.round(v)));
}

function getOrCreateGlyphTexture(cacheKey, label, color) {
    const versionedKey = `g3:${cacheKey}`;
    let hit = glyphTextureCache.get(versionedKey);
    if (hit) return hit;
    const size = 600;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d');
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const fp = glyphFontPx(label, size);
    ctx.font = `900 ${fp}px "Outfit", "Segoe UI", system-ui, sans-serif`;
    const dy = 10;
    const cx = size / 2;
    const cy = size / 2 + dy;
    const rgb = parseGlyphHex(color);

    ctx.save();
    ctx.shadowColor = color;
    ctx.shadowBlur = size * 0.092;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.9;
    ctx.fillText(label, cx, cy);
    ctx.restore();
    ctx.globalAlpha = 1;

    ctx.strokeStyle = 'rgba(8,10,20,0.78)';
    ctx.lineWidth = Math.max(6, size * 0.028);
    ctx.strokeText(label, cx, cy);

    const grad = ctx.createLinearGradient(cx - fp * 0.38, cy - fp * 0.42, cx + fp * 0.34, cy + fp * 0.48);
    grad.addColorStop(
        0,
        `rgb(${clampByte(rgb.r * 1.28)},${clampByte(rgb.g * 1.28)},${clampByte(rgb.b * 1.28)})`
    );
    grad.addColorStop(0.5, color);
    grad.addColorStop(
        1,
        `rgb(${clampByte(rgb.r * 0.5)},${clampByte(rgb.g * 0.5)},${clampByte(rgb.b * 0.5)})`
    );
    ctx.fillStyle = grad;
    ctx.fillText(label, cx, cy);

    hit = { canvas: c, size };
    glyphTextureCache.set(versionedKey, hit);
    return hit;
}

class Fruit {
    /** @param {{ bonus?: 'slowmo' }} [opts] */
    constructor(opts = {}) {
        const { w, h, minSide } = gameLayout;
        const levelCfg = getCurrentLevelConfig();
        this.levelMode = levelCfg.mode || 'fruit';
        /** Бонус — не цель уровня: без очков, без штрафа за пропуск, не занимает место в maxConcurrent */
        this.bonus = opts.bonus || null;
        /** Эмодзи (продукт или бонус) крутится свободно; буквы и цифры только покачиваются */
        this.isEmoji = this.levelMode === 'fruit' || !!this.bonus;

        this.x = Math.random() * w * 0.8 + w * 0.1;
        this.y = h + 50;
        const span = Math.min(w, h * 1.35);
        this.vx = (Math.random() - 0.5) * span * 0.009;
        this.gravity = 0.4;
        const maxRise = h * 0.88 + 48;
        const vyCap = Math.sqrt(2 * this.gravity * maxRise);
        const vyWant = Math.random() * 14 + 16;
        this.vy = -Math.min(vyWant, vyCap);
        const rLo = minSide * 0.068;
        const rHi = minSide * 0.108;
        let r = Math.min(160, Math.max(36, rLo + Math.random() * (rHi - rLo)));
        if (this.bonus) {
            r = Math.min(170, r * 1.2);
        } else if (this.levelMode !== 'fruit') {
            r = Math.min(GLYPH_RADIUS_CAP_PX, Math.max(54, r * GLYPH_RADIUS_SCALE));
        }
        this.radius = r;

        if (this.bonus) {
            this.emoji = SLOWMO_BONUS_EMOJI;
            this.color = SLOWMO_BONUS_COLOR;
            this.textureRef = fruitEmojiTextures[SLOWMO_BONUS_EMOJI];
        } else if (this.levelMode === 'fruit') {
            const fruitTypes = [
                { emoji: '🍌', color: '#ffe135' }, // Banana yellow
                { emoji: '🍎', color: '#ff0800' }, // Apple red
                { emoji: '🍉', color: '#fc3a52' }, // Watermelon pink/red
                { emoji: '🍊', color: '#ffa500' }, // Orange
                { emoji: '🍗', color: '#ffcc80' }, // Chicken leg beige
                { emoji: '🥩', color: '#d32f2f' }, // Steak red
                { emoji: '🥦', color: '#4caf50' }, // Broccoli green
                { emoji: '🥬', color: '#8bc34a' }, // Cabbage light green
                { emoji: '🍆', color: '#9c27b0' }, // Eggplant purple
                { emoji: '🍅', color: '#e53935' }  // Tomato red
            ];
            const type = fruitTypes[Math.floor(Math.random() * fruitTypes.length)];
            this.emoji = type.emoji;
            this.color = type.color;
            this.textureRef = fruitEmojiTextures[this.emoji];
            playSpawnVoice(this.emoji);
        } else if (this.levelMode === 'letter') {
            this.emoji = null;
            const alphabet = letterAlphabetForUiLang();
            const ch = alphabet[sequentialLetterIndex];
            sequentialLetterIndex = (sequentialLetterIndex + 1) % alphabet.length;
            this.glyphChar = ch;
            this.color = GLYPH_NEON_COLORS[Math.floor(Math.random() * GLYPH_NEON_COLORS.length)];
            const cacheKey = `ltr:${ch}:${this.color}`;
            this.textureRef = getOrCreateGlyphTexture(cacheKey, ch, this.color);
            playLetterSpawnSound(ch);
        } else if (this.levelMode === 'word') {
            this.emoji = null;
            const ch = pickWordSpawnChar();
            this.glyphChar = ch;
            this.color = GLYPH_NEON_COLORS[Math.floor(Math.random() * GLYPH_NEON_COLORS.length)];
            const cacheKey = `ltr:${ch}:${this.color}`;
            this.textureRef = getOrCreateGlyphTexture(cacheKey, ch, this.color);
            playLetterSpawnSound(ch);
        } else {
            this.emoji = null;
            const n = sequentialSpawnNumber;
            sequentialSpawnNumber =
                sequentialSpawnNumber >= NUMBER_SPAWN_CYCLE_MAX ? 1 : sequentialSpawnNumber + 1;
            const label = String(n);
            this.color = GLYPH_NEON_COLORS[Math.floor(Math.random() * GLYPH_NEON_COLORS.length)];
            const cacheKey = `num:${n}:${this.color}`;
            this.textureRef = getOrCreateGlyphTexture(cacheKey, label, this.color);
            playNumberSpawnSound(n);
        }

        this.isSliced = false;
        this.sliceOffsetX = 0;
        this.hitFlash = 0;
        /** Путь «вошёл в предмет» vs «ещё внутри» — один рез на один проход руки */
        this._wasTouchingHand = false;
        /** Сколько кадров подряд нет пересечения (сброс _wasTouchingHand только после дебаунса) */
        this._noContactFrames = 0;

        if (this.isEmoji) {
            this.rotation = Math.random() * Math.PI * 2;
            this.rotationSpeed = (Math.random() - 0.5) * 0.1;
        } else {
            this.rotation = (Math.random() * 2 - 1) * GLYPH_MAX_TILT_RAD * 0.9;
            this.rotationSpeed = (Math.random() * 2 - 1) * GLYPH_ROT_SPEED_RANGE;
        }

        this.cutAngle = 0;
        this.rot1 = 0;
        this.rot2 = 0;
        this.rotSpeed1 = 0;
        this.rotSpeed2 = 0;
    }

    update(dt = 1) {
        this.x += this.vx * dt;
        this.y += this.vy * dt;
        this.vy += this.gravity * dt;
        
        if (this.hitFlash > 0) this.hitFlash -= 0.35 * dt;

        if (!this.isSliced) {
            this.rotation += this.rotationSpeed * dt;
            if (!this.isEmoji) {
                if (this.rotation > GLYPH_MAX_TILT_RAD) {
                    this.rotation = GLYPH_MAX_TILT_RAD;
                    this.rotationSpeed = -Math.abs(this.rotationSpeed);
                } else if (this.rotation < -GLYPH_MAX_TILT_RAD) {
                    this.rotation = -GLYPH_MAX_TILT_RAD;
                    this.rotationSpeed = Math.abs(this.rotationSpeed);
                }
            }
        } else {
            this.sliceOffsetX += 6 * dt;
            this.rot1 += this.rotSpeed1 * dt;
            this.rot2 += this.rotSpeed2 * dt;
        }
    }

    draw(ctx) {
        ctx.save();
        ctx.translate(this.x, this.y);
        /** Canvas на экране зеркалится через CSS scaleX(-1) — компенсируем только текст/буквы, чтобы читалось нормально */
        const compensateCssMirror = !this.isEmoji;
        if (compensateCssMirror) ctx.scale(-1, 1);

        const texture = this.textureRef.canvas;
        const texSize = this.textureRef.size;
        const drawSize = this.radius * 2;
        
        if (!this.isSliced) {
            ctx.rotate(this.rotation);
            if (this.bonus) {
                /** Бонус пульсирует голубым свечением, чтобы его было видно среди предметов */
                ctx.shadowColor = SLOWMO_BONUS_COLOR;
                ctx.shadowBlur = 28 + Math.sin(performance.now() / 160) * 14;
            }
            if (this.hitFlash > 0) {
                ctx.shadowColor = '#00f3ff';
                const blurBase = this.levelMode === 'fruit' ? 18 : 26;
                ctx.shadowBlur = blurBase + this.hitFlash * 2;
            }
            ctx.drawImage(texture, -drawSize / 2, -drawSize / 2, drawSize, drawSize);
            ctx.shadowBlur = 0;
        } else {
            ctx.save();
            ctx.translate(Math.cos(this.cutAngle + Math.PI) * this.sliceOffsetX, Math.sin(this.cutAngle + Math.PI) * this.sliceOffsetX);
            ctx.rotate(this.rot1);
            ctx.drawImage(
                texture,
                0, 0, texSize / 2, texSize,
                -drawSize / 2, -drawSize / 2,
                drawSize / 2, drawSize
            );
            ctx.restore();

            ctx.save();
            ctx.translate(Math.cos(this.cutAngle) * this.sliceOffsetX, Math.sin(this.cutAngle) * this.sliceOffsetX);
            ctx.rotate(this.rot2);
            ctx.drawImage(
                texture,
                texSize / 2, 0, texSize / 2, texSize,
                0, -drawSize / 2,
                drawSize / 2, drawSize
            );
            ctx.restore();
        }
        ctx.restore();
    }
}

/**
 * Режим «Доски»: статичная деревянная доска-мишень в случайном месте экрана.
 * Разбивается только ударом (быстрым движением) руки ИЛИ ноги — медленное касание не считается,
 * чтобы доска не ломалась, просто появившись рядом с игроком.
 */
const BOARD_MIN_STRIKE_SPEED_PX = 7;      // минимальный сдвиг за кадр 60fps (~420 px/с) для засчёта удара
const BOARD_SPAWN_ARM_FRAMES = 20;        // ~0.33 с pop-in анимации, в это время доска не бьётся
const BOARD_LIFETIME_FRAMES = 60 * 9;     // ~9 с: не разбили — мягко исчезает и появляется в другом месте
/** Вертикальные зоны появления досок (доля высоты экрана): hand — верх, foot — низ */
const BOARD_ZONE_Y = {
    hand: { yMin: 0.20, yMax: 0.40 },
    foot: { yMin: 0.58, yMax: 0.78 }
};
/** Лодыжки и носки обеих ног (BlazePose): сегменты удара ногой строятся по этим точкам */
const FOOT_STRIKE_INDICES = [27, 28, 31, 32];
const FOOT_GLOW_INDICES = [31, 32];

const BOARD_BREAK_SFX = [sliceSoundUrlByEmoji['🍗'], sliceSoundUrlByEmoji['🥩']].filter(Boolean);
let boardBreakSfxRot = 0;

function playBoardBreakSound() {
    if (!soundEffectsEnabled || !BOARD_BREAK_SFX.length) return;
    playOneShotSfx(BOARD_BREAK_SFX[boardBreakSfxRot++ % BOARD_BREAK_SFX.length], 0.95);
}

class Board {
    constructor(x, y, strikeKind) {
        const { minSide } = gameLayout;
        this.x = x;
        this.y = y;
        /** 'hand' — бить рукой (верхняя зона); 'foot' — ногой (нижняя) */
        this.strikeKind = strikeKind === 'foot' ? 'foot' : 'hand';
        this.w = Math.min(300, Math.max(130, minSide * 0.30));
        this.h = this.w * 0.30;
        /** Круг для lineCircleCollide — чуть шире доски, детям проще попасть */
        this.radius = this.w * 0.46;
        this.color = this.strikeKind === 'hand' ? '#66e8ff' : '#ff8fd4';
        this.tilt = (Math.random() * 2 - 1) * 0.10;
        this.age = 0;
        this.isBroken = false;
        this.breakT = 0;
        this.fade = 0;
        /** Мягкая встряска, если ударили «не той» частью тела */
        this.nudgeFlash = 0;
    }

    isArmed() {
        return this.age >= BOARD_SPAWN_ARM_FRAMES && this.fade <= 0;
    }

    isGone() {
        return (this.isBroken && this.breakT >= 1.5) || this.fade >= 1;
    }

    update(dt = 1) {
        this.age += dt;
        if (this.nudgeFlash > 0) this.nudgeFlash = Math.max(0, this.nudgeFlash - 0.06 * dt);
        if (this.isBroken) {
            this.breakT += 0.035 * dt;
        } else if (this.age > BOARD_LIFETIME_FRAMES) {
            this.fade = Math.min(1, this.fade + 0.05 * dt);
        }
    }

    neonStroke() {
        return this.strikeKind === 'hand' ? 'rgba(0, 243, 255, 0.9)' : 'rgba(255, 110, 200, 0.92)';
    }

    strikeIcon() {
        return this.strikeKind === 'hand' ? '🖐' : '🦶';
    }

    drawPlank(ctx, half) {
        /** half: 0 — целая; -1 — левая половина; 1 — правая */
        const w = half === 0 ? this.w : this.w / 2;
        const x0 = half === 1 ? 0 : -this.w / 2;
        const g = ctx.createLinearGradient(0, -this.h / 2, 0, this.h / 2);
        g.addColorStop(0, '#c68b4e');
        g.addColorStop(0.5, '#a96e38');
        g.addColorStop(1, '#7c4f26');
        ctx.fillStyle = g;
        ctx.strokeStyle = this.neonStroke();
        ctx.lineWidth = 3;
        ctx.shadowColor = this.strikeKind === 'hand' ? '#00f3ff' : '#ff6ec7';
        ctx.shadowBlur = 14;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x0, -this.h / 2, w, this.h, 8);
        else ctx.rect(x0, -this.h / 2, w, this.h);
        ctx.fill();
        ctx.stroke();
        ctx.shadowBlur = 0;
        /** Волокна дерева */
        ctx.strokeStyle = 'rgba(70, 42, 18, 0.55)';
        ctx.lineWidth = 1.6;
        for (let i = -1; i <= 1; i++) {
            ctx.beginPath();
            ctx.moveTo(x0 + 8, i * this.h * 0.22);
            ctx.lineTo(x0 + w - 8, i * this.h * 0.22 + i * 2);
            ctx.stroke();
        }
    }

    draw(ctx) {
        ctx.save();
        const shake = this.nudgeFlash > 0 ? Math.sin(this.age * 0.9) * 8 * this.nudgeFlash : 0;
        ctx.translate(this.x + shake, this.y);
        ctx.rotate(this.tilt);
        const pop = Math.min(1, this.age / BOARD_SPAWN_ARM_FRAMES);
        const scale = 0.6 + 0.4 * (1 - (1 - pop) * (1 - pop)); // ease-out
        ctx.scale(scale, scale);
        ctx.globalAlpha = Math.max(0, 1 - this.fade) * (0.35 + 0.65 * pop);

        if (!this.isBroken) {
            /** Крупная подсказка: чем бить */
            const iconPulse = 1 + 0.08 * Math.sin(this.age * 0.14);
            ctx.save();
            ctx.scale(iconPulse, iconPulse);
            ctx.font = `bold ${Math.round(this.w * 0.34)}px "Segoe UI Emoji", "Apple Color Emoji", sans-serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'bottom';
            ctx.shadowColor = this.strikeKind === 'hand' ? '#00f3ff' : '#ff6ec7';
            ctx.shadowBlur = 16;
            ctx.fillText(this.strikeIcon(), 0, -this.h * 0.42);
            ctx.shadowBlur = 0;
            ctx.restore();

            this.drawPlank(ctx, 0);
            /** Мишень по центру — приглашение ударить */
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(0, 0, this.h * 0.28, 0, Math.PI * 2);
            ctx.stroke();
            ctx.beginPath();
            ctx.arc(0, 0, this.h * 0.10, 0, Math.PI * 2);
            ctx.stroke();
        } else {
            const bt = Math.min(1.5, this.breakT);
            ctx.globalAlpha *= Math.max(0, 1 - bt / 1.5);
            const drop = bt * bt * 46;
            /** Левая половина падает влево-вниз, правая — вправо-вниз (классическое «карате») */
            ctx.save();
            ctx.translate(-this.w * 0.08 - bt * 14, drop);
            ctx.rotate(-0.55 * bt);
            this.drawPlank(ctx, -1);
            ctx.restore();
            ctx.save();
            ctx.translate(this.w * 0.08 + bt * 14, drop);
            ctx.rotate(0.55 * bt);
            this.drawPlank(ctx, 1);
            ctx.restore();
        }
        ctx.restore();
    }
}

/** Чередует руку и ногу — ребёнок знает, что будет дальше */
function pickBoardStrikeKind() {
    const kind = nextBoardStrikeKind;
    nextBoardStrikeKind = kind === 'hand' ? 'foot' : 'hand';
    return kind;
}

/** Случайное место для новой доски в нужной зоне (верх — рука, низ — нога) */
function spawnBoardAtFreeSpot(strikeKind) {
    const { w, h } = gameLayout;
    const zone = BOARD_ZONE_Y[strikeKind] || BOARD_ZONE_Y.hand;
    for (let attempt = 0; attempt < 12; attempt++) {
        const x = w * (0.14 + Math.random() * 0.72);
        const y = h * (zone.yMin + Math.random() * (zone.yMax - zone.yMin));
        let clear = true;
        for (const b of boards) {
            if (Math.hypot(b.x - x, b.y - y) < b.radius * 2.1) {
                clear = false;
                break;
            }
        }
        if (clear) return new Board(x, y, strikeKind);
    }
    return null;
}

/** Иконки зон «рука / нога» — ориентир для ребёнка без цветной подложки */
function drawBoardZoneGuides(ctx, layout) {
    const { w, h } = layout;
    ctx.save();
    ctx.globalAlpha = 0.72;
    const fontPx = Math.min(36, w * 0.055);
    ctx.font = `bold ${fontPx}px "Segoe UI Emoji", "Apple Color Emoji", sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = '#00f3ff';
    ctx.shadowBlur = 12;
    ctx.fillText('🖐', w * 0.08, h * ((BOARD_ZONE_Y.hand.yMin + BOARD_ZONE_Y.hand.yMax) / 2));
    ctx.shadowColor = '#ff6ec7';
    ctx.fillText('🦶', w * 0.08, h * ((BOARD_ZONE_Y.foot.yMin + BOARD_ZONE_Y.foot.yMax) / 2));
    ctx.restore();
}

function boardSegmentsHitBoard(segments, board) {
    if (!segments?.length) return false;
    for (const seg of segments) {
        if (lineCircleCollide(seg.a, seg.b, board)) return true;
    }
    return false;
}

/** Неоновая подсветка ступни — показывает ребёнку, что ногой тоже можно бить */
function drawFootGlow(ctx, pt) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 13, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0, 243, 255, 0.35)';
    ctx.shadowColor = '#00f3ff';
    ctx.shadowBlur = 18;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 6, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.fill();
    ctx.restore();
}

/** Radial “splash” at slice: rays + ring, decays quickly */
class SliceBurst {
    constructor(x, y, color) {
        this.x = x;
        this.y = y;
        this.color = color;
        this.life = 1;
        this.rot = Math.random() * Math.PI * 2;
    }
    update(dt = 1) {
        this.life -= 0.1 * dt;
    }
    draw(ctx) {
        const t = Math.max(0, this.life);
        if (t <= 0) return;
        const u = 1 - t;
        ctx.save();
        ctx.translate(this.x, this.y);
        ctx.rotate(this.rot);
        const rays = 14;
        ctx.globalAlpha = t * 0.95;
        ctx.strokeStyle = this.color;
        ctx.lineWidth = 2.2;
        ctx.shadowBlur = LOW_FX ? 0 : 16;
        ctx.shadowColor = '#00f3ff';
        /** Все лучи — один путь: тень считается один раз */
        ctx.beginPath();
        const inner = 10 + u * 28;
        const outer = 32 + u * 120;
        for (let r = 0; r < rays; r++) {
            const a = (r / rays) * Math.PI * 2;
            ctx.moveTo(Math.cos(a) * inner, Math.sin(a) * inner);
            ctx.lineTo(Math.cos(a) * outer, Math.sin(a) * outer);
        }
        ctx.stroke();
        ctx.shadowBlur = 0;
        ctx.globalAlpha = t * 0.55;
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(0, 0, 12 + u * 85, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = t * 0.35;
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        ctx.arc(0, 0, 8 + u * 40, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
    }
}

/** kind: 'dot' — мягкое светящееся пятно; 'spark' — короткая яркая полоска-всплеск */
class Particle {
    constructor(x, y, color, kind = 'dot') {
        this.x = x;
        this.y = y;
        this.color = color;
        this.kind = kind;
        this.life = 1;
        const ang = Math.random() * Math.PI * 2;
        if (kind === 'spark') {
            const spd = 16 + Math.random() * 22;
            this.vx = Math.cos(ang) * spd;
            this.vy = Math.sin(ang) * spd;
            this.sparkAngle = ang;
            this.sparkLen = 14 + Math.random() * 20;
            this.drag = 0.9;
        } else {
            this.vx = Math.cos(ang) * (3 + Math.random() * 10);
            this.vy = Math.sin(ang) * (3 + Math.random() * 10);
            this.r = 3.5 + Math.random() * 6;
            this.drag = 0.985;
        }
    }
    update(dt = 1) {
        this.x += this.vx * dt;
        this.y += this.vy * dt;
        this.vx *= this.drag;
        this.vy *= this.drag;
        this.life -= (this.kind === 'spark' ? 0.07 : 0.042) * dt;
    }
    draw(ctx) {
        const a = Math.max(0, this.life);
        if (a <= 0) return;
        ctx.save();
        if (this.kind === 'spark') {
            ctx.globalAlpha = a;
            ctx.strokeStyle = this.color;
            ctx.lineWidth = 2.8;
            ctx.shadowBlur = LOW_FX ? 0 : 12;
            ctx.shadowColor = '#ffffff';
            const L = this.sparkLen * (0.4 + 0.6 * a);
            ctx.beginPath();
            ctx.moveTo(
                this.x - Math.cos(this.sparkAngle) * L * 0.35,
                this.y - Math.sin(this.sparkAngle) * L * 0.35
            );
            ctx.lineTo(this.x + Math.cos(this.sparkAngle) * L, this.y + Math.sin(this.sparkAngle) * L);
            ctx.stroke();
            ctx.restore();
            return;
        }
        const rad = this.r * (0.55 + 0.45 * a);
        const g = ctx.createRadialGradient(this.x, this.y, 0, this.x, this.y, rad);
        g.addColorStop(0, 'rgba(255,255,255,0.95)');
        g.addColorStop(0.25, this.color);
        g.addColorStop(0.7, this.color);
        g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.globalAlpha = a;
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(this.x, this.y, rad, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = LOW_FX ? 0 : 10;
        ctx.shadowColor = this.color;
        ctx.globalAlpha = a * 0.5;
        ctx.beginPath();
        ctx.arc(this.x, this.y, rad * 0.35, 0, Math.PI * 2);
        ctx.fillStyle = '#fff';
        ctx.fill();
        ctx.restore();
    }
}

/** DIP joint used as “base” to aim claw along the finger (toward tip) */
const TIP_CLAW_BASE = { 8: 7, 20: 19 };

// Intersect a line segment and a circle
function lineCircleCollide(a, b, circle) {
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const lenSq = abx * abx + aby * aby;
    // Tip barely moved: treat as point vs circle (avoids div-by-zero)
    if (lenSq < 4) {
        const acx = circle.x - a.x;
        const acy = circle.y - a.y;
        return acx * acx + acy * acy < circle.radius * circle.radius;
    }
    const ab = { x: abx, y: aby };
    const ac = { x: circle.x - a.x, y: circle.y - a.y };

    // Project c onto ab, computing parameterized position d(t) = a + t*(b - a)
    let t = (ac.x * ab.x + ac.y * ab.y) / lenSq;
    t = Math.max(0, Math.min(1, t)); // Clamp to segment
    
    const closest = {
        x: a.x + t * ab.x,
        y: a.y + t * ab.y
    };
    
    const distanceSq = (closest.x - circle.x) * (closest.x - circle.x) + (closest.y - circle.y) * (closest.y - circle.y);
    return distanceSq < (circle.radius * circle.radius);
}

/** Three white claw prongs at the tip, pointing along the finger.
 *  handSpanPx — экранная длина «руки» (запястье→кончик), чтобы когти росли вместе с кистью. */
function drawFingertipClaw(ctx, tip, proximal, handSpanPx) {
    let dx = tip.x - proximal.x;
    let dy = tip.y - proximal.y;
    const len = Math.hypot(dx, dy);
    if (len < 6) {
        dx = 1;
        dy = 0;
    } else {
        dx /= len;
        dy /= len;
    }
    const baseAng = Math.atan2(dy, dx);
    /** База ~120 px ≈ обычная рука перед камерой; clamp, чтобы на близком/далёком плане не уезжало в крайности */
    const scale = Math.max(0.7, Math.min(3.5, (handSpanPx || 120) / 120));
    ctx.save();
    ctx.translate(tip.x, tip.y);
    ctx.rotate(baseAng);
    ctx.fillStyle = '#f4f6ff';
    ctx.strokeStyle = 'rgba(200, 215, 255, 0.92)';
    ctx.lineWidth = 1.4 * scale;
    ctx.shadowColor = 'rgba(0, 243, 255, 0.6)';
    ctx.shadowBlur = 9 * scale;
    const prongs = [
        { rot: -0.34, reach: 28 * scale, half: 6.5 * scale },
        { rot: 0,     reach: 38 * scale, half: 8.0 * scale },
        { rot: 0.34,  reach: 28 * scale, half: 6.5 * scale }
    ];
    for (const p of prongs) {
        ctx.save();
        ctx.rotate(p.rot);
        ctx.beginPath();
        ctx.moveTo(0, -p.half);
        ctx.lineTo(p.reach, 0);
        ctx.lineTo(0, p.half);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
    }
    ctx.shadowBlur = 0;
    ctx.restore();
}

/**
 * Из BlazePose (33 точки) собираем «псевдо-кисть» (21 точка),
 * чтобы дальше работал тот же конвейер слайс-сегментов и клешней.
 * Заполняем только нужное: 0 (запястье), 4 (большой), 7 (PIP индекса), 8 (индекс), 19 (DIP мизинца), 20 (мизинец).
 * Остальные индексы дублируем валидными значениями, чтобы getScreenPoint никогда не падал.
 */
const POSE_BODY_HANDS = [
    { key: 'PoseLeft',  wristIdx: 15, indexIdx: 19, pinkyIdx: 17, thumbIdx: 21 },
    { key: 'PoseRight', wristIdx: 16, indexIdx: 20, pinkyIdx: 18, thumbIdx: 22 }
];
/** В режиме pose-hands сегменты считаем только по индексу + мизинцу: они стабильнее всего у BlazePose */
const POSE_HAND_TIP_INDICES = [8, 20];
/** Минимальная видимость запястья BlazePose, ниже которой кисть не используем */
const POSE_HAND_MIN_VISIBILITY = 0.55;

function midpoint(a, b) {
    return { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
}

function buildSyntheticHandFromPose(poseLandmarks, def) {
    const wrist = poseLandmarks[def.wristIdx];
    const indexT = poseLandmarks[def.indexIdx];
    const pinkyT = poseLandmarks[def.pinkyIdx];
    const thumbT = poseLandmarks[def.thumbIdx];
    if (!wrist || !indexT || !pinkyT) return null;
    const vis = wrist.visibility ?? 1;
    if (vis < POSE_HAND_MIN_VISIBILITY) return null;

    const indexPip = midpoint(wrist, indexT);
    const pinkyDip = midpoint(wrist, pinkyT);
    const middleT = midpoint(indexT, pinkyT);
    const middlePip = midpoint(wrist, middleT);
    const ringT = midpoint(middleT, pinkyT);
    const ringPip = midpoint(wrist, ringT);
    const thumb = thumbT || midpoint(wrist, indexT);

    const lm = new Array(21);
    for (let i = 0; i < 21; i++) lm[i] = wrist;
    lm[0] = wrist;
    lm[1] = midpoint(wrist, thumb);
    lm[2] = midpoint(wrist, thumb);
    lm[3] = midpoint(wrist, thumb);
    lm[4] = thumb;
    lm[5] = midpoint(wrist, indexT);
    lm[6] = midpoint(wrist, indexT);
    lm[7] = indexPip;
    lm[8] = indexT;
    lm[9]  = middlePip;
    lm[10] = middlePip;
    lm[11] = middlePip;
    lm[12] = middleT;
    lm[13] = ringPip;
    lm[14] = ringPip;
    lm[15] = ringPip;
    lm[16] = ringT;
    lm[17] = pinkyDip;
    lm[18] = pinkyDip;
    lm[19] = pinkyDip;
    lm[20] = pinkyT;
    return lm;
}

/**
 * Трекер игроков поверх MediaPipe — src/tracking/playerTracker.js: идентичность по корпусу и цвету
 * одежды, удержание загороженного игрока (predicted — такие позы рисуются, но не бьют).
 * Ключи `Pose#0/#1` постоянны: оставшийся игрок не перескакивает в #0.
 */
const playerTracker = new PlayerTracker();
/** Ключи поз, которые в текущем кадре предсказаны (игрок не детектирован) */
const predictedPoseKeys = new Set();

/** Уменьшенный кадр камеры — по нему трекер сравнивает игроков по одежде (нужен только вдвоём) */
const APPEARANCE_FRAME_WIDTH = 96;
let appearanceCanvas = null;
let appearanceCtx = null;

/** Чтение пикселей видео в главном потоке дорогое — не чаще ~7 раз/с (только путь без воркера) */
const APPEARANCE_CAPTURE_MIN_MS = 140;
let lastAppearanceCaptureMs = -Infinity;

function captureAppearanceFrame() {
    if (playerModeCount === 1 || !video.videoWidth) return null;
    const nowMs = performance.now();
    if (nowMs - lastAppearanceCaptureMs < APPEARANCE_CAPTURE_MIN_MS) return null;
    lastAppearanceCaptureMs = nowMs;
    const h = Math.max(1, Math.round((APPEARANCE_FRAME_WIDTH * video.videoHeight) / video.videoWidth));
    if (!appearanceCanvas || appearanceCanvas.height !== h) {
        appearanceCanvas = document.createElement('canvas');
        appearanceCanvas.width = APPEARANCE_FRAME_WIDTH;
        appearanceCanvas.height = h;
        appearanceCtx = appearanceCanvas.getContext('2d', { willReadFrequently: true });
    }
    try {
        appearanceCtx.drawImage(video, 0, 0, APPEARANCE_FRAME_WIDTH, h);
        return appearanceCtx.getImageData(0, 0, APPEARANCE_FRAME_WIDTH, h);
    } catch (_) {
        return null;
    }
}

function resetPlayerTracks() {
    playerTracker.reset();
    predictedPoseKeys.clear();
}

/** ?debug=track — журнал трекера в window.__trackLog (для автотестов и разбора перестановок) */
const DEBUG_TRACK_LOG = URL_PARAMS.get('debug') === 'track' ? (window.__trackLog = []) : null;

/**
 * Кадр камеры → стабильный список [{ lm, key, predicted }].
 * frame — уменьшенный кадр от воркера; без него (путь в главном потоке) снимаем сами.
 */
function updatePlayerTracks(rawPersons, nowMs, frame) {
    const persons = playerTracker.update(rawPersons, nowMs, {
        maxPlayers: playerModeCount === 1 ? 1 : 2,
        frame: frame !== undefined ? frame : rawPersons?.length ? captureAppearanceFrame() : null
    });
    predictedPoseKeys.clear();
    for (const p of persons) if (p.predicted) predictedPoseKeys.add(p.key);
    if (DEBUG_TRACK_LOG && DEBUG_TRACK_LOG.length < 20000) {
        DEBUG_TRACK_LOG.push({
            t: Math.round(nowMs),
            raw: rawPersons?.length ?? 0,
            p: persons.map((q) => ({
                id: q.id,
                x: +((q.lm[11].x + q.lm[12].x) / 2).toFixed(3),
                shoulderW: +Math.abs(q.lm[11].x - q.lm[12].x).toFixed(3),
                torsoH: +((q.lm[23].y + q.lm[24].y - q.lm[11].y - q.lm[12].y) / 2).toFixed(3),
                pred: q.predicted
            }))
        });
    }
    return persons;
}

/**
 * Подсказки о положении перед камерой (src/tracking/positionHints.js): голос + надпись,
 * если игрок слишком близко, вышел за край или в кадре никого нет.
 */
const positionHints = new PositionHintScheduler();
const positionHintEl = document.getElementById('position-hint');
let positionHintShown = null;
function resetPositionHints() {
    positionHints.reset();
    showPositionHint(null);
}

function showPositionHint(kind) {
    if (kind === positionHintShown) return;
    positionHintShown = kind;
    if (!positionHintEl) return;
    positionHintEl.textContent = kind ? (HINTS[uiLang] ?? HINTS.ru)[kind] : '';
    positionHintEl.classList.toggle('is-hidden', !kind);
}

function updatePositionHints(persons, nowMs) {
    if (!isPlaying || levelComplete) {
        showPositionHint(null);
        return;
    }
    const visible = persons.filter((p) => !p.predicted);
    const needFeet = getCurrentLevelConfig().mode === 'board';
    const issues = visible.map((p) => evaluatePlayerPosition(p.lm, { needFeet }));
    /** Второй игрок ушёл за край кадра и не вернулся (только трекер MediaPipe знает, как он пропал) */
    if (visible.length > 0 && !rtmClient && playerTracker.hasExitedPlayer(nowMs)) issues.push('out_of_frame');
    const { speak, show } = positionHints.update(issues, nowMs);
    if (speak && soundEffectsEnabled) {
        const u = voiceUrl('hint', speak);
        if (u) playOneShotSfx(u, 1.0);
    }
    showPositionHint(show);
}

/**
 * BlazePose у второго человека (вторичный детект) даёт заметно более шумные точки кистей
 * (15..22) — клешни «дёргаются». Делаем лёгкое EMA-сглаживание именно ВХОДНЫХ точек кисти,
 * per-person, до построения синтетической кисти. Высокий alpha = маленькая задержка
 * (1–2 кадра), но достаточно, чтобы убрать пиксельный jitter.
 */
const HAND_INPUT_INDICES = [15, 16, 17, 18, 19, 20, 21, 22];
const HAND_INPUT_ALPHA = 0.55;
const HAND_INPUT_TELEPORT = 0.20;
const HAND_INPUT_TTL_MS = 600;
const handInputSmoothByKey = new Map();

function smoothHandInputLm(personKey, rawLm, nowMs) {
    let state = handInputSmoothByKey.get(personKey);
    if (!state) {
        state = { lm: {}, lastSeenMs: nowMs };
        handInputSmoothByKey.set(personKey, state);
    }
    state.lastSeenMs = nowMs;
    const out = rawLm.slice();
    for (const i of HAND_INPUT_INDICES) {
        const r = rawLm[i];
        if (!r) continue;
        const prev = state.lm[i];
        if (!prev || Math.hypot(r.x - prev.x, r.y - prev.y) > HAND_INPUT_TELEPORT) {
            state.lm[i] = { x: r.x, y: r.y, z: r.z, visibility: r.visibility };
        } else {
            const a = HAND_INPUT_ALPHA;
            state.lm[i] = {
                x: prev.x * (1 - a) + r.x * a,
                y: prev.y * (1 - a) + r.y * a,
                z: (prev.z ?? 0) * (1 - a) + (r.z ?? 0) * a,
                visibility: r.visibility
            };
        }
        out[i] = state.lm[i];
    }
    return out;
}

function pruneHandInputSmoothState(activeKeys, nowMs) {
    for (const k of [...handInputSmoothByKey.keys()]) {
        if (activeKeys.has(k)) continue;
        const s = handInputSmoothByKey.get(k);
        if (!s || nowMs - s.lastSeenMs > HAND_INPUT_TTL_MS) {
            handInputSmoothByKey.delete(k);
        }
    }
}

function buildKeyedHandsFromPose(displayPersons) {
    const ordered = displayPersons ?? getDisplayOrderedPersons();
    if (!ordered.length) return [];
    const nowMs = performance.now();
    const activeKeys = new Set(ordered.map((p) => p.key));
    pruneHandInputSmoothState(activeKeys, nowMs);
    const out = [];
    for (const { key: personKey, lm: personLm, predicted } of ordered) {
        /** При интерполяции display уже сглажен между кадрами — лишний EMA на каждом rAF даёт «30 fps» */
        const stableLm = trackTuning.interpolatePose
            ? personLm
            : smoothHandInputLm(personKey, personLm, nowMs);
        for (const def of POSE_BODY_HANDS) {
            const lm = buildSyntheticHandFromPose(stableLm, def);
            if (!lm) continue;
            /** Ключ кисти привязан к игроку, а не к позиции в списке — не «перескакивает» при потере второго */
            out.push({ key: `${def.key}@${personKey}`, landmarks: lm, predicted });
        }
    }
    return out;
}

/**
 * BlazePose выдаёт лендмарки с заметным шумом — особенно лицо (0..10) и кисти-«огрызки» (17..22).
 * Для **отрисовки** скелета и маски используем экспоненциально сглаженные точки
 * (per-person, в нормализованных координатах, до проекции на canvas).
 * Для построения кистей под коллизию остаются СЫРЫЕ лендмарки —
 * иначе появляется заметная задержка между взмахом и резом.
 *
 * Лицу нужно тише (маска маленькая, шум виден), телу — чуть резче, чтобы не «уезжало».
 * При телепорте (резкий скачок) стейт сбрасываем, чтобы не «ползло».
 */
const FACE_LM_INDICES = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const POSE_FACE_ALPHA = 0.28;
const POSE_BODY_ALPHA = 0.40;
const POSE_TELEPORT_THRESHOLD = 0.22;
const POSE_STATE_TTL_MS = 600;
/**
 * Постоянный EMA даёт заметное запаздывание на быстрых движениях. Поэтому alpha растёт со скоростью
 * точки: мелкий дребезг сглаживается, быстрый взмах проходит почти без задержки.
 * Сдвиг за кадр (в долях кадра), при котором сглаживание отключается полностью:
 */
const POSE_FAST_MOTION = 0.04;
/** Видимость сглаживаем отдельно — иначе линии на границе порога мигают */
const POSE_VISIBILITY_ALPHA = 0.35;
/** Связи скелета с менее видимыми концами не рисуем (ноги за кадром, загороженные руки) */
const POSE_DRAW_MIN_VISIBILITY = 0.5;
/** Map<personKey, { lm: { [idx]: {x, y, z, visibility} }, lastSeenMs }> */
const poseSmoothByKey = new Map();

function smoothPoseLandmarks(personKey, rawLm, nowMs) {
    let state = poseSmoothByKey.get(personKey);
    if (!state) {
        state = { lm: {}, lastSeenMs: nowMs };
        poseSmoothByKey.set(personKey, state);
    }
    state.lastSeenMs = nowMs;
    const out = new Array(rawLm.length);
    for (let i = 0; i < rawLm.length; i++) {
        const r = rawLm[i];
        if (!r) {
            out[i] = r;
            continue;
        }
        const prev = state.lm[i];
        const baseAlpha = FACE_LM_INDICES.has(i) ? POSE_FACE_ALPHA : POSE_BODY_ALPHA;
        const jump = prev ? Math.hypot(r.x - prev.x, r.y - prev.y) : Infinity;
        if (!prev || jump > POSE_TELEPORT_THRESHOLD) {
            state.lm[i] = { x: r.x, y: r.y, z: r.z, visibility: r.visibility };
        } else {
            const alpha = baseAlpha + (1 - baseAlpha) * Math.min(1, jump / POSE_FAST_MOTION);
            const va = POSE_VISIBILITY_ALPHA;
            state.lm[i] = {
                x: prev.x * (1 - alpha) + r.x * alpha,
                y: prev.y * (1 - alpha) + r.y * alpha,
                z: (prev.z ?? 0) * (1 - alpha) + (r.z ?? 0) * alpha,
                visibility: (prev.visibility ?? 1) * (1 - va) + (r.visibility ?? 1) * va
            };
        }
        out[i] = state.lm[i];
    }
    return out;
}

function prunePoseSmoothState(activeKeys, nowMs) {
    for (const k of [...poseSmoothByKey.keys()]) {
        if (activeKeys.has(k)) continue;
        const s = poseSmoothByKey.get(k);
        if (!s || nowMs - s.lastSeenMs > POSE_STATE_TTL_MS) {
            poseSmoothByKey.delete(k);
        }
    }
}

function cloneLandmarks(lm) {
    return lm.map((p) => (p ? { x: p.x, y: p.y, z: p.z, visibility: p.visibility } : p));
}

function lerpLandmarks(lmA, lmB, t) {
    const n = Math.max(lmA.length, lmB.length);
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
        const a = lmA[i];
        const b = lmB[i];
        if (!a && !b) {
            out[i] = undefined;
            continue;
        }
        if (!a) {
            out[i] = cloneLandmarks([b])[0];
            continue;
        }
        if (!b) {
            out[i] = cloneLandmarks([a])[0];
            continue;
        }
        out[i] = {
            x: a.x + (b.x - a.x) * t,
            y: a.y + (b.y - a.y) * t,
            z: (a.z ?? 0) + ((b.z ?? 0) - (a.z ?? 0)) * t,
            visibility: a.visibility ?? b.visibility
        };
    }
    return out;
}

function poseSmoothstep(t) {
    const x = Math.max(0, Math.min(1, t));
    return x * x * (3 - 2 * x);
}

/** Сглаживание только на новом кадре камеры; prev/target — для интерполяции на rAF */
/** frameTsMsIn — время кадра камеры, по которому получена поза (результат воркера приходит позже) */
function commitPoseTargetsFromFrame(orderedPersons, nowMs, frameTsMsIn) {
    const activeKeys = new Set();
    displayPersonOrder.length = 0;

    const frameTsMs = Number.isFinite(frameTsMsIn)
        ? frameTsMsIn
        : Number.isFinite(video.currentTime)
        ? video.currentTime * 1000
        : nowMs;
    if (poseFrameTsCurr >= 0 && frameTsMs > poseFrameTsCurr) {
        poseFrameIntervalMs = Math.max(16, Math.min(120, frameTsMs - poseFrameTsCurr));
    }
    if (poseFrameTsCurr >= 0) poseFrameTsPrev = poseFrameTsCurr;
    else poseFrameTsPrev = frameTsMs;
    poseFrameTsCurr = frameTsMs;

    for (const { lm: rawLm, key } of orderedPersons) {
        activeKeys.add(key);
        displayPersonOrder.push(key);
        const smoothed = smoothPoseLandmarks(key, rawLm, nowMs);
        const prevTarget = poseTargetByKey.get(key);
        if (prevTarget) posePrevTargetByKey.set(key, cloneLandmarks(prevTarget));
        else posePrevTargetByKey.set(key, cloneLandmarks(smoothed));
        poseTargetByKey.set(key, cloneLandmarks(smoothed));
        if (!poseDisplayByKey.has(key) || !trackTuning.interpolatePose) {
            poseDisplayByKey.set(key, cloneLandmarks(smoothed));
        }
    }

    prunePoseSmoothState(activeKeys, nowMs);

    /** Удержание пропавших игроков делает updatePlayerTracks — здесь убираем сразу */
    for (const k of [...poseDisplayByKey.keys()]) {
        if (activeKeys.has(k)) continue;
        poseDisplayByKey.delete(k);
        poseTargetByKey.delete(k);
        posePrevTargetByKey.delete(k);
        poseSmoothByKey.delete(k);
    }

    poseFrameCommitPerfMs = performance.now();
}

function updatePoseDisplayLandmarks(nowMs) {
    if (!trackTuning.interpolatePose) {
        for (const [key, target] of poseTargetByKey) {
            poseDisplayByKey.set(key, cloneLandmarks(target));
        }
        return;
    }

    if (!poseFrameCommitPerfMs || !displayPersonOrder.length) return;

    /** video.currentTime на Android меняется только с новым кадром (~30 fps) — t по wall clock после commit */
    const wallNow = performance.now();
    const interval = Math.max(20, poseFrameIntervalMs || 33.33);
    let t = (wallNow - poseFrameCommitPerfMs) / interval;
    t = Math.max(0, Math.min(1, t));
    const te = poseSmoothstep(t);

    for (const key of displayPersonOrder) {
        const prev = posePrevTargetByKey.get(key);
        const target = poseTargetByKey.get(key);
        if (!target) continue;
        if (!prev || te >= 1) {
            poseDisplayByKey.set(key, cloneLandmarks(target));
        } else {
            poseDisplayByKey.set(key, lerpLandmarks(prev, target, te));
        }
    }
}

function getDisplayOrderedPersons() {
    return displayPersonOrder
        .map((key) => {
            const lm = poseDisplayByKey.get(key);
            return lm ? { key, lm, predicted: predictedPoseKeys.has(key) } : null;
        })
        .filter(Boolean);
}

/** After hand drops from detection, keep extrapolating this long (ms) */
const HAND_LOST_GRACE_MS = 220;
/** Max px per collision sub-segment so fast swipes do not tunnel through fruits */
const COLLISION_SUBSTEP_PX = 72;
/** Low-pass on fingertip delta for velocity (ghost extrapolation) */
const TIP_VELOCITY_SMOOTH = 0.42;
/** Ignore velocity update on implausible one-frame jumps (lost track / teleport) */
const MAX_JUMP_FOR_VELOCITY_PX = 280;
/** Damp fingertip velocity each ghost frame */
const GHOST_VELOCITY_DAMP = 0.86;

/**
 * Append many short segments along [a→b] so lineCircleCollide cannot miss wide bodies
 * when the tip moves a large distance in one frame.
 */
function appendSweepCollisionSegments(segments, a, b, maxStepPx = COLLISION_SUBSTEP_PX) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 0.5) return;
    const steps = Math.max(1, Math.ceil(len / maxStepPx));
    let x0 = a.x;
    let y0 = a.y;
    for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const x1 = a.x + dx * t;
        const y1 = a.y + dy * t;
        segments.push({ a: { x: x0, y: y0 }, b: { x: x1, y: y1 } });
        x0 = x1;
        y0 = y1;
    }
}

let lastSpawnTime = Date.now();
let lastFrameTime = performance.now();
/** Previous-frame fingertip positions: Map<handKey, { 8: {x,y}, ... }> */
let prevFingertipsByKey = new Map();
/** Last time this hand key was present in MediaPipe results (performance.now) */
let handKeyLastSeenMs = new Map();
/** Smoothed screen-space velocity per tip for short dropout extrapolation */
let tipVelocityByKey = new Map();

/** ?perf=1: частота кадров камеры и отрисованных кадров игры */
let perfRenderedFrames = 0;
let perfCamSeqAtWindowStart = 0;
let perfWindowStartMs = 0;
let perfFrameSumMs = 0;
let perfFrameCount = 0;
let perfLastLogMs = 0;

/** Единственный владелец rAF-цикла: на экране победы цикл продолжается (салют), не плодим второй */
let rafActive = false;

function ensureGameLoop() {
    if (!rafActive) {
        rafActive = true;
        requestAnimationFrame(gameLoop);
    }
}

function gameLoop(nowTime) {
    if (!isPlaying) {
        rafActive = false;
        return;
    }

    if (!nowTime) nowTime = performance.now();
    /** Телефоны: не чаще 60 кадр/с (на 90 Гц — 2 из 3 кадров, на 120 Гц — каждый второй) */
    if (LOW_FX) {
        renderBudgetMs += lastRafMs ? Math.min(100, nowTime - lastRafMs) : RENDER_FRAME_MS;
        lastRafMs = nowTime;
        if (renderBudgetMs < RENDER_FRAME_MS - 1) {
            requestAnimationFrame(gameLoop);
            return;
        }
        renderBudgetMs = Math.min(RENDER_FRAME_MS, renderBudgetMs - RENDER_FRAME_MS);
    }

    const levelCfg = getCurrentLevelConfig();

    let dt = (nowTime - lastFrameTime) / (1000 / 60); // Normalize to 60fps
    if (dt > 3) dt = 3; // Cap lag spikes
    if (dt < 0) dt = 0; // Prevent reverse time
    lastFrameTime = nowTime;

    let startTimeMs = performance.now();
    let gotNewVideoFrame = false;
    if (DEBUG_FRAME_PERF) perfRenderedFrames++;

    if (rtmClient) {
        /** RTM считается в worker асинхронно: кадр уходит, когда worker свободен; результат приходит позже */
        if (hasNewVideoFrame() && rtmClient.submit(video)) {
            markVideoFrameTaken();
        }
        const rtmPersons = rtmClient.takeResult();
        if (rtmPersons) {
            predictedPoseKeys.clear();
            for (const p of rtmPersons) if (p.predicted) predictedPoseKeys.add(p.key);
            commitPoseTargetsFromFrame(rtmPersons, nowTime);
            updatePositionHints(rtmPersons, nowTime);
        }
    } else if (poseWorkerClient) {
        /** Распознавание в воркере: кадр уходит, когда воркер свободен; результат забираем, когда готов */
        if (hasNewVideoFrame()) {
            let frameTsMs = Number.isFinite(video.currentTime) ? video.currentTime * 1000 : startTimeMs;
            if (frameTsMs <= lastDetectTsMs) frameTsMs = lastDetectTsMs + 1;
            if (poseWorkerClient.submit(video, frameTsMs, playerModeCount > 1)) {
                markVideoFrameTaken();
                lastDetectTsMs = frameTsMs;
            }
        }
        const poseRes = poseWorkerClient.takeResult();
        if (poseRes) {
            const trackedPersons = updatePlayerTracks(poseRes.landmarks, nowTime, poseRes.thumb ?? null);
            commitPoseTargetsFromFrame(trackedPersons, nowTime, poseRes.ts);
            updatePositionHints(trackedPersons, nowTime);
        }
    } else if (hasNewVideoFrame()) {
        markVideoFrameTaken();
        gotNewVideoFrame = true;
        /** Время кадра видео (мс) — строго монотонное для VIDEO mode */
        let frameTsMs = Number.isFinite(video.currentTime) ? video.currentTime * 1000 : startTimeMs;
        if (frameTsMs <= lastDetectTsMs) frameTsMs = lastDetectTsMs + 1;
        lastDetectTsMs = frameTsMs;
        try {
            const pRes = poseLandmarker.detectForVideo(video, frameTsMs);
            if (pRes) currentPoseResults = pRes;
        } catch (err) {
            console.warn("PoseLandmarker detectForVideo:", err);
            /** Не переиспользуем старый результат — трекер доведёт игроков предсказанием */
            currentPoseResults = null;
        }
    }

    if (gotNewVideoFrame) {
        const trackedPersons = updatePlayerTracks(currentPoseResults?.landmarks, nowTime);
        commitPoseTargetsFromFrame(trackedPersons, nowTime);
        updatePositionHints(trackedPersons, nowTime);
    }
    updatePoseDisplayLandmarks(nowTime);

    const displayPersons = getDisplayOrderedPersons();

    // --- DRAWING ---
    // 1. Draw Camera Frame to Canvas (Remember canvas is mirrored via CSS, so we just draw normal image, but coordinates will logically mirror for collisions? Wait, CSS mirroring only visually flips the content. Let's fix this!)
    // Wait, if canvas is CSS-scaled by -1, point (x,y) visually appears at (width-x, y). 
    // MediaPipe points are normalized 0-1 from left to right.
    // Let's just draw on the canvas normally, and calculate collisions in canvas coordinates. CSS scaleX(-1) handles the mirror visual!
    
    canvasCtx.clearRect(0, 0, canvasElement.width, canvasElement.height);
    
    // Calculate aspect ratio covering
    const vRatio = canvasElement.width / video.videoWidth;
    const hRatio = canvasElement.height / video.videoHeight;
    const ratio  = Math.max(vRatio, hRatio);
    const centerShift_x = (canvasElement.width - video.videoWidth*ratio) / 2;
    const centerShift_y = (canvasElement.height - video.videoHeight*ratio) / 2;  

    canvasCtx.drawImage(
        video, 0, 0, video.videoWidth, video.videoHeight,
        centerShift_x, centerShift_y, video.videoWidth*ratio, video.videoHeight*ratio
    );

    // Apply a dark tint
    canvasCtx.fillStyle = 'rgba(0,0,0,0.6)';
    canvasCtx.fillRect(0, 0, canvasElement.width, canvasElement.height);

    if (levelCfg.mode === 'board') drawBoardZoneGuides(canvasCtx, gameLayout);

    function getScreenPoint(landmark) {
        return {
            x: (landmark.x * video.videoWidth * ratio) + centerShift_x,
            y: (landmark.y * video.videoHeight * ratio) + centerShift_y
        };
    }

    // Prepare line segments for collision detection
    const handSegments = [];
    /** Режим «Доски»: сегменты ударов рук и ног отдельно — доска ломается только «своей» частью тела */
    const boardHandStrikeSegments = levelCfg.mode === 'board' ? [] : null;
    const boardFootStrikeSegments = levelCfg.mode === 'board' ? [] : null;
    const boardStrikeMinPx = BOARD_MIN_STRIKE_SPEED_PX * Math.max(0.3, Math.min(dt, 3));

    // Draw Pose (display-landmarks: сглажены на кадре камеры + интерполяция на rAF)
    if (displayPersons.length > 0) {
        for (const { lm: landmarks, predicted } of displayPersons) {
            /** Игрок загорожен и «доезжает» по предсказанию — рисуем полупрозрачно */
            canvasCtx.globalAlpha = predicted ? 0.4 : 1;
            canvasCtx.strokeStyle = 'rgba(0, 243, 255, 0.8)';
            canvasCtx.lineWidth = 6;
            canvasCtx.shadowColor = 'rgba(0, 243, 255, 1)';
            canvasCtx.shadowBlur = 15;
            
            /** Все кости — один путь и один stroke: тень (glow) считается один раз, а не на каждую линию */
            canvasCtx.beginPath();
            for (const connection of POSE_CONNECTIONS) {
                // Skip drawing face lines to replace them with Ninja Mask
                if (connection.start <= 10 && connection.end <= 10) continue;
                const pa = landmarks[connection.start];
                const pb = landmarks[connection.end];
                if (
                    !pa ||
                    !pb ||
                    (pa.visibility ?? 1) < POSE_DRAW_MIN_VISIBILITY ||
                    (pb.visibility ?? 1) < POSE_DRAW_MIN_VISIBILITY
                ) {
                    continue;
                }

                const a = getScreenPoint(pa);
                const b = getScreenPoint(pb);
                canvasCtx.moveTo(a.x, a.y);
                canvasCtx.lineTo(b.x, b.y);
            }
            canvasCtx.lineCap = 'round';
            canvasCtx.stroke();
            canvasCtx.shadowBlur = 0; // reset glow

            // Draw Ninja Mask using face landmarks (0 to 10)
            const nose = getScreenPoint(landmarks[0]);
            const eyeL = getScreenPoint(landmarks[2]);  // Left eye
            const eyeR = getScreenPoint(landmarks[5]);  // Right eye
            const earL = getScreenPoint(landmarks[7]);  // Left ear
            const earR = getScreenPoint(landmarks[8]);  // Right ear

            // Up vector on the face plane
            const eyeCenterX = (eyeL.x + eyeR.x) / 2;
            const eyeCenterY = (eyeL.y + eyeR.y) / 2;
            const upX = eyeCenterX - nose.x;
            const upY = eyeCenterY - nose.y;

            // Extrapolate key face bounds using the up vector
            const forehead = { x: eyeCenterX + upX * 1.5, y: eyeCenterY + upY * 1.5 };
            const chin = { x: nose.x - upX * 2.5, y: nose.y - upY * 2.5 };
            
            const faceWidth = Math.sqrt((earR.x - earL.x)**2 + (earR.y - earL.y)**2);
            const faceHeight = Math.sqrt(upX**2 + upY**2);
            // User's physical right ear (earR) is on the visual left of the mirrored view.
            // Vector from earR to earL points right. This keeps the angle ~0 and UP correct.
            const angle = Math.atan2(earL.y - earR.y, earL.x - earR.x);

            canvasCtx.save();
            // Transform canvas to center firmly between the eyes!
            canvasCtx.translate(eyeCenterX, eyeCenterY);
            canvasCtx.rotate(angle);
            
            // In these coordinates, X goes from Left to Right. 
            // Y goes from Eyes DOWN towards the chin. So negative Y is towards the top of the head.

            // Neon Wireframe Mask Style
            const W = faceWidth;
            const H = faceHeight;
            
            canvasCtx.strokeStyle = '#00f3ff';
            canvasCtx.lineWidth = 4; // Thick glowing neon lines
            canvasCtx.shadowColor = '#00f3ff';
            canvasCtx.shadowBlur = 20;
            canvasCtx.beginPath();
            
            // Outer Ellipse
            canvasCtx.ellipse(0, H * 0.5, W * 0.9, H * 3.5, 0, 0, Math.PI * 2);
            
            // Eye slit lower bounds
            canvasCtx.moveTo(-W * 0.8, H * 0.3);
            canvasCtx.lineTo(-W * 0.3, H * 0.6);
            canvasCtx.lineTo(W * 0.3, H * 0.6);
            canvasCtx.lineTo(W * 0.8, H * 0.3);
            
            // Eye slit upper curve
            canvasCtx.moveTo(-W * 0.8, H * 0.3);
            canvasCtx.quadraticCurveTo(0, -H * 0.2, W * 0.8, H * 0.3);
            
            // Lower face web (mouth/jaw)
            canvasCtx.moveTo(0, H * 0.6);
            canvasCtx.lineTo(0, H * 4.0);
            
            // Jaw V shape
            canvasCtx.moveTo(-W * 0.6, H * 3.0);
            canvasCtx.lineTo(0, H * 2.0);
            canvasCtx.lineTo(W * 0.6, H * 3.0);
            
            // Inner diamonds
            canvasCtx.moveTo(-W * 0.3, H * 0.6);
            canvasCtx.lineTo(0, H * 1.5);
            canvasCtx.lineTo(W * 0.3, H * 0.6);
            
            // Cheek lines
            canvasCtx.moveTo(-W * 0.9, H * 1.5);
            canvasCtx.lineTo(-W * 0.2, H * 1.8);
            canvasCtx.lineTo(0, H * 2.8);
            canvasCtx.lineTo(W * 0.2, H * 1.8);
            canvasCtx.lineTo(W * 0.9, H * 1.5);
            
            // Diagonal jaw connectors
            canvasCtx.moveTo(-W * 0.7, H * 2.5);
            canvasCtx.lineTo(0, H * 3.5);
            canvasCtx.lineTo(W * 0.7, H * 2.5);
            
            // Upper face web (forehead)
            canvasCtx.moveTo(0, -H * 1.8);
            canvasCtx.lineTo(0, -H * 3.0);
            
            canvasCtx.moveTo(-W * 0.35, -H * 1.5);
            canvasCtx.lineTo(-W * 0.6, -H * 2.8);
            canvasCtx.moveTo(W * 0.35, -H * 1.5);
            canvasCtx.lineTo(W * 0.6, -H * 2.8);
            
            canvasCtx.moveTo(-W * 0.7, -H * 1.2);
            canvasCtx.lineTo(-W * 0.85, -H * 1.8);
            canvasCtx.moveTo(W * 0.7, -H * 1.2);
            canvasCtx.lineTo(W * 0.85, -H * 1.8);
            
            // Draw Metal Plate
            const pW = W * 0.3;
            const pH = H * 0.9;
            const pY = -H * 1.8;
            canvasCtx.rect(-pW/2, pY, pW, pH);
            const bY = pY + pH/2;
            canvasCtx.moveTo(-pW*0.25 + 2, bY); canvasCtx.arc(-pW*0.25, bY, 2, 0, Math.PI*2);
            canvasCtx.moveTo(0 + 2, bY); canvasCtx.arc(0, bY, 2, 0, Math.PI*2);
            canvasCtx.moveTo(pW*0.25 + 2, bY); canvasCtx.arc(pW*0.25, bY, 2, 0, Math.PI*2);
            
            canvasCtx.stroke(); // Draw all cyan parts
            
            // Pink Wireframes (Ears & Headband)
            canvasCtx.strokeStyle = '#ff00ea';
            canvasCtx.shadowColor = '#ff00ea';
            canvasCtx.beginPath();
            
            const pBotY = pY + pH;
            // Left Headband
            canvasCtx.moveTo(-pW/2, pBotY); canvasCtx.lineTo(-W * 0.8, -H * 0.6); // bottom edge
            canvasCtx.moveTo(-pW/2, pY); canvasCtx.lineTo(-W * 0.8, -H * 1.0); // top edge
            canvasCtx.moveTo(-pW/2, pBotY); canvasCtx.lineTo(-W * 0.5, pY); canvasCtx.lineTo(-W * 0.6, pBotY); canvasCtx.lineTo(-W * 0.8, -H * 1.0); // zig-zag
            
            // Right Headband
            canvasCtx.moveTo(pW/2, pBotY); canvasCtx.lineTo(W * 0.8, -H * 0.6); // bottom
            canvasCtx.moveTo(pW/2, pY); canvasCtx.lineTo(W * 0.8, -H * 1.0); // top
            canvasCtx.moveTo(pW/2, pBotY); canvasCtx.lineTo(W * 0.5, pY); canvasCtx.lineTo(W * 0.6, pBotY); canvasCtx.lineTo(W * 0.8, -H * 1.0); // zig-zag
            
            // Left Ear
            canvasCtx.moveTo(-W * 0.4, -H * 1.8);
            canvasCtx.lineTo(-W * 0.75, -H * 4.2);
            canvasCtx.lineTo(-W * 0.85, -H * 1.3);
            canvasCtx.lineTo(-W * 0.4, -H * 1.8); // close
            canvasCtx.moveTo(-W * 0.6, -H * 2.5); canvasCtx.lineTo(-W * 0.75, -H * 4.2); // inner vertical
            canvasCtx.moveTo(-W * 0.5, -H * 3.2); canvasCtx.lineTo(-W * 0.72, -H * 2.9); // crosshatch
            
            // Right Ear
            canvasCtx.moveTo(W * 0.4, -H * 1.8);
            canvasCtx.lineTo(W * 0.75, -H * 4.2);
            canvasCtx.lineTo(W * 0.85, -H * 1.3);
            canvasCtx.lineTo(W * 0.4, -H * 1.8); // close
            canvasCtx.moveTo(W * 0.6, -H * 2.5); canvasCtx.lineTo(W * 0.75, -H * 4.2); // inner vertical
            canvasCtx.moveTo(W * 0.5, -H * 3.2); canvasCtx.lineTo(W * 0.72, -H * 2.9); // crosshatch
            
            canvasCtx.stroke();
            
            // Whiskers (Light cyan/white)
            canvasCtx.strokeStyle = '#e0ffff';
            canvasCtx.shadowColor = '#00f3ff';
            canvasCtx.beginPath();
            // Right
            canvasCtx.moveTo(W * 0.6, H * 1.2); canvasCtx.lineTo(W * 1.5, H * 1.3);
            canvasCtx.moveTo(W * 0.7, H * 1.8); canvasCtx.lineTo(W * 1.6, H * 1.8);
            canvasCtx.moveTo(W * 0.6, H * 2.4); canvasCtx.lineTo(W * 1.5, H * 2.3);
            // Left
            canvasCtx.moveTo(-W * 0.6, H * 1.2); canvasCtx.lineTo(-W * 1.5, H * 1.3);
            canvasCtx.moveTo(-W * 0.7, H * 1.8); canvasCtx.lineTo(-W * 1.6, H * 1.8);
            canvasCtx.moveTo(-W * 0.6, H * 2.4); canvasCtx.lineTo(-W * 1.5, H * 2.3);
            
            canvasCtx.stroke();

            canvasCtx.restore();
        }
        canvasCtx.globalAlpha = 1;
    }

    const keyedHands = buildKeyedHandsFromPose(displayPersons);
    /** Из BlazePose валидные только два «кончика» — индекс и мизинец */
    const activeTipIndices = POSE_HAND_TIP_INDICES;

    const tPerf = performance.now();
    const activeKeys = new Set(keyedHands.map((h) => h.key));
    for (const { key } of keyedHands) {
        handKeyLastSeenMs.set(key, tPerf);
    }

    // Slice collision: fingertip motion with sub-steps + short grace when track drops
    for (const { key, landmarks, predicted } of keyedHands) {
        let prev = prevFingertipsByKey.get(key);
        if (!prev) {
            prev = {};
            prevFingertipsByKey.set(key, prev);
        }
        let velMap = tipVelocityByKey.get(key);
        if (!velMap) {
            velMap = {};
            tipVelocityByKey.set(key, velMap);
        }
        for (const tipIdx of activeTipIndices) {
            const tip = getScreenPoint(landmarks[tipIdx]);
            /** Предсказанная кисть не бьёт: только двигаем prev, чтобы при возврате трека не было скачка */
            if (prev[tipIdx] && !predicted) {
                appendSweepCollisionSegments(handSegments, prev[tipIdx], tip);
                const jx = tip.x - prev[tipIdx].x;
                const jy = tip.y - prev[tipIdx].y;
                const jump = Math.hypot(jx, jy);
                if (boardHandStrikeSegments && jump >= boardStrikeMinPx && jump < MAX_JUMP_FOR_VELOCITY_PX) {
                    appendSweepCollisionSegments(boardHandStrikeSegments, prev[tipIdx], tip);
                }
                if (jump < MAX_JUMP_FOR_VELOCITY_PX) {
                    if (!velMap[tipIdx]) velMap[tipIdx] = { vx: 0, vy: 0 };
                    const sm = TIP_VELOCITY_SMOOTH;
                    velMap[tipIdx].vx = velMap[tipIdx].vx * (1 - sm) + jx * sm;
                    velMap[tipIdx].vy = velMap[tipIdx].vy * (1 - sm) + jy * sm;
                }
            }
            prev[tipIdx] = tip;
        }
    }

    for (const key of prevFingertipsByKey.keys()) {
        if (activeKeys.has(key)) continue;
        const lastSeen = handKeyLastSeenMs.get(key);
        if (lastSeen === undefined || tPerf - lastSeen > HAND_LOST_GRACE_MS) continue;

        const prev = prevFingertipsByKey.get(key);
        const velMap = tipVelocityByKey.get(key);
        if (!prev || !velMap) continue;

        for (const tipIdx of activeTipIndices) {
            if (!prev[tipIdx]) continue;
            const v = velMap[tipIdx];
            if (!v) continue;
            const tip = { x: prev[tipIdx].x + v.vx, y: prev[tipIdx].y + v.vy };
            v.vx *= GHOST_VELOCITY_DAMP;
            v.vy *= GHOST_VELOCITY_DAMP;
            appendSweepCollisionSegments(handSegments, prev[tipIdx], tip);
            prev[tipIdx] = tip;
        }
    }

    for (const key of [...prevFingertipsByKey.keys()]) {
        const lastSeen = handKeyLastSeenMs.get(key);
        if (lastSeen !== undefined && tPerf - lastSeen > HAND_LOST_GRACE_MS) {
            prevFingertipsByKey.delete(key);
            tipVelocityByKey.delete(key);
            handKeyLastSeenMs.delete(key);
        }
    }

    /** Режим «Доски»: удары ногами — сегменты по лодыжкам и носкам + подсветка ступней */
    if (boardFootStrikeSegments) {
        for (const { key, lm, predicted } of displayPersons) {
            for (const idx of FOOT_STRIKE_INDICES) {
                const p = lm[idx];
                if (!p || (p.visibility !== undefined && p.visibility < 0.5)) continue;
                const pt = getScreenPoint(p);
                const footKey = `${key}:${idx}`;
                const prevPt = prevFootPointByKey.get(footKey);
                if (prevPt && !predicted) {
                    const jump = Math.hypot(pt.x - prevPt.x, pt.y - prevPt.y);
                    if (jump >= boardStrikeMinPx && jump < MAX_JUMP_FOR_VELOCITY_PX) {
                        appendSweepCollisionSegments(boardFootStrikeSegments, prevPt, pt);
                    }
                }
                prevFootPointByKey.set(footKey, pt);
            }
            for (const idx of FOOT_GLOW_INDICES) {
                const p = lm[idx];
                if (!p || (p.visibility !== undefined && p.visibility < 0.5)) continue;
                drawFootGlow(canvasCtx, getScreenPoint(p));
            }
        }
    }

    // Draw Hands (same order as keyedHands)
    if (keyedHands.length > 0) {
        for (const { landmarks } of keyedHands) {
            const wristScreen = getScreenPoint(landmarks[0]);
            activeTipIndices.forEach((tipIndex) => {
                const tip = getScreenPoint(landmarks[tipIndex]);
                const baseIdx = TIP_CLAW_BASE[tipIndex];
                const proximal = getScreenPoint(landmarks[baseIdx]);
                const handSpanPx = Math.hypot(tip.x - wristScreen.x, tip.y - wristScreen.y);
                drawFingertipClaw(canvasCtx, tip, proximal, handSpanPx);
            });
        }
    }

    // Update and draw fruits
    const now = Date.now();
    const unslicedCount = fruits.filter((f) => !f.isSliced && !f.bonus).length;
    const objectDt = dt * objectTimeScale(now);
    /** В режиме слов — строго одна нужная буква на экране, чтобы ребёнок видел ровно ту, что нужна */
    const effectiveMaxConcurrent = levelCfg.mode === 'word' ? 1 : levelCfg.maxConcurrent;
    if (levelCfg.mode !== 'board' && !levelComplete && !wordRevealActive && (levelCfg.mode !== 'word' || now >= wordNextLetterAt) && now - lastSpawnTime >= levelCfg.spawnIntervalMs && unslicedCount < effectiveMaxConcurrent) {
        fruits.push(new Fruit());
        lastSpawnTime = now;
        if (!levelComplete && shouldSpawnSlowMoBonus(levelCfg, now)) {
            fruits.push(new Fruit({ bonus: 'slowmo' }));
            lastSlowMoBonusSpawnAt = now;
        }
    }

    /** Режим «Доски»: обновление, удары рук/ног, спавн новых досок */
    if (levelCfg.mode === 'board') {
        for (let i = boards.length - 1; i >= 0; i--) {
            const board = boards[i];
            board.update(dt);
            board.draw(canvasCtx);
            if (!board.isBroken && board.isArmed() && !levelComplete) {
                const rightSegs = board.strikeKind === 'hand' ? boardHandStrikeSegments : boardFootStrikeSegments;
                const wrongSegs = board.strikeKind === 'hand' ? boardFootStrikeSegments : boardHandStrikeSegments;
                const hit = boardSegmentsHitBoard(rightSegs, board);
                if (!hit && boardSegmentsHitBoard(wrongSegs, board)) {
                    board.nudgeFlash = 1;
                }
                if (hit) {
                    board.isBroken = true;
                    playBoardBreakSound();
                    registerGoodHit(board, 15);
                    juiceBurst(board.x, board.y, board.color, 30, 20);
                    checkLevelGoal();
                }
            }
            if (board.isGone()) boards.splice(i, 1);
        }
        const activeBoards = boards.filter((b) => !b.isBroken && b.fade <= 0).length;
        if (!levelComplete && now - lastSpawnTime >= levelCfg.spawnIntervalMs && activeBoards < levelCfg.maxConcurrent) {
            const kind = pickBoardStrikeKind();
            const b = spawnBoardAtFreeSpot(kind);
            if (b) {
                boards.push(b);
                playBoardHintSound(kind);
                lastSpawnTime = now;
            }
        }
    }

    for (let i = fruits.length - 1; i >= 0; i--) {
        let fruit = fruits[i];
        fruit.update(objectDt);
        fruit.draw(canvasCtx);

        // Рез: путь кончиков пересёк круг предмета (любой сегмент), но засчёт — на «входе» в контакт, не каждый кадр
        if (!fruit.isSliced) {
            let pathIntersectsFruit = false;
            for (const seg of handSegments) {
                if (lineCircleCollide(seg.a, seg.b, fruit)) {
                    pathIntersectsFruit = true;
                    break;
                }
            }
            if (pathIntersectsFruit) {
                fruit._noContactFrames = 0;
            } else {
                fruit._noContactFrames += 1;
                if (fruit._noContactFrames >= CONTACT_EXIT_DEBOUNCE_FRAMES) {
                    fruit._wasTouchingHand = false;
                }
            }
            const cutStroke = !levelComplete && !wordRevealActive && pathIntersectsFruit && !fruit._wasTouchingHand;
            if (pathIntersectsFruit) {
                fruit._wasTouchingHand = true;
            }

            if (cutStroke) {
                fruit.isSliced = true;
                fruit.cutAngle = fruit.rotation;
                fruit.rot1 = fruit.rotation;
                fruit.rot2 = fruit.rotation;
                if (fruit.levelMode === 'fruit') {
                    fruit.rotSpeed1 = fruit.rotationSpeed - 0.05;
                    fruit.rotSpeed2 = fruit.rotationSpeed + 0.05;
                } else {
                    fruit.rotSpeed1 = fruit.rotationSpeed - 0.014;
                    fruit.rotSpeed2 = fruit.rotationSpeed + 0.014;
                }

                handleSliceScoring(fruit);
            }
        }

        // Remove if out of bounds (bottom)
        if (fruit.y > gameLayout.h + 100) {
            if (!fruit.isSliced && !levelComplete && !fruit.bonus) handleMiss();
            fruits.splice(i, 1);
        }
    }

    /** Салют на экране победы */
    if (levelComplete) {
        winBurstTimer -= dt;
        if (winBurstTimer <= 0) {
            winBurstTimer = 16 + Math.random() * 12;
            const fx = gameLayout.w * (0.18 + Math.random() * 0.64);
            const fy = gameLayout.h * (0.18 + Math.random() * 0.42);
            const col = GLYPH_NEON_COLORS[Math.floor(Math.random() * GLYPH_NEON_COLORS.length)];
            juiceBurst(fx, fy, col, 30, 18);
        }
    }

    // Update and draw particles
    for (let i = particles.length - 1; i >= 0; i--) {
        let p = particles[i];
        p.update(dt);
        p.draw(canvasCtx);
        if (p.life <= 0) particles.splice(i, 1);
    }

    // Всплывающие надписи (серия / похвала / собранное слово)
    for (let i = floatingTexts.length - 1; i >= 0; i--) {
        const ft = floatingTexts[i];
        ft.update(dt);
        ft.draw(canvasCtx);
        if (ft.life <= 0) floatingTexts.splice(i, 1);
    }

    // Замедление: лёгкий голубой оттенок, гаснет вместе с эффектом
    updateSlowMoIndicator(now);
    if (now < slowMoUntil) {
        const left = slowMoUntil - now;
        const ease = left < SLOWMO_EASE_OUT_MS ? left / SLOWMO_EASE_OUT_MS : 1;
        canvasCtx.save();
        canvasCtx.globalAlpha = 0.14 * ease;
        canvasCtx.fillStyle = SLOWMO_BONUS_COLOR;
        canvasCtx.fillRect(0, 0, canvasElement.width, canvasElement.height);
        canvasCtx.restore();
    }

    // Мягкая вспышка-«сок» на удачный рез
    if (screenFlash > 0) {
        canvasCtx.save();
        canvasCtx.globalAlpha = Math.min(0.22, screenFlash);
        canvasCtx.fillStyle = '#ffffff';
        canvasCtx.fillRect(0, 0, canvasElement.width, canvasElement.height);
        canvasCtx.restore();
        screenFlash -= 0.05 * dt;
    }

    if (DEBUG_FRAME_PERF) {
        const elapsed = performance.now() - startTimeMs;
        perfFrameSumMs += elapsed;
        perfFrameCount += 1;
        const t = performance.now();
        if (t - perfLastLogMs >= 2500) {
            perfLastLogMs = t;
            const avg = perfFrameSumMs / perfFrameCount;
            console.info(
                `[perf] среднее за кадр ${avg.toFixed(1)} ms (n=${perfFrameCount}). >22 ms — риск фризов; вкладка Performance.`
            );
            const secs = Math.max(0.001, (t - (perfWindowStartMs || t - 2500)) / 1000);
            const camFps = videoFrameWatchAlive()
                ? `${((videoFrameSeq - perfCamSeqAtWindowStart) / secs).toFixed(0)} кадр/с`
                : 'н/д';
            console.info(
                `[perf] камера ${camFps}, игра ${(perfRenderedFrames / secs).toFixed(0)} кадр/с; ${cameraInfo}`
            );
            perfCamSeqAtWindowStart = videoFrameSeq;
            perfRenderedFrames = 0;
            perfWindowStartMs = t;
            const workerLine = poseWorkerClient?.takeStatsLine();
            if (workerLine) console.info(`[perf] ${workerLine}`);
            const rtmLine = rtmClient?.takeStatsLine();
            if (rtmLine) console.info(`[perf] RTM (${rtmClient.backend}): ${rtmLine}`);
            perfFrameSumMs = 0;
            perfFrameCount = 0;
        }
    }

    if (isPlaying) {
        requestAnimationFrame(gameLoop);
    } else {
        rafActive = false;
    }
}

function showStartError(e) {
    console.error(e);
    const name = e?.name || "";
    const msg = e?.message || String(e);
    let hint = t("errorHintGeneric");
    if (name === "NotAllowedError" || /Permission/i.test(msg)) {
        hint = t("errorHintCameraBlocked");
    } else if (name === "NotFoundError" || /DevicesNotFound/i.test(msg)) {
        hint = t("errorHintNoCamera");
    } else if (
        name === "AbortError" ||
        /Timeout starting video source|metadata timeout/i.test(msg)
    ) {
        hint = t("errorHintTimeout");
    }
    loadingElement.innerHTML = "";
    const wrap = document.createElement("div");
    wrap.style.cssText = "max-width:28rem;margin:0 auto;text-align:left;line-height:1.45;font-size:0.95rem;";
    const titleP = document.createElement("p");
    titleP.textContent = t("errorTitle");
    titleP.style.fontWeight = "700";
    titleP.style.marginBottom = "0.5rem";
    wrap.appendChild(titleP);
    const d = document.createElement("p");
    d.style.opacity = "0.9";
    d.style.fontSize = "0.85rem";
    d.style.wordBreak = "break-word";
    d.textContent = msg ? `${name ? `[${name}] ` : ""}${msg}` : hint;
    wrap.appendChild(d);
    const h = document.createElement("p");
    h.style.marginTop = "0.75rem";
    h.style.fontSize = "0.82rem";
    h.style.opacity = "0.75";
    h.textContent = hint;
    wrap.appendChild(h);
    loadingElement.appendChild(wrap);
    loadingElement.classList.add("visible");
}

// Start sequence
async function start() {
    try {
        await setupWebcam();
        startVideoFrameWatch();
        await initializeModels();
    } catch (e) {
        showStartError(e);
    }
}

start();
