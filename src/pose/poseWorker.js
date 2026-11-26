/**
 * Web Worker: MediaPipe PoseLandmarker вне главного потока.
 *
 * Раньше detectForVideo шёл прямо в игровом цикле. На телефонах (CPU-делегат) один кадр распознаётся
 * десятки миллисекунд — всё это время игра стояла: рывки и фризы. Здесь распознавание идёт параллельно,
 * игровой цикл лишь забирает готовый результат.
 *
 * Протокол:
 *   → { type:'init', wasmBase, modelUrl, delegates:['GPU','CPU'], options }   ← { type:'ready', delegate } | { type:'error' }
 *   → { type:'frame', bitmap, ts, thumbWidth }   ← { type:'result', ts, landmarks, thumb, ms }
 *     bitmap — ImageBitmap или VideoFrame (Chrome/Android: без копирования кадра)
 *   → { type:'config', options }                 (setOptions, например numPoses)
 *
 * thumb — уменьшенный кадр (RGBA) для трекера игроков: сравнение по цвету одежды. Считать его здесь
 * дешевле, чем читать пиксели видео в главном потоке.
 */
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';

/**
 * В module-воркере importScripts недоступен — tasks-vision в этом случае вызывает self.import()
 * и ждёт self.ModuleFactory. Модульная сборка загрузчика (vision_wasm_module_internal.js)
 * экспортирует его по умолчанию.
 */
self.import = async (url) => {
    const mod = await import(/* @vite-ignore */ url);
    self.ModuleFactory = mod.default;
};

/**
 * Модульная сборка загрузчика объявляет custom_dbg внутри if-блока — в строгом режиме модуля эта
 * функция не видна после блока, и первый отладочный вывод wasm падает с ReferenceError.
 * Глобальная функция с тем же именем закрывает дыру.
 */
self.custom_dbg = (...args) => console.warn(...args);

let landmarker = null;
let activeDelegate = '';

/**
 * На CPU-делегате кадр перед моделью нужно прочитать в память, и цена растёт с разрешением
 * (1280×960 против 640×480 — примерно +25% ко времени позы), хотя модель всё равно получает 256×256.
 * Поэтому для CPU кадр сначала уменьшаем; на экране он остаётся в полном разрешении.
 */
const CPU_DETECT_MAX_WIDTH = 640;

async function detectInput(frame) {
    const w = frame.displayWidth ?? frame.width;
    const h = frame.displayHeight ?? frame.height;
    if (activeDelegate !== 'CPU' || w <= CPU_DETECT_MAX_WIDTH) return null;
    return createImageBitmap(frame, {
        resizeWidth: CPU_DETECT_MAX_WIDTH,
        resizeHeight: Math.round((CPU_DETECT_MAX_WIDTH * h) / w),
        resizeQuality: 'low'
    });
}
let thumbCanvas = null;
let thumbCtx = null;

/** bitmap — ImageBitmap или VideoFrame (у него размеры в displayWidth/displayHeight) */
function makeThumb(bitmap, width) {
    if (!width) return null;
    const bw = bitmap.displayWidth ?? bitmap.width;
    const bh = bitmap.displayHeight ?? bitmap.height;
    const height = Math.max(1, Math.round((width * bh) / bw));
    if (!thumbCanvas || thumbCanvas.width !== width || thumbCanvas.height !== height) {
        thumbCanvas = new OffscreenCanvas(width, height);
        thumbCtx = thumbCanvas.getContext('2d', { willReadFrequently: true });
    }
    thumbCtx.drawImage(bitmap, 0, 0, width, height);
    const img = thumbCtx.getImageData(0, 0, width, height);
    return { data: img.data, width, height };
}

/** Только нужные поля: структурное клонирование сотен объектов с лишними полями — заметная цена */
function packLandmarks(result) {
    return (result?.landmarks ?? []).map((pose) =>
        pose.map((p) => ({ x: p.x, y: p.y, z: p.z, visibility: p.visibility }))
    );
}

async function init(msg) {
    const vision = await FilesetResolver.forVisionTasks(msg.wasmBase, true);
    let lastErr;
    for (const delegate of msg.delegates) {
        try {
            landmarker = await PoseLandmarker.createFromOptions(vision, {
                baseOptions: { modelAssetPath: msg.modelUrl, delegate },
                runningMode: 'VIDEO',
                ...msg.options
            });
            return delegate;
        } catch (e) {
            lastErr = e;
            console.warn(`[pose-worker] ${delegate} failed:`, e);
        }
    }
    throw lastErr ?? new Error('PoseLandmarker init failed');
}

self.onmessage = async (ev) => {
    const msg = ev.data;
    if (msg.type === 'init') {
        try {
            const delegate = await init(msg);
            activeDelegate = delegate;
            self.postMessage({ type: 'ready', delegate });
        } catch (e) {
            self.postMessage({ type: 'error', message: String(e?.message || e), during: 'init' });
        }
    } else if (msg.type === 'frame') {
        const bitmap = msg.bitmap;
        let small = null;
        try {
            const t0 = performance.now();
            small = await detectInput(bitmap);
            const result = landmarker.detectForVideo(small ?? bitmap, msg.ts);
            const landmarks = packLandmarks(result);
            const thumb = landmarks.length ? makeThumb(bitmap, msg.thumbWidth) : null;
            self.postMessage(
                { type: 'result', ts: msg.ts, landmarks, thumb, ms: performance.now() - t0 },
                thumb ? [thumb.data.buffer] : []
            );
        } catch (e) {
            self.postMessage({ type: 'error', message: String(e?.message || e), during: 'frame', ts: msg.ts });
        } finally {
            small?.close();
            bitmap.close();
        }
    } else if (msg.type === 'config') {
        try {
            await landmarker?.setOptions(msg.options);
        } catch (e) {
            console.warn('[pose-worker] setOptions:', e);
        }
    }
};
