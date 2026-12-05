# 第三方组件与许可证

本目录存放用于浏览器本地 OCR 与二维码识别的第三方发行文件。全部从项目同源加载，版本固定，不上传图片或识别文本。

| 组件 | 版本 | 目录 | 许可证 | 来源 |
| --- | --- | --- | --- | --- |
| tesseract.js | 7.0.0 | `tesseract/` | Apache-2.0（见 `tesseract/LICENSE.md`） | https://github.com/naptha/tesseract.js |
| tesseract.js-core | 7.0.0 | `tesseract-core/` | Apache-2.0（见 `tesseract-core/LICENSE`） | https://github.com/naptha/tesseract.js-core |
| tessdata（chi_sim、eng，4.0.0_best_int） | 4.0.0 | `tessdata/` | Apache-2.0 | https://github.com/tesseract-ocr/tessdata |
| zxing-wasm / reader | 3.1.8 | `zxing/` | Apache-2.0（见 `zxing/LICENSE`） | https://github.com/Sec-ant/zxing-wasm |

说明：

- `tesseract/worker.min.js` 为 OCR worker，`tesseract/tesseract.min.js` 为主包。
- `tesseract-core/` 保留 LSTM 引擎的 lax、SIMD、Relaxed SIMD 三个变体，浏览器按设备能力选择其中一个加载。
- `tessdata/` 为简体中文与英文训练数据（best_int 量化版本），以 gzip 形式原样保留。
- `zxing/zxing-wasm-reader.js` 为 IIFE 版 reader（`window.ZXingWASM`），`zxing/zxing_reader.wasm` 为解码核心（~946 KB）；通过 `prepareZXingModule` 显式覆盖 `locateFile`，强制从 `vendor/zxing/` 取 WASM，**不请求 jsDelivr CDN**。
- 上述许可证文本随文件一起保留，修改或再分发时请遵守 Apache-2.0 条款。
