/**
 * Главный поток ↔ pose-воркер (src/pose/poseWorker.js).
 * Кадр уходит, только когда воркер свободен (без очереди — иначе копится задержка);
 * игровой цикл забирает готовый результат через takeResult().
 */

/** Ширина уменьшенного кадра для сравнения игроков по одежде */
const THUMB_WIDTH = 96;

export class PoseWorkerClient {
    constructor() {
        this.worker = null;
        this.busy = false;
        this.latest = null;
        this.delegate = '';
        this.lastTs = -1;
        /** Для ?perf=1 */
        this.stats = { results: 0, detectMs: 0, latencyMs: 0 };
        this.submitMs = 0;
    }

    /**
     * @param {{ wasmBase: string, modelUrl: string, delegates: string[], options: object }} cfg
     */
    async init(cfg) {
        this.worker = new Worker(new URL('./poseWorker.js', import.meta.url), { type: 'module' });
        await new Promise((resolve, reject) => {
            this.worker.onmessage = (ev) => {
                const m = ev.data;
                if (m.type === 'ready') {
                    this.delegate = m.delegate;
                    this.worker.onmessage = (e) => this.onMessage(e.data);
                    resolve();
                } else if (m.type === 'error') {
                    reject(new Error(m.message));
                }
            };
            this.worker.onerror = (e) => reject(e.error || new Error(e.message || 'pose worker error'));
            this.worker.postMessage({ type: 'init', ...cfg });
        });
    }

    onMessage(m) {
        if (m.type === 'result') {
            this.busy = false;
            this.latest = m;
            this.stats.results++;
            this.stats.detectMs += m.ms;
            this.stats.latencyMs += performance.now() - this.submitMs;
        } else if (m.type === 'error') {
            this.busy = false;
            console.warn('[pose-worker]', m.message);
        }
    }

    /**
     * Отправить кадр, если воркер свободен.
     * @param {HTMLVideoElement} video
     * @param {number} tsMs строго возрастающее время кадра (VIDEO mode)
     * @param {boolean} wantThumb нужен ли уменьшенный кадр (только при двух игроках)
     * @returns {boolean} кадр ушёл
     */
    submit(video, tsMs, wantThumb) {
        if (!this.worker || this.busy || !video.videoWidth) return false;
        if (tsMs <= this.lastTs) tsMs = this.lastTs + 1;
        this.lastTs = tsMs;
        this.busy = true;
        this.submitMs = performance.now();
        createImageBitmap(video).then(
            (bitmap) =>
                this.worker.postMessage(
                    { type: 'frame', bitmap, ts: tsMs, thumbWidth: wantThumb ? THUMB_WIDTH : 0 },
                    [bitmap]
                ),
            (e) => {
                this.busy = false;
                console.warn('[pose-worker] createImageBitmap:', e);
            }
        );
        return true;
    }

    /** Новый результат (один раз): { ts, landmarks, thumb } или null */
    takeResult() {
        const r = this.latest;
        this.latest = null;
        return r;
    }

    setOptions(options) {
        this.worker?.postMessage({ type: 'config', options });
    }

    reset() {
        this.latest = null;
    }

    close() {
        this.worker?.terminate();
        this.worker = null;
    }

    /** Строка для ?perf=1, затем сброс счётчиков */
    takeStatsLine() {
        const s = this.stats;
        if (!s.results) return null;
        const line = `поза в воркере (${this.delegate}): ${(s.detectMs / s.results).toFixed(1)} ms, задержка ${(
            s.latencyMs / s.results
        ).toFixed(0)} ms, ${s.results} кадров`;
        this.stats = { results: 0, detectMs: 0, latencyMs: 0 };
        return line;
    }
}
