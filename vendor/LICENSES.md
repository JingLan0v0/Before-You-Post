# 第三方组件与许可证

本目录存放用于浏览器本地 OCR 与二维码识别的第三方发行文件。全部从项目同源加载，版本固定，不上传图片或识别文本。

| 组件 | 版本 | 目录 | 许可证 | 来源 |
| --- | --- | --- | --- | --- |
| tesseract.js | 7.0.0 | `tesseract/` | Apache-2.0（见 `tesseract/LICENSE.md`） | https://github.com/naptha/tesseract.js |
| tesseract.js-core | 7.0.0 | `tesseract-core/` | Apache-2.0（见 `tesseract-core/LICENSE`） | https://github.com/naptha/tesseract.js-core |
| tessdata（chi_sim、eng，4.0.0_best_int） | 4.0.0 | `tessdata/` | Apache-2.0 | https://github.com/tesseract-ocr/tessdata |
| zxing-wasm / reader | 3.1.8 | `zxing/` | Apache-2.0（见 `zxing/LICENSE`） | https://github.com/Sec-ant/zxing-wasm |
| libheif-js (wasm bundle) | 1.23.7 | `heif/` | LGPL-3.0（见 `heif/LICENSE`） | https://github.com/catdad-experiments/libheif-js |

说明：

- `tesseract/worker.min.js` 为 OCR worker，`tesseract/tesseract.min.js` 为主包。
- `tesseract-core/` 保留 LSTM 引擎的 lax、SIMD、Relaxed SIMD 三个变体，浏览器按设备能力选择其中一个加载。
- `tessdata/` 为简体中文与英文训练数据（best_int 量化版本），以 gzip 形式原样保留。
- `zxing/zxing-wasm-reader.js` 为 IIFE 版 reader（`window.ZXingWASM`），`zxing/zxing_reader.wasm` 为解码核心（~946 KB）；通过 `prepareZXingModule` 显式覆盖 `locateFile`，强制从 `vendor/zxing/` 取 WASM，**不请求 jsDelivr CDN**。
- `heif/libheif-bundle.js` 为自包含的 IIFE 浏览器 bundle，由 libheif-emscripten 构建链路（https://github.com/catdad-experiments/libheif-emscripten ）将 libheif C 源码（https://github.com/strukturag/libheif ）编译为 WASM 并打包 JS 包装层；bundle 内置解码核心，运行时不再 fetch 额外 WASM 文件。发布包版本与 npm 版本同步，当前 1.23.7 下载自 `https://cdn.jsdelivr.net/npm/libheif-js@1.23.7/libheif-wasm/libheif-bundle.js`。原始版权与许可证文件随包提供（`heif/LICENSE`，LGPL-3.0）。运行时仅在遇到 HEIC / HEIF 文件且浏览器原生解码失败时按需加载，始终从项目同源 URL 取包；加载后在同一页面内常驻。**许可证 LGPL-3.0**，若修改该目录下内容或以动态链接方式使用其派生 WASM，需遵守 LGPL-3.0 条款。
- 上述许可证文本随文件一起保留，修改或再分发时请遵守各组件许可证的要求。
