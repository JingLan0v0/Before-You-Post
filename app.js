'use strict';

/* 发图前：本地截图遮盖工具。仅导入、遮盖、导出。所有处理在浏览器内完成，不上传、不改原文件。 */

(function () {
  // ---------- 常量 ----------
  var MAX_SIDE = 8192; // 单边最大像素
  var MAX_PIXELS = 24000000; // 总像素上限（2400 万）

  // 本轮支持的图片格式：PNG / JPEG / WebP / BMP / AVIF
  // 浏览器可能在 File.type 上给出扩展名映射的 MIME，然后在真正解码时 fallback 到实际文件头对应的解码器。
  // 因此：MIME 白名单通过后，仍需用 magic bytes 文件头二次校验——防止真实 GIF 改名为 .png 被 Chromium 接受。
  var SUPPORTED_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'avif'];
  var SUPPORTED_MIMES = {
    'image/png': 1,
    'image/jpeg': 1,
    'image/webp': 1,
    'image/bmp': 1,
    'image/avif': 1
  };
  // MIME → magic 校验 ext 的映射（用于分支 A，浏览器给了 MIME 时也需要 magic 校验）
  var MIME_TO_MAGIC = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/bmp': 'bmp',
    'image/avif': 'avif'
  };
  // 明确不支持但常见的格式，用于给出原因性提示
  var KNOWN_UNSUPPORTED_EXTS = ['heic', 'heif', 'tiff', 'gif'];

  var ACCEPT_ATTR = 'image/png,image/jpeg,image/webp,image/bmp,image/avif,.png,.jpg,.jpeg,.webp,.bmp,.avif';

  // ---------- DOM ----------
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

  // ---------- 状态 ----------
  // 仅保存在内存中的源画布，存放解码后的原图
  var sourceCanvas = document.createElement('canvas');
  var sourceCtx = sourceCanvas.getContext('2d');

  var hasImage = false;
  var imageInfo = { name: '', width: 0, height: 0 };
  var masks = []; // 已确认遮盖：{x, y, width, height}
  var importSeq = 0; // 导入序号，防止较早解码覆盖较新选择
  var candidates = []; // 自动识别候选：{id, key, category, text, rect, checked}
  var scanToken = 0; // 自动识别序号，换图或重新扫描时递增
  var ocrState = 'idle'; // idle | scanning | done | error | unavailable

  // 当前正在绘制的草稿
  var drawing = false;
  var activePointerId = null;
  var startPoint = null; // {x, y} 原图坐标
  var draft = null; // {x, y, width, height}

  // 当前工具：select 框选 | erase 橡皮擦
  var tool = 'select';
  var erasePointerId = null;
  var eraseStartClient = null; // 按下时的屏幕 CSS 坐标 {x, y}
  var eraseTolerance = 4; // 屏幕 CSS 像素：鼠标 4，触摸 8
  var eraseMoved = false;

  // ---------- 工具 ----------
  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  function setStatus(msg, type) {
    statusEl.textContent = msg || '';
    statusEl.classList.remove('is-success', 'is-error');
    if (type === 'success') statusEl.classList.add('is-success');
    else if (type === 'error') statusEl.classList.add('is-error');
  }

  function showImageError(msg) {
    imageErrorEl.textContent = msg;
    imageErrorEl.hidden = false;
  }

  function hideImageError() {
    imageErrorEl.textContent = '';
    imageErrorEl.hidden = true;
  }

  // 导入失败统一入口：选图区域附近与状态栏同时显示具体原因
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

  // 统一导出条件：按钮状态和 exportPng 入口都调用这里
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

  // ---------- 响应式布局 ----------
  // 窄屏且已导入时，把现有的导出/一键打码按钮与导出提示移入底部固定栏；
  // 桌面或未导入时恢复原位置。按钮本身与事件、状态逻辑保持不变。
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
      // 精确预留底栏高度（含提示行与安全区），保证最后一项能滚到操作栏上方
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

  // ---------- UI 同步 ----------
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

    // 没有已应用的遮盖块时禁用橡皮擦，并回到框选模式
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

  // ---------- 遮盖样式：完全不透明的纯黑 ----------
  // 画布预览与 PNG 导出共用同一个绘制函数
  function drawMask(targetCtx, m) {
    targetCtx.fillStyle = '#000000';
    targetCtx.fillRect(m.x, m.y, m.width, m.height);
  }

  // ---------- 工具切换：框选 / 橡皮擦 ----------
  function setTool(next) {
    // 没有已应用的遮盖块时不能使用橡皮擦
    if (next === 'erase' && masks.length === 0) next = 'select';
    tool = next;
    selectToolBtn.setAttribute('aria-pressed', tool === 'select' ? 'true' : 'false');
    eraseToolBtn.setAttribute('aria-pressed', tool === 'erase' ? 'true' : 'false');
    canvas.classList.toggle('is-erasing', tool === 'erase');
  }

  // 从 masks 末尾（最上层）开始命中测试，只删除第一块命中的遮盖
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

  // ---------- 重绘显示画布 ----------
  function redraw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!hasImage) return;

    // 原图
    ctx.drawImage(sourceCanvas, 0, 0);

    // 已确认遮盖：低饱和灰紫色马赛克
    for (var i = 0; i < masks.length; i++) {
      drawMask(ctx, masks[i]);
    }

    // 自动识别候选框（仅显示，不写入导出）
    drawCandidates();

    // 当前草稿预览：半透明墨绿填充 + 墨绿描边（仅用于预览，不写入导出）
    if (draft) {
      ctx.fillStyle = 'rgba(47, 91, 81, 0.45)';
      ctx.fillRect(draft.x, draft.y, draft.width, draft.height);
      ctx.strokeStyle = '#2F5B51';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(draft.x + 0.5, draft.y + 0.5, draft.width - 1, draft.height - 1);
    }
  }

  // 候选框只画在显示画布上，导出时不会出现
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

  // ---------- 导入 ----------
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
    fileInput.value = ''; // 允许同一文件再次选择
    fileInput.click();
  }

  // 从文件名提取小写扩展名（不含点）
  function extOf(name) {
    if (!name) return '';
    var dot = name.lastIndexOf('.');
    if (dot < 0) return '';
    return name.slice(dot + 1).toLowerCase();
  }

  // 文件头 magic bytes 校验：按 ext 读文件头确认格式。
  // 返回 Promise<{ ok: bool; unreadable?: bool; reason?: string }>。
  // - unreadable=true 表示文件头本身无法读取（slice/arrayBuffer 抛错），
  //   调用方应走"无法读取图片文件"提示
  // - reason 在 ok=false 时给出具体原因，帮助定位
  // AVIF 分支特殊：先读 offset 0~7 拿到 ftyp box 声明长度，再读完整 box 扫 brands。
  async function checkMagicBytes(file, ext) {
    // 先读能覆盖基本 magic 的最小头（ftyp offset 0~31 足够拿 box size + 多个 brand）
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
      default:
        return { ok: true };
    }
  }

  // AVIF magic 校验（ISOBMFF ftyp box）—— 完整 box 边界驱动的精确扫描。
  // 结构：
  //   offset 0~3  = box size (uint32 big-endian)
  //   offset 4~7  = box type ('ftyp' = 0x66747970)
  //   offset 8~11 = major brand (4CC)
  //   offset 12~15 = minor version
  //   offset 16..box_size = compatible brands（每 4 字节一个）
  //   box size == 1 → offset 8~15 是 8 字节 extended size
  // 规则：major brand 或任一 compatible brand 为 'avif' → 通过。
  // 边界校验：box size 必须 ≥ 16、≤ file.size、且 box type 必须是 'ftyp'。
  async function checkAvifMagic(file, head) {
    if (head.length < 8) {
      return { ok: false, reason: '文件头太短，无法识别 ISOBMFF box' };
    }
    if (head[4] !== 0x66 || head[5] !== 0x74 || head[6] !== 0x79 || head[7] !== 0x70) {
      return { ok: false, reason: '不是 ISOBMFF (ftyp)' };
    }

    // 读 box size
    var boxSize = (head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3];
    if (boxSize === 0) {
      return { ok: false, reason: 'ftyp box size 非法 (boxSize=0)' };
    }
    if (boxSize === 1) {
      // extended size：offset 8~15 是真实 size（uint64 big-endian）
      if (head.length < 16) {
        return { ok: false, reason: 'extended ftyp size 需要 16 字节文件头' };
      }
      boxSize = 0;
      for (var k = 8; k < 16; k++) boxSize = boxSize * 256 + head[k];
    }
    if (boxSize < 16) {
      return { ok: false, reason: 'ftyp box size 过小 (' + boxSize + ')' };
    }

    // box size 不能超出文件实际长度
    try {
      var fileSize = file.size || 0;
      if (fileSize > 0 && boxSize > fileSize) {
        return { ok: false, reason: 'ftyp box size=' + boxSize + ' 超出文件长度 ' + fileSize };
      }
    } catch (e) {
      // file.size 不可用时不拦截
    }

    // 如果 boxSize > 已读的 32 字节，补读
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

    // major brand（offset 8~11）
    var major = String.fromCharCode(data[8], data[9], data[10], data[11]).toLowerCase();
    if (major === 'avif') return { ok: true };

    // 扫 compatible brands：offset 16 起，每 4 字节一个，直到 boxSize
    var brands = [major];
    for (var p = 16; p + 4 <= boxSize; p += 4) {
      var cb = String.fromCharCode(data[p], data[p+1], data[p+2], data[p+3]).toLowerCase();
      if (cb === 'avif') return { ok: true };
      if (cb === '\x00\x00\x00\x00') break;
      brands.push(cb);
    }
    return { ok: false, reason: 'ISOBMFF ftyp 不含 avif brand (brands=' + brands.join(',') + ')' };
  }

  // 判断文件格式是否属于本轮支持集合
  // 返回 { ok: bool; reason?: string; via?: 'mime' | 'ext'; ext?: string }
  // 分支规则：
  //   A. 浏览器给了有效非 generic MIME → 严格按 SUPPORTED_MIMES 查，HEIC / HEIF 也走同一条提示
  //   B. MIME 为空或 application/octet-stream → 按扩展名回退
  //   C. 无 MIME 也无扩展名 → 拒绝
  function checkFileFormat(file) {
    var mime = (file.type || '').toLowerCase();
    var ext = extOf(file.name);

    // 分支 A：浏览器已返回有效 MIME
    if (mime && mime !== 'application/octet-stream') {
      if (SUPPORTED_MIMES[mime]) {
        return { ok: true, via: 'mime', ext: MIME_TO_MAGIC[mime] };
      }
      // 明确不支持但常见的 MIME：HEIC / HEIF 统一走同一条提示
      if (mime === 'image/heic' || mime === 'image/heif' || mime === 'image/heic-sequence' || mime === 'image/heif-sequence') {
        return { ok: false, reason: '当前版本暂不支持 HEIC / HEIF' };
      }
      return { ok: false, reason:
        '当前浏览器不支持这种图片格式（' + mime + '），请改用 PNG / JPG / WebP / BMP / AVIF' };
    }

    // 分支 B：MIME 不可靠（空 或 generic），回退扩展名
    if (ext) {
      // HEIC / HEIF 无论从哪里识别到，都统一同一条提示
      if (ext === 'heic' || ext === 'heif') {
        return { ok: false, reason: '当前版本暂不支持 HEIC / HEIF' };
      }
      // 其他已知但不支持的扩展名
      if (KNOWN_UNSUPPORTED_EXTS.indexOf(ext) >= 0) {
        return { ok: false, reason:
          '当前版本暂不支持 .' + ext.toUpperCase() + ' 格式，请改用 PNG / JPG / WebP / BMP / AVIF' };
      }
      // 扩展名在支持列表里 → 通过，后续再做 magic bytes 校验
      if (SUPPORTED_EXTS.indexOf(ext) >= 0) {
        return { ok: true, via: 'ext', ext: ext };
      }
      // 扩展名完全未知
      return { ok: false, reason:
        '不支持的图片格式（.' + ext + '），请选择 PNG / JPG / WebP / BMP / AVIF' };
    }

    // 分支 C：无扩展名也无 MIME
    return { ok: false, reason:
      '无法识别的图片格式，请选择带扩展名的 PNG / JPG / WebP / BMP / AVIF 文件' };
  }

  var ACCEPT_LABEL = 'PNG / JPG / WebP / BMP / AVIF';

  async function importFile(file) {
    if (!file) return;

    // 每次收到新文件先更新导入序号，再校验类型，
    // 以防上一次还在解码的图片随后覆盖当前状态
    var seq = ++importSeq;

    // 类型校验：MIME 严格查表 + 扩展名回退。Chromium 会忽略 File.type
    // 按实际文件头选解码器，所以即使 MIME 白名单通过，仍需 magic bytes 二次校验。
    var fmt = checkFileFormat(file);
    if (!fmt.ok) {
      // checkFileFormat 本身是同步的，且序号刚递增，不会过期
      failImport(fmt.reason);
      return;
    }

    // 所有通过 checkFileFormat 的路径都做 magic bytes 文件头校验
    // （分支 A via='mime' 和分支 B via='ext' 同等待遇）
    var magic = await checkMagicBytes(file, fmt.ext);

    // ★ 顺序保护：异步操作返回后先检查序号，过期请求直接丢弃，
    // 不显示错误、不清除错误、不开始解码。保留当前编辑状态。
    if (seq !== importSeq) return;

    if (!magic.ok) {
      if (magic.unreadable) {
        // 文件头根本读不到：保留当前图片和遮盖，不显示过期错误
        failImport('无法读取图片文件，请确认文件未损坏或权限正确');
      } else {
        failImport(
          '文件头与声明的图片格式不匹配' +
          '，请确认文件内容与扩展名一致或改用 PNG / JPG / WebP / BMP / AVIF' +
          (magic.reason ? '（' + magic.reason + '）' : '')
        );
      }
      return;
    }

    // 每次开始导入先清除上一次的导入错误提示
    hideImageError();

    var url = URL.createObjectURL(file);
    var img = null;

    try {
      img = await loadImage(url);
      // 解码完成后若已有更新的导入，丢弃本次结果
      if (seq !== importSeq) return;

      if (!img.naturalWidth || !img.naturalHeight) {
        throw new Error('invalid size');
      }

      var w = img.naturalWidth;
      var h = img.naturalHeight;

      // 尺寸检查提前到更换确认与画布分配之前：
      // 超限则提示并返回，保留当前图片和已添加的遮盖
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

      // 有已绘制遮盖时，更换前先确认（此时尚未替换源图，取消即保留当前状态）
      if (masks.length > 0) {
        var ok = window.confirm('更换图片将清空已添加的遮盖，确定继续吗？');
        if (!ok) {
          setStatus('已取消更换，保留当前图片与遮盖');
          return;
        }
      }

      // 先将有效的新图绘制到临时画布，成功后再替换源图及界面状态
      var tmpCanvas = document.createElement('canvas');
      tmpCanvas.width = w;
      tmpCanvas.height = h;
      var tmpCtx = tmpCanvas.getContext('2d');
      tmpCtx.drawImage(img, 0, 0);

      // 换图：终止旧图的识别并清空旧候选，避免旧框画到新图上
      if (window.FaTuQianOcr) window.FaTuQianOcr.cancel();
      scanToken++;
      candidates = [];
      ocrState = 'idle';

      // 替换源图
      sourceCanvas = tmpCanvas;
      sourceCtx = tmpCtx;
      canvas.width = w;
      canvas.height = h;

      hasImage = true;
      imageInfo = { name: file.name, width: w, height: h };
      masks = [];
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

      // 导入成功后自动扫描
      startAutoScan();
    } catch (err) {
      if (seq !== importSeq) return;
      // 解码失败：文件本身坏了，或浏览器不支持这种编码变体（例如某些 AVIF 特性）
      // 失败时保留当前图片和已添加的遮盖
      var ext = extOf(file.name);
      var more = '';
      if (ext === 'webp' || ext === 'avif' || ext === 'bmp') {
        more = '，当前浏览器可能不支持这种 ' + ext.toUpperCase() + ' 编码变体';
      }
      failImport('图片无法打开（' + file.name + more + '），请改用 ' + ACCEPT_LABEL);
    } finally {
      // 无论成功失败，及时释放导入用 URL
      if (url) {
        try {
          URL.revokeObjectURL(url);
        } catch (e) {
          /* 忽略 */
        }
      }
    }
  }

  // ---------- 坐标映射：DOM 坐标 -> 原图坐标 ----------
  // clampResult 为 false 时返回未取整/未限制的原图坐标（用于位移判定）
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

  // 由起点和当前点生成矩形（任意方向）：floor 左上，ceil 右下
  function makeRect(p0, p1) {
    var x1 = Math.floor(Math.min(p0.x, p1.x));
    var y1 = Math.floor(Math.min(p0.y, p1.y));
    var x2 = Math.ceil(Math.max(p0.x, p1.x));
    var y2 = Math.ceil(Math.max(p0.y, p1.y));
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }

  // ---------- Pointer Events 绘制与擦除 ----------
  function onPointerDown(e) {
    if (!hasImage) return;
    if (!e.isPrimary) return;
    if (e.button !== undefined && e.button !== 0) return;

    var p = toSourcePoint(e.clientX, e.clientY);
    if (!p) return;

    // 橡皮擦：记录按下时的屏幕坐标，按指针类型设置屏幕 CSS 像素容差
    if (tool === 'erase') {
      if (!masks.length) return;
      erasePointerId = e.pointerId;
      eraseStartClient = { x: e.clientX, y: e.clientY };
      eraseTolerance = e.pointerType === 'touch' ? 8 : 4;
      eraseMoved = false;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch (err) {
        /* 忽略不支持 */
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
      /* 忽略不支持 */
    }
    e.preventDefault();
  }

  function onPointerMove(e) {
    // 橡皮擦：屏幕 CSS 像素距离超过容差即视为拖动，本次手势不能再删除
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

  // 用 pointerup 的实际坐标确认遮盖：先以未取整坐标判定两轴都至少移动 1 个原图像素，
  // 再取整生成矩形，避免单击或单轴拖动产生误遮盖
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

  // pointercancel 或意外失去指针捕获：只清理草稿，保留已有遮盖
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
    // 橡皮擦：松开时再次比较按下位置，覆盖全程没有 pointermove 的情况
    if (erasePointerId !== null && e.pointerId === erasePointerId) {
      var moved = eraseMoved;
      if (eraseStartClient) {
        var dx = e.clientX - eraseStartClient.x;
        var dy = e.clientY - eraseStartClient.y;
        if (dx * dx + dy * dy > eraseTolerance * eraseTolerance) moved = true;
      }

      // 松开在画布外时只清理状态，不做命中测试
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
        /* 忽略 */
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
      /* 忽略 */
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

  // ---------- 自动识别 ----------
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
        // 二维码候选：不暴露内容，也不要 tooltip
        txt.textContent = '（内容已隐藏）';
      } else {
        txt.textContent = c.text || '';
        txt.title = c.text || '';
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
      // 统一扫描入口根本不存在（脚本未加载），提前返回。
      // 不区分 Tesseract 和 zxing，任何一路脚本缺失都交给 scan() 内部处理。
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

      ocrState = (res.textOk || res.qrOk) ? 'done' : 'error';
      candidates = res.candidates || [];
      renderCandidates();
      updateUI();
      redraw();

      // 状态汇总
      var parts = [];
      var n = candidates.length;
      if (n > 0) {
        parts.push('自动识别到 ' + n + ' 处敏感信息');
      }

      // 两路各自的完成情况
      var notes = [];
      if (!res.textOk && !res.qrOk) {
        // 两路都失败
        setStatus('自动识别未完成，可手动框选遮盖。', 'error');
        autoHintEl.hidden = false;
        autoHintEl.textContent = '自动识别未完成，可继续手动框选遮盖。';
        return;
      }

      if (!res.textOk) notes.push('文字识别未完成');
      if (!res.qrOk) notes.push('二维码检测未完成');

      if (n === 0) {
        autoHintEl.hidden = false;
        if (notes.length) {
          autoHintEl.textContent = '未识别到可自动遮盖的字段，可手动框选。（' + notes.join('，') + '）';
          setStatus('未自动识别到敏感字段，可手动框选遮盖。', 'error');
        } else {
          autoHintEl.textContent = '未识别到可自动遮盖的字段，可手动框选。';
          setStatus('未自动识别到敏感字段，可手动框选遮盖');
        }
      } else {
        var msg = parts[0] + '，确认后点「一键打码」';
        if (notes.length) msg += '（' + notes.join('，') + '）';
        setStatus(msg, res.textOk && res.qrOk ? 'success' : 'success');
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
    candidates = [];
    renderCandidates();
    autoHintEl.hidden = false;
    autoHintEl.textContent = '已应用自动遮盖，可继续手动补框或导出 PNG。';
    updateUI();
    redraw();
    setStatus('已加入 ' + picked.length + ' 处遮盖，可继续补框或导出 PNG', 'success');
  }

  // ---------- 导出 ----------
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

    // 绘制源图 + 所有已确认遮盖（纯黑不透明）。不包含草稿与选区边框。
    octx.drawImage(sourceCanvas, 0, 0);
    for (var i = 0; i < masks.length; i++) {
      drawMask(octx, masks[i]);
    }

    // 在调用 toBlob 前从当前图片名生成导出文件名，
    // 避免换图后旧的异步导出使用新图的名字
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

        // 下载触发后适时释放 URL
        setTimeout(function () {
          try {
            URL.revokeObjectURL(outUrl);
          } catch (e) {
            /* 忽略 */
          }
        }, 4000);

        setStatus('已导出：' + outName, 'success');
      }, 'image/png');
    } catch (err) {
      setStatus('导出失败：' + (err && err.message ? err.message : '未知错误'), 'error');
    }
  }

  // ---------- 拖放 ----------
  function onDragOver(e) {
    if (!e.dataTransfer) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    dragOverlay.hidden = false;
  }

  function onDragLeave(e) {
    // 仅在真正离开 dropZone 时隐藏，避免内部元素移动造成闪烁
    if (dropZone.contains(e.relatedTarget)) return;
    dragOverlay.hidden = true;
  }

  function onDrop(e) {
    e.preventDefault();
    dragOverlay.hidden = true;
    if (!e.dataTransfer || !e.dataTransfer.files || e.dataTransfer.files.length === 0) return;
    importFile(e.dataTransfer.files[0]);
  }

  // ---------- 事件绑定 ----------
  function init() {
    // 运行时同步选择器可接受的格式（与 SUPPORTED_EXTS / SUPPORTED_MIMES 保持一致）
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

    // 断点切换或旋屏时同步单列布局与底部操作栏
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

    // 编辑区点击空白也能打开选择器（未载入图片时）
    dropZone.addEventListener('click', function (e) {
      if (!hasImage && e.target === dropZone) {
        openFilePicker();
      }
    });

    // 拖放
    dropZone.addEventListener('dragover', onDragOver);
    dropZone.addEventListener('dragleave', onDragLeave);
    dropZone.addEventListener('drop', onDrop);

    // 绘制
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
