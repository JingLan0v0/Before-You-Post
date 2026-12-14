'use strict';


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

  var ZXING_VERSION = '3.1.8';

  function vendorUrl(rel) {
    if (typeof document !== 'undefined' && document.baseURI) {
      return new URL(rel, document.baseURI).href;
    }
    return rel;
  }

  var workerPath = vendorUrl('vendor/tesseract/worker.min.js');
  var corePath = vendorUrl('vendor/tesseract-core/');
  var langPath = vendorUrl('vendor/tessdata/');
  var zxingDir = vendorUrl('vendor/zxing/');

  var worker = null;
  var workerPromise = null;
  var workerGen = 0;
  var scanSeq = 0;
  var busy = false;
  var progressHandler = null;

  var qrReady = null;
  var qrSeq = 0;
  var qrInitErr = null;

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

  function scan(canvas, opts) {
    opts = opts || {};
    var mySeq = ++scanSeq;
    var myQrSeq = ++qrSeq;
    progressHandler = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    busy = true;

    var tesseractOk = false;
    var qrOk = false;
    var barOk = false;
    var qrCount = 0;
    var barCount = 0;
    var textErr = null;
    var qrErr = null;
    var barErr = null;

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

    var qrP;
    if (isQRAvailable()) {
      qrP = ensureQR().then(function () {
        if (mySeq !== scanSeq || myQrSeq !== qrSeq) return { candidates: [], qrOk: true, barOk: true };
        return runQRNow(canvas, myQrSeq);
      }).then(function (res) {
        if (mySeq !== scanSeq) return { candidates: [], qrOk: true, barOk: true };
        // res = { candidates, qrOk, qrErr, barOk, barErr }
        qrOk = res.qrOk !== false;
        barOk = res.barOk !== false;
        if (res.qrErr) qrErr = res.qrErr;
        if (res.barErr) barErr = res.barErr;
        return res;
      }).catch(function (err) {
        qrErr = err instanceof Error ? err : new Error(String(err));
        return { candidates: [], qrOk: false, qrErr: qrErr, barOk: false, barErr: qrErr };
      });
    } else {
      qrP = Promise.resolve({ candidates: [], qrOk: false, barOk: false });
      qrErr = new Error('ZXingWASM 未加载');
      barErr = new Error('ZXingWASM 未加载');
    }

    return Promise.allSettled([tesseractP, qrP]).then(function (settled) {
      if (mySeq !== scanSeq) return { stale: true };
      busy = false;

      var tessRes = settled && settled[0] && settled[0].status === 'fulfilled' ? settled[0].value : null;
      var qrRes = settled && settled[1] && settled[1].status === 'fulfilled' ? settled[1].value : { candidates: [] };

      var data = tessRes && tessRes.data ? tessRes.data : {};
      var lines = tesseractOk ? buildLines(data.blocks) : [];
      var ocrCandidates = tesseractOk ? extractCandidates(lines, canvas.width, canvas.height) : [];

      var qrCandidates = (qrRes && Array.isArray(qrRes.candidates)) ? qrRes.candidates : [];
      for (var i = 0; i < qrCandidates.length; i++) {
        if (qrCandidates[i].isQR) qrCount++;
        if (qrCandidates[i].isBarcode) barCount++;
      }

      for (var i = 0; i < ocrCandidates.length; i++) {
        if (ocrCandidates[i].id == null) {
          ocrCandidates[i].id = 'c' + i;
        }
      }

      var allCandidates = ocrCandidates.concat(qrCandidates);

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
        barOk: barOk,
        barCount: barCount,
        barErr: barErr ? String(barErr.message || barErr) : null,
        qrVersion: ZXING_VERSION
      };
    }).catch(function (err) {
      if (mySeq !== scanSeq) return { stale: true };
      busy = false;
      textErr = err instanceof Error ? err : new Error(String(err));
      return {
        stale: false, text: '', lines: [], candidates: [],
        version: TESSERACT_VERSION,
        textOk: false, textErr: textErr.message,
        qrOk: false, qrCount: 0, qrErr: null,
        barOk: false, barCount: 0, barErr: null,
        qrVersion: ZXING_VERSION
      };
    });
  }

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

  function isQRAvailable() {
    return !!(root && root.ZXingWASM && typeof root.ZXingWASM.prepareZXingModule === 'function');
  }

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
      if (ret && typeof ret.then === 'function') {
        qrReady = ret.then(function () { return null; }).catch(function (err) {
          qrInitErr = err instanceof Error ? err : new Error(String(err));
          throw err;
        });
      } else {
        qrReady = Promise.resolve(null);
      }
    } catch (e) {
      qrInitErr = e instanceof Error ? e : new Error(String(e));
      qrReady = Promise.reject(qrInitErr);
    }
    return qrReady;
  }

  function positionToRect(result, w, h) {
    if (!result) return null;
    var pos = result.position;
    var pts = [];
    if (pos.topLeft) pts.push(pos.topLeft);
    if (pos.topRight) pts.push(pos.topRight);
    if (pos.bottomRight) pts.push(pos.bottomRight);
    if (pos.bottomLeft) pts.push(pos.bottomLeft);
    if (pos.start) pts.push(pos.start);
    if (pos.end) pts.push(pos.end);

    var xs = [], ys = [];
    for (var i = 0; i < pts.length; i++) {
      var px = Number(pts[i].x);
      var py = Number(pts[i].y);
      if (isFinite(px) && isFinite(py)) {
        xs.push(px); ys.push(py);
      }
    }
    if (!xs.length) return null;

    var x0 = Math.min.apply(null, xs);
    var x1 = Math.max.apply(null, xs);
    var y0 = Math.min.apply(null, ys);
    var y1 = Math.max.apply(null, ys);

    if (pts.length <= 2) {
      var dx = Math.max(1, x1 - x0);
      var dy = Math.max(1, y1 - y0);
      var thickness = Math.max(12, Math.round(Math.hypot(dx, dy) * 0.3));
      if (dx >= dy) {
        y0 -= thickness / 2;
        y1 += thickness / 2;
      } else {
        x0 -= thickness / 2;
        x1 += thickness / 2;
      }
    }

    var ww = x1 - x0;
    var hh = y1 - y0;
    if (ww < 2 || hh < 2) return null;

    var shortEdge = Math.min(ww, hh);
    var pad = Math.min(20, Math.max(2, Math.round(shortEdge * 0.15)));
    x0 = Math.max(0, Math.floor(x0 - pad));
    y0 = Math.max(0, Math.floor(y0 - pad));
    x1 = Math.min(w, Math.ceil(x1 + pad));
    y1 = Math.min(h, Math.ceil(y1 + pad));
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }

  /**
   * 对一维码的 rect 做条纹边界修正。
   * 用户明确要求：
   *   1) 以 ZXing 定位到的扫描位置为**锚点**，
   *   2) 沿与该位置**连续的条纹**扩展，
   *   3) 调整后的矩形必须**仍覆盖原扫码位置**，
   *   4) 无法确认边界时**放弃修正**（由调用方在原位置提示用户手动补框）。
   *
   * 具体做法：
   *   a. 在 rect 的 x 覆盖范围内对 ImageData 做 y 方向投影，得到每行黑色像素数；
   *   b. 找出所有黑色像素比例超过阈值的**连续条纹段**（gap≥GAP_ROWS 视为不同段）；
   *   c. 选中 **包含锚点（rect 中心 y）** 的那个段；
   *   d. 在该段上下各加 5px 安全边界，作为修正后的 rect y 范围；
   *   e. 如果修正后 rect 不再覆盖**整个 ZXing 原 bbox**，放弃（返回原 rect）。
   * 这样就不会把相邻的深灰图形/面板/其他暗色区域合并进来。
   */
  function refineBarcodeRect(pos, rect, imageData, w, h) {
    if (!rect || !imageData) return rect;

    var sx = imageData.width;
    var sy = imageData.height;
    var data = imageData.data;

    // 扫描范围：rect 的 x 范围 + 左右各 10% 扩张
    var x0 = Math.max(0, rect.x);
    var x1 = Math.min(sx, rect.x + rect.width);
    var xPad = Math.round((x1 - x0) * 0.1);
    var scanX0 = Math.max(0, x0 - xPad);
    var scanX1 = Math.min(sx, x1 + xPad);
    var scanW = scanX1 - scanX0;

    if (scanW < 5) return rect;

    var BLACK_RATIO = 0.02;    // 一行里至少 2% 黑色才算条码行
    var MIN_CONSECUTIVE = 3;   // 至少连续 3 行才算条纹
    var GAP_ROWS = 15;         // 15 行以上全白视为不同条纹段（隔离深灰面板）
    var PAD = 10;              // 段外安全边界（遮盖框 canvas 下边界为 exclusive，
                               // 需留足余量避免漏掉旋转条码的锥形尾部）

    // 锚点：ZXing bbox 的 y 中心（必须落在最终 rect 内）
    var anchorY = rect.y + rect.height / 2;
    // 原 ZXing bbox 的 y 范围
    var origY0 = rect.y;
    var origY1 = rect.y + rect.height;

    // 核心：用给定 THRESHOLD 找条纹段
    function findSegs(THRESHOLD) {
      // 对每一行算黑色像素数
      var rowBlack = new Array(sy);
      for (var py = 0; py < sy; py++) {
        var count = 0;
        for (var px = scanX0; px < scanX1; px++) {
          var idx = (py * sx + px) * 4;
          var gray = (data[idx] + data[idx + 1] + data[idx + 2]) / 3;
          if (gray < THRESHOLD) count++;
        }
        rowBlack[py] = count;
      }

      var segs = [];
      var inSeg = false;
      var gapCount = 0;
      var segStart = 0, segEnd = 0;
      for (var y = 0; y < sy; y++) {
        var isBarRow = (rowBlack[y] / scanW) >= BLACK_RATIO;
        if (isBarRow) {
          if (!inSeg) { inSeg = true; segStart = y; gapCount = 0; }
          segEnd = y; gapCount = 0;
        } else {
          if (inSeg) {
            gapCount++;
            if (gapCount >= GAP_ROWS) {
              if (segEnd - segStart + 1 >= MIN_CONSECUTIVE) {
                segs.push({ start: segStart, end: segEnd });
              }
              inSeg = false; gapCount = 0;
            }
          }
        }
      }
      if (inSeg && segEnd - segStart + 1 >= MIN_CONSECUTIVE) {
        segs.push({ start: segStart, end: segEnd });
      }
      return segs;
    }

    // 两档回退：先用严格阈值 180（保护深灰 panel 等真实暗色），
    // segs 为空则放宽到 220（让浅色条纹 light-205 级也能被识别）
    var segs = findSegs(180);
    if (!segs.length) segs = findSegs(220);

    // 选包含锚点 anchorY 的段；否则选重叠面积最大的段
    var chosen = null;
    for (var s = 0; s < segs.length; s++) {
      var seg = segs[s];
      if (anchorY >= seg.start && anchorY <= seg.end) { chosen = seg; break; }
    }
    if (!chosen) {
      var bestOverlap = 0;
      for (var s2 = 0; s2 < segs.length; s2++) {
        var seg2 = segs[s2];
        var ov = Math.max(0, Math.min(seg2.end + PAD, origY1) - Math.max(seg2.start - PAD, origY0));
        if (ov > bestOverlap) { bestOverlap = ov; chosen = seg2; }
      }
    }

    // 找不到可信条纹范围 → 放弃修正，标记 uncertain
    if (!chosen) return { rect: rect, uncertain: true };

    // 新 rect y = 原 ZXing bbox ∪ (chosen 段 ± PAD + 1 行保险)
    var chosenY0 = Math.max(0, chosen.start - PAD);
    var chosenY1 = Math.min(sy, chosen.end + PAD + 2); // +2 让 ceil 多 1 行保险
    var newY0 = Math.min(origY0, chosenY0);
    var newY1 = Math.max(origY1, chosenY1);
    newY0 = Math.max(0, newY0);
    newY1 = Math.min(sy, newY1);

    var newHeight = newY1 - newY0;
    if (newHeight < rect.height * 0.5) {
      // 修正后反而更矮 → 放弃，标记 uncertain
      return { rect: rect, uncertain: true };
    }

    return {
      rect: { x: rect.x, y: newY0, width: rect.width, height: newHeight },
      uncertain: false
    };
  }

  function classifyBarcode(result) {
    var fmt = String((result && (result.format || result.symbology)) || '');
    if (/QRCode|DataMatrix|Aztec|PDF417/i.test(fmt)) {
      return 'qr';
    }
    return 'bar';
  }

  function runQRNow(canvas, mySeq) {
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

    var read = root.ZXingWASM.readBarcodes;
    if (typeof read !== 'function') {
      throw new Error('ZXingWASM.readBarcodes 不可用');
    }

    var optsQR = { formats: ['QRCode'], tryHarder: true, maxNumberOfSymbols: 10 };
    var optsBar = { formats: ['Code128', 'Code39', 'ITF'], tryHarder: true, maxNumberOfSymbols: 20 };

    return Promise.allSettled([
      read(imageData, optsQR),
      read(imageData, optsBar)
    ]).then(function (settled) {
      if (mySeq !== qrSeq) return { candidates: [], qrOk: true, qrErr: null, barOk: true, barErr: null };

      var qrSettled = settled[0] || { status: 'rejected', reason: new Error('QR 未扫') };
      var barSettled = settled[1] || { status: 'rejected', reason: new Error('Bar 未扫') };

      var qrOk = qrSettled.status === 'fulfilled';
      var barOk = barSettled.status === 'fulfilled';
      var qrErr = qrOk ? null : (qrSettled.reason instanceof Error ? qrSettled.reason : new Error(String(qrSettled.reason)));
      var barErr = barOk ? null : (barSettled.reason instanceof Error ? barSettled.reason : new Error(String(barSettled.reason)));

      var qrResults = qrOk ? (Array.isArray(qrSettled.value) ? qrSettled.value : []) : [];
      var barResults = barOk ? (Array.isArray(barSettled.value) ? barSettled.value : []) : [];

      var out = [];
      var idx = 0;

      // 先处理 QR 结果
      for (var i = 0; i < qrResults.length; i++) {
        var r = qrResults[i];
        if (!r) continue;
        var kind = classifyBarcode(r);
        var rect = positionToRect(r, w, h);
        if (!rect || rect.width < 2 || rect.height < 2) continue;

        out.push({
          id: 'qr' + idx++,
          key: kind,
          category: '二维码',
          text: '',
          isQR: true,
          isBarcode: false,
          rect: rect,
          checked: true
        });
      }

      // 再处理条形码结果（独立去重）
      for (var j = 0; j < barResults.length; j++) {
        var br = barResults[j];
        if (!br) continue;
        var kindB = classifyBarcode(br);
        var rectB = positionToRect(br, w, h);
        if (!rectB || rectB.width < 2 || rectB.height < 2) continue;

        // 条纹边界修正：返回 { rect, uncertain }
        var refined = refineBarcodeRect(br.position, rectB, imageData, w, h);
        rectB = refined.rect;
        var uncertainB = !!refined.uncertain;

        // 去重：和已有候选 IoU > 85% 的跳过
        var dup = false;
        for (var k = 0; k < out.length; k++) {
          var o = out[k].rect;
          var ovW = Math.max(0, Math.min(o.x + o.width, rectB.x + rectB.width) - Math.max(o.x, rectB.x));
          var ovH = Math.max(0, Math.min(o.y + o.height, rectB.y + rectB.height) - Math.max(o.y, rectB.y));
          var area = o.width * o.height;
          if (area > 0 && (ovW * ovH) / area > 0.85) { dup = true; break; }
        }
        if (dup) continue;

        out.push({
          id: 'bar' + idx++,
          key: kindB,
          category: '条形码',
          text: '',
          isQR: false,
          isBarcode: true,
          rect: rectB,
          uncertain: uncertainB,
          checked: false // 条形码默认不勾选
        });
      }

      return { candidates: out, qrOk: qrOk, qrErr: qrErr, barOk: barOk, barErr: barErr };
    });
  }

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

  function findNeighborLine(lines, line) {
    var lh = line.height || 1;
    var lineWidth = Math.max(1, line.bbox.x1 - line.bbox.x0);

    var bestRight = null;
    var bestRightGap = Infinity;

    for (var i = 0; i < lines.length; i++) {
      var other = lines[i];
      if (other === line) continue;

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

  var NARRATIVE_RE = /请勿|切勿|不要|勿|泄露|泄漏|告知|转发|分享|告诉|妥善保管|保管|注意|出示|输入|查看/;

  var STATUS_WORD_RE = /^(暂未生成|待生成|尚未生成|已失效|未生成|已过期|已使用|暂无|未填写|待提供|未绑定|未开通|未设置|无)/;

  var ORDINARY_LABEL_RE = /^(日期|时间|金额|价格|运费|合计|总计|小计|应付|实付|付款|下单时间|下单日期|创建时间|订单时间|发货时间|支付时间|交易时间)/;

  var DATE_START_RE = /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{4}年\d{1,2}月\d{1,2}日?)/;
  var TIME_START_RE = /^\d{1,2}[:：]\d{2}/;
  var AMOUNT_START_RE = /^[¥￥$]?\d+[.,]\d{1,2}/;

  function hasNarrativeBefore(compact, pos) {
    return NARRATIVE_RE.test(compact.slice(Math.max(0, pos - 8), pos));
  }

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

  var NICKNAME_TIME_PREFIX_RE = /(?:昨天|今天|刚刚|星期[一二三四五六日天]?|礼拜[一二三四五六日天]?)(?=\d{1,2}[:：])/;
  var NICKNAME_STOP_RE = /\d{1,2}[:：]\d{2}(?:[:：]\d{2})?|[¥￥$]|\d{4}[-/.年]/;

  function refineValue(key, line, start, end) {
    var segment = line.compact.slice(start, end);

    if (key === 'pickup' || key === 'code') {
      var value = segment.replace(/^[\s:：]+/, '');

      if (STATUS_WORD_RE.test(value)) return null;

      if (ORDINARY_LABEL_RE.test(value)) return null;

      if (DATE_START_RE.test(value) || TIME_START_RE.test(value) || AMOUNT_START_RE.test(value)) return null;
    }

    if (key === 'payaccount' || key === 'recvaccount') {
      var pTrim = 0;
      while (pTrim < segment.length && /^[\s:：]+$/.test(segment.charAt(pTrim))) pTrim++;
      var pValue = segment.slice(pTrim);

      if (STATUS_WORD_RE.test(pValue)) return null;

      if (ORDINARY_LABEL_RE.test(pValue)) return null;
      if (DATE_START_RE.test(pValue) || TIME_START_RE.test(pValue) || AMOUNT_START_RE.test(pValue)) return null;

      var pOrd = pValue.search(/(?:付款时间|收款时间|付款日期|收款日期|付款金额|收款金额|金额|¥|￥|日期|时间)/);
      if (pOrd >= 0) {
        segment = segment.slice(0, pTrim + pOrd);
        end = start + segment.length;
      }
    }

    if (key === 'nickname') {
      var trimL = 0;
      while (trimL < segment.length && /^[\s:：]+$/.test(segment.charAt(trimL))) trimL++;
      segment = segment.slice(trimL);
      start += trimL;

      var prefStop = -1;
      var prefRe = new RegExp(NICKNAME_TIME_PREFIX_RE.source + '|' + NICKNAME_STOP_RE.source, 'g');
      var pm;
      while ((pm = prefRe.exec(segment))) {
        prefStop = pm.index;
        break;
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

  function extractCandidates(lines, imgW, imgH) {
    var out = [];
    if (!lines || !lines.length || !imgW || !imgH) return out;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var labels = findLabels(line.compact);

      for (var j = 0; j < labels.length; j++) {
        var lab = labels[j];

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
