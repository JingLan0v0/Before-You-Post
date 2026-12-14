'use strict';


(function () {
  var MAX_SIDE = 8192;
  var MAX_PIXELS = 24000000;

  var SUPPORTED_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'avif', 'heic', 'heif'];
  var SUPPORTED_MIMES = {
    'image/png': 1,
    'image/jpeg': 1,
    'image/webp': 1,
    'image/bmp': 1,
    'image/avif': 1,
    'image/heic': 1,
    'image/heif': 1,
    'image/heic-sequence': 1,
    'image/heif-sequence': 1
  };
  var MIME_TO_MAGIC = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/bmp': 'bmp',
    'image/avif': 'avif',
    'image/heic': 'heif',
    'image/heif': 'heif',
    'image/heic-sequence': 'heif',
    'image/heif-sequence': 'heif'
  };
  var KNOWN_UNSUPPORTED_EXTS = ['tiff', 'gif'];

  var ACCEPT_ATTR = 'image/png,image/jpeg,image/webp,image/bmp,image/avif,image/heic,image/heif,.png,.jpg,.jpeg,.webp,.bmp,.avif,.heic,.heif';

  var canvas = document.getElementById('canvas');
  var ctx = canvas.getContext('2d');
  var dropZone = document.getElementById('dropZone');
  var emptyState = document.getElementById('emptyState');
  var dragOverlay = document.getElementById('dragOverlay');
  var selectBtn = document.getElementById('selectBtn');
  var changeBtn = document.getElementById('changeBtn');
  var exportBtn = document.getElementById('exportBtn');
  var fileInput = document.getElementById('fileInput');
  var fileNameEl = document.getElementById('fileName');
  var fileSizeEl = document.getElementById('fileSize');
  var maskCountEl = document.getElementById('maskCount');
  var statusEl = document.getElementById('status');
  var candidateCountEl = document.getElementById('candidateCount');
  var candidateListEl = document.getElementById('candidateList');
  var ocrProgressEl = document.getElementById('ocrProgress');
  var applyBtn = document.getElementById('applyBtn');
  var autoHintEl = document.getElementById('autoHint');
  var exportHintEl = document.getElementById('exportHint');
  var selectToolBtn = document.getElementById('selectTool');
  var eraseToolBtn = document.getElementById('eraseTool');
  var imageErrorEl = document.getElementById('imageError');
  var mobileBar = document.getElementById('mobileBar');
  var actionsEl = exportBtn.parentNode;
  var autoSectionEl = applyBtn.parentNode;
  var exportBtnHomeNext = exportBtn.nextSibling;
  var exportHintHomeNext = exportHintEl.nextSibling;
  var applyBtnHomeNext = applyBtn.nextSibling;
  var mobileQuery = window.matchMedia('(max-width: 760px)');

  var sourceCanvas = document.createElement('canvas');
  var sourceCtx = sourceCanvas.getContext('2d');

  var hasImage = false;
  var imageInfo = { name: '', width: 0, height: 0 };
  var masks = [];
  var importSeq = 0;
  var candidates = [];
  var scanToken = 0;
  var ocrState = 'idle';
  var uncertainBarSaved = 0; // 遮盖应用后仍保留的不确定条码数，换图清零

  var drawing = false;
  var activePointerId = null;
  var startPoint = null;
  var draft = null;

  var tool = 'select';
  var erasePointerId = null;
  var eraseStartClient = null;
  var eraseTolerance = 4;
  var eraseMoved = false;

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  function setStatus(msg, type) {
    statusEl.textContent = msg || '';
    statusEl.classList.remove('is-success', 'is-error', 'is-warn', 'is-info');
    if (type === 'success') statusEl.classList.add('is-success');
    else if (type === 'error') statusEl.classList.add('is-error');
    else if (type === 'warn') statusEl.classList.add('is-warn');
    else if (type === 'info') statusEl.classList.add('is-info');
  }

  function showImageError(msg) {
    imageErrorEl.textContent = msg;
    imageErrorEl.hidden = false;
  }

  function hideImageError() {
    imageErrorEl.textContent = '';
    imageErrorEl.hidden = true;
  }

  function failImport(message) {
    showImageError(message);
    setStatus(message, 'error');
  }

  function checkedCount() {
    var n = 0;
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i].checked) n++;
    }
    return n;
  }

  function canExport() {
    var pending = checkedCount();

    if (!hasImage) {
      return { ok: false, reason: '请先导入图片' };
    }
    if (ocrState === 'scanning') {
      return { ok: false, reason: '自动识别进行中，完成后再导出' };
    }
    if (masks.length === 0 && pending > 0) {
      return { ok: false, reason: '请先应用已勾选的 ' + pending + ' 个识别框，或手动框选遮盖' };
    }
    if (masks.length === 0) {
      return {
        ok: false,
        reason: (ocrState === 'error' || ocrState === 'unavailable')
          ? '自动识别未完成，请手动框选需要遮盖的内容'
          : '请先添加遮盖（识别框或手动框选）'
      };
    }
    if (pending > 0) {
      return { ok: false, reason: '还有 ' + pending + ' 个已勾选的识别框未应用，请先「一键打码」或取消勾选' };
    }
    return { ok: true, reason: '' };
  }

  function syncLayout() {
    var mobile = mobileQuery.matches;
    document.body.classList.toggle('has-image', hasImage);

    if (mobile && hasImage) {
      if (exportHintEl.parentNode !== mobileBar) {
        mobileBar.appendChild(exportHintEl);
        mobileBar.appendChild(exportBtn);
        mobileBar.appendChild(applyBtn);
      }
      mobileBar.hidden = false;
      document.body.style.paddingBottom = mobileBar.offsetHeight + 'px';
    } else {
      if (exportHintEl.parentNode === mobileBar) {
        actionsEl.insertBefore(exportHintEl, exportHintHomeNext);
        actionsEl.insertBefore(exportBtn, exportBtnHomeNext);
        autoSectionEl.insertBefore(applyBtn, applyBtnHomeNext);
      }
      mobileBar.hidden = true;
      document.body.style.paddingBottom = '';
    }
  }

  function updateUI() {
    emptyState.hidden = hasImage;
    changeBtn.hidden = !hasImage;
    canvas.classList.toggle('has-image', hasImage);

    if (hasImage) {
      fileNameEl.textContent = imageInfo.name;
      fileSizeEl.textContent = imageInfo.width + ' × ' + imageInfo.height + ' 像素';
    } else {
      fileNameEl.textContent = '—';
      fileSizeEl.textContent = '—';
    }
    var checked = checkedCount();
    var gate = canExport();

    maskCountEl.textContent = String(masks.length);
    candidateCountEl.textContent = candidates.length ? (checked + ' / ' + candidates.length) : '—';
    exportBtn.disabled = !gate.ok;
    exportBtn.title = gate.ok ? '导出已打码的 PNG' : gate.reason;
    applyBtn.disabled = !hasImage || checked === 0;

    eraseToolBtn.disabled = masks.length === 0;
    if (masks.length === 0 && tool === 'erase') setTool('select');

    if (!hasImage || gate.ok) {
      exportHintEl.hidden = true;
      exportHintEl.textContent = '';
    } else {
      exportHintEl.hidden = false;
      exportHintEl.textContent = gate.reason;
    }

    syncLayout();
  }

  function drawMask(targetCtx, m) {
    targetCtx.fillStyle = '#000000';
    targetCtx.fillRect(m.x, m.y, m.width, m.height);
  }

  function setTool(next) {
    if (next === 'erase' && masks.length === 0) next = 'select';
    tool = next;
    selectToolBtn.setAttribute('aria-pressed', tool === 'select' ? 'true' : 'false');
    eraseToolBtn.setAttribute('aria-pressed', tool === 'erase' ? 'true' : 'false');
    canvas.classList.toggle('is-erasing', tool === 'erase');
  }

  function eraseAt(p) {
    for (var i = masks.length - 1; i >= 0; i--) {
      var m = masks[i];
      if (p.x >= m.x && p.x <= m.x + m.width && p.y >= m.y && p.y <= m.y + m.height) {
        masks.splice(i, 1);
        if (masks.length === 0) setTool('select');
        updateUI();
        redraw();
        setStatus(
          masks.length ? '已删除 1 处遮盖，还剩 ' + masks.length + ' 处' : '已删除最后 1 处遮盖',
          'success'
        );
        return;
      }
    }
  }

  function redraw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!hasImage) return;

    ctx.drawImage(sourceCanvas, 0, 0);

    for (var i = 0; i < masks.length; i++) {
      drawMask(ctx, masks[i]);
    }

    drawCandidates();

    if (draft) {
      ctx.fillStyle = 'rgba(47, 91, 81, 0.45)';
      ctx.fillRect(draft.x, draft.y, draft.width, draft.height);
      ctx.strokeStyle = '#2F5B51';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(draft.x + 0.5, draft.y + 0.5, draft.width - 1, draft.height - 1);
    }
  }

  function drawCandidates() {
    if (!candidates.length) return;

    var k = Math.max(1, canvas.width / 900);
    ctx.save();
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      var r = c.rect;

      ctx.setLineDash(c.checked ? [] : [6 * k, 4 * k]);
      ctx.lineWidth = 2 * k;
      ctx.strokeStyle = c.checked ? '#2F5B51' : 'rgba(47, 91, 81, 0.55)';
      ctx.strokeRect(r.x, r.y, Math.max(1, r.width), Math.max(1, r.height));
      ctx.setLineDash([]);

      var fontSize = Math.max(12, Math.round(13 * k));
      ctx.font = fontSize + 'px -apple-system, "Microsoft YaHei", sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';

      var tw = ctx.measureText(c.category).width + 8 * k;
      var th = fontSize + 6 * k;
      var tx = r.x;
      var ty = r.y - th - 2 * k;
      if (ty < 0) ty = r.y + 2 * k;

      ctx.fillStyle = c.checked ? 'rgba(47, 91, 81, 0.92)' : 'rgba(47, 91, 81, 0.6)';
      ctx.fillRect(tx, ty, tw, th);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(c.category, tx + 4 * k, ty + th / 2);
    }
    ctx.restore();
  }

  function loadImage(url) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        resolve(img);
      };
      img.onerror = function () {
        reject(new Error('load error'));
      };
      img.src = url;
    });
  }

  function openFilePicker() {
    fileInput.value = '';
    fileInput.click();
  }

  function extOf(name) {
    if (!name) return '';
    var dot = name.lastIndexOf('.');
    if (dot < 0) return '';
    return name.slice(dot + 1).toLowerCase();
  }

  async function checkMagicBytes(file, ext) {
    var PRE = 32;
    var head;
    try {
      head = await file.slice(0, PRE).arrayBuffer();
    } catch (e) {
      return { ok: false, unreadable: true };
    }
    var b = new Uint8Array(head);

    switch (ext) {
      case 'png':
        return { ok:
          b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47
          && b[4] === 0x0D && b[5] === 0x0A && b[6] === 0x1A && b[7] === 0x0A };
      case 'jpg':
      case 'jpeg':
        return { ok: b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF };
      case 'webp':
        return { ok:
          b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
          && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50 };
      case 'bmp':
        return { ok: b[0] === 0x42 && b[1] === 0x4D };
      case 'avif':
        return await checkAvifMagic(file, b);
      case 'heif':
        return await checkHeifMagic(file, b);
      default:
        return { ok: true };
    }
  }

  async function checkAvifMagic(file, head) {
    if (head.length < 8) {
      return { ok: false, reason: '文件头太短，无法识别 ISOBMFF box' };
    }
    if (head[4] !== 0x66 || head[5] !== 0x74 || head[6] !== 0x79 || head[7] !== 0x70) {
      return { ok: false, reason: '不是 ISOBMFF (ftyp)' };
    }

    var boxSize = (head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3];
    if (boxSize === 0) {
      return { ok: false, reason: 'ftyp box size 非法 (boxSize=0)' };
    }
    if (boxSize === 1) {
      if (head.length < 16) {
        return { ok: false, reason: 'extended ftyp size 需要 16 字节文件头' };
      }
      boxSize = 0;
      for (var k = 8; k < 16; k++) boxSize = boxSize * 256 + head[k];
    }
    if (boxSize < 16) {
      return { ok: false, reason: 'ftyp box size 过小 (' + boxSize + ')' };
    }

    try {
      var fileSize = file.size || 0;
      if (fileSize > 0 && boxSize > fileSize) {
        return { ok: false, reason: 'ftyp box size=' + boxSize + ' 超出文件长度 ' + fileSize };
      }
    } catch (e) {
    }

    var data = head;
    if (boxSize > data.length) {
      var need = boxSize - data.length;
      try {
        var restBuf = await file.slice(data.length, boxSize).arrayBuffer();
        var merged = new Uint8Array(boxSize);
        merged.set(data);
        merged.set(new Uint8Array(restBuf), data.length);
        data = merged;
      } catch (e) {
        return { ok: false, unreadable: true };
      }
    }

    var major = String.fromCharCode(data[8], data[9], data[10], data[11]).toLowerCase();
    if (major === 'avif') return { ok: true };

    var brands = [major];
    for (var p = 16; p + 4 <= boxSize; p += 4) {
      var cb = String.fromCharCode(data[p], data[p+1], data[p+2], data[p+3]).toLowerCase();
      if (cb === 'avif') return { ok: true };
      if (cb === '\x00\x00\x00\x00') break;
      brands.push(cb);
    }
    return { ok: false, reason: 'ISOBMFF ftyp 不含 avif brand (brands=' + brands.join(',') + ')' };
  }

  // HEIC / HEIF 品牌集合（ISOBMFF ftyp major 或 compatible brand 命中任一即可）
  var HEIF_BRANDS = [
    'heic', 'heix', // HEIF Image Container
    'hevc', 'hevx', // HEVC
    'hev1', 'hev2', // HEVC image item
    'hvc1', 'hvc2', // HEVC item variants
    'mif1', // HEIF brand (may contain AVIF too; decoder 接管)
    'msf1'  // stereo HEIF
  ];

  async function checkHeifMagic(file, head) {
    if (head.length < 8) return { ok: false, reason: '文件头太短，无法识别 ISOBMFF box' };
    if (head[4] !== 0x66 || head[5] !== 0x74 || head[6] !== 0x79 || head[7] !== 0x70) {
      return { ok: false, reason: '不是 ISOBMFF (ftyp)' };
    }

    var boxSize = (head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3];
    if (boxSize === 0) return { ok: false, reason: 'ftyp box size 非法 (boxSize=0)' };
    if (boxSize === 1) {
      if (head.length < 16) return { ok: false, reason: 'extended ftyp size 需要 16 字节文件头' };
      boxSize = 0;
      for (var k = 8; k < 16; k++) boxSize = boxSize * 256 + head[k];
    }
    if (boxSize < 16) return { ok: false, reason: 'ftyp box size 过小 (' + boxSize + ')' };

    try {
      var fileSize = file.size || 0;
      if (fileSize > 0 && boxSize > fileSize) {
        return { ok: false, reason: 'ftyp box size=' + boxSize + ' 超出文件长度 ' + fileSize };
      }
    } catch (e) {}

    var data = head;
    if (boxSize > data.length) {
      try {
        var restBuf = await file.slice(data.length, boxSize).arrayBuffer();
        var merged = new Uint8Array(boxSize);
        merged.set(data);
        merged.set(new Uint8Array(restBuf), data.length);
        data = merged;
      } catch (e) {
        return { ok: false, unreadable: true };
      }
    }

    var major = String.fromCharCode(data[8], data[9], data[10], data[11]).toLowerCase();
    if (HEIF_BRANDS.indexOf(major) >= 0) return { ok: true };

    for (var p = 16; p + 4 <= boxSize; p += 4) {
      var cb = String.fromCharCode(data[p], data[p+1], data[p+2], data[p+3]).toLowerCase();
      if (cb === '\x00\x00\x00\x00') break;
      if (HEIF_BRANDS.indexOf(cb) >= 0) return { ok: true };
    }

    return { ok: false, reason: 'ISOBMFF ftyp 不含 HEIC/HEIF brand (major=' + major + ')' };
  }

  function checkFileFormat(file) {
    var mime = (file.type || '').toLowerCase();
    var ext = extOf(file.name);

    if (mime && mime !== 'application/octet-stream') {
      if (SUPPORTED_MIMES[mime]) {
        return { ok: true, via: 'mime', ext: MIME_TO_MAGIC[mime] };
      }
      return { ok: false, reason:
        '当前浏览器不支持这种图片格式（' + mime + '），请改用 ' + ACCEPT_LABEL };
    }

    if (ext) {
      if (KNOWN_UNSUPPORTED_EXTS.indexOf(ext) >= 0) {
        return { ok: false, reason:
          '当前版本暂不支持 .' + ext.toUpperCase() + ' 格式，请改用 ' + ACCEPT_LABEL };
      }
      if (SUPPORTED_EXTS.indexOf(ext) >= 0) {
        var magicExt = (ext === 'heic' || ext === 'heif') ? 'heif' : ext;
        return { ok: true, via: 'ext', ext: magicExt };
      }
      return { ok: false, reason:
        '不支持的图片格式（.' + ext + '），请选择 ' + ACCEPT_LABEL };
    }

    return { ok: false, reason:
      '无法识别的图片格式，请选择带扩展名的 ' + ACCEPT_LABEL + ' 文件' };
  }

  var ACCEPT_LABEL = 'PNG / JPG / WebP / BMP / AVIF / HEIC / HEIF';

  async function importFile(file) {
    if (!file) return;

    var seq = ++importSeq;

    var fmt = checkFileFormat(file);
    if (!fmt.ok) {
      failImport(fmt.reason);
      return;
    }

    var magic = await checkMagicBytes(file, fmt.ext);

    if (seq !== importSeq) return;

    if (!magic.ok) {
      if (magic.unreadable) {
        failImport('无法读取图片文件，请确认文件未损坏或权限正确');
      } else {
        failImport(
          '文件头与声明的图片格式不匹配' +
          '，请确认文件内容与扩展名一致或改用 ' + ACCEPT_LABEL +
          (magic.reason ? '（' + magic.reason + '）' : '')
        );
      }
      return;
    }

    hideImageError();

    // HEIC / HEIF 需要备用解码器
    if (fmt.ext === 'heif') {
      await importHeif(file, seq);
      return;
    }

    var url = URL.createObjectURL(file);
    var img = null;

    try {
      img = await loadImage(url);
      if (seq !== importSeq) return;

      if (!img.naturalWidth || !img.naturalHeight) {
        throw new Error('invalid size');
      }

      var w = img.naturalWidth;
      var h = img.naturalHeight;

      var tooWide = w > MAX_SIDE || h > MAX_SIDE;
      var tooManyPixels = w * h > MAX_PIXELS;
      if (tooWide || tooManyPixels) {
        var reasons = [];
        if (tooWide) reasons.push('单边不能超过 ' + MAX_SIDE + ' 像素');
        if (tooManyPixels) reasons.push('总像素不能超过 ' + (MAX_PIXELS / 10000) + ' 万');
        failImport(
          '图片尺寸过大（' + w + ' × ' + h + '，' + reasons.join('；') +
          '），请重新选择 ' + ACCEPT_LABEL
        );
        return;
      }

      if (masks.length > 0) {
        var ok = window.confirm('更换图片将清空已添加的遮盖，确定继续吗？');
        if (!ok) {
          setStatus('已取消更换，保留当前图片与遮盖');
          return;
        }
      }

      var tmpCanvas = document.createElement('canvas');
      tmpCanvas.width = w;
      tmpCanvas.height = h;
      var tmpCtx = tmpCanvas.getContext('2d');
      tmpCtx.drawImage(img, 0, 0);

      if (window.FaTuQianOcr) window.FaTuQianOcr.cancel();
      scanToken++;
      candidates = [];
      ocrState = 'idle';

      sourceCanvas = tmpCanvas;
      sourceCtx = tmpCtx;
      canvas.width = w;
      canvas.height = h;

      hasImage = true;
      imageInfo = { name: file.name, width: w, height: h };
      masks = [];
      uncertainBarSaved = 0;
      draft = null;
      drawing = false;
      activePointerId = null;
      startPoint = null;
      erasePointerId = null;
      eraseStartClient = null;
      eraseMoved = false;
      setTool('select');

      updateUI();
      redraw();
      setStatus('已载入 ' + file.name + '（' + w + ' × ' + h + '）', 'success');

      startAutoScan();
    } catch (err) {
      if (seq !== importSeq) return;
      var ext = extOf(file.name);
      var more = '';
      if (ext === 'webp' || ext === 'avif' || ext === 'bmp' || ext === 'heic' || ext === 'heif') {
        more = '，当前浏览器可能不支持这种 ' + ext.toUpperCase() + ' 编码变体';
      }
      failImport('图片无法打开（' + file.name + more + '），请改用 ' + ACCEPT_LABEL);
    } finally {
      if (url) {
        try {
          URL.revokeObjectURL(url);
        } catch (e) {
        }
      }
    }
  }

  // ---------- HEIC / HEIF 解码 ----------

  // libheif-js 模块的全局 Promise，避免并发时重复加载
  // 注意：libheif-bundle.js 暴露的是工厂函数（需要调用才能拿到 HeifDecoder 等）
  var libheifLoadPromise = null;
  var libheifNs = null; // 缓存已经调用过的 namespace

  function vendorRel(rel) {
    if (typeof document !== 'undefined' && document.baseURI) {
      return new URL(rel, document.baseURI).href;
    }
    return rel;
  }

  // 懒加载 libheif-wasm 浏览器 bundle（固定版本 1.23.7，同源加载）
  // bundle 暴露的是工厂函数；调用一次拿到 HeifDecoder / HeifImage 命名空间
  function loadLibheif() {
    if (libheifNs) return Promise.resolve(libheifNs);

    // 关键：**在途请求直接复用**，不要把尚未 settle 的 promise 清掉。
    // 人为延迟脚本加载后连续选两张 HEIC —— 应只插入一次 <script>，
    // 所有并发调用共享同一个 promise。失败后我们在 reject 回调里
    // 手动 libheifLoadPromise = null，让下一次选图能重新拉。
    if (libheifLoadPromise) return libheifLoadPromise;

    function resolveFactory(factory) {
      try {
        libheifNs = factory(); // 调用工厂拿到 namespace
        if (libheifNs && typeof libheifNs.HeifDecoder === 'function') {
          return libheifNs;
        }
      } catch (e) {
        // fall through
      }
      return null;
    }

    // 已经加载过？检查 window / 全局
    var cand = null;
    if (window.libheif) cand = window.libheif;
    else if (typeof libheif !== 'undefined') cand = libheif;

    if (cand) {
      var ns = resolveFactory(cand);
      if (ns) return Promise.resolve(ns);
      // factory 可用但调不出来 → 说明 bundle 有问题；清掉让下一次重载
      libheifNs = null;
    }

    libheifLoadPromise = new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.src = vendorRel('vendor/heif/libheif-bundle.js');
      script.async = true;
      script.onload = function () {
        // 等 bundle 执行完毕（async + load 事件应已就绪）
        setTimeout(function () {
          var factory = window.libheif || (typeof libheif !== 'undefined' ? libheif : null);
          if (!factory) {
            libheifLoadPromise = null; // 清掉挂掉的 promise，下一次可重试
            reject(new Error('libheif bundle 已加载但全局工厂函数不可用'));
            return;
          }
          var ns = resolveFactory(factory);
          if (ns) {
            // 成功，缓存已就绪；不清理 promise（后续所有调用都吃 resolve）
            resolve(ns);
          } else {
            libheifLoadPromise = null;
            reject(new Error('libheif 工厂函数调用失败或 HeifDecoder 不可用'));
          }
        }, 20);
      };
      script.onerror = function () {
        // 移除失败的 <script> DOM 节点，让下一次重试能重新 append
        try { script.remove(); } catch (e) {}
        libheifLoadPromise = null;
        reject(new Error('libheif bundle 加载失败（同源 fetch 失败）'));
      };
      document.head.appendChild(script);
    });

    return libheifLoadPromise;
  }

  async function decodeHeifViaLibheif(file) {
    var libheif = await loadLibheif();

    var buf;
    try {
      buf = await file.arrayBuffer();
    } catch (e) {
      throw new Error('无法读取 HEIC 文件内容: ' + (e && e.message || e));
    }

    var data;
    try {
      var decoder = new libheif.HeifDecoder();
      data = decoder.decode(new Uint8Array(buf));
    } catch (err) {
      throw new Error('libheif 无法解析该文件（' + (err && err.message || '未知错误') + '）');
    }

    if (!data || data.length === 0) {
      throw new Error('文件内没有可解码的图片项');
    }

    // 选主图：优先 is_primary()，否则第一张
    var primary = null;
    for (var i = 0; i < data.length; i++) {
      try {
        if (data[i].is_primary()) { primary = data[i]; break; }
      } catch (e) { /* some builds may not expose is_primary */ }
    }
    if (!primary) primary = data[0];

    var w, h;
    try {
      w = primary.get_width();
      h = primary.get_height();
    } catch (e) {
      throw new Error('无法读取 HEIC 图片尺寸');
    }

    if (!w || !h) throw new Error('HEIC 图片尺寸异常: ' + w + 'x' + h);

    // libheif 已自动应用 imir 变换，所以 canvas 直接用 w/h
    return { image: primary, width: w, height: h };
  }

  async function importHeif(file, seq) {
    var url = URL.createObjectURL(file);
    var nativeOK = false;

    // 第一档：尝试浏览器原生解码（Safari、Chrome 106+ 部分支持）
    // 用 try/finally 保证 URL 不管在哪条路径都被释放：
    //   - seq 过期 return → finally 里 revoke
    //   - 用户取消 confirm → finally 里 revoke
    //   - 尺寸超限 → finally 里 revoke
    //   - loadImage 抛错 → catch 转第二档；finally 里 revoke
    try {
      var img = await loadImage(url);
      if (seq !== importSeq) return;
      if (!img.naturalWidth || !img.naturalHeight) throw new Error('invalid size');

      var w = img.naturalWidth;
      var h = img.naturalHeight;

      if (w > MAX_SIDE || h > MAX_SIDE || w * h > MAX_PIXELS) {
        failImport(
          'HEIC 图片尺寸过大（' + w + ' × ' + h + '），请重新选择 ' + ACCEPT_LABEL
        );
        return;
      }

      if (masks.length > 0) {
        var ok = window.confirm('更换图片将清空已添加的遮盖，确定继续吗？');
        if (!ok) {
          setStatus('已取消更换，保留当前图片与遮盖');
          return;
        }
      }

      var tmpCanvas = document.createElement('canvas');
      tmpCanvas.width = w; tmpCanvas.height = h;
      var tmpCtx = tmpCanvas.getContext('2d');
      tmpCtx.drawImage(img, 0, 0);

      finishSourceImport(tmpCanvas, tmpCtx, file, w, h, seq);
      nativeOK = true;
      return;
    } catch (nativeErr) {
      // 原生解码失败 → 继续走 libheif 备用路径
      if (seq !== importSeq) return;
    } finally {
      try { URL.revokeObjectURL(url); } catch (e) {}
    }

    if (nativeOK) return; // finishSourceImport 里已处理

    // 第二档：libheif-js WASM 解码
    // 原则：解码一返回就把 primary 记进清理作用域，任何提前 return 路径 finally 都能释放
    var primary = null;
    try {
      setStatus('正在加载 HEIC 解码器…', 'info');
      var heif = await decodeHeifViaLibheif(file);
      primary = heif.image; // ★ 立即纳入 finally 清理

      if (seq !== importSeq) return;

      // 尺寸检查（libheif 返回的 w/h 已应用旋转）
      if (heif.width > MAX_SIDE || heif.height > MAX_SIDE) {
        failImport(
          'HEIC 图片单边超过 ' + MAX_SIDE + ' 像素（实际 ' + heif.width + ' × ' + heif.height + '）'
        );
        return;
      }
      if (heif.width * heif.height > MAX_PIXELS) {
        failImport(
          'HEIC 图片总像素超过 ' + (MAX_PIXELS / 10000) + ' 万（实际 ' +
          (heif.width * heif.height / 10000 | 0) + ' 万）'
        );
        return;
      }

      if (masks.length > 0) {
        var ok2 = window.confirm('更换图片将清空已添加的遮盖，确定继续吗？');
        if (!ok2) { setStatus('已取消更换，保留当前图片与遮盖'); return; }
      }

      var tmpCanvas2 = document.createElement('canvas');
      tmpCanvas2.width = heif.width;
      tmpCanvas2.height = heif.height;
      var tmpCtx2 = tmpCanvas2.getContext('2d');
      var imgData = tmpCtx2.createImageData(heif.width, heif.height);

      await new Promise(function (resolve, reject) {
        try {
          primary.display(imgData, function (displayData) {
            if (!displayData) reject(new Error('HEIC 解码输出为空'));
            else resolve();
          });
        } catch (err) { reject(err); }
      });

      tmpCtx2.putImageData(imgData, 0, 0);
      finishSourceImport(tmpCanvas2, tmpCtx2, file, heif.width, heif.height, seq);
    } catch (err) {
      if (seq !== importSeq) return;
      failImport(
        'HEIC / HEIF 文件无法打开（' + file.name + '）' +
        (err && err.message ? '：' + err.message : '') +
        '。当前浏览器对这种编码变体支持有限，或文件已损坏。'
      );
    } finally {
      // 释放 libheif 图像句柄，避免跨多次导入累积内存
      if (primary && typeof primary.free === 'function') {
        try { primary.free(); } catch (e) {}
      }
    }
  }

  // 把解码好的 tmpCanvas 接入主画布，清状态、启动扫描
  // 由原生解码分支和 libheif 分支共享
  // 必须保留 seq 竞态检查：慢速解码期间换图 → 旧结果不能覆盖新图
  function finishSourceImport(tmpCanvas, tmpCtx, file, w, h, seq) {
    if (seq !== importSeq) return;

    if (window.FaTuQianOcr) window.FaTuQianOcr.cancel();
    scanToken++;
    candidates = [];
    ocrState = 'idle';

    sourceCanvas = tmpCanvas;
    sourceCtx = tmpCtx;
    canvas.width = w;
    canvas.height = h;

    hasImage = true;
    imageInfo = { name: file.name, width: w, height: h };
    masks = [];
    uncertainBarSaved = 0;
    draft = null;
    drawing = false;
    activePointerId = null;
    startPoint = null;
    erasePointerId = null;
    eraseStartClient = null;
    eraseMoved = false;
    setTool('select');

    updateUI();
    redraw();
    setStatus('已载入 ' + file.name + '（' + w + ' × ' + h + '）', 'success');

    startAutoScan();
  }

  function toSourcePoint(clientX, clientY, clampResult) {
    var rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    var scaleX = sourceCanvas.width / rect.width;
    var scaleY = sourceCanvas.height / rect.height;
    var x = (clientX - rect.left) * scaleX;
    var y = (clientY - rect.top) * scaleY;
    if (clampResult !== false) {
      x = clamp(x, 0, sourceCanvas.width);
      y = clamp(y, 0, sourceCanvas.height);
    }
    return { x: x, y: y };
  }

  function makeRect(p0, p1) {
    var x1 = Math.floor(Math.min(p0.x, p1.x));
    var y1 = Math.floor(Math.min(p0.y, p1.y));
    var x2 = Math.ceil(Math.max(p0.x, p1.x));
    var y2 = Math.ceil(Math.max(p0.y, p1.y));
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }

  function onPointerDown(e) {
    if (!hasImage) return;
    if (!e.isPrimary) return;
    if (e.button !== undefined && e.button !== 0) return;

    var p = toSourcePoint(e.clientX, e.clientY);
    if (!p) return;

    if (tool === 'erase') {
      if (!masks.length) return;
      erasePointerId = e.pointerId;
      eraseStartClient = { x: e.clientX, y: e.clientY };
      eraseTolerance = e.pointerType === 'touch' ? 8 : 4;
      eraseMoved = false;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch (err) {
      }
      e.preventDefault();
      return;
    }

    drawing = true;
    activePointerId = e.pointerId;
    startPoint = p;
    draft = { x: p.x, y: p.y, width: 0, height: 0 };

    try {
      canvas.setPointerCapture(e.pointerId);
    } catch (err) {
    }
    e.preventDefault();
  }

  function onPointerMove(e) {
    if (erasePointerId !== null && e.pointerId === erasePointerId) {
      if (eraseStartClient) {
        var dx = e.clientX - eraseStartClient.x;
        var dy = e.clientY - eraseStartClient.y;
        if (dx * dx + dy * dy > eraseTolerance * eraseTolerance) eraseMoved = true;
      }
      e.preventDefault();
      return;
    }

    if (!drawing || e.pointerId !== activePointerId) return;
    var p = toSourcePoint(e.clientX, e.clientY);
    if (!p) return;
    draft = makeRect(startPoint, p);
    redraw();
    e.preventDefault();
  }

  function commitDrawing(end, rawEnd) {
    if (!drawing) return;
    drawing = false;
    activePointerId = null;

    if (end && rawEnd && startPoint &&
        Math.abs(rawEnd.x - startPoint.x) >= 1 &&
        Math.abs(rawEnd.y - startPoint.y) >= 1) {
      var rect = makeRect(startPoint, end);
      if (rect.width > 0 && rect.height > 0) {
        masks.push(rect);
      }
    }
    draft = null;
    startPoint = null;
    updateUI();
    redraw();
  }

  function cancelDrawing() {
    if (!drawing) return;
    drawing = false;
    activePointerId = null;
    draft = null;
    startPoint = null;
    updateUI();
    redraw();
  }

  function onPointerUp(e) {
    if (erasePointerId !== null && e.pointerId === erasePointerId) {
      var moved = eraseMoved;
      if (eraseStartClient) {
        var dx = e.clientX - eraseStartClient.x;
        var dy = e.clientY - eraseStartClient.y;
        if (dx * dx + dy * dy > eraseTolerance * eraseTolerance) moved = true;
      }

      var cr = canvas.getBoundingClientRect();
      var inside = cr.width > 0 && cr.height > 0 &&
        e.clientX >= cr.left && e.clientX <= cr.right &&
        e.clientY >= cr.top && e.clientY <= cr.bottom;

      erasePointerId = null;
      eraseStartClient = null;
      eraseMoved = false;
      eraseTolerance = 4;
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch (err) {
      }

      if (!moved && inside) {
        var p = toSourcePoint(e.clientX, e.clientY);
        if (p) eraseAt(p);
      }
      e.preventDefault();
      return;
    }

    if (e.pointerId !== activePointerId) return;
    var end = toSourcePoint(e.clientX, e.clientY);
    var rawEnd = toSourcePoint(e.clientX, e.clientY, false);
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch (err) {
    }
    commitDrawing(end, rawEnd);
    e.preventDefault();
  }

  function onPointerCancel(e) {
    if (erasePointerId !== null && e.pointerId === erasePointerId) {
      erasePointerId = null;
      eraseStartClient = null;
      eraseMoved = false;
      eraseTolerance = 4;
      return;
    }
    if (e.pointerId !== activePointerId) return;
    cancelDrawing();
  }

  function onLostPointerCapture(e) {
    if (erasePointerId !== null && e.pointerId === erasePointerId) {
      erasePointerId = null;
      eraseStartClient = null;
      eraseMoved = false;
      eraseTolerance = 4;
      return;
    }
    if (e.pointerId !== activePointerId) return;
    cancelDrawing();
  }

  function setScanState(active, text) {
    if (active) {
      ocrProgressEl.hidden = false;
      ocrProgressEl.textContent = text || '正在识别…';
    } else {
      ocrProgressEl.hidden = true;
      ocrProgressEl.textContent = '';
    }
  }

  function renderCandidates() {
    candidateListEl.innerHTML = '';
    if (!candidates.length) {
      autoHintEl.hidden = false;
      return;
    }
    autoHintEl.hidden = true;

    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      var li = document.createElement('li');
      li.className = 'candidate';
      if (c.isQR) li.classList.add('candidate-qr');

      var label = document.createElement('label');
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = c.checked;
      cb.setAttribute('data-id', c.id);
      cb.addEventListener('change', onCandidateToggle);

      var cat = document.createElement('span');
      cat.className = 'cand-cat';
      cat.textContent = c.category;

      var txt = document.createElement('span');
      txt.className = 'cand-text';
      if (c.isQR) {
        txt.textContent = '（内容已隐藏）';
      } else {
        txt.textContent = c.text || '';
        txt.title = c.text || '';
      }

      // 边界不确定标记（一维码专用）
      if (c.uncertain) {
        var warnTag = document.createElement('span');
        warnTag.className = 'cand-uncertain';
        warnTag.textContent = '边界不确定';
        warnTag.title = '条纹对比度不足或相邻暗色干扰，建议手动补框';
        li.classList.add('candidate-uncertain');
        txt.appendChild(document.createTextNode(' '));
        txt.appendChild(warnTag);
      }

      label.appendChild(cb);
      label.appendChild(cat);
      label.appendChild(txt);
      li.appendChild(label);
      candidateListEl.appendChild(li);
    }
  }

  function onCandidateToggle(e) {
    var id = e.target.getAttribute('data-id');
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i].id === id) {
        candidates[i].checked = !!e.target.checked;
        break;
      }
    }
    updateUI();
    redraw();
  }

  function startAutoScan() {
    candidates = [];
    scanToken++;
    var myToken = scanToken;
    renderCandidates();

    var ocr = window.FaTuQianOcr;
    if (!ocr) {
      ocrState = 'unavailable';
      setScanState(false);
      autoHintEl.hidden = false;
      autoHintEl.textContent = '自动识别入口未加载（请用本地 HTTP 预览），可继续手动框选遮盖。';
      setStatus('自动识别入口未加载，可手动框选遮盖。', 'error');
      updateUI();
      redraw();
      return;
    }

    ocrState = 'scanning';
    autoHintEl.hidden = true;
    setScanState(true, '准备识别…');
    updateUI();
    redraw();

    var scanCanvas = sourceCanvas;
    ocr.scan(scanCanvas, {
      onProgress: function (p) {
        if (myToken !== scanToken) return;
        var pct = Math.round((p.progress || 0) * 100);
        setScanState(true, (p.phaseZh || '识别中') + ' ' + pct + '%');
      }
    }).then(function (res) {
      if (myToken !== scanToken) return;
      setScanState(false);
      if (!res || res.stale) return;

      // 至少 OCR、QR、Bar 三路中有一路成功就标记为 done
      var anyOk = res.textOk || res.qrOk || res.barOk;
      ocrState = anyOk ? 'done' : 'error';
      candidates = res.candidates || [];
      renderCandidates();
      updateUI();
      redraw();

      var parts = [];
      var n = candidates.length;
      if (n > 0) {
        parts.push('自动识别到 ' + n + ' 处敏感信息');
      }

      // 区分「扫描失败」和「扫描完成没找到」：
      // notes 只记录**失败**情况（res.xxxOk === false 表示该路抛错），
      // res.xxxOk === true 但对应 count === 0 是正常的"扫描完成没找到"。
      var failed = [];
      if (!res.textOk) failed.push('文字识别');
      if (!res.qrOk) failed.push('二维码检测');
      if (!res.barOk) failed.push('条形码检测');

      if (!anyOk) {
        setStatus('自动识别未完成，可手动框选遮盖。', 'error');
        autoHintEl.hidden = false;
        autoHintEl.textContent = '自动识别未完成，可继续手动框选遮盖。';
        return;
      }

      if (n === 0) {
        autoHintEl.hidden = false;
        if (failed.length) {
          autoHintEl.textContent = '未识别到可自动遮盖的字段，可手动框选。（' + failed.join('、') + '未完成）';
          setStatus('未自动识别到敏感字段，可手动框选遮盖。（' + failed.join('、') + '未完成）', 'warn');
        } else {
          autoHintEl.textContent = '未识别到可自动遮盖的字段，可手动框选。';
          setStatus('未自动识别到敏感字段，可手动框选遮盖');
        }
      } else {
        var onlyBars = candidates.every(function (c) { return c.isBarcode; });
        var noChecked = candidates.every(function (c) { return !c.checked; });
        var uncBars = candidates.filter(function (c) { return c.isBarcode && c.uncertain; });
        var uncNote = '';
        if (uncBars.length) uncNote = '  注意：' + uncBars.length + '  个条形码边界不确定，请在该位置手动补框。';
        if (onlyBars && noChecked) {
          var barCount = candidates.length;
          var prefix = failed.length ? '注意：' + failed.join('、') + '未完成。' : '';
          setStatus(prefix + '识别到 ' + barCount + ' 个条形码，请勾选要遮盖的条形码后点「一键打码」。' + uncNote, 'warn');
        } else {
          var msg = parts[0] + '，确认后点「一键打码」' + uncNote;
          if (failed.length) msg += '（' + failed.join('、') + '未完成）';
          setStatus(msg, (failed.length || uncBars.length) ? 'warn' : 'success');
        }
      }
    }).catch(function (err) {
      if (myToken !== scanToken) return;
      ocrState = 'error';
      setScanState(false);
      autoHintEl.hidden = false;
      autoHintEl.textContent = '自动识别未完成，可继续手动框选遮盖并预览核对。';
      setStatus('自动识别未完成：' + ((err && err.message) || '未知错误') + '；已保留手动打码与预览核对', 'error');
      updateUI();
      redraw();
    });
  }

  function applyCandidates() {
    var picked = [];
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i].checked) picked.push(candidates[i].rect);
    }
    if (!picked.length) return;

    for (var j = 0; j < picked.length; j++) {
      masks.push({
        x: picked[j].x,
        y: picked[j].y,
        width: picked[j].width,
        height: picked[j].height
      });
    }

    // 在清空候选前，保存仍为 uncertain 的条码数（含未勾选的）
    uncertainBarSaved = 0;
    for (var k = 0; k < candidates.length; k++) {
      if (candidates[k].isBarcode && candidates[k].uncertain) uncertainBarSaved++;
    }

    candidates = [];
    renderCandidates();
    autoHintEl.hidden = false;
    var hintText = '已应用自动遮盖，可继续手动补框或导出 PNG。';
    if (uncertainBarSaved > 0) hintText += '  ' + uncertainBarSaved + '  个条形码边界不确定，请在该位置手动补框。';
    autoHintEl.textContent = hintText;
    updateUI();
    redraw();
    var baseMsg = '已加入 ' + picked.length + ' 处遮盖，可继续补框或导出 PNG';
    if (uncertainBarSaved > 0) baseMsg += '  注意：仍有 ' + uncertainBarSaved + '  个条形码边界不确定，请手动补框。';
    setStatus(baseMsg, uncertainBarSaved ? 'warn' : 'success');
  }

  function exportPng() {
    var gate = canExport();
    if (!gate.ok) {
      setStatus(gate.reason, 'error');
      return;
    }

    var out = document.createElement('canvas');
    out.width = sourceCanvas.width;
    out.height = sourceCanvas.height;
    var octx = out.getContext('2d');

    octx.drawImage(sourceCanvas, 0, 0);
    for (var i = 0; i < masks.length; i++) {
      drawMask(octx, masks[i]);
    }

    var base = imageInfo.name.replace(/\.[^.]+$/, '');
    var outName = base + '-已打码.png';

    try {
      out.toBlob(function (blob) {
        if (!blob) {
          setStatus('导出失败，未生成图片文件', 'error');
          return;
        }
        var outUrl = URL.createObjectURL(blob);

        var a = document.createElement('a');
        a.href = outUrl;
        a.download = outName;
        document.body.appendChild(a);
        a.click();
        a.remove();

        setTimeout(function () {
          try {
            URL.revokeObjectURL(outUrl);
          } catch (e) {
          }
        }, 4000);

        setStatus('已导出：' + outName, 'success');
      }, 'image/png');
    } catch (err) {
      setStatus('导出失败：' + (err && err.message ? err.message : '未知错误'), 'error');
    }
  }

  function onDragOver(e) {
    if (!e.dataTransfer) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    dragOverlay.hidden = false;
  }

  function onDragLeave(e) {
    if (dropZone.contains(e.relatedTarget)) return;
    dragOverlay.hidden = true;
  }

  function onDrop(e) {
    e.preventDefault();
    dragOverlay.hidden = true;
    if (!e.dataTransfer || !e.dataTransfer.files || e.dataTransfer.files.length === 0) return;
    importFile(e.dataTransfer.files[0]);
  }

  function init() {
    fileInput.accept = ACCEPT_ATTR;

    selectBtn.addEventListener('click', openFilePicker);
    changeBtn.addEventListener('click', openFilePicker);
    exportBtn.addEventListener('click', exportPng);
    applyBtn.addEventListener('click', applyCandidates);
    selectToolBtn.addEventListener('click', function () {
      setTool('select');
    });
    eraseToolBtn.addEventListener('click', function () {
      setTool('erase');
    });

    if (mobileQuery.addEventListener) {
      mobileQuery.addEventListener('change', syncLayout);
    } else if (mobileQuery.addListener) {
      mobileQuery.addListener(syncLayout);
    }
    window.addEventListener('resize', syncLayout);

    fileInput.addEventListener('change', function () {
      if (fileInput.files && fileInput.files.length > 0) {
        importFile(fileInput.files[0]);
      }
    });

    dropZone.addEventListener('click', function (e) {
      if (!hasImage && e.target === dropZone) {
        openFilePicker();
      }
    });

    dropZone.addEventListener('dragover', onDragOver);
    dropZone.addEventListener('dragleave', onDragLeave);
    dropZone.addEventListener('drop', onDrop);

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerCancel);
    canvas.addEventListener('lostpointercapture', onLostPointerCapture);

    renderCandidates();
    setScanState(false);
    updateUI();
    redraw();
    setStatus('请选择或拖入一张 PNG / JPEG 图片');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
