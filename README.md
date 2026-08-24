# Avify

**Fast, Secure & In-Browser AVI to MP4 Converter**

AVI 動画を MP4 に一括変換する Web アプリです。変換は [ffmpeg.wasm](https://ffmpegwasm.netlify.app/) によって
**ブラウザ内で完結**します。動画データがサーバーに送信されることは一切ありません。

静的ファイルだけで動くため、GitHub Pages で **サーバー代 0 円** で運用できます。

公開 URL: <https://muu0726.github.io/Avify/>

---

## 機能

- 複数の AVI ファイルをドラッグ＆ドロップ／ファイル選択で追加（個別削除・全クリア対応）
- メモリ枯渇を避けるため、並列ではなく **1 ファイルずつ順番に変換するキュー処理**
- ファイルごとのステータス（待機中 / 変換中 / 完了 / エラー / 中止）と個別・全体プログレス
- 変換のキャンセルと、中止したところからの再開
- 個別ダウンロード / **JSZip による ZIP 一括ダウンロード**
- 変換結果のインラインプレビュー再生
- ダークモード基調のカスタム UI（外部 CSS・Web フォントの読み込みなし）

変換設定は H.264 (libx264) + AAC 128kbps、`-movflags +faststart` 付き。UI から 3 段階の変換モードを選べます。

| モード | preset / CRF | 30秒・640x480 の実測 | 出力サイズ |
|---|---|---|---|
| 高速 | ultrafast / 26 | **1.5 秒** | 4.3 MB |
| 標準（既定） | veryfast / 23 | **10.2 秒** | 2.5 MB |
| 高画質 | veryfast / 20 | 標準と同程度 | 大きめ |

wasm では veryfast より遅い preset は割に合いません（同じ素材で `fast` は 37.2 秒かかり、
ファイルサイズはむしろ veryfast より大きくなりました）。そのため速度側にだけ段階を設けています。

---

## 仕組みと構成

```
index.html              画面構造
style.css               スタイル（カスタム CSS のみ）
script.js               キュー制御・ffmpeg 呼び出し・ZIP 生成
coi-serviceworker.js    COOP/COEP ヘッダを注入する Service Worker（ルート配置）
vendor/
  ffmpeg/ffmpeg.js      @ffmpeg/ffmpeg 0.12.15 (UMD)
  ffmpeg/814.ffmpeg.js  同上のクラスワーカー本体（ffmpeg.js と同階層必須）
  ffmpeg-util.js        @ffmpeg/util 0.12.1 (UMD)
  jszip.min.js          JSZip 3.10.1
```

### なぜ coi-serviceworker が要るのか

ffmpeg.wasm のマルチスレッド版は `SharedArrayBuffer` を使い、その利用には
Cross-Origin Isolation（`Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy` ヘッダ）が必要です。
GitHub Pages は独自のレスポンスヘッダを設定できないため、
[coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker) が Service Worker として
レスポンスにヘッダを付け直すことで有効化しています。初回アクセス時に一度だけ自動リロードが走るのは正常な挙動です。

Cross-Origin Isolation が効かない環境では、自動的にシングルスレッド版の core に切り替わります
（変換は可能ですが低速になります）。

### 依存ライブラリの置き方

ffmpeg 本体・util・JSZip は `vendor/` に同梱しています。CDN から直接読み込むと、
`@ffmpeg/ffmpeg` が内部で生成する Worker がクロスオリジンになって失敗するためです。
一方で **core 本体（約 31MB の wasm）は jsDelivr から取得**しています。
jsDelivr は `Cross-Origin-Resource-Policy: cross-origin` を返すため COEP 環境でも安全に読め、
リポジトリと GitHub Pages の帯域を消費せずに済みます。

> 実装上の注意（ハマりどころ）
>
> - **`-threads` を明示しないと 640x480 以上でデッドロックします。** これが最重要。
>   省略すると x264 は `論理コア数 * 1.5` 個のフレームスレッドを立てようとしますが、
>   x264 が使うスレッド数は解像度に比例して増えるため、320x240 までは通るのに
>   640x480 以上で emscripten の pthread プールを超え、`frame= 1` を出したまま
>   **永久に止まります**（12コア環境で 60 秒経っても 1 フレームも進まないことを実測）。
>   実測で安全なのは 4 まで。8 にすると pthread ワーカーが
>   `RuntimeError: function signature mismatch` でクラッシュします。
>   なお ffmpeg CLI の `-threads` は位置で意味が変わり、`-i` より前はデコーダ、
>   出力ファイル直前はエンコーダに効きます。**両方に渡す**必要があります。
> - `ffmpeg.load()` に `classWorkerURL` を **渡してはいけません**。0.12.15 の UMD ビルドは
>   この引数をビルド時にリークした `file:///...` の絶対パス基準で解決し、さらに Worker を
>   `type:"module"` で生成しますが、ワーカー本体は `importScripts()` を使うクラシックワーカー
>   前提のため必ず失敗します。省略すれば `currentScript.src` 基準で正しく解決されます。
> - core は `importScripts()` 互換の **UMD ビルド**を使う必要があります（MT 版も `dist/umd/`）。
> - `@ffmpeg/util` の `toBlobURL(url, mime, true, cb)`（進捗付き）は使っていません。
>   Content-Length と読み込みバイト数の一致を検証する実装のため、CDN が gzip/br で配信すると
>   「圧縮後サイズ vs 展開後サイズ」で必ず食い違い、`body stream already read` で失敗します。
>   31MB の wasm は `script.js` の `downloadToBlobURL()` で自前に取得しています。
> - `@ffmpeg/util` は **0.12.1** を使っています。0.12.2 の UMD ビルドはブラウザに存在しない
>   `exports` に代入する不具合があり、読み込み時に `exports is not defined` で落ちます。

### メモリ対策

- 並列実行はせず、厳密に 1 件ずつ変換
- 各ファイル処理後に `ffmpeg.deleteFile()` で仮想ファイルシステムを掃除
- Object URL は使用時に生成し、プレビューを閉じた時点で `URL.revokeObjectURL()`
- 3 ファイルごと、およびエラー・キャンセル時に `ffmpeg.terminate()` → 再 `load()` で wasm ヒープを回収
  （core の Blob URL はキャッシュしているので再ダウンロードは発生しません）

---

## ローカルでの動作確認

Service Worker と Worker は `file://` では動かないため、必ず HTTP サーバー経由で開いてください。

```bash
python -m http.server 8000
```

ブラウザで <http://localhost:8000/> を開き、DevTools のコンソールで以下を確認します。

- `crossOriginIsolated` が `true`
- Application → Service Workers に `coi-serviceworker.js` が activated で登録されている

---

## GitHub Pages へのデプロイ

### 1. リポジトリへ push

```bash
git init -b main
git add .
git commit -m "feat: Avify — in-browser AVI to MP4 batch converter"
git remote add origin https://github.com/muu0726/Avify.git
git push -u origin main
```

### 2. Pages を有効化

1. GitHub のリポジトリを開く
2. **Settings** → 左メニューの **Pages**
3. **Build and deployment** の Source を `Deploy from a branch` に設定
4. Branch を `main`、フォルダを `/ (root)` にして **Save**
5. 1〜2 分待つと <https://muu0726.github.io/Avify/> が公開される

`.nojekyll` を置いてあるので Jekyll のビルドはスキップされ、ファイルがそのまま配信されます。

### 3. 公開後の確認

- 初回アクセス時にページが 1 度自動リロードされる（coi-serviceworker による正常な挙動）
- コンソールで `crossOriginIsolated` → `true`
- AVI ファイルを 2 本以上追加して変換 → 個別ダウンロードと ZIP 一括ダウンロードが動く

---

## ライセンスに関する注意

ffmpeg.wasm の core は libx264 を含むため GPL でビルドされています。本アプリはそれをブラウザ内で
利用するだけですが、再配布・改変を伴う利用の際は
[ffmpeg.wasm のライセンス](https://github.com/ffmpegwasm/ffmpeg.wasm#license) を確認してください。
