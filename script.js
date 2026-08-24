/* ============================================================
   Avify — ブラウザ内 AVI → MP4 一括変換
   ------------------------------------------------------------
   設計メモ:
   - ffmpeg.wasm 本体(@ffmpeg/ffmpeg, @ffmpeg/util)と JSZip は vendor/ に同梱。
     同一オリジンにすることで「クロスオリジン Worker が生成できない」問題と
     COEP(require-corp) によるブロックの両方を回避している。
   - load() に classWorkerURL は **渡さない**。0.12.15 の UMD ビルドはこの引数を
     ビルド時にリークした file:/// の絶対パス基準で解決し、さらに worker を
     type:"module" で生成するが、ワーカー本体は importScripts() を使う
     クラシックワーカー前提のため必ず失敗する。
     引数を省略すると currentScript.src 基準で vendor/ffmpeg/814.ffmpeg.js が
     クラシックワーカーとして正しく読み込まれる。
   - core は importScripts 互換の UMD ビルドを使う(MT 版も umd ディレクトリ)。
     31MB あるため CDN から取得し、Blob URL 化してから渡す。jsDelivr は
     CORP: cross-origin を返すので COEP 下でも安全。wasm の取得だけは
     @ffmpeg/util ではなく自前の downloadToBlobURL() を使う(理由は同関数を参照)。
   - メモリ対策として並列実行はせず厳密な逐次キュー。加えて数ファイルごとに
     ffmpeg を terminate → 再 load して wasm ヒープを回収する。
   ============================================================ */

(() => {
  'use strict';

  const { FFmpeg } = FFmpegWASM;
  const { fetchFile, toBlobURL } = FFmpegUtil;

  /* ---------- 定数 ---------- */

  const CORE_MT = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core-mt@0.12.10/dist/umd';
  const CORE_ST = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd';

  /**
   * libx264 に渡すスレッド数。**必ず明示すること。**
   *
   * 省略すると x264 は `論理コア数 * 1.5` 個のフレームスレッドを立てようとする。
   * x264 は解像度が上がるほど多くのスレッドを使うため、320x240 までは問題なく
   * 通るのに 640x480 以上で emscripten の pthread プールを超え、
   * `frame= 1` を出したまま**永久にデッドロックする**（実測: 12コア環境で
   * 640x480 が 60 秒経っても 1 フレームも進まない）。
   * 実測では 4 までが安全で、8 にすると pthread ワーカーが
   * `RuntimeError: function signature mismatch` でクラッシュする。
   *
   * なお ffmpeg CLI の `-threads` は位置で意味が変わる。`-i` より前は
   * デコーダ、出力ファイル直前はエンコーダに効く。**両方**に渡す必要がある。
   */
  const ENCODE_THREADS = Math.max(1, Math.min(4, navigator.hardwareConcurrency || 4));

  /**
   * 品質プリセット。wasm では veryfast より遅いプリセットは割に合わない
   * （実測: 30秒/640x480 の変換が veryfast 9.9秒に対し fast は 37.2秒で
   * ファイルサイズはむしろ増えた）。そのため速度側だけ段階を用意している。
   */
  const PRESETS = {
    speed:    { preset: 'ultrafast', crf: 26, label: '高速' },
    balanced: { preset: 'veryfast',  crf: 23, label: '標準' },
    quality:  { preset: 'veryfast',  crf: 20, label: '高画質' },
  };
  const DEFAULT_PRESET = 'balanced';

  /** この本数を変換するごとにエンジンを作り直して wasm ヒープを解放する */
  const RELOAD_EVERY = 3;
  /** 注意バッジを出すサイズ */
  const WARN_SIZE  = 500 * 1024 * 1024;
  /** 強い警告を出すサイズ(wasm のヒープ上限が現実的な壁になる) */
  const RISKY_SIZE = 1024 * 1024 * 1024;
  /** これだけ進捗が動かなければ「止まって見える」ことを UI で明示する */
  const STALL_WARN_SEC = 45;

  const STATUS_LABEL = {
    queued:     '待機中',
    converting: '変換中',
    done:       '完了',
    error:      'エラー',
    canceled:   '中止',
  };

  /* ---------- DOM ---------- */

  const $ = (id) => document.getElementById(id);

  const el = {
    engineBar:      $('engineBar'),
    engineText:     $('engineText'),
    engineProgWrap: $('engineProgressWrap'),
    engineProg:     $('engineProgress'),
    engineRetry:    $('engineRetry'),
    dropzone:       $('dropzone'),
    fileInput:      $('fileInput'),
    queueSection:   $('queueSection'),
    queueCounts:    $('queueCounts'),
    fileList:       $('fileList'),
    totalBar:       $('totalBar'),
    totalProgress:  $('totalProgress'),
    totalPct:       $('totalPct'),
    actions:        $('actions'),
    qualitySection: $('qualitySection'),
    qualityHint:    $('qualityHint'),
    btnConvert:     $('btnConvert'),
    btnCancel:      $('btnCancel'),
    btnZip:         $('btnZip'),
    btnZipLabel:    $('btnZipLabel'),
    btnClear:       $('btnClear'),
    previewDialog:  $('previewDialog'),
    previewName:    $('previewName'),
    previewVideo:   $('previewVideo'),
    previewClose:   $('previewClose'),
    toasts:         $('toasts'),
    footerMode:     $('footerMode'),
    itemTemplate:   $('itemTemplate'),
  };

  /* ---------- 状態 ---------- */

  const state = {
    /** @type {Array<Item>} */
    items: [],
    running: false,
    cancelRequested: false,
    zipping: false,
    ffmpeg: null,
    /** toBlobURL の結果。terminate 後の再 load で再ダウンロードしないようキャッシュする */
    coreURLs: null,
    multiThread: false,
    enginePromise: null,
    engineReady: false,
    sinceReload: 0,
    /** 変換中のアイテム(progress/log イベントの宛先) */
    current: null,
    seq: 0,
    quality: DEFAULT_PRESET,
  };

  /**
   * @typedef {Object} Item
   * @property {number}  id
   * @property {File}    file
   * @property {string}  outName
   * @property {'queued'|'converting'|'done'|'error'|'canceled'} status
   * @property {number}  progress   0..1
   * @property {Blob=}   outBlob
   * @property {string=} error
   * @property {HTMLLIElement} node
   */

  /* ============================================================
     ユーティリティ
     ============================================================ */

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB'];
    let v = bytes / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
  }

  function toast(message, kind = 'info', ms = 4200) {
    const node = document.createElement('div');
    node.className = 'toast';
    node.dataset.kind = kind;
    node.textContent = message;
    el.toasts.appendChild(node);
    setTimeout(() => {
      node.classList.add('leaving');
      node.addEventListener('animationend', () => node.remove(), { once: true });
    }, ms);
  }

  /** Blob をダウンロードさせ、Object URL は次のフレームで解放する */
  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  function mp4NameOf(file) {
    return file.name.replace(/\.avi$/i, '') + '.mp4';
  }

  /* ============================================================
     エンジン(ffmpeg.wasm)の読み込み
     ============================================================ */

  function setEngine(stateName, text, { progress = null, retry = false } = {}) {
    el.engineBar.dataset.state = stateName;
    el.engineText.textContent = text;
    el.engineRetry.hidden = !retry;
    if (progress === null) {
      el.engineProgWrap.hidden = true;
    } else {
      el.engineProgWrap.hidden = false;
      el.engineProg.style.width = `${Math.round(progress * 100)}%`;
    }
  }

  /**
   * 進捗付きで取得して Blob URL にする。
   *
   * @ffmpeg/util の toBlobURL(url, mime, true, cb) は使えない。あちらは
   * Content-Length と読み込んだバイト数の一致を検証するが、CDN が gzip/br で
   * 配信すると「圧縮後サイズ vs 展開後サイズ」で必ず食い違って例外になり、
   * さらに catch 内で消費済みの body に対して arrayBuffer() を呼ぶため
   * "body stream already read" で確実に失敗する。
   * ここでは Content-Length はあくまで表示用のヒントとしてのみ使う。
   */
  async function downloadToBlobURL(url, mime, onProgress) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url} の取得に失敗しました (HTTP ${res.status})`);

    const hinted = Number(res.headers.get('Content-Length')) || 0;
    const reader = res.body?.getReader();

    // ストリームが使えない環境では素直に一括取得する
    if (!reader) {
      const buf = await res.arrayBuffer();
      onProgress?.({ received: buf.byteLength, total: buf.byteLength });
      return URL.createObjectURL(new Blob([buf], { type: mime }));
    }

    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      onProgress?.({ received, total: received > hinted ? 0 : hinted });
    }

    const merged = new Uint8Array(received);
    let offset = 0;
    for (const c of chunks) { merged.set(c, offset); offset += c.length; }
    return URL.createObjectURL(new Blob([merged], { type: mime }));
  }

  /** core 一式を Blob URL 化する(初回のみ実ダウンロードが発生する) */
  async function resolveCoreURLs() {
    if (state.coreURLs) return state.coreURLs;

    state.multiThread = self.crossOriginIsolated === true
      && typeof SharedArrayBuffer !== 'undefined';
    const base = state.multiThread ? CORE_MT : CORE_ST;

    // 31MB の wasm がダウンロード量のほぼ全てなので、そこだけ進捗を出す。
    // CDN が圧縮配信すると Content-Length が展開後サイズと一致しないため、
    // 総量が不明なときは既知のおおよそのサイズで按分する。
    const ESTIMATED_WASM_BYTES = 32 * 1024 * 1024;
    const onProgress = ({ received, total }) => {
      const ratio = total
        ? received / total
        : Math.min(received / ESTIMATED_WASM_BYTES, 0.98);
      setEngine('loading',
        `変換エンジンを取得中… ${formatSize(received)}${total ? ` / ${formatSize(total)}` : ''}`,
        { progress: ratio });
    };

    setEngine('loading', '変換エンジンを取得中… (初回のみ約31MB)', { progress: 0 });

    const coreURL = await toBlobURL(`${base}/ffmpeg-core.js`, 'text/javascript');
    const wasmURL = await downloadToBlobURL(`${base}/ffmpeg-core.wasm`, 'application/wasm', onProgress);
    const urls = { coreURL, wasmURL };
    if (state.multiThread) {
      urls.workerURL = await toBlobURL(`${base}/ffmpeg-core.worker.js`, 'text/javascript');
    }

    state.coreURLs = urls;
    return urls;
  }

  /** FFmpeg インスタンスを生成して load する。イベントハンドラもここで貼り直す */
  async function createEngine() {
    const urls = await resolveCoreURLs();

    const ffmpeg = new FFmpeg();
    ffmpeg.on('log', onFfmpegLog);
    ffmpeg.on('progress', onFfmpegProgress);

    setEngine('loading', '変換エンジンを初期化しています…', { progress: 1 });
    // classWorkerURL は渡さない(冒頭の設計メモを参照)
    await ffmpeg.load(urls);

    state.ffmpeg = ffmpeg;
    state.sinceReload = 0;
    state.engineReady = true;

    const mode = state.multiThread ? 'マルチスレッド' : 'シングルスレッド';
    if (state.multiThread) {
      setEngine('ready', `変換エンジンの準備が完了しました（${mode}）`);
    } else {
      setEngine('warn',
        'Cross-Origin Isolation が有効でないため、シングルスレッドで動作します（変換は可能ですが低速です）');
    }
    el.footerMode.textContent =
      `エンジン: ffmpeg.wasm ${mode} / SharedArrayBuffer: ${typeof SharedArrayBuffer !== 'undefined' ? '利用可' : '利用不可'}`;
    return ffmpeg;
  }

  /** 多重呼び出しを 1 本にまとめてエンジンを用意する */
  function ensureEngine() {
    if (state.ffmpeg && state.engineReady) return Promise.resolve(state.ffmpeg);
    if (!state.enginePromise) {
      state.enginePromise = createEngine().catch((err) => {
        state.enginePromise = null;
        state.engineReady = false;
        console.error(err);
        setEngine('error', `変換エンジンの読み込みに失敗しました: ${err?.message || err}`, { retry: true });
        throw err;
      });
    }
    return state.enginePromise;
  }

  /** wasm ヒープを解放するためエンジンを作り直す */
  async function recycleEngine() {
    try { state.ffmpeg?.terminate(); } catch { /* noop */ }
    state.ffmpeg = null;
    state.engineReady = false;
    state.enginePromise = null;
    await ensureEngine();
  }

  el.engineRetry.addEventListener('click', () => {
    state.enginePromise = null;
    ensureEngine().catch(() => { /* setEngine 済み */ });
  });

  /* ============================================================
     進捗の追跡
     ============================================================ */

  const progressTracker = {
    duration: 0,      // 秒。ログの Duration: から取得
    lastRatio: 0,
    gotSignal: false,
    fps: 0,           // ログの fps= から
    speed: 0,         // ログの speed=（実時間に対する倍率）
    lastAdvance: 0,   // 最後に進捗が動いた時刻(performance.now)
    reset() {
      this.duration = 0; this.lastRatio = 0; this.gotSignal = false;
      this.fps = 0; this.speed = 0; this.lastAdvance = performance.now();
    },
  };

  const RE_DURATION = /Duration:\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)/;
  const RE_TIME     = /time=\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)/;
  const RE_FPS      = /\bfps=\s*([\d.]+)/;
  const RE_SPEED    = /\bspeed=\s*([\d.]+)x/;

  function hmsToSeconds(h, m, s) {
    return Number(h) * 3600 + Number(m) * 60 + Number(s);
  }

  /** 秒数を「約1分20秒」のような日本語に */
  function formatEta(seconds) {
    if (!isFinite(seconds) || seconds <= 0) return '';
    if (seconds < 5) return 'まもなく完了';
    if (seconds < 60) return `残り 約${Math.max(5, Math.round(seconds / 5) * 5)}秒`;
    const min = Math.floor(seconds / 60);
    const sec = Math.round((seconds % 60) / 10) * 10;
    if (min >= 10) return `残り 約${min}分`;
    return sec > 0 ? `残り 約${min}分${sec}秒` : `残り 約${min}分`;
  }

  /**
   * ffmpeg.wasm の progress イベントは入力によっては 0 のまま張り付くため、
   * ログの Duration: と time= からも進捗を推定する。
   * あわせて fps= / speed= を拾い、残り時間の目安を出す。
   */
  function onFfmpegLog({ message }) {
    if (!state.current || typeof message !== 'string') return;

    if (!progressTracker.duration) {
      const d = RE_DURATION.exec(message);
      if (d) progressTracker.duration = hmsToSeconds(d[1], d[2], d[3]);
    }

    const f = RE_FPS.exec(message);
    if (f) progressTracker.fps = Number(f[1]);
    const sp = RE_SPEED.exec(message);
    if (sp) progressTracker.speed = Number(sp[1]);

    if (progressTracker.duration > 0) {
      const t = RE_TIME.exec(message);
      if (t) {
        const sec = hmsToSeconds(t[1], t[2], t[3]);
        applyProgress(sec / progressTracker.duration);
        renderStat(state.current, sec);
      }
    }
  }

  /** 変換中の行に「92 fps ・ 残り 約12秒」を出す */
  function renderStat(item, elapsedMediaSec) {
    if (!item || item.status !== 'converting') return;
    const { fps, speed, duration } = progressTracker;
    const parts = [];
    if (fps > 0) parts.push(`${fps >= 10 ? Math.round(fps) : fps.toFixed(1)} fps`);
    if (speed > 0 && duration > 0) {
      const remain = (duration - elapsedMediaSec) / speed;
      const eta = formatEta(remain);
      if (eta) parts.push(eta);
    }
    item.node.querySelector('.fi-stat').textContent = parts.join(' ・ ');
  }

  function onFfmpegProgress({ progress }) {
    // ログ由来の推定が使えているならそちらを優先する
    if (progressTracker.duration > 0) return;
    if (typeof progress === 'number' && progress > 0 && progress <= 1.5) {
      applyProgress(progress);
    }
  }

  function applyProgress(ratio) {
    const item = state.current;
    if (!item || item.status !== 'converting') return;
    const clamped = Math.min(Math.max(ratio, 0), 0.999);
    if (clamped <= item.progress) return;      // 逆行させない
    progressTracker.gotSignal = true;
    progressTracker.lastAdvance = performance.now();
    item.progress = clamped;
    item.node.querySelector('.fi-bar').classList.remove('indeterminate');
    item.node.classList.remove('stalled');
    renderProgress(item);
    renderTotals();
  }

  /* ============================================================
     リストの描画
     ============================================================ */

  function addFiles(fileList) {
    const incoming = Array.from(fileList);
    let added = 0;
    let rejected = 0;

    for (const file of incoming) {
      if (!/\.avi$/i.test(file.name)) { rejected++; continue; }
      const dup = state.items.some((it) => it.file.name === file.name && it.file.size === file.size);
      if (dup) continue;

      const item = {
        id: ++state.seq,
        file,
        outName: mp4NameOf(file),
        status: 'queued',
        progress: 0,
        outBlob: null,
        error: null,
        node: null,
      };
      state.items.push(item);
      mountItem(item);
      added++;

      if (file.size > RISKY_SIZE) {
        toast(`${file.name} は ${formatSize(file.size)} あります。ブラウザのメモリ上限を超えて失敗する可能性があります。`, 'warn', 7000);
      }
    }

    if (rejected > 0) toast(`AVI以外のファイルを ${rejected} 件スキップしました。`, 'warn');
    if (added > 0) {
      // ファイルが入った時点でエンジンの取得を先行して始めておく
      ensureEngine().catch(() => { /* エンジンバーに表示済み */ });
    }
    renderAll();
  }

  function mountItem(item) {
    const node = el.itemTemplate.content.firstElementChild.cloneNode(true);
    node.dataset.id = String(item.id);
    node.querySelector('.fi-name').textContent = item.file.name;
    node.querySelector('.fi-size').textContent = formatSize(item.file.size);
    if (item.file.size > WARN_SIZE) {
      node.querySelector('.fi-note').textContent = '⚠ 大きいファイルです';
    }

    node.querySelector('.act-remove').addEventListener('click', () => removeItem(item));
    node.querySelector('.act-download').addEventListener('click', () => {
      if (item.outBlob) saveBlob(item.outBlob, item.outName);
    });
    node.querySelector('.act-preview').addEventListener('click', () => openPreview(item));

    item.node = node;
    el.fileList.appendChild(node);
    renderItem(item);
  }

  function removeItem(item) {
    if (item.status === 'converting') {
      toast('変換中のファイルは削除できません。先にキャンセルしてください。', 'warn');
      return;
    }
    state.items = state.items.filter((it) => it !== item);
    item.outBlob = null;
    item.node.remove();
    renderAll();
  }

  function clearAll() {
    if (state.running) {
      toast('変換中はクリアできません。先にキャンセルしてください。', 'warn');
      return;
    }
    closePreview();
    for (const item of state.items) {
      item.outBlob = null;
      item.node.remove();
    }
    state.items = [];
    renderAll();
  }

  function setStatus(item, status, error = null) {
    item.status = status;
    item.error = error;
    if (status === 'done') item.progress = 1;
    if (status === 'queued' || status === 'canceled') item.progress = 0;
    renderItem(item);
    renderTotals();
  }

  function renderItem(item) {
    const node = item.node;
    node.dataset.status = item.status;
    node.querySelector('.status-badge').textContent = STATUS_LABEL[item.status];

    const hasOutput = Boolean(item.outBlob);
    node.querySelector('.act-download').hidden = !hasOutput;
    node.querySelector('.act-preview').hidden  = !hasOutput;

    const errNode = node.querySelector('.fi-error');
    errNode.hidden = !item.error;
    errNode.textContent = item.error || '';

    renderProgress(item);
  }

  function renderProgress(item) {
    const bar = item.node.querySelector('.fi-bar');
    bar.querySelector('.bar-fill').style.width = `${(item.progress * 100).toFixed(1)}%`;
    bar.setAttribute('aria-valuenow', String(Math.round(item.progress * 100)));
  }

  function renderTotals() {
    const total = state.items.length;
    if (total === 0) {
      el.totalProgress.style.width = '0%';
      el.totalPct.textContent = '0%';
      el.totalBar.setAttribute('aria-valuenow', '0');
      el.queueCounts.textContent = '';
      return;
    }

    const counts = { queued: 0, converting: 0, done: 0, error: 0, canceled: 0 };
    let sum = 0;
    for (const it of state.items) {
      counts[it.status]++;
      sum += it.status === 'done' ? 1 : it.progress;
    }
    const pct = Math.round((sum / total) * 100);
    el.totalProgress.style.width = `${pct}%`;
    el.totalPct.textContent = `${pct}%`;
    el.totalBar.setAttribute('aria-valuenow', String(pct));

    const parts = [`${total} 件`];
    if (counts.done)     parts.push(`完了 ${counts.done}`);
    if (counts.error)    parts.push(`エラー ${counts.error}`);
    if (counts.canceled) parts.push(`中止 ${counts.canceled}`);
    if (counts.queued)   parts.push(`待機 ${counts.queued}`);
    el.queueCounts.textContent = parts.join(' ・ ');
  }

  const QUALITY_HINT = {
    speed:    '最速。ファイルサイズは大きめになります',
    balanced: '速度と画質のバランス（推奨）',
    quality:  '標準と同じ速度で高画質。サイズは大きめ',
  };

  function setQuality(next) {
    if (!PRESETS[next] || state.running) return;
    state.quality = next;
    for (const btn of document.querySelectorAll('.seg')) {
      const on = btn.dataset.quality === next;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-checked', String(on));
    }
    el.qualityHint.textContent = QUALITY_HINT[next];
  }

  for (const btn of document.querySelectorAll('.seg')) {
    btn.addEventListener('click', () => setQuality(btn.dataset.quality));
  }

  function renderAll() {
    const hasItems = state.items.length > 0;
    el.queueSection.hidden = !hasItems;
    el.actions.hidden = !hasItems;
    el.qualitySection.hidden = !hasItems;
    for (const btn of document.querySelectorAll('.seg')) btn.disabled = state.running;

    const doneCount = state.items.filter((it) => it.status === 'done').length;
    // 中止したファイルは「変換開始」でそのまま再開できる
    const pending   = state.items.filter((it) => isRunnable(it)).length;

    el.btnConvert.hidden  = state.running;
    el.btnConvert.disabled = pending === 0 || state.running;
    el.btnCancel.hidden   = !state.running;
    el.btnClear.disabled  = state.running;
    el.btnZip.disabled    = doneCount === 0 || state.zipping;
    el.btnZipLabel.textContent = doneCount > 1
      ? `ZIPで一括ダウンロード (${doneCount}件)`
      : 'ZIPで一括ダウンロード';

    renderTotals();
  }

  /* ============================================================
     変換キュー
     ============================================================ */

  /**
   * ffmpeg の引数を組み立てる。
   * `-threads` はデコーダ側(`-i` より前)とエンコーダ側(出力直前)の両方に必要。
   * 詳細は ENCODE_THREADS の説明を参照。
   */
  function buildArgs(inName, outName) {
    const p = PRESETS[state.quality] || PRESETS[DEFAULT_PRESET];
    const threads = String(ENCODE_THREADS);
    return [
      '-threads', threads,          // デコーダ側
      '-i', inName,
      '-c:v', 'libx264',
      '-preset', p.preset,
      '-crf', String(p.crf),
      '-pix_fmt', 'yuv420p',
      // yuv420p は偶数解像度が前提。奇数サイズの AVI でも落ちないよう丸める
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-movflags', '+faststart',
      '-threads', threads,          // エンコーダ側（これが無いとデッドロックする）
      outName,
    ];
  }

  /** 変換対象にできる状態か(中止したものは再開できる) */
  function isRunnable(item) {
    return item.status === 'queued' || item.status === 'canceled';
  }

  async function startQueue() {
    if (state.running) return;
    const pending = state.items.filter(isRunnable);
    if (pending.length === 0) return;

    // 中止したファイルを待機中に戻してから再開する
    for (const item of pending) {
      if (item.status === 'canceled') setStatus(item, 'queued');
    }

    state.running = true;
    state.cancelRequested = false;
    renderAll();

    try {
      await ensureEngine();
    } catch {
      state.running = false;
      renderAll();
      toast('変換エンジンを読み込めなかったため開始できません。', 'error');
      return;
    }

    for (const item of state.items) {
      if (item.status !== 'queued') continue;
      if (state.cancelRequested) { setStatus(item, 'canceled'); continue; }
      await convertOne(item);
    }

    state.running = false;
    state.current = null;
    renderAll();

    const done  = state.items.filter((it) => it.status === 'done').length;
    const fail  = state.items.filter((it) => it.status === 'error').length;
    if (state.cancelRequested) {
      toast('変換をキャンセルしました。', 'warn');
    } else if (fail > 0) {
      toast(`変換が終了しました（完了 ${done} 件 / エラー ${fail} 件）`, 'warn');
    } else if (done > 0) {
      toast(`${done} 件の変換が完了しました。`, 'ok');
    }
  }

  async function convertOne(item) {
    const inName  = `in_${item.id}.avi`;
    const outName = `out_${item.id}.mp4`;

    state.current = item;
    progressTracker.reset();
    setStatus(item, 'converting');
    renderAll();

    // 一定時間シグナルが来なければ不確定バーに切り替える
    const bar = item.node.querySelector('.fi-bar');
    const indeterminateTimer = setTimeout(() => {
      if (!progressTracker.gotSignal) bar.classList.add('indeterminate');
    }, 3000);

    // 見張り: 進捗が長時間止まったら「止まっているように見える」ことを明示し、
    // 黙って待たせない（キャンセルできることを伝える）
    const watchdog = setInterval(() => {
      if (item.status !== 'converting') return;
      const idleSec = (performance.now() - progressTracker.lastAdvance) / 1000;
      if (idleSec >= STALL_WARN_SEC) {
        item.node.classList.add('stalled');
        item.node.querySelector('.fi-stat').textContent =
          `応答がありません（${Math.round(idleSec)}秒）… キャンセルできます`;
      }
    }, 5000);

    let failure = null;

    try {
      const ffmpeg = state.ffmpeg;
      await ffmpeg.writeFile(inName, await fetchFile(item.file));

      const code = await ffmpeg.exec(buildArgs(inName, outName));

      if (code !== 0) throw new Error(`ffmpeg が終了コード ${code} で失敗しました`);

      const data = await ffmpeg.readFile(outName);
      if (!data || data.length === 0) throw new Error('出力ファイルが空でした');

      item.outBlob = new Blob([data], { type: 'video/mp4' });
      setStatus(item, 'done');
    } catch (err) {
      const message = String(err?.message || err);
      if (state.cancelRequested || /terminate/i.test(message)) {
        setStatus(item, 'canceled');
      } else {
        failure = message;
        console.error(`[Avify] ${item.file.name}:`, err);
        setStatus(item, 'error', message);
      }
    } finally {
      clearTimeout(indeterminateTimer);
      clearInterval(watchdog);
      bar.classList.remove('indeterminate');
      item.node.classList.remove('stalled');
      item.node.querySelector('.fi-stat').textContent = '';
      state.current = null;

      // 仮想ファイルシステムを必ず片付ける(terminate 済みなら失敗するので握りつぶす)
      if (state.ffmpeg && state.engineReady) {
        for (const path of [inName, outName]) {
          try { await state.ffmpeg.deleteFile(path); } catch { /* noop */ }
        }
      }
    }

    renderItem(item);
    renderAll();

    // メモリ回収。キャンセル後や失敗後はエンジンが不安定なので必ず作り直す
    state.sinceReload++;
    const needsRecycle = failure !== null
      || item.status === 'canceled'
      || state.sinceReload >= RELOAD_EVERY;

    if (needsRecycle && !state.cancelRequested) {
      try {
        await recycleEngine();
      } catch {
        toast('変換エンジンの再初期化に失敗しました。ページを再読み込みしてください。', 'error', 9000);
        state.cancelRequested = true;
      }
    }
  }

  function cancelQueue() {
    if (!state.running) return;
    state.cancelRequested = true;
    el.btnCancel.disabled = true;
    // 実行中の exec を強制的に reject させる
    try { state.ffmpeg?.terminate(); } catch { /* noop */ }
    state.ffmpeg = null;
    state.engineReady = false;
    state.enginePromise = null;
    setEngine('warn', 'キャンセルしました。次の変換時にエンジンを再初期化します。');
    // キュー側のループが終わったら再度使えるようにしておく
    setTimeout(() => { el.btnCancel.disabled = false; }, 400);
  }

  /* ============================================================
     ZIP 一括ダウンロード
     ============================================================ */

  async function downloadZip() {
    const done = state.items.filter((it) => it.status === 'done' && it.outBlob);
    if (done.length === 0) return;

    state.zipping = true;
    renderAll();
    const originalLabel = el.btnZipLabel.textContent;

    try {
      const zip = new JSZip();
      const used = new Set();

      for (const item of done) {
        let name = item.outName;
        if (used.has(name)) {
          const stem = name.replace(/\.mp4$/i, '');
          let n = 1;
          while (used.has(`${stem}_${n}.mp4`)) n++;
          name = `${stem}_${n}.mp4`;
        }
        used.add(name);
        zip.file(name, item.outBlob);
      }

      // MP4 は既に圧縮済み。STORE なら再圧縮しない分、高速でメモリも節約できる
      const blob = await zip.generateAsync(
        { type: 'blob', compression: 'STORE' },
        (meta) => { el.btnZipLabel.textContent = `ZIPを作成中… ${Math.round(meta.percent)}%`; },
      );

      // toISOString() は UTC になるのでローカル日付で組み立てる
      const now = new Date();
      const stamp = [
        now.getFullYear(),
        String(now.getMonth() + 1).padStart(2, '0'),
        String(now.getDate()).padStart(2, '0'),
      ].join('-');
      saveBlob(blob, `avify_${stamp}.zip`);
      toast(`${done.length} 件を ZIP にまとめました。`, 'ok');
    } catch (err) {
      console.error(err);
      toast(`ZIPの作成に失敗しました: ${err?.message || err}`, 'error', 7000);
    } finally {
      el.btnZipLabel.textContent = originalLabel;
      state.zipping = false;
      renderAll();
    }
  }

  /* ============================================================
     プレビュー
     ============================================================ */

  let previewURL = null;

  function openPreview(item) {
    if (!item.outBlob) return;
    closePreview();
    previewURL = URL.createObjectURL(item.outBlob);
    el.previewName.textContent = item.outName;
    el.previewVideo.src = previewURL;
    el.previewDialog.showModal();
    el.previewVideo.play().catch(() => { /* 自動再生が拒否されても操作は可能 */ });
  }

  function closePreview() {
    el.previewVideo.pause();
    el.previewVideo.removeAttribute('src');
    el.previewVideo.load();
    if (previewURL) {
      URL.revokeObjectURL(previewURL);
      previewURL = null;
    }
    if (el.previewDialog.open) el.previewDialog.close();
  }

  el.previewClose.addEventListener('click', closePreview);
  el.previewDialog.addEventListener('close', closePreview);
  el.previewDialog.addEventListener('click', (e) => {
    // backdrop クリックで閉じる
    if (e.target === el.previewDialog) closePreview();
  });

  /* ============================================================
     入力(クリック / ドラッグ＆ドロップ / キーボード)
     ============================================================ */

  el.dropzone.addEventListener('click', () => el.fileInput.click());
  el.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      el.fileInput.click();
    }
  });

  el.fileInput.addEventListener('change', () => {
    addFiles(el.fileInput.files);
    el.fileInput.value = '';   // 同じファイルを再選択できるようにする
  });

  let dragDepth = 0;
  const onDragEnter = (e) => {
    e.preventDefault();
    dragDepth++;
    el.dropzone.classList.add('dragover');
  };
  const onDragLeave = (e) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) el.dropzone.classList.remove('dragover');
  };

  // ページ全体でドロップを受け付ける(ドロップゾーン外に落として離脱するのを防ぐ)
  window.addEventListener('dragenter', onDragEnter);
  window.addEventListener('dragleave', onDragLeave);
  window.addEventListener('dragover', (e) => { e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    el.dropzone.classList.remove('dragover');
    if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
  });

  el.btnConvert.addEventListener('click', startQueue);
  el.btnCancel.addEventListener('click', cancelQueue);
  el.btnZip.addEventListener('click', downloadZip);
  el.btnClear.addEventListener('click', clearAll);

  window.addEventListener('beforeunload', (e) => {
    if (state.running) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  /* ============================================================
     初期表示
     ============================================================ */

  if (self.crossOriginIsolated) {
    setEngine('boot', '準備完了。AVIファイルを追加すると変換エンジンを読み込みます。');
  } else {
    setEngine('warn',
      'Cross-Origin Isolation が無効です。シングルスレッドで動作します（低速）。'
      + ' 初回アクセス時は自動リロード後に有効化されます。');
  }
  el.footerMode.textContent =
    `crossOriginIsolated: ${self.crossOriginIsolated ? 'true' : 'false'} / エンコードスレッド: ${ENCODE_THREADS}`;
  setQuality(DEFAULT_PRESET);
  renderAll();

  console.info('[Avify] crossOriginIsolated =', self.crossOriginIsolated,
    '/ SharedArrayBuffer =', typeof SharedArrayBuffer !== 'undefined');
})();
