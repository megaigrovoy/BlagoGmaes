/**
 * Web Worker: MediaPipe PoseLandmarker вне главного потока.
 *
 * Раньше detectForVideo шёл прямо в игровом цикле. На телефонах (CPU-делегат) один кадр распознаётся
 * десятки миллисекунд — всё это время игра стояла: рывки и фризы. Здесь распознавание идёт параллельно,
 * игровой цикл лишь забирает готовый результат.
 *
 * Протокол:
 *   → { type:'init', wasmBase, modelUrl, gpuModelUrl?, delegates:['GPU','CPU'] | ['AUTO'], options }
 *                                                ← { type:'ready', delegate } | { type:'error' }
 *     AUTO (Android): работаем на CPU и параллельно проверяем GPU на тех же кадрах; если GPU быстрее и
 *     даёт те же точки — переключаемся на него  ← { type:'delegate', delegate, reason }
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

/**
 * Автовыбор делегата (Android). GPU-делегат когда-то на Samsung/Adreno путал стороны тела и «дрожал»
 * (кадр шёл в модель прямо из <video>). Теперь кадр приходит готовым VideoFrame/ImageBitmap, и бага может
 * не быть — но проверяем на месте: первые кадры с человеком распознаём и на CPU, и на GPU и сравниваем.
 */
const CALIB_POINTS = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26];
const CALIB_PAIRS = [[11, 12], [13, 14], [15, 16], [23, 24], [25, 26]];
/** Кадров с человеком для решения */
const CALIB_FRAMES = 24;
/** …из них лицом к камере (проверка перепутанных сторон) — без них GPU не принимаем */
const CALIB_MIN_FRONTAL = 8;
/** Не набрали нужные кадры за это время (~20 с) — остаёмся на CPU */
const CALIB_MAX_FRAMES = 600;
/** Средняя разница точек GPU и CPU (доля кадра), с которой GPU считаем «тем же» (модели lite и full близки) */
const CALIB_MAX_DIFF = 0.035;
/** Допустимая доля кадров, где GPU перепутал левую и правую сторону */
const CALIB_MAX_SWAP_RATE = 0.1;
/** GPU должен быть заметно быстрее, иначе нет смысла переключаться */
const CALIB_MIN_SPEEDUP = 1.25;

let vision = null;
let gpuCandidate = null;
let calib = null;
/** После выбора GPU — перейти на более точную модель (full), она GPU по силам */
let upgradeModel = null;
let currentOptions = null;

async function upgradeGpuModel() {
    const up = upgradeModel;
    upgradeModel = null;
    if (!up) return;
    try {
        const better = await PoseLandmarker.createFromOptions(vision, {
            baseOptions: { modelAssetPath: up.url, delegate: 'GPU' },
            runningMode: 'VIDEO',
            ...(currentOptions ?? up.options)
        });
        if (activeDelegate !== 'GPU') {
            better.close();
            return;
        }
        const old = landmarker;
        landmarker = better;
        old.close();
        self.postMessage({ type: 'delegate', delegate: 'GPU', reason: 'модель full на GPU' });
    } catch (e) {
        console.warn('[pose-worker] full на GPU не поднялась, остаёмся на lite:', e);
    }
}

function poseDiff(a, b) {
    let sum = 0;
    let n = 0;
    for (const i of CALIB_POINTS) {
        const p = a[i];
        const q = b[i];
        if (!p || !q || (p.visibility ?? 0) < 0.5 || (q.visibility ?? 0) < 0.5) continue;
        sum += Math.hypot(p.x - q.x, p.y - q.y);
        n++;
    }
    return n >= 4 ? sum / n : null;
}

/**
 * Человек стоит лицом к камере: плечи широкие относительно корпуса. У повёрнутого боком левое/правое
 * неоднозначны и честно расходятся даже между разными запусками — такие кадры для проверки сторон не берём.
 */
function isFrontal(pose) {
    const ls = pose[11];
    const rs = pose[12];
    const lh = pose[23];
    const rh = pose[24];
    if (!ls || !rs || !lh || !rh) return false;
    const shoulderW = Math.hypot(ls.x - rs.x, ls.y - rs.y);
    const torsoH = Math.hypot((ls.x + rs.x - lh.x - rh.x) / 2, (ls.y + rs.y - lh.y - rh.y) / 2);
    return torsoH > 0 && shoulderW > 0.45 * torsoH;
}

/** GPU поставил левую точку туда, где у CPU правая (по большинству пар); null — кадр не годится */
function poseSwapped(cpu, gpu) {
    if (!isFrontal(cpu)) return null;
    let swapped = 0;
    let total = 0;
    for (const [l, r] of CALIB_PAIRS) {
        const cl = cpu[l];
        const cr = cpu[r];
        const gl = gpu[l];
        const gr = gpu[r];
        if (!cl || !cr || !gl || !gr) continue;
        if (Math.hypot(cl.x - cr.x, cl.y - cr.y) < 0.03) continue; // точки слишком близко — не различить
        total++;
        const straight = Math.hypot(cl.x - gl.x, cl.y - gl.y) + Math.hypot(cr.x - gr.x, cr.y - gr.y);
        const crossed = Math.hypot(cl.x - gr.x, cl.y - gr.y) + Math.hypot(cr.x - gl.x, cr.y - gl.y);
        if (crossed < straight) swapped++;
    }
    return total >= 2 ? swapped / total > 0.5 : null;
}

async function startGpuCandidate(msg) {
    try {
        // Проверка — на той же модели, что у CPU: разные модели честно расходятся в точках
        gpuCandidate = await PoseLandmarker.createFromOptions(vision, {
            baseOptions: { modelAssetPath: msg.modelUrl, delegate: 'GPU' },
            runningMode: 'VIDEO',
            ...msg.options
        });
        calib = { frames: 0, seen: 0, diffs: [], swaps: 0, swapChecked: 0, cpuMs: 0, gpuMs: 0 };
        upgradeModel = msg.gpuModelUrl && msg.gpuModelUrl !== msg.modelUrl ? { url: msg.gpuModelUrl, options: msg.options } : null;
    } catch (e) {
        gpuCandidate = null;
        self.postMessage({ type: 'delegate', delegate: 'CPU', reason: `GPU не поднялся: ${e?.message || e}` });
    }
}

function finishCalibration(useGpu, reason) {
    if (useGpu) {
        landmarker.close();
        landmarker = gpuCandidate;
        activeDelegate = 'GPU';
    } else {
        gpuCandidate.close();
    }
    gpuCandidate = null;
    calib = null;
    self.postMessage({ type: 'delegate', delegate: activeDelegate, reason });
    if (useGpu) void upgradeGpuModel();
    else upgradeModel = null;
}

/** Тот же кадр — на GPU-кандидате; сравнение с результатом CPU */
function calibrate(bitmap, ts, cpuLandmarks, cpuMs) {
    const t0 = performance.now();
    const gpuLandmarks = packLandmarks(gpuCandidate.detectForVideo(bitmap, ts));
    const gpuMs = performance.now() - t0;
    calib.seen++;
    if (cpuLandmarks.length && gpuLandmarks.length) {
        // Каждой позе CPU — ближайшая поза GPU (порядок поз у делегатов может отличаться)
        let best = null;
        let bestGpu = null;
        for (const g of gpuLandmarks) {
            const d = poseDiff(cpuLandmarks[0], g);
            if (d != null && (best == null || d < best)) {
                best = d;
                bestGpu = g;
            }
        }
        if (best != null) {
            calib.frames++;
            calib.diffs.push(best);
            const swapped = poseSwapped(cpuLandmarks[0], bestGpu);
            if (swapped != null) {
                calib.swapChecked++;
                if (swapped) calib.swaps++;
            }
            // Первые кадры GPU прогревается (компиляция шейдеров) — время не считаем
            if (calib.frames > 4) {
                calib.cpuMs += cpuMs;
                calib.gpuMs += gpuMs;
            }
        }
    }
    if (calib.frames >= CALIB_FRAMES && calib.swapChecked >= CALIB_MIN_FRONTAL) {
        const sorted = calib.diffs.slice().sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        const swapRate = calib.swapChecked ? calib.swaps / calib.swapChecked : 0;
        const timed = calib.frames - 4;
        const cpuAvg = calib.cpuMs / timed;
        const gpuAvg = calib.gpuMs / timed;
        const facts = `разница точек ${median.toFixed(3)}, перепутаны стороны в ${calib.swaps} из ${calib.swapChecked} кадров лицом к камере, CPU ${cpuAvg.toFixed(1)} ms, GPU ${gpuAvg.toFixed(1)} ms`;
        if (median > CALIB_MAX_DIFF || swapRate > CALIB_MAX_SWAP_RATE) finishCalibration(false, `GPU неточен: ${facts}`);
        else if (cpuAvg < gpuAvg * CALIB_MIN_SPEEDUP) finishCalibration(false, `GPU не быстрее: ${facts}`);
        else finishCalibration(true, facts);
    } else if (calib.seen >= CALIB_MAX_FRAMES) {
        finishCalibration(
            false,
            `не дождались человека лицом к камере для проверки GPU (кадров с человеком ${calib.frames}, лицом ${calib.swapChecked})`
        );
    }
}

async function init(msg) {
    vision = await FilesetResolver.forVisionTasks(msg.wasmBase, true);
    const auto = msg.delegates[0] === 'AUTO';
    const delegates = auto ? ['CPU'] : msg.delegates;
    let lastErr;
    for (const delegate of delegates) {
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
            if (msg.delegates[0] === 'AUTO' && delegate === 'CPU') void startGpuCandidate(msg);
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
            const detectMs = performance.now() - t0;
            if (calib && gpuCandidate) calibrate(bitmap, msg.ts, landmarks, detectMs);
            const thumb = landmarks.length ? makeThumb(bitmap, msg.thumbWidth) : null;
            self.postMessage(
                { type: 'result', ts: msg.ts, landmarks, thumb, ms: detectMs },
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
            currentOptions = { ...(currentOptions ?? {}), ...msg.options };
            await landmarker?.setOptions(msg.options);
            await gpuCandidate?.setOptions(msg.options);
        } catch (e) {
            console.warn('[pose-worker] setOptions:', e);
        }
    }
};
