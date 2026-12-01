'use strict';

/* 发图前：本地截图遮盖工具。仅导入、遮盖、导出。所有处理在浏览器内完成，不上传、不改原文件。 */

(function () {
  // ---------- 常量 ----------
  var MAX_SIDE = 8192; // 单边最大像素
  var MAX_PIXELS = 24000000; // 总像素上限（2400 万）
  var ACCEPT_RE = /^image\/(png|jpe?g)$/i;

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

  // ---------- 状态 ----------
  // 仅保存在内存中的源画布，存放解码后的原图
  var sourceCanvas = document.createElement('canvas');
  var sourceCtx = sourceCanvas.getContext('2d');

  var hasImage = false;
  var imageInfo = { name: '', width: 0, height: 0 };
  var masks = []; // 已确认遮盖：{x, y, width, height}
  var importSeq = 0; // 导入序号，防止较早解码覆盖较新选择

  // 当前正在绘制的草稿
  var drawing = false;
  var activePointerId = null;
  var startPoint = null; // {x, y} 原图坐标
  var draft = null; // {x, y, width, height}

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
    maskCountEl.textContent = String(masks.length);
    exportBtn.disabled = !hasImage || masks.length === 0;
  }

  // ---------- 重绘显示画布 ----------
  function redraw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!hasImage) return;

    // 原图
    ctx.drawImage(sourceCanvas, 0, 0);

    // 已确认遮盖：纯黑不透明
    ctx.fillStyle = '#000000';
    for (var i = 0; i < masks.length; i++) {
      var m = masks[i];
      ctx.fillRect(m.x, m.y, m.width, m.height);
    }

    // 当前草稿预览：半透明填充 + 边框（仅用于预览，不写入导出）
    if (draft) {
      ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
      ctx.fillRect(draft.x, draft.y, draft.width, draft.height);
      ctx.strokeStyle = '#b4a7e0';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(draft.x + 0.5, draft.y + 0.5, draft.width - 1, draft.height - 1);
    }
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

  async function importFile(file) {
    if (!file) return;

    // 每次收到新文件先更新导入序号，再校验类型，
    // 以防上一次还在解码的图片随后覆盖当前状态
    var seq = ++importSeq;

    // 类型校验
    if (!ACCEPT_RE.test(file.type)) {
      setStatus('仅支持 PNG 或 JPEG 图片，已保留当前图片', 'error');
      return;
    }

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
      if (w > MAX_SIDE || h > MAX_SIDE || w * h > MAX_PIXELS) {
        setStatus(
          '图片尺寸过大（单边超过 ' + MAX_SIDE + ' 像素或总像素超过 2400 万），已保留当前图片与遮盖',
          'error'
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

      updateUI();
      redraw();
      setStatus('已载入 ' + file.name + '（' + w + ' × ' + h + '）', 'success');
    } catch (err) {
      if (seq !== importSeq) return;
      // 解码失败：保留已载入的图片和遮盖
      setStatus('图片解码失败，请更换图片后重试，已保留当前图片', 'error');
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

  // ---------- Pointer Events 绘制 ----------
  function onPointerDown(e) {
    if (!hasImage) return;
    if (!e.isPrimary) return;
    if (e.button !== undefined && e.button !== 0) return;

    var p = toSourcePoint(e.clientX, e.clientY);
    if (!p) return;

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
    if (e.pointerId !== activePointerId) return;
    cancelDrawing();
  }

  function onLostPointerCapture(e) {
    if (e.pointerId !== activePointerId) return;
    cancelDrawing();
  }

  // ---------- 导出 ----------
  function exportPng() {
    if (!hasImage || masks.length === 0) {
      setStatus('没有可导出的内容', 'error');
      return;
    }

    var out = document.createElement('canvas');
    out.width = sourceCanvas.width;
    out.height = sourceCanvas.height;
    var octx = out.getContext('2d');

    // 绘制源图 + 所有已确认遮盖（纯黑不透明）。不包含草稿与选区边框。
    octx.drawImage(sourceCanvas, 0, 0);
    octx.fillStyle = '#000000';
    for (var i = 0; i < masks.length; i++) {
      var m = masks[i];
      octx.fillRect(m.x, m.y, m.width, m.height);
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
    selectBtn.addEventListener('click', openFilePicker);
    changeBtn.addEventListener('click', openFilePicker);
    exportBtn.addEventListener('click', exportPng);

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
