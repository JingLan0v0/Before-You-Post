'use strict';

/*
 * 发图前 · 本地 OCR 自动识别
 *
 * 使用 tesseract.js 7.0.0（同源 vendor 目录）在浏览器内识别简体中文与英文，
 * 并从 blocks 结果中提取手机号、姓名、地址、运单号、取件码及其原图坐标。
 * 图片与识别文本只保留在浏览器内存中，不发起任何外部请求。
 */

(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.FaTuQianOcr = api;
  }
})(typeof window !== 'undefined' ? window : null, function (root) {
  var TESSERACT_VERSION = '7.0.0';
  var LANGS = 'chi_sim+eng';

  // QR 扫描引擎
  var ZXING_VERSION = '3.1.8';

  // ---------- 同源资源路径 ----------
  function vendorUrl(rel) {
    if (typeof document !== 'undefined' && document.baseURI) {
      return new URL(rel, document.baseURI).href;
    }
    return rel;
  }

  var workerPath = vendorUrl('vendor/tesseract/worker.min.js');
  var corePath = vendorUrl('vendor/tesseract-core/');
  var langPath = vendorUrl('vendor/tessdata/');
  // zxing-wasm reader IIFE 和 WASM 都放在 vendor/zxing/
  var zxingDir = vendorUrl('vendor/zxing/');

  // ---------- worker 生命周期 ----------
  var worker = null;
  var workerPromise = null;
  var workerGen = 0;
  var scanSeq = 0;
  var busy = false;
  var progressHandler = null;

  // QR 引擎状态：Promise.allSettled 里如果 zxing 不可用，返回 qrOk:false
  var qrReady = null; // Promise<void> —— prepareZXingModule 完成后 resolve
  var qrSeq = 0;      // 令牌，换图时递增让旧 QR 结果失效
  var qrInitErr = null; // 首次准备时的错误，缓存避免重复失败

  var STATUS_ZH = {
    'loading tesseract core': '加载 OCR 引擎',
    'initializing tesseract': '初始化 OCR 引擎',
    'loading language traineddata': '加载语言数据',
    'initializing api': '初始化识别接口',
    'recognizing text': '识别文字中'
  };

  function isAvailable() {
    return !!(root && root.Tesseract && typeof root.Tesseract.createWorker === 'function');
  }

  function terminateQuietly(w) {
    if (!w || typeof w.terminate !== 'function') return;
    try {
      var p = w.terminate();
      if (p && typeof p.catch === 'function') p.catch(function () {});
    } catch (e) {
      /* 忽略 */
    }
  }

  function ensureWorker() {
    if (workerPromise) return workerPromise;
    if (!isAvailable()) {
      return Promise.reject(new Error('OCR 引擎未加载'));
    }

    var gen = workerGen;
    var p = root.Tesseract.createWorker(LANGS, 1, {
      workerPath: workerPath,
      corePath: corePath,
      langPath: langPath,
      workerBlobURL: false,
      gzip: true,
      cacheMethod: 'write',
      logger: function (m) {
        if (!progressHandler || !m) return;
        progressHandler({
          phase: m.status,
          phaseZh: STATUS_ZH[m.status] || '处理中',
          progress: typeof m.progress === 'number' ? m.progress : 0
        });
      }
    }).then(function (w) {
      if (gen !== workerGen) {
        terminateQuietly(w);
        throw new Error('OCR 已取消');
      }
      return w.setParameters({ preserve_interword_spaces: '1' }).then(function () {
        if (gen !== workerGen) {
          terminateQuietly(w);
          throw new Error('OCR 已取消');
        }
        worker = w;
        return w;
      });
    }).catch(function (err) {
      if (workerPromise === p) {
        workerPromise = null;
        worker = null;
      }
      throw err;
    });

    workerPromise = p;
    return p;
  }

  /**
   * 扫描一张画布。
   * @param {HTMLCanvasElement} canvas 原图尺寸的源画布
   * @param {{onProgress?: Function}} opts
   * @returns {Promise<{stale:boolean, text?:string, lines?:Array, candidates?:Array}>}
   */
  function scan(canvas, opts) {
    opts = opts || {};
    var mySeq = ++scanSeq;
    var myQrSeq = ++qrSeq;
    progressHandler = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    busy = true;

    var tesseractOk = false;
    var qrOk = false;
    var qrCount = 0;
    var textErr = null;
    var qrErr = null;

    // --- Tesseract 支路 ---
    var tesseractP = ensureWorker().then(function (w) {
      if (mySeq !== scanSeq) return null;
      return w.recognize(canvas, {}, { text: true, blocks: true });
    }).then(function (res) {
      if (mySeq !== scanSeq) return null;
      tesseractOk = true;
      return res;
    }).catch(function (err) {
      textErr = err instanceof Error ? err : new Error(String(err));
      return null;
    });

    // --- zxing QR 支路（尽可能并行） ---
    var qrP;
    if (isQRAvailable()) {
      qrP = ensureQR().then(function () {
        if (mySeq !== scanSeq || myQrSeq !== qrSeq) return [];
        return runQRNow(canvas, myQrSeq, 'qr');
      }).then(function (list) {
        if (mySeq !== scanSeq) return [];
        qrOk = true;
        return Array.isArray(list) ? list : [];
      }).catch(function (err) {
        qrErr = err instanceof Error ? err : new Error(String(err));
        return [];
      });
    } else {
      qrP = Promise.resolve([]);
      qrErr = new Error('ZXingWASM 未加载');
    }

    return Promise.allSettled([tesseractP, qrP]).then(function (settled) {
      // 过期结果不能碰 busy —— 否则 A 的完成回调会把 B 正在扫描的 busy 清掉
      if (mySeq !== scanSeq) return { stale: true };
      busy = false;

      // allSettled 返回 [{status:'fulfilled'|'rejected', value?, reason?}, ...]
      var tessRes = settled && settled[0] && settled[0].status === 'fulfilled' ? settled[0].value : null;
      var qrList = settled && settled[1] && settled[1].status === 'fulfilled' ? settled[1].value : [];

      var data = tessRes && tessRes.data ? tessRes.data : {};
      var lines = tesseractOk ? buildLines(data.blocks) : [];
      var ocrCandidates = tesseractOk ? extractCandidates(lines, canvas.width, canvas.height) : [];

      qrList = Array.isArray(qrList) ? qrList : [];
      qrCount = qrList.length;
      // qrOk 反映真正的 QR 扫描是否跑通（不是 count > 0）
      if (!qrOk && !qrErr) qrOk = true; // 意外没标记的情况

      // OCR 候选分配稳定 id：c0, c1, ...
      for (var i = 0; i < ocrCandidates.length; i++) {
        if (ocrCandidates[i].id == null) {
          ocrCandidates[i].id = 'c' + i;
        }
      }

      // 合并两路：先文字后二维码
      var allCandidates = ocrCandidates.concat(qrList);

      return {
        stale: false,
        text: tesseractOk ? (data.text || '') : '',
        lines: lines,
        candidates: allCandidates,
        version: TESSERACT_VERSION,
        textOk: tesseractOk,
        textErr: textErr ? String(textErr.message || textErr) : null,
        qrOk: qrOk,
        qrCount: qrCount,
        qrErr: qrErr ? String(qrErr.message || qrErr) : null,
        qrVersion: ZXING_VERSION
      };
    }).catch(function (err) {
      // 过期结果同样不能碰 busy
      if (mySeq !== scanSeq) return { stale: true };
      busy = false;
      // 两路整体 Promise.allSettled 理论上不会 reject，这里兜底
      textErr = err instanceof Error ? err : new Error(String(err));
      return {
        stale: false, text: '', lines: [], candidates: [],
        version: TESSERACT_VERSION,
        textOk: false, textErr: textErr.message,
        qrOk: false, qrCount: 0, qrErr: null, qrVersion: ZXING_VERSION
      };
    });
  }

  // 取消当前识别：换图时调用，确保旧结果不会落到新图上
  function cancel() {
    scanSeq++;
    qrSeq++;
    progressHandler = null;
    if (busy) {
      busy = false;
      workerGen++;
      workerPromise = null;
      if (worker) {
        terminateQuietly(worker);
        worker = null;
      }
    }
  }

  // ---------- QR 扫描（zxing-wasm / reader 3.1.8） ----------
  // 来源：https://github.com/Sec-ant/zxing-wasm v3.1.8 · Apache-2.0
  // 脚本已放在 vendor/zxing/zxing-wasm-reader.js，WASM 在 vendor/zxing/zxing_reader.wasm
  function isQRAvailable() {
    return !!(root && root.ZXingWASM && typeof root.ZXingWASM.prepareZXingModule === 'function');
  }

  // 首次加载时准备 zxing 模块：显式覆盖 locateFile，强制从同源 vendor/zxing/ 取 WASM，
  // 避免默认的 jsDelivr CDN 请求。
  // 注意：IIFE 版 prepareZXingModule 可能同步返回 undefined（模块在后续 readBarcodes 调用时才真正加载 WASM），
  // 所以这里统一包成 Promise 并做兜底判断。
  function ensureQR() {
    if (qrReady) return qrReady;
    if (!isQRAvailable()) {
      qrReady = Promise.reject(new Error('ZXingWASM 未加载'));
      return qrReady;
    }
    if (qrInitErr) {
      qrReady = Promise.reject(qrInitErr);
      return qrReady;
    }
    try {
      var ret = root.ZXingWASM.prepareZXingModule({
        overrides: {
          locateFile: function (path, prefix) {
            if (typeof path === 'string' && path.endsWith('.wasm')) {
              return zxingDir + path;
            }
            return (prefix || '') + path;
          }
        }
      });
      // prepareZXingModule 可能返回 Promise 或 undefined（同步）
      if (ret && typeof ret.then === 'function') {
        qrReady = ret.then(function () { return null; }).catch(function (err) {
          qrInitErr = err instanceof Error ? err : new Error(String(err));
          throw err;
        });
      } else {
        // 同步版：模块将在首次 readBarcodes 时加载 WASM
        qrReady = Promise.resolve(null);
      }
    } catch (e) {
      qrInitErr = e instanceof Error ? e : new Error(String(e));
      qrReady = Promise.reject(qrInitErr);
    }
    return qrReady;
  }

  // 从 ReadResult.position 的四角点计算包围矩形（含少量边距，限制在画布内）
  // zxing 对 QRCode 返回四个角点：topLeft, topRight, bottomRight, bottomLeft
  function cornersToRect(position, w, h) {
    if (!position) return null;
    var pts = [position.topLeft, position.topRight, position.bottomRight, position.bottomLeft];
    var xs = [], ys = [];
    for (var i = 0; i < pts.length; i++) {
      if (!pts[i]) continue;
      var px = Number(pts[i].x);
      var py = Number(pts[i].y);
      if (!isFinite(px) || !isFinite(py)) continue;
      xs.push(px);
      ys.push(py);
    }
    if (!xs.length) return null;
    var x0 = Math.min.apply(null, xs);
    var x1 = Math.max.apply(null, xs);
    var y0 = Math.min.apply(null, ys);
    var y1 = Math.max.apply(null, ys);
    // 略加边距：短边的 15%，至少 2 像素，最多 20 像素
    var shortEdge = Math.max(1, Math.min(x1 - x0, y1 - y0));
    var pad = Math.min(20, Math.max(2, Math.round(shortEdge * 0.15)));
    x0 = Math.max(0, Math.floor(x0 - pad));
    y0 = Math.max(0, Math.floor(y0 - pad));
    x1 = Math.min(w, Math.ceil(x1 + pad));
    y1 = Math.min(h, Math.ceil(y1 + pad));
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }

  // 真正的 QR 扫描 —— 输入是原图画布的 ImageData，返回候选数组
  function runQRNow(canvas, mySeq, qrStartId) {
    var w = canvas.width;
    var h = canvas.height;
    var ctx;
    try {
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    } catch (e) {
      throw new Error('无法获取 canvas 2d context');
    }
    if (!ctx) throw new Error('canvas 2d context 不可用');
    var imageData;
    try {
      imageData = ctx.getImageData(0, 0, w, h);
    } catch (e) {
      throw new Error('无法读取 canvas ImageData: ' + (e && e.message ? e.message : e));
    }

    var opts = {
      formats: ['QRCode'],
      tryHarder: true,
      maxNumberOfSymbols: 20
    };

    // readBarcodes 是从 ImageData 直接读的路径
    var read = root.ZXingWASM.readBarcodes;
    if (typeof read !== 'function') {
      throw new Error('ZXingWASM.readBarcodes 不可用');
    }

    return read(imageData, opts).then(function (results) {
      if (mySeq !== qrSeq) return [];
      results = Array.isArray(results) ? results : [];
      var out = [];
      for (var i = 0; i < results.length; i++) {
        var r = results[i];
        if (!r) continue;
        // 再次确认是 QRCode（readBarcodes 只扫我们指定的 formats）
        if (r.format && /QR/i.test(String(r.format)) === false && r.symbology && /QR/i.test(String(r.symbology)) === false) continue;
        var rect = cornersToRect(r.position, w, h);
        if (!rect || rect.width < 2 || rect.height < 2) continue;
        // 去重：如果和已有的几乎重叠，跳过
        var dup = false;
        for (var j = 0; j < out.length; j++) {
          var o = out[j].rect;
          var ovW = Math.max(0, Math.min(o.x + o.width, rect.x + rect.width) - Math.max(o.x, rect.x));
          var ovH = Math.max(0, Math.min(o.y + o.height, rect.y + rect.height) - Math.max(o.y, rect.y));
          var area = o.width * o.height;
          if (area > 0 && (ovW * ovH) / area > 0.85) { dup = true; break; }
        }
        if (dup) continue;
        out.push({
          id: qrStartId + i, // 例如 qr0, qr1 —— 和 OCR 的 c0 不会重复
          key: 'qr',
          category: '二维码',
          text: '',           // 不暴露二维码内容
          isQR: true,
          rect: rect,
          checked: true      // 默认勾选
        });
      }
      return out;
    });
  }

  // ---------- 结果解析 ----------
  function bboxUnion(a, b) {
    if (!a) return { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 };
    if (!b) return a;
    return {
      x0: Math.min(a.x0, b.x0),
      y0: Math.min(a.y0, b.y0),
      x1: Math.max(a.x1, b.x1),
      y1: Math.max(a.y1, b.y1)
    };
  }

  function makeLine(words, bbox) {
    var compact = '';
    var charWord = [];
    for (var i = 0; i < words.length; i++) {
      var t = String(words[i].text || '').replace(/\s+/g, '');
      for (var c = 0; c < t.length; c++) {
        compact += t.charAt(c);
        charWord.push(i);
      }
    }
    return {
      words: words,
      bbox: bbox,
      compact: compact,
      charWord: charWord,
      height: Math.max(1, bbox.y1 - bbox.y0)
    };
  }

  // 把 recognize 的 blocks 结构展平为按阅读顺序排列的行
  function buildLines(blocks) {
    var lines = [];
    if (!blocks || !blocks.length) return lines;

    for (var b = 0; b < blocks.length; b++) {
      var paragraphs = blocks[b].paragraphs || [];
      for (var p = 0; p < paragraphs.length; p++) {
        var srcLines = paragraphs[p].lines || [];
        for (var l = 0; l < srcLines.length; l++) {
          var line = srcLines[l];
          var srcWords = line.words || [];
          var words = [];
          var union = null;
          for (var i = 0; i < srcWords.length; i++) {
            var text = srcWords[i].text != null ? String(srcWords[i].text) : '';
            if (!text.replace(/\s+/g, '')) continue;
            if (!srcWords[i].bbox) continue;
            words.push({
              text: text,
              bbox: srcWords[i].bbox,
              confidence: srcWords[i].confidence
            });
            union = bboxUnion(union, srcWords[i].bbox);
          }
          if (!words.length) continue;
          var bb = line.bbox || union;
          if (!bb) continue;
          lines.push(makeLine(words, bb));
        }
      }
    }

    lines.sort(function (a, b) {
      return (a.bbox.y0 - b.bbox.y0) || (a.bbox.x0 - b.bbox.x0);
    });
    return lines;
  }

  // ---------- 字段标签 ----------
  var FIELD_DEFS = [
    { key: 'address', re: /收件地址|收货地址|详细地址|地址/ },
    { key: 'tracking', re: /运单号|快递单号|物流单号|运单编号|快递号/ },
    { key: 'order', re: /订单编号|订单号码|订单号/ },
    { key: 'pickup', re: /取件码|取货码|提货码|取件号/ },
    { key: 'idcard', re: /身份证号码|身份证号/ },
    { key: 'bankcard', re: /银行卡号|借记卡号|信用卡号/ },
    { key: 'code', re: /短信验证码|验证码/ },
    { key: 'phone', re: /收件电话|联系电话|手机号码|手机号|电话号码|手机|电话/ },
    { key: 'name', re: /收件人|收货人|联系人|收件姓名|姓名/ },
    { key: 'nickname', re: /群昵称|昵称|群名|微名/ },
    { key: 'payaccount', re: /付款账号|付款帳號/ },
    { key: 'recvaccount', re: /收款账号|收款帳號|收蒜账号|收蒜帳號/ }
  ];

  var KEY_LABEL = {
    name: '姓名',
    phone: '手机号',
    address: '地址',
    tracking: '运单号',
    order: '订单号',
    pickup: '取件码',
    idcard: '身份证号',
    bankcard: '银行卡号',
    code: '验证码',
    nickname: '昵称',
    payaccount: '付款账号',
    recvaccount: '收款账号'
  };

  var KEY_ORDER = {
    name: 0, phone: 1, idcard: 2, bankcard: 3, address: 4,
    tracking: 5, order: 6, pickup: 7, code: 8,
    nickname: 9, payaccount: 10, recvaccount: 11
  };

  function findLabels(compact) {
    var all = [];
    if (!compact) return all;

    for (var d = 0; d < FIELD_DEFS.length; d++) {
      var re = new RegExp(FIELD_DEFS[d].re.source, 'g');
      var m;
      while ((m = re.exec(compact))) {
        if (!m[0]) {
          re.lastIndex++;
          continue;
        }
        all.push({ key: FIELD_DEFS[d].key, start: m.index, end: m.index + m[0].length });
      }
    }

    // 同一位置优先保留更长的标签（如「收件地址」优先于「地址」）
    all.sort(function (a, b) {
      return (a.start - b.start) || ((b.end - b.start) - (a.end - a.start));
    });

    var kept = [];
    var end = -1;
    for (var i = 0; i < all.length; i++) {
      if (all[i].start >= end) {
        kept.push(all[i]);
        end = all[i].end;
      }
    }
    return kept;
  }

  // ---------- 文本与坐标工具 ----------
  var SEP_RE = /[\s:：,，、;；|｜·.。\-—_()（）[\]【】“”"'‘’「」『』]/;

  function trimRange(compact, start, end) {
    while (start < end && SEP_RE.test(compact.charAt(start))) start++;
    while (end > start && SEP_RE.test(compact.charAt(end - 1))) end--;
    return { start: start, end: end };
  }

  function rectFromCharRange(line, start, end) {
    if (end <= start) return null;
    var w0 = line.charWord[start];
    var w1 = line.charWord[end - 1];
    var out = null;
    for (var i = w0; i <= w1 && i < line.words.length; i++) {
      out = bboxUnion(out, line.words[i].bbox);
    }
    return out;
  }

  var DIGIT_MAP = {
    '０': '0', '１': '1', '２': '2', '３': '3', '４': '4',
    '５': '5', '６': '6', '７': '7', '８': '8', '９': '9',
    O: '0', o: '0', D: '0', Q: '0',
    I: '1', l: '1', i: '1', '|': '1', '!': '1',
    Z: '2', z: '2',
    S: '5', s: '5',
    B: '8',
    G: '6',
    q: '9', g: '9'
  };
  var NEUTRAL_RE = /[\s\-—–_.,，。()（）+]/;

  // 允许号码被空格或连字符分隔，同时把常见 OCR 误识别的字符还原成数字
  function scanDigitRuns(compact) {
    var runs = [];
    var cur = null;
    for (var i = 0; i < compact.length; i++) {
      var ch = compact.charAt(i);
      var mapped = DIGIT_MAP[ch] || (/[0-9]/.test(ch) ? ch : null);
      if (mapped) {
        if (!cur) cur = { digits: '', first: i, last: i };
        cur.digits += mapped;
        cur.last = i;
      } else if (cur) {
        if (NEUTRAL_RE.test(ch)) {
          // 分隔符保留在区间内，但不计入数字
        } else {
          runs.push(cur);
          cur = null;
        }
      }
    }
    if (cur) runs.push(cur);
    return runs;
  }

  function isMobileDigits(digits) {
    var d = digits;
    if (d.length === 13 && d.indexOf('86') === 0) d = d.slice(2);
    return /^1[3-9]\d{9}$/.test(d);
  }

  function normalizePhoneText(text) {
    var runs = scanDigitRuns(String(text || '').replace(/\s+/g, ''));
    for (var i = 0; i < runs.length; i++) {
      if (isMobileDigits(runs[i].digits)) return runs[i].digits;
    }
    return null;
  }

  function findPhones(line) {
    var out = [];
    var runs = scanDigitRuns(line.compact);
    for (var i = 0; i < runs.length; i++) {
      if (!isMobileDigits(runs[i].digits)) continue;
      var rect = rectFromCharRange(line, runs[i].first, runs[i].last + 1);
      if (!rect) continue;
      out.push({
        text: line.compact.slice(runs[i].first, runs[i].last + 1),
        rect: rect
      });
    }
    return out;
  }

  function startsWithLabel(line) {
    var labels = findLabels(line.compact);
    if (!labels.length) return false;
    var lead = trimRange(line.compact, 0, line.compact.length);
    return labels[0].start <= lead.start;
  }

  // 标签行缺少同行值时，优先取同一行右侧的相邻文本块，其次取紧邻的下一行
  function findNeighborLine(lines, line) {
    var lh = line.height || 1;
    var lineWidth = Math.max(1, line.bbox.x1 - line.bbox.x0);

    var bestRight = null;
    var bestRightGap = Infinity;

    for (var i = 0; i < lines.length; i++) {
      var other = lines[i];
      if (other === line) continue;

      // 同一行右侧：垂直区间明显重叠，且位于标签行右侧不远处
      var vOverlap = Math.min(line.bbox.y1, other.bbox.y1) - Math.max(line.bbox.y0, other.bbox.y0);
      var minHeight = Math.min(line.bbox.y1 - line.bbox.y0, other.bbox.y1 - other.bbox.y0) || 1;
      var hGap = other.bbox.x0 - line.bbox.x1;
      if (vOverlap / minHeight >= 0.5 && hGap >= -lh * 0.2 && hGap <= lh * 8) {
        if (startsWithLabel(other)) continue;
        if (hGap < bestRightGap) {
          bestRightGap = hGap;
          bestRight = other;
        }
      }
    }
    if (bestRight) return bestRight;

    var best = null;
    var bestScore = Infinity;
    for (var j = 0; j < lines.length; j++) {
      var below = lines[j];
      if (below === line) continue;
      var gap = below.bbox.y0 - line.bbox.y1;
      if (gap < -lh * 0.35) continue;
      if (gap > lh * 1.8) continue;

      var overlap = Math.min(line.bbox.x1, below.bbox.x1) - Math.max(line.bbox.x0, below.bbox.x0);
      var leftAligned = Math.abs(below.bbox.x0 - line.bbox.x0) <= lineWidth * 0.6;
      if (overlap <= 0 && !leftAligned) continue;
      if (startsWithLabel(below)) continue;

      var score = Math.max(0, gap) * 10 + Math.abs(below.bbox.x0 - line.bbox.x0) * 0.02;
      if (score < bestScore) {
        bestScore = score;
        best = below;
      }
    }
    return best;
  }

  // ---------- 号码类字段的取值 ----------
  // 叙述句（如「请勿泄露取件码给其他人」）不作为字段
  var NARRATIVE_RE = /请勿|切勿|不要|勿|泄露|泄漏|告知|转发|分享|告诉|妥善保管|保管|注意|出示|输入|查看/;

  // 取件码/验证码/付款账号/收款账号的值以这些状态词开头时，视为没有可用值
  var STATUS_WORD_RE = /^(暂未生成|待生成|尚未生成|已失效|未生成|已过期|已使用|暂无|未填写|待提供|未绑定|未开通|未设置|无)/;

  // 相邻文字块以这些普通字段开头时，属于其他字段
  var ORDINARY_LABEL_RE = /^(日期|时间|金额|价格|运费|合计|总计|小计|应付|实付|付款|下单时间|下单日期|创建时间|订单时间|发货时间|支付时间|交易时间)/;

  // 只判断紧跟标签的首个值本身是否为日期、时间或金额；
  // 号码后面的「有效期至」「请于……前领取」等说明不影响前面的有效号码
  var DATE_START_RE = /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{4}年\d{1,2}月\d{1,2}日?)/;
  var TIME_START_RE = /^\d{1,2}[:：]\d{2}/;
  var AMOUNT_START_RE = /^[¥￥$]?\d+[.,]\d{1,2}/;

  function hasNarrativeBefore(compact, pos) {
    return NARRATIVE_RE.test(compact.slice(Math.max(0, pos - 8), pos));
  }

  // 扫描连续允许字符片段，并去掉首尾空格/连字符
  function scanCharSpans(seg, allowedRe) {
    var spans = [];
    var cur = null;
    for (var i = 0; i < seg.length; i++) {
      var ch = seg.charAt(i);
      if (allowedRe.test(ch)) {
        if (!cur) cur = { start: i, end: i + 1, raw: '' };
        cur.end = i + 1;
        cur.raw += ch;
      } else if (cur) {
        spans.push(cur);
        cur = null;
      }
    }
    if (cur) spans.push(cur);

    var out = [];
    for (var j = 0; j < spans.length; j++) {
      var s = spans[j];
      var a = 0;
      var b = s.raw.length;
      while (a < b && /[\s\-]/.test(s.raw.charAt(a))) a++;
      while (b > a && /[\s\-]/.test(s.raw.charAt(b - 1))) b--;
      if (b > a) {
        out.push({ start: s.start + a, end: s.start + b, text: s.raw.slice(a, b) });
      }
    }
    return out;
  }

  // 在值区段内定位符合字段格式的号码，返回原图字符区间
  function findFieldToken(key, seg, offset) {
    var i, s, spans;

    if (key === 'phone') {
      var runs = scanDigitRuns(seg);
      for (i = 0; i < runs.length; i++) {
        var digits = runs[i].digits;
        if (isMobileDigits(digits) || (digits.length >= 7 && digits.length <= 15)) {
          return {
            start: offset + runs[i].first,
            end: offset + runs[i].last + 1,
            text: seg.slice(runs[i].first, runs[i].last + 1)
          };
        }
      }
      return null;
    }

    if (key === 'idcard') {
      spans = scanCharSpans(seg, /[0-9Xx ]/);
      for (i = 0; i < spans.length; i++) {
        s = spans[i];
        var id = s.text.replace(/\s+/g, '');
        if (/^\d{15}$/.test(id) || /^\d{17}[\dXx]$/.test(id)) {
          return { start: offset + s.start, end: offset + s.end, text: id };
        }
      }
      return null;
    }

    if (key === 'bankcard') {
      spans = scanCharSpans(seg, /[0-9 \-]/);
      for (i = 0; i < spans.length; i++) {
        s = spans[i];
        var card = s.text.replace(/[\s-]+/g, '');
        if (/^\d{12,19}$/.test(card)) {
          return { start: offset + s.start, end: offset + s.end, text: s.text };
        }
      }
      return null;
    }

    if (key === 'code') {
      spans = scanCharSpans(seg, /[0-9A-Za-z]/);
      for (i = 0; i < spans.length; i++) {
        s = spans[i];
        if (s.text.length >= 4 && s.text.length <= 8 && /\d/.test(s.text)) {
          return { start: offset + s.start, end: offset + s.end, text: s.text };
        }
      }
      return null;
    }

    if (key === 'pickup') {
      spans = scanCharSpans(seg, /[0-9A-Za-z \-]/);
      for (i = 0; i < spans.length; i++) {
        s = spans[i];
        var pickup = s.text.replace(/[\s-]+/g, '');
        if (pickup.length >= 2 && pickup.length <= 20 && /\d/.test(pickup)) {
          return { start: offset + s.start, end: offset + s.end, text: s.text };
        }
      }
      return null;
    }

    if (key === 'tracking' || key === 'order') {
      spans = scanCharSpans(seg, /[0-9A-Za-z \-]/);
      for (i = 0; i < spans.length; i++) {
        s = spans[i];
        var num = s.text.replace(/[\s-]+/g, '');
        if (num.length >= 6 && num.length <= 40 && /\d/.test(num)) {
          return { start: offset + s.start, end: offset + s.end, text: s.text };
        }
      }
      return null;
    }

    if (key === 'payaccount' || key === 'recvaccount') {
      // 付款/收款账号：可含字母、数字、空格、连字符；去分隔符后长度 8~25 且含数字
      // 覆盖 6222 8888 1234 5678 这类分组银行卡号，以及 ACC-9912-4478 这类带连字符账号
      spans = scanCharSpans(seg, /[0-9A-Za-z \-]/);
      for (i = 0; i < spans.length; i++) {
        s = spans[i];
        var acc = s.text.replace(/[\s-]+/g, '');
        if (acc.length >= 8 && acc.length <= 25 && /\d/.test(acc)) {
          return { start: offset + s.start, end: offset + s.end, text: s.text };
        }
      }
      return null;
    }

    return null;
  }

  var TOKEN_KEYS = {
    phone: true, idcard: true, bankcard: true,
    code: true, pickup: true, tracking: true, order: true,
    payaccount: true, recvaccount: true
  };

  // 昵称/群昵称值区段的截断触发条件：
  // 只在独立完整的时间/金额/日期格式处截断（避免「今天也要喝茶」里的「今天」被误切）。
  // 「昨天/今天/刚刚/星期X/礼拜X」只有后跟 HH:MM 时间戳时才视为时间前缀。
  var NICKNAME_TIME_PREFIX_RE = /(?:昨天|今天|刚刚|星期[一二三四五六日天]?|礼拜[一二三四五六日天]?)(?=\d{1,2}[:：])/;
  var NICKNAME_STOP_RE = /\d{1,2}[:：]\d{2}(?:[:：]\d{2})?|[¥￥$]|\d{4}[-/.年]/;

  // 把标签后的值区段精炼为最终候选（号码类取具体号码，姓名/地址取整段）
  function refineValue(key, line, start, end) {
    var segment = line.compact.slice(start, end);

    if (key === 'pickup' || key === 'code') {
      var value = segment.replace(/^[\s:：]+/, '');

      // 状态词开头：视为没有可用值，不能跳过状态词去抓后面的数字
      if (STATUS_WORD_RE.test(value)) return null;

      // 同一行或相邻文字块是日期、金额等普通字段
      if (ORDINARY_LABEL_RE.test(value)) return null;

      // 仅当紧跟标签的首个值本身是日期、时间或金额时才排除；
      // 值后面的说明文字（有效期、领取截止时间等）不参与判断
      if (DATE_START_RE.test(value) || TIME_START_RE.test(value) || AMOUNT_START_RE.test(value)) return null;
    }

    if (key === 'payaccount' || key === 'recvaccount') {
      // 去掉紧跟标签的冒号/空格
      var pTrim = 0;
      while (pTrim < segment.length && /^[\s:：]+$/.test(segment.charAt(pTrim))) pTrim++;
      var pValue = segment.slice(pTrim);

      // 状态词开头：无可用值（暂无 / 未填写 / 待提供 / 未绑定 等）
      if (STATUS_WORD_RE.test(pValue)) return null;

      // 紧跟的是普通字段（付款时间、金额、日期 等）：没有账号值
      if (ORDINARY_LABEL_RE.test(pValue)) return null;
      if (DATE_START_RE.test(pValue) || TIME_START_RE.test(pValue) || AMOUNT_START_RE.test(pValue)) return null;

      // 值区段内部出现下一个普通字段标签时，在它之前截断，
      // 防止 findFieldToken 越过「付款时间」去抓后面的日期数字
      var pOrd = pValue.search(/(?:付款时间|收款时间|付款日期|收款日期|付款金额|收款金额|金额|¥|￥|日期|时间)/);
      if (pOrd >= 0) {
        segment = segment.slice(0, pTrim + pOrd);
        end = start + segment.length;
      }
    }

    if (key === 'nickname') {
      // 去掉紧跟标签的冒号/空格
      var trimL = 0;
      while (trimL < segment.length && /^[\s:：]+$/.test(segment.charAt(trimL))) trimL++;
      segment = segment.slice(trimL);
      start += trimL;

      // 先处理独立的时间前缀（「昨天 20:15」里的「昨天」后面紧跟 HH:MM）：
      // 把它们视为时间的一部分，在它们之前截断。
      var prefStop = -1;
      var prefRe = new RegExp(NICKNAME_TIME_PREFIX_RE.source + '|' + NICKNAME_STOP_RE.source, 'g');
      var pm;
      while ((pm = prefRe.exec(segment))) {
        prefStop = pm.index;
        break; // 取第一个匹配
      }
      if (prefStop >= 0) {
        segment = segment.slice(0, prefStop);
        end = start + segment.length;
      }
    }

    if (TOKEN_KEYS[key]) {
      var tok = findFieldToken(key, segment, start);
      if (!tok) return null;
      var rect = rectFromCharRange(line, tok.start, tok.end);
      if (!rect) return null;
      return { text: tok.text, rect: rect };
    }

    if (!isValidValue(key, segment)) return null;
    var r = rectFromCharRange(line, start, end);
    if (!r) return null;
    return { text: segment, rect: r };
  }

  function isValidValue(key, text) {
    var t = String(text || '').replace(/\s+/g, '');
    if (!t) return false;
    if (key === 'name') return t.length <= 24 && !/信息|详情|资料/.test(t);
    if (key === 'address') return t.length >= 4;
    if (key === 'nickname') return t.length >= 2 && t.length <= 24 && !/信息|详情|资料|金额|订单|账号|收款|付款/.test(t);
    return true;
  }

  function clampRect(x, y, w, h, imgW, imgH) {
    var x0 = Math.max(0, Math.min(imgW, x));
    var y0 = Math.max(0, Math.min(imgH, y));
    var x1 = Math.max(0, Math.min(imgW, x + w));
    var y1 = Math.max(0, Math.min(imgH, y + h));
    if (x1 - x0 < 2 || y1 - y0 < 2) return null;
    return {
      x: Math.round(x0),
      y: Math.round(y0),
      width: Math.round(x1 - x0),
      height: Math.round(y1 - y0)
    };
  }

  function overlapRatio(a, b) {
    var x0 = Math.max(a.x, b.x);
    var y0 = Math.max(a.y, b.y);
    var x1 = Math.min(a.x + a.width, b.x + b.width);
    var y1 = Math.min(a.y + a.height, b.y + b.height);
    var inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
    var minArea = Math.min(a.width * a.height, b.width * b.height) || 1;
    return inter / minArea;
  }

  function pushCandidate(list, key, text, bbox, imgW, imgH) {
    if (!bbox) return;
    var pad = Math.max(2, Math.round((bbox.y1 - bbox.y0) * 0.18));
    var rect = clampRect(
      bbox.x0 - pad,
      bbox.y0 - pad,
      (bbox.x1 - bbox.x0) + pad * 2,
      (bbox.y1 - bbox.y0) + pad * 2,
      imgW,
      imgH
    );
    if (!rect) return;

    var clean = String(text || '').replace(/\s+/g, '');
    if (!clean) return;

    // 同类候选若高度重叠，只保留一个
    for (var i = 0; i < list.length; i++) {
      if (list[i].key === key && overlapRatio(list[i].rect, rect) > 0.5) return;
    }

    list.push({
      id: 'c' + list.length,
      key: key,
      category: KEY_LABEL[key],
      text: clean,
      rect: rect,
      checked: true
    });
  }

  // 从行集合中提取候选字段（坐标为原图像素）
  function extractCandidates(lines, imgW, imgH) {
    var out = [];
    if (!lines || !lines.length || !imgW || !imgH) return out;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var labels = findLabels(line.compact);

      for (var j = 0; j < labels.length; j++) {
        var lab = labels[j];

        // 叙述句中的「取件码」「验证码」不参与识别
        if ((lab.key === 'pickup' || lab.key === 'code') && hasNarrativeBefore(line.compact, lab.start)) {
          continue;
        }

        var limit = (j + 1 < labels.length) ? labels[j + 1].start : line.compact.length;
        var range = trimRange(line.compact, lab.end, limit);
        var picked = null;

        if (range.end > range.start) {
          picked = refineValue(lab.key, line, range.start, range.end);
        } else {
          var next = findNeighborLine(lines, line);
          if (next) {
            var nextLabels = findLabels(next.compact);
            var lead = trimRange(next.compact, 0, next.compact.length);
            var end = nextLabels.length ? nextLabels[0].start : next.compact.length;
            var nextRange = trimRange(next.compact, lead.start, end);
            if (nextRange.end > nextRange.start) {
              picked = refineValue(lab.key, next, nextRange.start, nextRange.end);
            }
          }
        }

        if (picked) {
          pushCandidate(out, lab.key, picked.text, picked.rect, imgW, imgH);
        }
      }

      // 不依赖标签，直接识别手机号
      var phones = findPhones(line);
      for (var k = 0; k < phones.length; k++) {
        pushCandidate(out, 'phone', phones[k].text, phones[k].rect, imgW, imgH);
      }
    }

    out.sort(function (a, b) {
      return (KEY_ORDER[a.key] - KEY_ORDER[b.key]) ||
        (a.rect.y - b.rect.y) || (a.rect.x - b.rect.x);
    });
    return out;
  }

  return {
    version: TESSERACT_VERSION,
    qrVersion: ZXING_VERSION,
    languages: LANGS,
    isAvailable: isAvailable,
    isQRAvailable: isQRAvailable,
    scan: scan,
    cancel: cancel
  };
});
