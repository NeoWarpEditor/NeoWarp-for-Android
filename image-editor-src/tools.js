      /* ==========================================================================
       * 10. 工具状态切换与取消
       * ========================================================================== */
      var uiHooks = {};   // 由 ui.js 填充：buildOptionsBar, buildToolDock, onSelectionChanged, openColorTarget 等

      function toolCursor() {
        if (spaceDown) return 'grab';
        switch (tool) {
          case 'move': case 'zoom': case 'hand': return 'grab';
          case 'brush': case 'eraser': return 'crosshair';
          default: return 'crosshair';
        }
      }

      function setTool(id, opts2) {
        if (xform && tool !== id) commitTransform();
        if (id !== 'crop' && tool === 'crop') cropRect = null;
        if (id !== tool) lastTool = tool;
        tool = id;
        if (sel && tool !== 'move' && opt.moveScope !== 'layer') opt.moveScope = 'layer';
        if (tool === 'crop') {
          if (!doc) { toast(T('请先打开或新建图片', 'Open an image first')); tool = lastTool; return; }
          if (!cropRect) resetCropRect();
        }
        canvasViewport.style.cursor = toolCursor();
        refreshToolbarUI();
        drawOverlay();
        updateChromeStatus();
        if (uiHooks.onToolChanged) uiHooks.onToolChanged(id);
      }

      function refreshToolbarUI() {
        if (uiHooks.buildToolDock) uiHooks.buildToolDock();
      }

      function resetCropRect(aspect) {
        if (!doc) return;
        var asp = aspect != null ? aspect : cropAspect;
        var w = doc.width * 0.84, h = asp > 0 ? w / asp : doc.height * 0.84;
        if (h > doc.height * 0.88) { h = doc.height * 0.88; w = asp > 0 ? h * asp : h; }
        if (w > doc.width * 0.88) { w = doc.width * 0.88; if (asp > 0) h = w / asp; }
        cropRect = { x: (doc.width - w) / 2, y: (doc.height - h) / 2, w: w, h: h };
        cropAspect = asp || 0;
        drawOverlay();
      }

      function cancelAllTransient(silent) {
        if (session) { session = null; invalidateComposite(); }
        if (xform) cancelTransform();
        if (fxPreview) { fxPreview = null; invalidateComposite(); }
        stopAntsLoop();
        if (!silent) drawOverlaySoon();
      }

      /* ==========================================================================
       * 11. 几何辅助：拖拽矩形 / 大触控手柄命中 / 选区框计算
       * ========================================================================== */
      function computeRectFromDrag(a, b, square, fromCenter) {
        var x0 = a.x, y0 = a.y, x1 = b.x, y1 = b.y;
        if (square) {
          var side = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
          var sx = x1 >= x0 ? 1 : -1, sy = y1 >= y0 ? 1 : -1;
          x1 = x0 + side * sx; y1 = y0 + side * sy;
        }
        if (fromCenter) {
          var hw = Math.abs(x1 - x0), hh = Math.abs(y1 - y0);
          return { x: x0 - hw, y: y0 - hh, w: hw * 2, h: hh * 2 };
        }
        return { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
      }

      function cropHitAt(p) {
        if (!cropRect || !doc) return null;
        var hr = HANDLE_HIT_R / view.zoom;
        var pts = getCropHandlePts(cropRect), best = null, bestD = Infinity;
        for (var i = 0; i < pts.length; i++) {
          var d = Math.hypot(p.x - pts[i].x, p.y - pts[i].y);
          if (d <= hr && d < bestD) { bestD = d; best = pts[i].id; }
        }
        if (best) return best;
        var r = cropRect;
        if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return 'move';
        return null;
      }

      function xformHitAt(p) {
        if (!xform) return null;
        var b = xform.box, hr = HANDLE_HIT_R / view.zoom;
        var l = docToLocal(b, p.x, p.y);
        var rot = rotHandleLocal();
        if (Math.hypot(l.x - rot.x, l.y - rot.y) <= hr) return 'rotate';
        var pts = getXformHandleLocal(b);
        for (var i = 0; i < pts.length; i++) {
          if (Math.abs(l.x - pts[i].x) <= hr && Math.abs(l.y - pts[i].y) <= hr) return pts[i].id;
        }
        if (Math.abs(l.x) <= b.w / 2 && Math.abs(l.y) <= b.h / 2) return 'move';
        return null;
      }

      function updateCropBySession(p) {
        var s = session;
        if (s.kind === 'cropNew') {
          var a = s.anchor;
          var r = computeRectFromDrag(a, p, false, false);
          // 新增选框也遵守当前比例
          if (cropAspect > 0) {
            var sx = p.x >= a.x ? 1 : -1, sy = p.y >= a.y ? 1 : -1;
            var w = Math.abs(p.x - a.x), h = w / cropAspect;
            if (h < Math.abs(p.y - a.y)) { h = Math.abs(p.y - a.y); w = h * cropAspect; }
            w = Math.min(w, sx > 0 ? doc.width - a.x : a.x);
            h = Math.min(h, sy > 0 ? doc.height - a.y : a.y, w / cropAspect);
            w = h * cropAspect;
            r = { x: sx > 0 ? a.x : a.x - w, y: sy > 0 ? a.y : a.y - h, w: w, h: h };
          }
          r.x = clamp(r.x, 0, doc.width); r.y = clamp(r.y, 0, doc.height);
          r.w = clamp(r.w, 0, doc.width - r.x); r.h = clamp(r.h, 0, doc.height - r.y);
          cropRect = r;
          drawOverlay();
          return;
        }
        var dx = p.x - s.start.x, dy = p.y - s.start.y;
        var o = s.rect, h = s.handle;
        var r2 = { x: o.x, y: o.y, w: o.w, h: o.h };
        if (h === 'move') {
          r2.x = clamp(o.x + dx, 0, doc.width - o.w);
          r2.y = clamp(o.y + dy, 0, doc.height - o.h);
          cropRect = r2; drawOverlay(); return;
        }
        var minS = Math.max(16, 24 / view.zoom);
        if (cropAspect > 0) {
          var anchor = s.anchor; // 固定对角/对边中点（文档坐标）
          var signX = h.indexOf('w') !== -1 ? -1 : (h.indexOf('e') !== -1 ? 1 : 0);
          var signY = h.indexOf('n') !== -1 ? -1 : (h.indexOf('s') !== -1 ? 1 : 0);
          var maxW = signX < 0 ? anchor.x : (signX > 0 ? doc.width - anchor.x : doc.width);
          var maxH = signY < 0 ? anchor.y : (signY > 0 ? doc.height - anchor.y : doc.height);
          var w = signX !== 0 ? Math.abs(p.x - anchor.x) : (Math.abs(p.y - anchor.y) * cropAspect);
          var ht = w / cropAspect;
          if (signY !== 0 && Math.abs(p.y - anchor.y) / (Math.abs(p.x - anchor.x) || 1) > 1 / cropAspect) {
            ht = Math.abs(p.y - anchor.y); w = ht * cropAspect;
          }
          if (w > maxW) { w = maxW; ht = w / cropAspect; }
          if (ht > maxH) { ht = maxH; w = ht * cropAspect; }
          if (signX === 0) { w = Math.min(o.w, maxW, ht * cropAspect); w = Math.min(w, doc.width); ht = w / cropAspect; }
          w = Math.max(4, w); ht = Math.max(4, w / cropAspect);
          var x = signX < 0 ? anchor.x - w : (signX > 0 ? anchor.x : anchor.x - w / 2);
          var y = signY < 0 ? anchor.y - ht : (signY > 0 ? anchor.y : anchor.y - ht / 2);
          x = clamp(x, 0, doc.width - w); y = clamp(y, 0, doc.height - ht);
          cropRect = { x: x, y: y, w: w, h: ht };
        } else {
          if (h.indexOf('w') !== -1) { var nx = clamp(o.x + dx, 0, o.x + o.w - minS); r2.w = o.w - (nx - o.x); r2.x = nx; }
          if (h.indexOf('e') !== -1) { r2.w = clamp(o.w + dx, minS, doc.width - o.x); }
          if (h.indexOf('n') !== -1) { var ny = clamp(o.y + dy, 0, o.y + o.h - minS); r2.h = o.h - (ny - o.y); r2.y = ny; }
          if (h.indexOf('s') !== -1) { r2.h = clamp(o.h + dy, minS, doc.height - o.y); }
          cropRect = r2;
        }
        drawOverlay();
      }

      function setCropAspect(asp) {
        cropAspect = asp;
        if (!doc) return;
        if (!cropRect) { resetCropRect(asp); if (uiHooks.buildOptionsBar) uiHooks.buildOptionsBar(); return; }
        if (asp <= 0) { drawOverlay(); return; }
        var cx = cropRect.x + cropRect.w / 2, cy = cropRect.y + cropRect.h / 2;
        var w = cropRect.w, h = w / asp;
        if (h > doc.height) { h = doc.height; w = h * asp; }
        if (w > doc.width) { w = doc.width; h = w / asp; }
        var x = clamp(cx - w / 2, 0, doc.width - w), y = clamp(cy - h / 2, 0, doc.height - h);
        cropRect = { x: x, y: y, w: w, h: h };
        drawOverlay();
        if (uiHooks.buildOptionsBar) uiHooks.buildOptionsBar();
      }

      /* ==========================================================================
       * 12. 自由变换（实时矩阵预览，✓ 时才一次性写回像素）
       * ========================================================================== */
      function startTransform() {
        var layer = activeLayer();
        if (!layer) { toast(T('请先选择图层', 'Select a layer first')); return; }
        if (layer.type === 'adjustment') { toast(T('调整图层无法自由变换', 'Cannot transform adjustment layer')); return; }
        if (layer.locked) { toast(T('图层已锁定', 'Layer is locked')); return; }
        if (tool === 'crop') cropRect = null;
        var b = layerBounds(layer);
        xform = {
          id: layer.id, orig: { cx: b.cx, cy: b.cy, w: b.w, h: b.h, rot: b.rot || 0 },
          box: { cx: b.cx, cy: b.cy, w: b.w, h: b.h, rot: b.rot || 0 },
          flipX: false, flipY: false, handle: null, start: null, startAngle: 0, origBox: null,
          lockAspect: opt.xformAspect !== false
        };
        canvasViewport.style.cursor = 'default';
        if (uiHooks.buildOptionsBar) uiHooks.buildOptionsBar();
        requestRender(true);
        toast(T('拖动边角缩放，顶部圆钮旋转，双指可直接缩放旋转', 'Drag handles to scale, top knob to rotate, pinch to transform'));
      }

      function updateTransformBySession(p, e) {
        var b = xform.box, o = xform.origBox, h = xform.handle;
        if (h === 'move') {
          b.cx = o.cx + (p.x - xform.start.x);
          b.cy = o.cy + (p.y - xform.start.y);
        } else if (h === 'rotate') {
          var ang = Math.atan2(p.y - o.cy, p.x - o.cx) - xform.startAngle;
          var deg = (ang * 180 / Math.PI) % 360;
          // 靠近 15° 整数倍自动磁吸，触屏轻松对齐水平/垂直
          var near = Math.round(deg / 15) * 15;
          if (Math.abs(deg - near) <= 3.5) deg = near;
          if (e && e.shiftKey) deg = Math.round(deg / 15) * 15;
          b.rot = o.rot + deg * Math.PI / 180;
        } else {
          var signX = h.indexOf('w') !== -1 ? -1 : (h.indexOf('e') !== -1 ? 1 : 0);
          var signY = h.indexOf('n') !== -1 ? -1 : (h.indexOf('s') !== -1 ? 1 : 0);
          var ax = signX === 0 ? 0 : (signX < 0 ? o.w / 2 : -o.w / 2);
          var ay = signY === 0 ? 0 : (signY < 0 ? o.h / 2 : -o.h / 2);
          var l = docToLocal({ cx: o.cx, cy: o.cy, rot: o.rot }, p.x, p.y);
          var nw = signX !== 0 ? Math.abs(l.x - ax) : o.w;
          var nh = signY !== 0 ? Math.abs(l.y - ay) : o.h;
          if (h === 'n' || h === 's') nw = o.w;
          if (h === 'e' || h === 'w') nh = o.h;
          if ((xform.lockAspect || (e && e.shiftKey)) && (h === 'n' || h === 's' || h === 'e' || h === 'w' || h.length === 2)) {
            var ratio = o.w / o.h;
            if (h === 'n' || h === 's') nw = nh * ratio;
            else if (h === 'e' || h === 'w') nh = nw / ratio;
            else { if (nw / o.w > nh / o.h) nh = nw / ratio; else nw = nh * ratio; }
          }
          nw = Math.max(4, nw); nh = Math.max(4, nh);
          var ncx = signX === 0 ? 0 : ax + signX * (nw / 2);
          var ncy = signY === 0 ? 0 : ay + signY * (nh / 2);
          var cpos = localToDoc({ cx: o.cx, cy: o.cy, rot: o.rot }, ncx, ncy);
          b.cx = cpos.x; b.cy = cpos.y; b.w = nw; b.h = nh;
        }
        drawOverlaySoon();
      }

      function commitTransform() {
        if (!xform || !doc) { xform = null; return; }
        var xf = xform;
        xform = null;
        var layer = findLayer(xf.id);
        var b = xf.box, o = xf.orig;
        var changed = Math.abs(b.w - o.w) > 0.5 || Math.abs(b.h - o.h) > 0.5 || Math.abs(b.rot - o.rot) > 0.001 ||
          Math.abs(b.cx - o.cx) > 0.5 || Math.abs(b.cy - o.cy) > 0.5 || xf.flipX || xf.flipY;
        if (layer && changed) {
          if (layer.type === 'raster') {
            var nc = makeCanvas(doc.width, doc.height);
            var c = nc.getContext('2d');
            c.save();
            c.translate(b.cx, b.cy); c.rotate(b.rot);
            c.scale(b.w / doc.width * (xf.flipX ? -1 : 1), b.h / doc.height * (xf.flipY ? -1 : 1));
            c.drawImage(layer.canvas, -doc.width / 2, -doc.height / 2);
            c.restore();
            layer.canvas = nc;
          } else if (layer.type === 'shape') {
            layer.box = { x: b.cx - b.w / 2, y: b.cy - b.h / 2, w: b.w, h: b.h, rot: b.rot };
          } else if (layer.type === 'text') {
            var sy = b.h / Math.max(1, o.h);
            layer.size = Math.max(4, layer.size * sy);
            layer.box.rot = b.rot;
            measureTextLayer(layer);
            layer.box.x = b.cx - layer.box.w / 2;
            layer.box.y = b.cy - layer.box.h / 2;
          }
          pushHistory(T('自由变换', 'Free Transform'));
        }
        layerSeqEnsureCanvas(layer);
        syncAllUI();
      }
      function layerSeqEnsureCanvas(l) { /* 保持接口一致，COW 已在上面替换引用 */ }
      function cancelTransform() { xform = null; syncAllUI(); drawOverlay(); }

      function rotateXformBy(deg) {
        if (!xform) return;
        xform.box.rot += deg * Math.PI / 180;
        drawOverlay(); requestRender(true);
      }
      function setXformRotationDeg(deg) {
        if (!xform) return;
        xform.box.rot = (parseFloat(deg) || 0) * Math.PI / 180;
        drawOverlay(); requestRender(true);
      }

      // 文字在 xform 预览期间按 box 比例缩放绘制：扩展 drawLayerContent 的文字分支
      // （在 commitTransform 中按比例换算回字号）

      /* ==========================================================================
       * 13. 画笔 / 橡皮擦（预览只写 session.temp，rAF 合并重绘，松手才落盘图层）
       * ========================================================================== */
      function paintStamps(c, s, from, to, pressure) {
        var size = s.size;
        if (opt.penPressure && pressure > 0 && pressure < 1) size = Math.max(1, s.size * (0.25 + 0.75 * pressure));
        var r = Math.max(0.5, size / 2);
        var spacing = Math.max(0.6, size * 0.14);
        var dx = to.x - from.x, dy = to.y - from.y;
        var dist = Math.sqrt(dx * dx + dy * dy);
        var steps = Math.max(1, Math.ceil(dist / spacing));
        c.globalCompositeOperation = 'source-over';
        for (var i = 0; i <= steps; i++) {
          var t = i / steps;
          var x = from.x + dx * t, y = from.y + dy * t;
          c.globalAlpha = s.opacity;
          if (s.hardness >= 0.98) {
            c.fillStyle = s.color;
            c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill();
          } else {
            var g = c.createRadialGradient(x, y, r * s.hardness, x, y, r);
            g.addColorStop(0, s.color); g.addColorStop(1, 'rgba(0,0,0,0)');
            c.fillStyle = g;
            c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill();
          }
        }
        c.globalAlpha = 1;
      }

      function startPaint(e, p, kind) {
        var layer = paintTarget();
        if (!layer) return;
        session = {
          kind: 'paint', mode: kind, layer: layer, previewLayerId: layer.id,
          base: layer.canvas,                       // 原图层引用（全程只读，不动它）
          temp: makeCanvas(doc.width, doc.height),  // 当前笔画的印记层
          previewCanvas: makeCanvas(doc.width, doc.height),
          previewDirty: true,
          last: p, moved: false,
          size: kind === 'brush' ? opt.brushSize : opt.eraserSize,
          hardness: kind === 'brush' ? opt.brushHardness : opt.eraserHardness,
          opacity: (kind === 'brush' ? opt.brushOpacity : opt.eraserOpacity) / 100,
          color: kind === 'brush' ? fgColor : '#000000'
        };
        paintStamps(session.temp.getContext('2d'), session, p, p, e.pressure);
        session.previewDirty = true;
        requestRender(true);
      }

      function continuePaint(p, pressure) {
        var s = session;
        if (!s || s.kind !== 'paint') return;
        if (Math.abs(p.x - s.last.x) + Math.abs(p.y - s.last.y) < 0.35 / view.zoom) return;
        s.moved = true;
        paintStamps(s.temp.getContext('2d'), s, s.last, p, pressure);
        s.last = p;
        s.previewDirty = true;
        requestRender(true);
      }

      function beforeCompositeHook() {
        if (session && session.kind === 'paint' && session.previewDirty) {
          var s = session;
          var pc = s.previewCanvas.getContext('2d');
          pc.setTransform(1, 0, 0, 1, 0, 0);
          pc.globalCompositeOperation = 'source-over';
          pc.globalAlpha = 1;
          pc.clearRect(0, 0, s.previewCanvas.width, s.previewCanvas.height);
          pc.drawImage(s.base, 0, 0);
          if (s.mode === 'eraser') {
            pc.globalCompositeOperation = 'destination-out';
            pc.drawImage(s.temp, 0, 0);
            pc.globalCompositeOperation = 'source-over';
          } else {
            if (sel) {
              // 画笔预览也按选区裁剪：先画印记到临时缓冲不便，用 destination-in 会抹掉底图，
              // 因此选区预览直接让提交保持精确，预览整体轻描即可（提交前会严格裁剪）
            }
            pc.drawImage(s.temp, 0, 0);
          }
          s.previewDirty = false;
        }
        if (session && session.kind === 'gradient' && session.previewDirty) {
          var g = session;
          var gc = g.previewCanvas.getContext('2d');
          gc.setTransform(1, 0, 0, 1, 0, 0);
          gc.globalCompositeOperation = 'source-over'; gc.globalAlpha = 1;
          gc.clearRect(0, 0, g.previewCanvas.width, g.previewCanvas.height);
          gc.drawImage(g.base, 0, 0);
          drawGradientPatch(gc, g.start, g.cur);
          g.previewDirty = false;
        }
      }

      function finishPaint(s) {
        var layer = findLayer(s.layer.id);
        if (layer) {
          var temp = s.temp;
          if (sel) {
            temp.getContext('2d').globalCompositeOperation = 'destination-in';
            temp.getContext('2d').drawImage(sel.mask, 0, 0);
            temp.getContext('2d').globalCompositeOperation = 'source-over';
          }
          var nc = cloneCanvas(s.base);
          var lc = nc.getContext('2d');
          lc.globalCompositeOperation = s.mode === 'eraser' ? 'destination-out' : 'source-over';
          lc.drawImage(temp, 0, 0);
          lc.globalCompositeOperation = 'source-over';
          layer.canvas = nc;
          if (s.mode === 'brush') rememberColor(s.color);
          pushHistory(s.mode === 'brush' ? T('画笔', 'Brush') : T('橡皮擦', 'Eraser'));
        }
        session = null;
        invalidateComposite();
        syncLayerThumbsSoon();
      }

      function syncLayerThumbsSoon() {
        if (typeof renderLayersListIfOpen === 'function') renderLayersListIfOpen();
      }

      /* ==========================================================================
       * 14. 油漆桶（连续/全局、容差、不透明度、前景/背景色、跨图层取样全部生效）
       * ========================================================================== */
      function doBucket(p, e) {
        var layer = paintTarget();
        if (!layer) return;
        var useBg = (e && e.altKey) ? !opt.bucketUseBg : opt.bucketUseBg;
        var fillColor = useBg ? bgColor : fgColor;
        var sampleSrc = opt.bucketAllLayers ? compositeToNewCanvas() : layer.canvas;
        var w = doc.width, h = doc.height;
        var img;
        try { img = sampleSrc.getContext('2d').getImageData(0, 0, w, h).data; } catch (err) { toast(T('无法读取像素', 'Cannot read pixels')); return; }
        var sx = clamp(Math.round(p.x), 0, w - 1), sy = clamp(Math.round(p.y), 0, h - 1);
        var idx = (sy * w + sx) * 4;
        var tr = img[idx], tg = img[idx + 1], tb = img[idx + 2], ta = img[idx + 3];
        var tol = opt.bucketTolerance * 2.6;
        var tolSq = tol * tol;
        function match(i) {
          var dr = img[i] - tr, dg = img[i + 1] - tg, db = img[i + 2] - tb, da = img[i + 3] - ta;
          return dr * dr + dg * dg + db * db + da * da <= tolSq;
        }
        var mask = makeCanvas(w, h);
        var mctx = mask.getContext('2d');
        var md = mctx.createImageData(w, h);
        if (opt.bucketContiguous) {
          var visited = new Uint8Array(w * h);
          var stack = [sy * w + sx];
          while (stack.length) {
            var ci = stack.pop();
            if (visited[ci]) continue;
            if (!match(ci * 4)) continue;
            visited[ci] = 1; md.data[ci * 4 + 3] = 255;
            var px = ci % w;
            if (px > 0) stack.push(ci - 1);
            if (px < w - 1) stack.push(ci + 1);
            if (ci >= w) stack.push(ci - w);
            if (ci < w * (h - 1)) stack.push(ci + w);
          }
        } else {
          for (var i2 = 0; i2 < w * h; i2++) if (match(i2 * 4)) md.data[i2 * 4 + 3] = 255;
        }
        mctx.putImageData(md, 0, 0);

        var fill = makeCanvas(w, h);
        var fc = fill.getContext('2d');
        fc.fillStyle = fillColor;
        fc.globalAlpha = opt.bucketOpacity / 100;
        fc.fillRect(0, 0, w, h);
        fc.globalAlpha = 1;
        fc.globalCompositeOperation = 'destination-in';
        fc.drawImage(mask, 0, 0);
        if (sel) fc.drawImage(sel.mask, 0, 0);
        fc.globalCompositeOperation = 'source-over';

        var nc = cloneCanvas(layer.canvas);
        nc.getContext('2d').drawImage(fill, 0, 0);
        layer.canvas = nc;
        rememberColor(fillColor);
        pushHistory(T('油漆桶填充', 'Bucket Fill'));
        syncAllUI();
      }

      /* ==========================================================================
       * 15. 魔棒选区
       * ========================================================================== */
      function doWand(p, e) {
        var mode = opt.selMode;
        if (e && e.shiftKey) mode = 'add';
        else if (e && e.altKey) mode = 'sub';
        var src = (opt.sampleAll || !(activeLayer() && activeLayer().type === 'raster')) ? compositeToNewCanvas() : activeLayer().canvas;
        var w = doc.width, h = doc.height;
        var img;
        try { img = src.getContext('2d').getImageData(0, 0, w, h).data; } catch (err) { return; }
        var sx = Math.round(p.x), sy = Math.round(p.y);
        if (sx < 0 || sy < 0 || sx >= w || sy >= h) return;
        var idx = (sy * w + sx) * 4;
        var tr = img[idx], tg = img[idx + 1], tb = img[idx + 2], ta = img[idx + 3];
        var tol = opt.wandTolerance * 2.6, tolSq = tol * tol;
        function match(i) {
          var dr = img[i] - tr, dg = img[i + 1] - tg, db = img[i + 2] - tb, da = img[i + 3] - ta;
          return dr * dr + dg * dg + db * db + da * da <= tolSq;
        }
        var mask = makeCanvas(w, h);
        var mctx = mask.getContext('2d');
        var md = mctx.createImageData(w, h);
        if (opt.wandContiguous) {
          var visited = new Uint8Array(w * h);
          var stack = [sy * w + sx];
          while (stack.length) {
            var ci = stack.pop();
            if (visited[ci]) continue;
            if (!match(ci * 4)) continue;
            visited[ci] = 1; md.data[ci * 4 + 3] = 255;
            var px = ci % w;
            if (px > 0) stack.push(ci - 1);
            if (px < w - 1) stack.push(ci + 1);
            if (ci >= w) stack.push(ci - w);
            if (ci < w * (h - 1)) stack.push(ci + 1);
          }
        } else {
          for (var i2 = 0; i2 < w * h; i2++) if (match(i2 * 4)) md.data[i2 * 4 + 3] = 255;
        }
        mctx.putImageData(md, 0, 0);
        var b = computeMaskBounds(mask);
        if (!b) { toast(T('没有匹配的区域（试试调大容差）', 'No matching pixels (increase tolerance)')); return; }
        if (mode !== 'new' && sel) combineSel(sel.mask, mask, mode);
        else {
          if (mode !== 'new' && !sel) opt.selMode = 'new';
          sel = { kind: 'mask', mask: mask, bounds: b, outline: null, _tint: null };
          refreshSelUI();
        }
        toast(T('选区已更新 · 容差 ' + opt.wandTolerance, 'Selection updated · tolerance ' + opt.wandTolerance));
        if (uiHooks.buildOptionsBar) uiHooks.buildOptionsBar();
      }

      /* ==========================================================================
       * 16. 吸管 + 指尖放大镜（Loupe）
       * ========================================================================== */
      var loupeEl = null, loupeCanvas = null, loupeCtx = null, loupeHexEl = null;
      var pickSession = null;   // { toBg, clientX, clientY }
      function ensureLoupe() {
        if (loupeEl) return;
        loupeEl = $('loupe');
        loupeCanvas = $('loupe-canvas');
        loupeCtx = loupeCanvas.getContext('2d');
        loupeHexEl = $('loupe-hex');
      }
      function showLoupe(clientX, clientY, hex, labelText) {
        ensureLoupe();
        if (!loupeEl || !doc) return;
        var lpSize = 136;
        loupeEl.style.width = lpSize + 'px';
        loupeEl.style.height = (lpSize + 30) + 'px';
        var vw = window.innerWidth, vh = window.innerHeight;
        var left = clientX - lpSize / 2;
        left = clamp(left, 8, vw - lpSize - 8);
        // 默认显示在手指上方 150px，顶部空间不足则放下方
        var top = clientY - lpSize - 64;
        if (top < 60) top = clientY + 48;
        top = clamp(top, 8, vh - lpSize - 36);
        loupeEl.style.left = left + 'px';
        loupeEl.style.top = top + 'px';
        loupeEl.classList.add('visible');

        var comp = makeCanvas(doc.width, doc.height);
        renderLayersOnto(comp, true);
        var c = loupeCtx;
        c.imageSmoothingEnabled = false;
        c.clearRect(0, 0, loupeCanvas.width, loupeCanvas.height);
        var cells = 13; // 显示 13×13 个像素块
        var scale = loupeCanvas.width / cells;
        var sx = Math.round(screenToDoc(clientX, clientY).x) - Math.floor(cells / 2);
        var sy = Math.round(screenToDoc(clientX, clientY).y) - Math.floor(cells / 2);
        c.fillStyle = '#222'; c.fillRect(0, 0, loupeCanvas.width, loupeCanvas.height);
        c.drawImage(comp, sx, sy, cells, cells, 0, 0, loupeCanvas.width, loupeCanvas.height);
        // 网格线 + 中心十字
        c.strokeStyle = 'rgba(255,255,255,0.18)'; c.lineWidth = 1;
        for (var i = 1; i < cells; i++) {
          c.beginPath(); c.moveTo(i * scale, 0); c.lineTo(i * scale, loupeCanvas.height); c.stroke();
          c.beginPath(); c.moveTo(0, i * scale); c.lineTo(loupeCanvas.width, i * scale); c.stroke();
        }
        var mid = (Math.floor(cells / 2) + 0.5) * scale;
        c.strokeStyle = hex || fgColor; c.lineWidth = 3;
        c.strokeRect(mid - scale / 2, mid - scale / 2, scale, scale);
        c.strokeStyle = '#ffffff'; c.lineWidth = 1.5;
        c.strokeRect(mid - scale / 2 - 1.5, mid - scale / 2 - 1.5, scale + 3, scale + 3);

        if (loupeHexEl) {
          loupeHexEl.style.background = hex || fgColor;
          loupeHexEl.textContent = (hex || fgColor).toUpperCase() + (labelText ? ' · ' + labelText : '');
          loupeHexEl.style.color = luminanceOf(hex || fgColor) > 0.55 ? '#111' : '#fff';
        }
      }
      function luminanceOf(hex) {
        var c = hexToRgb(hex);
        return (0.299 * c.r + 0.587 * c.g + 0.114 * c.b) / 255;
      }
      function hideLoupe() { if (loupeEl) loupeEl.classList.remove('visible'); }

      function pickAtClient(clientX, clientY, commit) {
        if (!doc) return null;
        var p = screenToDoc(clientX, clientY);
        var src = opt.sampleAll ? compositeToNewCanvas() : (activeLayer() && activeLayer().type === 'raster' ? activeLayer().canvas : null);
        var hex = null;
        try {
          if (src) {
            var x = clamp(Math.round(p.x), 0, doc.width - 1), y = clamp(Math.round(p.y), 0, doc.height - 1);
            if (p.x >= 0 && p.y >= 0 && p.x < doc.width && p.y < doc.height) {
              var d = src.getContext('2d').getImageData(x, y, 1, 1).data;
              if (d[3] < 8) {
                var comp = compositeToNewCanvas().getContext('2d').getImageData(x, y, 1, 1).data;
                hex = rgbToHex(comp[0], comp[1], comp[2]);
              } else hex = rgbToHex(d[0], d[1], d[2]);
            }
          } else {
            var cc = compositeToNewCanvas().getContext('2d');
            var xx = clamp(Math.round(p.x), 0, doc.width - 1), yy = clamp(Math.round(p.y), 0, doc.height - 1);
            var dd = cc.getImageData(xx, yy, 1, 1).data;
            hex = rgbToHex(dd[0], dd[1], dd[2]);
          }
        } catch (err) {}
        if (!hex) return null;
        var toBg = opt.eyedropToBg;
        if (toBg) setBg(hex, !!commit); else setFg(hex, !!commit);
        return hex;
      }

      function startEyedropperPick(e, p) {
        var hex = pickAtClient(e.clientX, e.clientY, false);
        showLoupe(e.clientX, e.clientY, hex, opt.eyedropToBg ? T('背景色', 'BG') : T('前景色', 'FG'));
        session = { kind: 'pick' };
      }

      /* ==========================================================================
       * 17. 渐变 / 形状 / 移动图层
       * ========================================================================== */
      function drawGradientPatch(c, a, b) {
        var w = doc.width, h = doc.height;
        var tmp = makeCanvas(w, h);
        var tc = tmp.getContext('2d');
        var c1 = opt.gradReverse ? bgColor : fgColor, c2 = opt.gradReverse ? fgColor : bgColor;
        var grad;
        if (opt.gradType === 'radial') {
          var rad = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
          grad = tc.createRadialGradient(a.x, a.y, 0, a.x, a.y, rad);
        } else {
          grad = tc.createLinearGradient(a.x, a.y, b.x, b.y);
        }
        grad.addColorStop(0, c1); grad.addColorStop(1, c2);
        tc.fillStyle = grad;
        tc.globalAlpha = opt.gradOpacity / 100;
        tc.fillRect(0, 0, w, h);
        tc.globalAlpha = 1;
        c.drawImage(tmp, 0, 0);
      }

      function startGradient(e, p) {
        var layer = paintTarget();
        if (!layer) return;
        session = { kind: 'gradient', layer: layer, start: p, cur: p, base: layer.canvas, previewLayerId: layer.id, previewCanvas: makeCanvas(doc.width, doc.height), previewDirty: true };
      }
      function finishGradient(s) {
        var layer = findLayer(s.layer.id);
        if (layer && Math.hypot(s.cur.x - s.start.x, s.cur.y - s.start.y) > 3 / view.zoom) {
          beforeCompositeHook();
          var nc = cloneCanvas(s.previewCanvas);
          if (sel) {
            // 用原图+渐变再按选区合并，避免覆盖选区外
            var patch = makeCanvas(doc.width, doc.height), pc = patch.getContext('2d');
            drawGradientPatch(pc, s.start, s.cur);
            pc.globalCompositeOperation = 'destination-in'; pc.drawImage(sel.mask, 0, 0);
            nc.getContext('2d').drawImage(patch, 0, 0);
          }
          layer.canvas = nc;
          pushHistory(T('渐变填充', 'Gradient'));
          rememberColor(fgColor); rememberColor(bgColor);
        }
        session = null;
        syncAllUI();
      }

      function startShape(e, p) {
        if (!doc) return;
        session = { kind: 'shape', start: p, cur: p, square: e.shiftKey || opt.shapeSquare, fromCenter: e.altKey || opt.shapeFromCenter };
      }
      function finishShape(s) {
        var r = computeRectFromDrag(s.start, s.cur, s.square, s.fromCenter);
        if (r.w < 3 / view.zoom || r.h < 3 / view.zoom) {
          // 手指轻点（没有拖动）：在点击处放一个默认大小的形状，手机上超方便！
          var w = Math.min(doc.width * 0.35, 120), h = w;
          if (opt.shapeId === 'line') h = 2;
          r = { x: clamp(s.start.x - w / 2, 0, doc.width - w), y: clamp(s.start.y - h / 2, 0, doc.height - h), w: w, h: h };
        }
        var layer = createShapeLayer(opt.shapeId, r);
        doc.layers.push(layer);
        activeId = layer.id;
        pushHistory(T('新建形状', 'New Shape'));
        session = null;
        syncAllUI();
        toast(T('已添加形状，可用「移动」拖动位置', 'Shape added — drag to position'));
      }

      function startMove(e, p) {
        var layer = activeLayer();
        if (!layer) return;
        if (layer.type === 'adjustment') { toast(T('调整图层无需移动', 'Adjustment layer cannot be moved')); return; }
        if (layer.locked) { toast(T('图层已锁定', 'Layer is locked')); return; }
        var moveSel = (opt.moveScope === 'selection' && !!sel);
        session = {
          kind: 'move', layer: layer, start: p, sx: e.clientX, sy: e.clientY,
          moved: false, dx: 0, dy: 0, moveSel: moveSel,
          originBox: layer.box ? { x: layer.box.x, y: layer.box.y } : null,
          base: layer.canvas, previewLayerId: layer.id, previewCanvas: makeCanvas(doc.width, doc.height)
        };
      }

      function updateMoveSession(dxDoc, dyDoc) {
        var s = session;
        if (!s || s.kind !== 'move') return;
        s.dx = dxDoc; s.dy = dyDoc;
        var layer = s.layer;
        if (layer.type === 'raster') {
          var c = s.previewCanvas.getContext('2d');
          c.save();
          c.setTransform(1, 0, 0, 1, 0, 0);
          c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
          c.clearRect(0, 0, s.previewCanvas.width, s.previewCanvas.height);
          if (s.moveSel && sel) {
            // 移动选区内像素：底图挖空选区，再把选区像素放到新位置
            c.drawImage(s.base, 0, 0);
            c.globalCompositeOperation = 'destination-out'; c.drawImage(sel.mask, 0, 0);
            c.globalCompositeOperation = 'source-over';
            var patch = makeCanvas(doc.width, doc.height), pc = patch.getContext('2d');
            pc.drawImage(s.base, 0, 0);
            pc.globalCompositeOperation = 'destination-in'; pc.drawImage(sel.mask, 0, 0);
            c.drawImage(patch, Math.round(dxDoc), Math.round(dyDoc));
          } else {
            c.drawImage(s.base, Math.round(dxDoc), Math.round(dyDoc));
          }
          c.restore();
          requestRender(true);
        } else if (layer.box) {
          layer.box.x = s.originBox.x + dxDoc;
          layer.box.y = s.originBox.y + dyDoc;
          requestRender(true);
        }
      }

      function finishMove(s) {
        if (s.moved) {
          var layer = findLayer(s.layer.id);
          if (layer) {
            if (layer.type === 'raster') {
              layer.canvas = cloneCanvas(s.previewCanvas);
              if (s.moveSel) { deselect(true); }
            }
            pushHistory(T('移动图层', 'Move Layer'));
          }
        }
        session = null;
        invalidateComposite();
        syncAllUI();
      }

      function nudgeLayer(dx, dy, commitNow) {
        var l = activeLayer();
        if (!l || l.locked || l.type === 'adjustment' || !doc) return;
        if (l.type === 'raster') {
          var nc = makeCanvas(doc.width, doc.height);
          nc.getContext('2d').drawImage(l.canvas, dx, dy);
          l.canvas = nc;
        } else if (l.box) { l.box.x += dx; l.box.y += dy; }
        requestRender(true);
        updateChromeStatus();
        if (commitNow) { pushHistory(T('微调位置', 'Nudge')); syncAllUI(); }
        else {
          if (nudgeTimers.timer) clearTimeout(nudgeTimers.timer);
          nudgeTimers.timer = setTimeout(function () { pushHistory(T('微调位置', 'Nudge')); syncLayerThumbsSoon(); }, 450);
        }
      }

      /* ==========================================================================
       * 18. 像素滤镜：实时预览（降采样代理图保证流畅）+ 确认后全分辨率应用
       * ========================================================================== */
      function boxBlur(img, radius) {
        var w = img.width, h = img.height, d = img.data;
        var r = Math.max(1, Math.round(radius));
        for (var pass = 0; pass < 3; pass++) {
          for (var y = 0; y < h; y++) {
            var row = y * w, acc = [0, 0, 0, 0], cnt = 0, i, p;
            for (i = 0; i <= r && i < w; i++) { p = (row + i) * 4; acc[0] += d[p]; acc[1] += d[p + 1]; acc[2] += d[p + 2]; acc[3] += d[p + 3]; cnt++; }
            for (var x = 0; x < w; x++) {
              var o = (row + x) * 4, t0 = d[o], t1 = d[o + 1], t2 = d[o + 2], t3 = d[o + 3];
              d[o] = acc[0] / cnt; d[o + 1] = acc[1] / cnt; d[o + 2] = acc[2] / cnt; d[o + 3] = acc[3] / cnt;
              var addX = x + r + 1, subX = x - r;
              if (addX < w) { var ap = (row + addX) * 4; acc[0] += d[ap]; acc[1] += d[ap + 1]; acc[2] += d[ap + 2]; acc[3] += d[ap + 3]; cnt++; }
              if (subX >= 0) { acc[0] -= t0; acc[1] -= t1; acc[2] -= t2; acc[3] -= t3; cnt--; }
            }
          }
          for (var x2 = 0; x2 < w; x2++) {
            var acc2 = [0, 0, 0, 0], cnt2 = 0;
            for (var j = 0; j <= r && j < h; j++) { var p2 = (j * w + x2) * 4; acc2[0] += d[p2]; acc2[1] += d[p2 + 1]; acc2[2] += d[p2 + 2]; acc2[3] += d[p2 + 3]; cnt2++; }
            for (var y2 = 0; y2 < h; y2++) {
              var o2 = (y2 * w + x2) * 4, s0 = d[o2], s1 = d[o2 + 1], s2 = d[o2 + 2], s3 = d[o2 + 3];
              d[o2] = acc2[0] / cnt2; d[o2 + 1] = acc2[1] / cnt2; d[o2 + 2] = acc2[2] / cnt2; d[o2 + 3] = acc2[3] / cnt2;
              var addY = y2 + r + 1, subY = y2 - r;
              if (addY < h) { var bp = (addY * w + x2) * 4; acc2[0] += d[bp]; acc2[1] += d[bp + 1]; acc2[2] += d[bp + 2]; acc2[3] += d[bp + 3]; cnt2++; }
              if (subY >= 0) { acc2[0] -= s0; acc2[1] -= s1; acc2[2] -= s2; acc2[3] -= s3; cnt2--; }
            }
          }
        }
      }
      function convolve(img, kernel, divisor, offset) {
        var w = img.width, h = img.height, src = img.data;
        var out = new Uint8ClampedArray(src.length);
        var ks = Math.sqrt(kernel.length), half = Math.floor(ks / 2);
        divisor = divisor || 1; offset = offset || 0;
        for (var y = 0; y < h; y++) {
          for (var x = 0; x < w; x++) {
            var r = 0, g = 0, b = 0;
            for (var ky = 0; ky < ks; ky++) {
              for (var kx = 0; kx < ks; kx++) {
                var sy = clamp(y + ky - half, 0, h - 1), sx = clamp(x + kx - half, 0, w - 1);
                var p = (sy * w + sx) * 4, wv = kernel[ky * ks + kx];
                r += src[p] * wv; g += src[p + 1] * wv; b += src[p + 2] * wv;
              }
            }
            var o = (y * w + x) * 4;
            out[o] = r / divisor + offset; out[o + 1] = g / divisor + offset; out[o + 2] = b / divisor + offset; out[o + 3] = src[o + 3];
          }
        }
        img.data.set(out);
      }
      function pixelate(img, size) {
        var w = img.width, h = img.height, d = img.data;
        size = Math.max(2, Math.round(size));
        for (var y = 0; y < h; y += size) {
          for (var x = 0; x < w; x += size) {
            var r = 0, g = 0, b = 0, a = 0, n = 0;
            for (var yy = y; yy < Math.min(y + size, h); yy++) {
              for (var xx = x; xx < Math.min(x + size, w); xx++) {
                var p = (yy * w + xx) * 4; r += d[p]; g += d[p + 1]; b += d[p + 2]; a += d[p + 3]; n++;
              }
            }
            r /= n; g /= n; b /= n; a /= n;
            for (var y2 = y; y2 < Math.min(y + size, h); y2++) {
              for (var x2 = x; x2 < Math.min(x + size, w); x2++) {
                var p2 = (y2 * w + x2) * 4; d[p2] = r; d[p2 + 1] = g; d[p2 + 2] = b; d[p2 + 3] = a;
              }
            }
          }
        }
      }
      function grayOf(d, i) { return 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; }

      var FX_DEFS = {
        blur:       { zh: '高斯模糊', en: 'Gaussian Blur', params: [{ k: 'r', zh: '半径', en: 'Radius', min: 1, max: 60, step: 0.5, def: 4, unit: 'px' }] },
        sharpen:    { zh: '锐化', en: 'Sharpen', params: [{ k: 'a', zh: '强度', en: 'Amount', min: 0.1, max: 5, step: 0.1, def: 1.2, unit: '' }] },
        mosaic:     { zh: '马赛克', en: 'Mosaic', params: [{ k: 's', zh: '颗粒大小', en: 'Cell size', min: 2, max: 100, step: 1, def: 14, unit: 'px' }] },
        noise:      { zh: '添加杂色', en: 'Add Noise', params: [{ k: 'a', zh: '数量', en: 'Amount', min: 1, max: 100, step: 1, def: 20, unit: '%' }] },
        emboss:     { zh: '浮雕', en: 'Emboss', params: [{ k: 'a', zh: '强度', en: 'Strength', min: 0.5, max: 4, step: 0.1, def: 1, unit: '' }] },
        edges:      { zh: '查找边缘', en: 'Find Edges', params: [] },
        desaturate: { zh: '去色', en: 'Desaturate', params: [] },
        invert:     { zh: '反相', en: 'Invert', params: [] },
        threshold:  { zh: '阈值', en: 'Threshold', params: [{ k: 't', zh: '阈值', en: 'Level', min: 0, max: 255, step: 1, def: 128, unit: '' }] },
        posterize:  { zh: '色调分离', en: 'Posterize', params: [{ k: 'n', zh: '色阶', en: 'Levels', min: 2, max: 32, step: 1, def: 6, unit: '' }] },
        sepia:      { zh: '棕褐色', en: 'Sepia', params: [] },
        bw:         { zh: '黑白高对比', en: 'B&W Contrast', params: [] }
      };
      function fxName(id) { var f = FX_DEFS[id]; return f ? (IS_ZH ? f.zh : f.en) : id; }

      function runPixelFx(img, fxId, vals, scale) {
        scale = scale || 1;
        var d = img.data, i;
        switch (fxId) {
          case 'blur': boxBlur(img, Math.max(1, (vals.r || 1) * scale)); break;
          case 'sharpen': { var a = vals.a || 1; convolve(img, [0, -a, 0, -a, 1 + 4 * a, -a, 0, -a, 0], 1, 0); break; }
          case 'mosaic': pixelate(img, Math.max(2, (vals.s || 2) * scale)); break;
          case 'noise': {
            var amt = (vals.a || 0) * 2.55;
            for (i = 0; i < d.length; i += 4) { var n = (Math.random() - 0.5) * amt; d[i] = clamp(d[i] + n, 0, 255); d[i + 1] = clamp(d[i + 1] + n, 0, 255); d[i + 2] = clamp(d[i + 2] + n, 0, 255); }
            break;
          }
          case 'emboss': { var ea = vals.a || 1; convolve(img, [-2 * ea, -1 * ea, 0, -1 * ea, 1, 1 * ea, 0, 1 * ea, 2 * ea], 1, 0); break; }
          case 'edges': convolve(img, [-1, -1, -1, -1, 8, -1, -1, -1, -1], 1, 0); break;
          case 'desaturate': for (i = 0; i < d.length; i += 4) { var g = grayOf(d, i); d[i] = d[i + 1] = d[i + 2] = g; } break;
          case 'invert': for (i = 0; i < d.length; i += 4) { d[i] = 255 - d[i]; d[i + 1] = 255 - d[i + 1]; d[i + 2] = 255 - d[i + 2]; } break;
          case 'threshold': { var th = vals.t == null ? 128 : vals.t; for (i = 0; i < d.length; i += 4) { var v = grayOf(d, i) >= th ? 255 : 0; d[i] = d[i + 1] = d[i + 2] = v; } break; }
          case 'posterize': { var lv = Math.max(2, Math.round(vals.n || 6)) - 1; for (i = 0; i < d.length; i += 4) { d[i] = Math.round(d[i] / 255 * lv) / lv * 255; d[i + 1] = Math.round(d[i + 1] / 255 * lv) / lv * 255; d[i + 2] = Math.round(d[i + 2] / 255 * lv) / lv * 255; } break; }
          case 'sepia': for (i = 0; i < d.length; i += 4) { var r = d[i], gg = d[i + 1], bb = d[i + 2]; d[i] = clamp(0.393 * r + 0.769 * gg + 0.189 * bb, 0, 255); d[i + 1] = clamp(0.349 * r + 0.686 * gg + 0.168 * bb, 0, 255); d[i + 2] = clamp(0.272 * r + 0.534 * gg + 0.131 * bb, 0, 255); } break;
          case 'bw': for (i = 0; i < d.length; i += 4) { var gb = grayOf(d, i); gb = gb < 128 ? gb * 1.15 : Math.min(255, gb * 1.05); d[i] = d[i + 1] = d[i + 2] = gb; } break;
        }
      }

      function fxRegionBounds() {
        if (sel) {
          var x = clamp(Math.round(sel.bounds.x), 0, doc.width - 1), y = clamp(Math.round(sel.bounds.y), 0, doc.height - 1);
          var w = clamp(Math.round(sel.bounds.w), 1, doc.width - x), h = clamp(Math.round(sel.bounds.h), 1, doc.height - y);
          return { x: x, y: y, w: w, h: h };
        }
        return { x: 0, y: 0, w: doc.width, h: doc.height };
      }

      /* 作用于整层（画布已把选区外区域按原图/透明保留），预览与正式应用共用同一函数 */
      function filterFullLayerCanvas(srcCanvas, fxId, vals, pxScale) {
        var b = fxRegionBounds();
        var c = srcCanvas.getContext('2d');
        var patch = makeCanvas(b.w, b.h);
        var pc = patch.getContext('2d');
        pc.drawImage(srcCanvas, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h);
        var img = pc.getImageData(0, 0, b.w, b.h);
        runPixelFx(img, fxId, vals, pxScale || 1);
        pc.putImageData(img, 0, 0);
        if (sel) {
          pc.globalCompositeOperation = 'destination-in';
          pc.drawImage(sel.mask, -b.x, -b.y);
          pc.globalCompositeOperation = 'source-over';
        }
        var out = cloneCanvas(srcCanvas);
        out.getContext('2d').drawImage(patch, b.x, b.y);
        return out;
      }

      var fxPreviewBuf = null, fxRaf = 0, pendingFxVals = null;
      function setFilterPreview(fxId, vals) {
        var layer = activeLayer();
        if (!layer || layer.type !== 'raster' || !doc) return;
        pendingFxVals = { fxId: fxId, vals: vals, layerId: layer.id };
        if (fxRaf) return;
        fxRaf = setTimeout(function () {
          fxRaf = 0;
          if (!pendingFxVals) return;
          var p = pendingFxVals;
          var l = findLayer(p.layerId);
          if (!l || l.type !== 'raster') return;
          // 预览代理图最长边 900px，缩放像素半径参数 → 拖动滑块即时响应
          var ps = Math.min(1, 900 / Math.max(doc.width, doc.height));
          var pw = Math.max(1, Math.round(doc.width * ps)), ph = Math.max(1, Math.round(doc.height * ps));
          var proxy = makeCanvas(pw, ph);
          proxy.getContext('2d').drawImage(l.canvas, 0, 0, pw, ph);
          // 在代理分辨率上按缩放后的选区 bounds 处理
          var proxySel = sel;
          var proxyMask = null;
          var savedSel = sel;
          if (proxySel) {
            proxyMask = makeCanvas(pw, ph);
            proxyMask.getContext('2d').drawImage(proxySel.mask, 0, 0, pw, ph);
            var b = proxySel.bounds;
            sel = { bounds: { x: b.x * ps, y: b.y * ps, w: b.w * ps, h: b.h * ps }, mask: proxyMask };
          } else sel = null;
          var filtered = filterFullLayerCanvas(proxy, p.fxId, p.vals, ps);
          sel = savedSel;
          if (!fxPreviewBuf || fxPreviewBuf.width !== doc.width || fxPreviewBuf.height !== doc.height) fxPreviewBuf = makeCanvas(doc.width, doc.height);
          var fc = fxPreviewBuf.getContext('2d');
          fc.setTransform(1, 0, 0, 1, 0, 0);
          fc.clearRect(0, 0, doc.width, doc.height);
          // 未选区时整张替换；有选区时 filterFullLayerCanvas 已在原图层上保留选区外内容
          fc.drawImage(filtered, 0, 0, doc.width, doc.height);
          fxPreview = { layerId: l.id, canvas: fxPreviewBuf };
          requestRender(true);
        }, 30);
      }
      function clearFilterPreview() {
        pendingFxVals = null;
        if (fxRaf) { clearTimeout(fxRaf); fxRaf = 0; }
        if (fxPreview) { fxPreview = null; requestRender(true); }
      }
      function applyFilterFull(fxId, vals) {
        clearFilterPreview();
        var layer = fxTargetCheck();
        if (!layer) return;
        // 让 loading 先渲染一帧再跑全分辨率像素循环
        showBusy(T('正在应用「' + fxName(fxId) + '」…', 'Applying ' + fxName(fxId) + '…'));
        setTimeout(function () {
          try {
            layer.canvas = filterFullLayerCanvas(layer.canvas, fxId, vals);
            pushHistory(fxName(fxId));
            syncAllUI();
          } catch (e) {
            console.error(e);
            toast(T('滤镜处理失败', 'Filter failed'));
          } finally {
            hideBusy();
          }
        }, 30);
      }
      function fxTargetCheck() {
        var l = activeLayer();
        if (!l) { toast(T('请先打开文档', 'Open a document first')); return null; }
        if (l.type !== 'raster') { toast(T('滤镜需要栅格图层，请先在图层面板「栅格化」', 'Rasterize this layer to apply filters')); return null; }
        if (l.locked) { toast(T('图层已锁定', 'Layer is locked')); return null; }
        return l;
      }

      function applyPreset(p) {
        if (!doc) { toast(T('请先打开文档', 'Open a document first')); return; }
        var l = activeLayer();
        if (!l) return;
        l.adj = Object.assign(defaultAdj(), p.adj);
        pushHistory(T('滤镜预设 · ', 'Preset · ') + presetName(p));
        syncAllUI();
      }

      function showBusy(msg) {
        var el = $('busy-mask');
        if (!el) return;
        el.querySelector('.busy-text').textContent = msg || T('处理中…', 'Working…');
        el.classList.add('visible');
      }
      function hideBusy() {
        var el = $('busy-mask');
        if (el) el.classList.remove('visible');
      }

      /* ==========================================================================
       * 19. 指针与多点触控手势引擎（覆盖整个画布视口：包括画布外的灰色工作区！）
       * ========================================================================== */
      var activePtrs = new Map();
      var pinch = null, xfPinch = null, pinchRemainder = null;
      var mgStartTime = 0, mgMaxCount = 0, mgMoved = false;   // 双指轻点撤销 / 三指轻点重做检测

      function ptrList() { return Array.from(activePtrs.values()).slice(0, 2); }
      function distPts(a, b) { return Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)); }

      function beginPinch() {
        var p = ptrList();
        if (p.length < 2) return;
        // 双指落下：丢弃未完成单指会话（笔迹因只画在 session.temp 上，天然零残留！）
        if (session) {
          if (session.kind === 'move' && session.layer.type !== 'raster' && session.originBox && !session.moved) { /* 未移动 */ }
          session = null;
          invalidateComposite();
          syncAllUI();
        }
        var m = { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
        var vr = viewportRect();
        pinchRemainder = null;
        pinch = {
          d0: distPts(p[0], p[1]), z0: view.zoom, cx0: view.cx, cy0: view.cy,
          p0: screenToDoc(m.x, m.y), vrLeft: vr.left, vrTop: vr.top
        };
        hideLoupe();
        drawOverlay();
      }

      function updatePinch() {
        var p = ptrList();
        if (!pinch || p.length < 2 || !doc) return;
        if (Math.abs(distPts(p[0], p[1]) - pinch.d0) > 12) mgMoved = true;
        var m = { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
        var z = clamp(pinch.z0 * distPts(p[0], p[1]) / pinch.d0, ZOOM_MIN, ZOOM_MAX);
        view.zoom = z;
        view.cx = (m.x - pinch.vrLeft) - pinch.p0.x * z;
        view.cy = (m.y - pinch.vrTop) - pinch.p0.y * z;
        applyViewGeometry(true);   // 只更新 CSS 变换与叠加层，不重合成位图！
      }

      function beginXformPinch() {
        var p = ptrList();
        if (p.length < 2 || !xform) return;
        session = null;
        var m = { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
        xfPinch = {
          d0: distPts(p[0], p[1]), ang0: Math.atan2(p[1].y - p[0].y, p[1].x - p[0].x),
          m0: m, box0: { cx: xform.box.cx, cy: xform.box.cy, w: xform.box.w, h: xform.box.h, rot: xform.box.rot }
        };
      }

      function updateXformPinch() {
        var p = ptrList();
        if (!xfPinch || p.length < 2 || !xform) return;
        var m = { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
        var scale = distPts(p[0], p[1]) / xfPinch.d0;
        var dAng = Math.atan2(p[1].y - p[0].y, p[1].x - p[0].x) - xfPinch.ang0;
        var docStart = screenToDoc(xfPinch.m0.x, xfPinch.m0.y);
        var docNow = screenToDoc(m.x, m.y);
        var b0 = xfPinch.box0;
        xform.box.w = Math.max(4, b0.w * scale);
        xform.box.h = Math.max(4, b0.h * scale);
        xform.box.rot = b0.rot + dAng;
        xform.box.cx = b0.cx + (docNow.x - docStart.x);
        xform.box.cy = b0.cy + (docNow.y - docStart.y);
        drawOverlaySoon();
      }

      function startToolPointer(e) {
        var p = screenToDoc(e.clientX, e.clientY);
        lastPointer = { x: p.x, y: p.y, inside: p.x >= 0 && p.y >= 0 && p.x <= doc.width && p.y <= doc.height };
        if (spaceDown || tool === 'hand') {
          session = { kind: 'pan', lx: e.clientX, ly: e.clientY };
          canvasViewport.style.cursor = 'grabbing';
          return;
        }
        if (xform) {
          var h = xformHitAt(p);
          if (h) {
            xform.handle = h;
            session = {
              kind: 'xform', handle: h, start: p,
              origBox: { cx: xform.box.cx, cy: xform.box.cy, w: xform.box.w, h: xform.box.h, rot: xform.box.rot }
            };
            xform.origBox = session.origBox;
            xform.startAngle = Math.atan2(p.y - xform.box.cy, p.x - xform.box.cx);
          } else {
            session = { kind: 'pan', lx: e.clientX, ly: e.clientY };
          }
          return;
        }
        switch (tool) {
          case 'move': startMove(e, p); break;
          case 'marquee':
            session = { kind: 'marquee', start: p, cur: p, square: opt.marqueeSquare || e.shiftKey, fromCenter: opt.marqueeFromCenter || e.altKey, mode: (e.shiftKey ? 'add' : (e.altKey ? 'sub' : opt.selMode)) };
            break;
          case 'lasso': session = { kind: 'lasso', points: [p], mode: opt.selMode }; break;
          case 'wand': doWand(p, e); break;
          case 'crop': {
            var ch = cropHitAt(p);
            if (ch) {
              var an = computeCropAnchor(cropRect, ch);
              session = { kind: 'crop', handle: ch, start: p, rect: Object.assign({}, cropRect), anchor: an };
            } else {
              // 裁剪框外拖动 = 平移画布（避免误触破坏已调好的裁剪框）
              session = { kind: 'pan', lx: e.clientX, ly: e.clientY };
            }
            break;
          }
          case 'eyedropper': startEyedropperPick(e, p); break;
          case 'brush': startPaint(e, p, 'brush'); break;
          case 'eraser': startPaint(e, p, 'eraser'); break;
          case 'bucket': doBucket(p, e); break;
          case 'gradient': startGradient(e, p); break;
          case 'text':
            placeTextAt(p);
            break;
          case 'shape': startShape(e, p); break;
          case 'zoom':
            session = { kind: 'zoomTool', startX: e.clientX, startY: e.clientY, z0: view.zoom, moved: false, cx: e.clientX, cy: e.clientY };
            break;
        }
      }

      function computeCropAnchor(r, h) {
        var cx = r.x + r.w / 2, cy = r.y + r.h / 2;
        var ax = h.indexOf('w') !== -1 ? r.x + r.w : (h.indexOf('e') !== -1 ? r.x : cx);
        var ay = h.indexOf('n') !== -1 ? r.y + r.h : (h.indexOf('s') !== -1 ? r.y : cy);
        return { x: ax, y: ay };
      }

      function placeTextAt(p) {
        var box = { x: clamp(p.x, 0, Math.max(0, doc.width - 100)), y: clamp(p.y, 0, Math.max(0, doc.height - 60)), w: 240, h: opt.fontSize * 1.25 };
        var l = createTextLayer(T('输入文字', 'Text'), box);
        measureTextLayer(l);
        // 保持文字在画布内
        l.box.x = clamp(l.box.x, 0, Math.max(0, doc.width - l.box.w));
        l.box.y = clamp(l.box.y, 0, Math.max(0, doc.height - l.box.h));
        doc.layers.push(l);
        activeId = l.id;
        pushHistory(T('新建文字', 'New Text'));
        syncAllUI();
        if (uiHooks.openTextEditor) uiHooks.openTextEditor(l, true);
      }

      function onViewportPointerDown(e) {
        if (e.button === 2) { onCanvasContext(e); return; }
        closeFloatingPopovers();
        activePtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
        try { canvasViewport.setPointerCapture(e.pointerId); } catch (err) {}

        if (activePtrs.size >= 2) {
          e.preventDefault();
          if (activePtrs.size > mgMaxCount) mgMaxCount = activePtrs.size;
          if (mgMaxCount === 2 && !pinch && !xfPinch) mgStartTime = performance.now();
          if (xform) beginXformPinch(); else beginPinch();
          return;
        }
        if (pinch || pinchRemainder) return;
        mgMaxCount = 0; mgMoved = false;

        if (!doc) return;
        if (e.pointerType === 'mouse' && e.button !== 0 && !spaceDown) return;
        e.preventDefault();
        startToolPointer(e);
      }

      function onViewportPointerMove(e) {
        if (activePtrs.has(e.pointerId)) activePtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (xfPinch) { updateXformPinch(); return; }
        if (pinch) { updatePinch(); return; }
        if (pinchRemainder) {
          panBy(e.clientX - pinchRemainder.lx, e.clientY - pinchRemainder.ly);
          pinchRemainder.lx = e.clientX; pinchRemainder.ly = e.clientY;
          return;
        }
        if (!doc) return;
        if (!session) {
          var pHover = screenToDoc(e.clientX, e.clientY);
          lastPointer = { x: pHover.x, y: pHover.y, inside: pHover.x >= 0 && pHover.y >= 0 && pHover.x <= doc.width && pHover.y <= doc.height };
          if (tool === 'brush' || tool === 'eraser') drawOverlaySoon();
          updateChromeStatus();
          return;
        }
        if (session.kind === 'pan') {
          panBy(e.clientX - session.lx, e.clientY - session.ly);
          session.lx = e.clientX; session.ly = e.clientY;
          return;
        }
        var p = screenToDoc(e.clientX, e.clientY);
        lastPointer = { x: p.x, y: p.y, inside: p.x >= 0 && p.y >= 0 && p.x <= doc.width && p.y <= doc.height };
        switch (session.kind) {
          case 'move': {
            if (!session.moved) {
              if (Math.hypot(e.clientX - session.sx, e.clientY - session.sy) < 4) break;
              session.moved = true;
            }
            var dx = p.x - session.start.x, dy = p.y - session.start.y;
            updateMoveSession(dx, dy);
            break;
          }
          case 'marquee': session.cur = p; drawOverlaySoon(); break;
          case 'lasso':
            var pts = session.points, last = pts[pts.length - 1];
            if (Math.hypot(p.x - last.x, p.y - last.y) > 1.5 / view.zoom) { pts.push(p); drawOverlaySoon(); }
            break;
          case 'paint': {
            var evs = e.getCoalescedEvents ? e.getCoalescedEvents() : null;
            if (evs && evs.length > 1) {
              for (var i = 0; i < evs.length; i++) { var cp = screenToDoc(evs[i].clientX, evs[i].clientY); continuePaint(cp, evs[i].pressure); }
            } else continuePaint(p, e.pressure);
            drawOverlaySoon();
            break;
          }
          case 'gradient': session.cur = p; session.previewDirty = true; requestRender(true); drawOverlaySoon(); break;
          case 'shape': session.cur = p; drawOverlaySoon(); break;
          case 'crop': updateCropBySession(p); break;
          case 'xform': updateTransformBySession(p, e); break;
          case 'pick': {
            var hx = pickAtClient(e.clientX, e.clientY, false);
            showLoupe(e.clientX, e.clientY, hx, opt.eyedropToBg ? T('背景色', 'BG') : T('前景色', 'FG'));
            break;
          }
          case 'zoomTool': {
            var dy = e.clientY - session.startY;
            if (Math.abs(dy) > 6) session.moved = true;
            if (session.moved) setZoom(session.z0 * Math.exp(-dy * 0.008), session.cx, session.cy);
            break;
          }
        }
      }

      function screenClientFromDocStart(dp) { return docToScreen(dp.x, dp.y); }

      function onViewportPointerUp(e) {
        activePtrs.delete(e.pointerId);
        try { canvasViewport.releasePointerCapture(e.pointerId); } catch (err) {}

        if (xfPinch) {
          xfPinch = null;
          if (activePtrs.size >= 2) beginXformPinch();
          else if (activePtrs.size === 1) { var rem = ptrList()[0]; pinchRemainder = { lx: rem.x, ly: rem.y }; }
          else { pinchRemainder = null; syncAllUI(); }
          return;
        }
        if (pinch) {
          if (activePtrs.size >= 2) { beginPinch(); return; }
          pinch = null;
          if (activePtrs.size === 1) { var rp = ptrList()[0]; pinchRemainder = { lx: rp.x, ly: rp.y }; return; }
          pinchRemainder = null;
          // 双指轻点 = 撤销；三指轻点 = 重做（松手时全部手指都在 280ms 内抬起且无明显缩放）
          var elapsed = performance.now() - mgStartTime;
          var cnt = mgMaxCount;
          mgMaxCount = 0; mgStartTime = 0;
          if (!mgMoved && elapsed > 0 && elapsed < 290) {
            mgMoved = false;
            if (cnt === 2) { undo(); return; }
            if (cnt >= 3) { redo(); return; }
          }
          mgMoved = false;
          return;
        }
        if (pinchRemainder) {
          if (activePtrs.size === 0) pinchRemainder = null;
          return;
        }
        if (!session) return;
        if (e.type === 'pointercancel') { cancelCurrentSession(); return; }
        var s = session;
        switch (s.kind) {
          case 'pan': canvasViewport.style.cursor = toolCursor(); session = null; break;
          case 'move': finishMove(s); break;
          case 'marquee': {
            session = null;
            var r = computeRectFromDrag(s.start, s.cur, s.square, s.fromCenter);
            var minDoc = 4 / view.zoom;
            if (r.w < minDoc || r.h < minDoc) {
              if (s.mode === 'new') deselect(true);
              drawOverlay();
              break;
            }
            var mask = makeCanvas(doc.width, doc.height), mc = mask.getContext('2d');
            mc.fillStyle = '#fff'; mc.fillRect(r.x, r.y, r.w, r.h);
            if (opt.marqueeFeather > 0) {
              var bm = makeCanvas(doc.width, doc.height), bc = bm.getContext('2d');
              bc.filter = 'blur(' + opt.marqueeFeather + 'px)'; bc.drawImage(mask, 0, 0); bc.filter = 'none';
              mask = bm;
            }
            var prevSelMode = opt.selMode;
            opt.selMode = s.mode || opt.selMode;
            applyMarqueeMode(mask, r);
            opt.selMode = prevSelMode;
            if (opt.marqueeFeather > 0 && sel) featherSelection(opt.marqueeFeather);
            refreshSelUI();
            updateChromeStatus();
            break;
          }
          case 'lasso': {
            session = null;
            var ps = s.points;
            if (ps.length >= 3) {
              var path = new Path2D();
              path.moveTo(ps[0].x, ps[0].y);
              for (var i = 1; i < ps.length; i++) path.lineTo(ps[i].x, ps[i].y);
              path.closePath();
              var m = makeCanvas(doc.width, doc.height);
              m.getContext('2d').fillStyle = '#fff'; m.getContext('2d').fill(path);
              var md = opt.selMode;
              if (md !== 'new' && sel) combineSel(sel.mask, m, md);
              else {
                sel = { kind: 'lasso', mask: m, bounds: pathBoundsOf(ps), outline: path };
                refreshSelUI();
              }
              if (opt.marqueeFeather > 0) featherSelection(opt.marqueeFeather);
            } else if (s.mode === 'new') deselect(true);
            session = null;
            drawOverlay();
            break;
          }
          case 'paint': finishPaint(s); break;
          case 'gradient': finishGradient(s); break;
          case 'shape': finishShape(s); break;
          case 'crop': session = null; drawOverlay(); updateChromeStatus(); break;
          case 'xform': session = null; drawOverlay(); break;
          case 'pick': {
            session = null;
            var pickedHex = opt.eyedropToBg ? bgColor : fgColor;
            pickAtClient(e.clientX, e.clientY, true);
            pickedHex = opt.eyedropToBg ? bgColor : fgColor;
            hideLoupe();
            drawOverlaySoon();
            toast(T('已吸取颜色 ', 'Picked ') + pickedHex.toUpperCase());
            if (uiHooks.onPickFinished) uiHooks.onPickFinished(pickedHex);
            break;
          }
          case 'zoomTool': {
            session = null;
            if (!s.moved) setZoom(s.z0 * ((e.altKey || opt.zoomOut) ? 1 / 1.5 : 1.5), e.clientX, e.clientY);
            break;
          }
          default: session = null;
        }
        requestRender(true);
      }

      function cancelCurrentSession() {
        if (!session) return;
        if (session.kind === 'move' && session.moved) {
          var l = session.layer;
          if (l.type !== 'raster' && session.originBox && session.layer.box) { l.box.x = session.originBox.x; l.box.y = session.originBox.y; }
        }
        session = null;
        hideLoupe();
        invalidateComposite();
        drawOverlay();
      }

      function pathBoundsOf(pts) {
        var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (var i = 0; i < pts.length; i++) { minX = Math.min(minX, pts[i].x); minY = Math.min(minY, pts[i].y); maxX = Math.max(maxX, pts[i].x); maxY = Math.max(maxY, pts[i].y); }
        return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
      }

      function onCanvasContext(e) {
        if (!doc) return;
        if (e.preventDefault) e.preventDefault();
        // 鼠标右键（非触屏）：桌面式快捷菜单；触屏由长按以外的按钮/菜单面板提供
        if (e.clientX != null && uiHooks.openCanvasContextMenu) uiHooks.openCanvasContextMenu(e.clientX, e.clientY);
      }

      /* ==========================================================================
       * 20. 文件打开 / 导出
       * ========================================================================== */
      function dataUrlFromPayload(payload) {
        if (!payload) return null;
        if (payload.dataUrl) return payload.dataUrl;
        if (payload.dataURL) return payload.dataURL;
        if (payload.data) {
          var d = String(payload.data);
          return d.indexOf('data:') === 0 ? d : ('data:' + (payload.mime || 'image/png') + ';base64,' + d);
        }
        if (typeof payload === 'string' && payload.indexOf('data:image/') === 0) return payload;
        return null;
      }

      function openImage() {
        closeAllOverlays(true);
        IPC.openFile().then(function (payload) {
          if (!payload) return;
          var url = dataUrlFromPayload(payload);
          if (!url) { toast(T('未能读取该图片', 'Could not read image')); return; }
          var img = new Image();
          img.onload = function () { loadImageAsDocument(img, payload.name); };
          img.onerror = function () { toast(T('图片格式不受支持或已损坏', 'Unsupported or corrupted image')); };
          img.src = url;
        }, function (err) { toast(T('打开失败：' + ((err && err.message) || err), 'Open failed')); });
      }

      function openAsLayer() {
        if (!doc) { openImage(); return; }
        IPC.openFile().then(function (payload) {
          if (!payload) return;
          var url = dataUrlFromPayload(payload);
          if (!url) return;
          var img = new Image();
          img.onload = function () { importImageAsLayer(img, payload.name); };
          img.onerror = function () { toast(T('图片加载失败', 'Failed to load image')); };
          img.src = url;
        }, function () { toast(T('打开失败', 'Open failed')); });
      }

      var exportState = { format: 'image/png', quality: 0.92, scale: 1 };
      try { if (prefs.exportState) Object.assign(exportState, prefs.exportState); } catch (e) {}

      function exportExt(mime) { return mime === 'image/jpeg' ? 'jpg' : (mime === 'image/webp' ? 'webp' : 'png'); }
      function currentBaseName() {
        var t = docTitle || T('未命名', 'image');
        return t || 'image';
      }
      function renderExportCanvas(scaleOverride, formatOverride) {
        var fmt = formatOverride || exportState.format;
        var out = compositeToNewCanvas();
        var sc = scaleOverride != null ? scaleOverride : exportState.scale;
        var w = Math.max(1, Math.round(out.width * sc)), h = Math.max(1, Math.round(out.height * sc));
        var dst = makeCanvas(w, h);
        var c = dst.getContext('2d');
        c.imageSmoothingQuality = 'high';
        if (fmt === 'image/jpeg') { c.fillStyle = '#ffffff'; c.fillRect(0, 0, w, h); }
        c.drawImage(out, 0, 0, w, h);
        return dst;
      }
      function doExport(opts3) {
        opts3 = opts3 || {};
        if (!doc) { toast(T('请先打开或新建图片', 'Open or create an image first')); exitAfterSave = false; return; }
        var fmt = opts3.format || exportState.format;
        var quality = opts3.quality != null ? opts3.quality : exportState.quality;
        var scale = opts3.scale != null ? opts3.scale : exportState.scale;
        exportState = { format: fmt, quality: quality, scale: scale };
        prefs.exportState = exportState; savePrefs();
        var out = renderExportCanvas(scale, fmt);
        var ext = exportExt(fmt);
        var fname = currentBaseName() + '.' + ext;
        var dataUrl = out.toDataURL(fmt, quality);
        var base64 = dataUrl.split(',')[1] || '';
        showBusy(T('正在导出图片…', 'Exporting image…'));
        Promise.resolve(IPC.saveFile({
          defaultName: fname, name: fname, mime: fmt, quality: quality,
          data: base64, dataUrl: dataUrl, dataURL: dataUrl
        })).then(function (result) {
          hideBusy();
          var okRes = result === 'saved' || (result && typeof result === 'object' && !result.error && !result.__nwError && (result.name || result.path || result.uri || result.ok || result.saved));
          if (okRes) {
            markSavedNow();
            toast(T('已保存图片', 'Image saved'));
            if (exitAfterSave) { exitAfterSave = false; closeEditorWindow(); }
          } else if (result && (result.error || result.__nwError)) {
            exitAfterSave = false;
            toast(T('保存失败：' + (result.error || result.message || ''), 'Save failed'));
          } else {
            // 用户在系统另存为界面点了取消
            exitAfterSave = false;
          }
        }, function (err) {
          hideBusy();
          exitAfterSave = false;
          toast(T('保存失败：' + ((err && err.message) || err || T('未知错误', 'unknown')), 'Save failed'));
        });
      }
