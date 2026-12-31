      /* ==========================================================================
       * 24. 颜色面板（前景/背景切换、SV+色相、HEX/RGB、最近用色、色板、画布吸色返回）
       * ========================================================================== */
      var colorSheetState = { mode: 'fg', custom: null, svCanvas: null, hueCanvas: null, hexInput: null, rInput: null, gInput: null, bInput: null, previewDot: null, previewHex: null };
      var colorPickReturn = null;   // 从颜色面板进入吸管时的返回上下文

      function currentColorTargetGet() {
        var s = colorSheetState;
        if (s.custom) return s.custom.get();
        return s.mode === 'bg' ? bgColor : fgColor;
      }
      function applyTargetColor(hex, commit) {
        var s = colorSheetState;
        if (s.custom) { s.custom.set(hex, commit); return; }
        if (s.mode === 'bg') setBg(hex, commit);
        else setFg(hex, commit);
        if (commit && typeof refreshColorChipIfOpen === 'function') refreshColorChipIfOpen();
      }
      function refreshColorChipIfOpen() {
        if (uiHooks.buildOptionsBar && (tool === 'brush' || tool === 'shape' || tool === 'eyedropper')) buildOptionsBar();
      }

      onColorChange(function () {
        var fgEl = $('dock-fg'), bgEl = $('dock-bg');
        if (fgEl) fgEl.style.background = fgColor;
        if (bgEl) bgEl.style.background = bgColor;
        // 颜色面板打开时同步数值区（不打断正在输入的框）
        var cs = colorSheetState;
        if (sheetEntry && sheetEntry.id === 'color') {
          var cur = currentColorTargetGet();
          if (cs.previewDot) cs.previewDot.style.background = cur;
          if (cs.previewHex) cs.previewHex.textContent = cur.toUpperCase();
          if (document.activeElement !== cs.hexInput && cs.hexInput) cs.hexInput.value = cur.toUpperCase();
          var rgb = hexToRgb(cur);
          if (document.activeElement !== cs.rInput && cs.rInput) cs.rInput.value = rgb.r;
          if (document.activeElement !== cs.gInput && cs.gInput) cs.gInput.value = rgb.g;
          if (document.activeElement !== cs.bInput && cs.bInput) cs.bInput.value = rgb.b;
          if (cs.svCanvas) drawSVBoard();
          if (cs.hueCanvas) drawHueBar();
        }
        // 同步参数栏上的颜色圆点
        var dots = document.querySelectorAll('.color-chip-btn .dot');
        // 各 chip 有自己的 getter，由 _sync 刷新
        var chips = document.querySelectorAll('#optionsbar .color-chip-btn');
        for (var i = 0; i < chips.length; i++) if (chips[i]._sync) chips[i]._sync();
      });

      function openColorSheet(opts4) {
        opts4 = opts4 || {};
        colorSheetState.custom = (typeof opts4.get === 'function' && typeof opts4.set === 'function') ? { get: opts4.get, set: opts4.set } : null;
        if (opts4.mode) colorSheetState.mode = opts4.mode;
        else if (colorSheetState.custom) colorSheetState.mode = 'fg';
        openSheet({
          id: 'color', title: opts4.title || T('颜色', 'Color'), passive: true,
          headActions: [
            (function () {
              var b = iconBtn('eyedropperIcon', null, T('从画布吸取颜色', 'Pick from canvas'), 'sheet-close');
              b.innerHTML = '<svg viewBox="0 0 24 24">' + TOOL_ICONS.eyedropper + '</svg>';
              b.style.color = 'var(--accent)';
              b.addEventListener('click', function () {
                colorPickReturn = { prevTool: tool === 'eyedropper' ? 'brush' : tool, mode: colorSheetState.mode, custom: colorSheetState.custom, customTitle: opts4.title };
                closeAllOverlays(true);
                opt.eyedropToBg = (colorSheetState.mode === 'bg' && !colorSheetState.custom);
                setTool('eyedropper');
                toast(T('在画布上按住拖动即可取色，松手返回', 'Drag on canvas to pick color, release to return'));
              });
              return b;
            })()
          ],
          build: function (body) {
            var s = colorSheetState;
            var holder = mk('div', 'color-holder');
            if (!s.custom) {
              var tabsRow = mk('div', 'fgbg-tabs');
              tabsRow.appendChild(segDynamic([
                { value: 'fg', label: T('前景色', 'Foreground') },
                { value: 'bg', label: T('背景色', 'Background') }
              ], function () { return s.mode; }, function (v) { s.mode = v; buildBodyInner(holder); notifyColorChange(); }));
              var prev = mk('div', 'color-hex-preview');
              prev.appendChild(mk('i')); prev.appendChild(mk('span', '', currentColorTargetGet().toUpperCase()));
              s.previewDot = prev.querySelector('i'); s.previewHex = prev.querySelector('span');
              tabsRow.appendChild(prev);
              var swapB = iconBtn('swap', function () { swapFgBg(); buildBodyInner(holder); }, T('交换前景/背景色', 'Swap colors'), 'sheet-close');
              tabsRow.appendChild(swapB);
              body.appendChild(tabsRow);
            } else {
              var prev2 = mk('div', 'fgbg-tabs');
              var box = mk('div', 'color-hex-preview'); box.style.flex = '1';
              box.appendChild(mk('i')); box.appendChild(mk('span', '', currentColorTargetGet().toUpperCase()));
              s.previewDot = box.querySelector('i'); s.previewHex = box.querySelector('span');
              prev2.appendChild(box);
              body.appendChild(prev2);
            }
            body.appendChild(holder);
            buildBodyInner(holder);
          }
        });
      }

      function buildBodyInner(host) {
        host.innerHTML = '';
        var s = colorSheetState;

        var top = mk('div', 'picker-main');
        var sv = makeCanvas(260, 156); sv.id = 'sv-canvas';
        var hue = makeCanvas(32, 156); hue.id = 'hue-slider';
        top.appendChild(sv); top.appendChild(hue);
        host.appendChild(top);
        s.svCanvas = sv; s.hueCanvas = hue;

        var io = mk('div', 'color-io-row');
        var hexIn = mk('input', 'text-input'); hexIn.id = 'hex-input'; hexIn.value = currentColorTargetGet().toUpperCase(); hexIn.spellcheck = false; hexIn.style.flex = '1.4';
        var rIn = mk('input', 'text-input'); rIn.id = 'r-input'; rIn.type = 'number'; rIn.min = 0; rIn.max = 255; rIn.inputMode = 'numeric'; rIn.style.flex = '1'; rIn.title = 'R';
        var gIn = mk('input', 'text-input'); gIn.id = 'g-input'; gIn.type = 'number'; gIn.min = 0; gIn.max = 255; gIn.inputMode = 'numeric'; gIn.style.flex = '1'; gIn.title = 'G';
        var bIn = mk('input', 'text-input'); bIn.id = 'b-input'; bIn.type = 'number'; bIn.min = 0; bIn.max = 255; bIn.inputMode = 'numeric'; bIn.style.flex = '1'; bIn.title = 'B';
        io.appendChild(hexIn); io.appendChild(rIn); io.appendChild(gIn); io.appendChild(bIn);
        host.appendChild(io);
        s.hexInput = hexIn; s.rInput = rIn; s.gInput = gIn; s.bInput = bIn;

        hexIn.addEventListener('change', function () {
          var n = normalizeHex(hexIn.value);
          if (n) applyTargetColor(n, true); else hexIn.value = currentColorTargetGet().toUpperCase();
        });
        [rIn, gIn, bIn].forEach(function (inp) {
          inp.addEventListener('change', function () {
            applyTargetColor(rgbToHex(parseFloat(rIn.value) || 0, parseFloat(gIn.value) || 0, parseFloat(bIn.value) || 0), true);
          });
        });

        // SV / Hue 指针拖动（带 pointer capture，滑出边界也不中断）
        attachPickerDrag(sv, function (e) {
          var r = sv.getBoundingClientRect();
          var x = clamp((e.clientX - r.left) / r.width, 0, 1), y = clamp((e.clientY - r.top) / r.height, 0, 1);
          var baseHsv = rgbToHsv(hexToRgb(currentColorTargetGet()).r, hexToRgb(currentColorTargetGet()).g, hexToRgb(currentColorTargetGet()).b);
          var hex = hsvToHex(baseHsv.h, x, 1 - y);
          applyTargetColor(hex, false);
          drawSVBoard(); drawHueBar();
        }, function () { applyTargetColor(currentColorTargetGet(), true); });
        attachPickerDrag(hue, function (e) {
          var r = hue.getBoundingClientRect();
          var y = clamp((e.clientY - r.top) / r.height, 0, 1);
          var rgb = hexToRgb(currentColorTargetGet());
          var baseHsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
          applyTargetColor(hsvToHex(y * 360, baseHsv.s, baseHsv.v), false);
          drawSVBoard(); drawHueBar();
        }, function () { applyTargetColor(currentColorTargetGet(), true); });

        // 最近使用色
        var recLbl = mk('div', 'sw-sec-label');
        recLbl.appendChild(mk('span', '', T('最近使用', 'Recent')));
        var resetBtn = mk('button', '', T('默认黑白', 'Reset B/W'));
        resetBtn.style.cssText = 'font-size:11.5px;color:var(--accent)';
        resetBtn.addEventListener('click', function () { applyTargetColor('#000000', true); });
        recLbl.appendChild(resetBtn);
        host.appendChild(recLbl);
        host.appendChild(swatchGridNode(prefs.recentColors || [], true));

        host.appendChild(mk('div', 'sw-sec-label', T('常用色板', 'Swatches')));
        host.appendChild(swatchGridNode(SWATCHES, false));

        drawSVBoard(); drawHueBar();
      }

      function attachPickerDrag(el, onMove, onEnd) {
        el.addEventListener('pointerdown', function (e) {
          e.preventDefault(); e.stopPropagation();
          try { el.setPointerCapture(e.pointerId); } catch (err) {}
          onMove(e);
          function mv(ev) { onMove(ev); }
          function up(ev) {
            el.removeEventListener('pointermove', mv);
            el.removeEventListener('pointerup', up);
            el.removeEventListener('pointercancel', up);
            if (onEnd) onEnd(ev);
          }
          el.addEventListener('pointermove', mv);
          el.addEventListener('pointerup', up);
          el.addEventListener('pointercancel', up);
        });
      }

      function drawSVBoard() {
        var s = colorSheetState;
        if (!s.svCanvas) return;
        var cur = currentColorTargetGet();
        var rgb = hexToRgb(cur), hsvC = rgbToHsv(rgb.r, rgb.g, rgb.b);
        var c = s.svCanvas.getContext('2d'), w = s.svCanvas.width, h = s.svCanvas.height;
        c.fillStyle = hsvToHex(hsvC.h, 1, 1); c.fillRect(0, 0, w, h);
        var g1 = c.createLinearGradient(0, 0, w, 0);
        g1.addColorStop(0, 'rgba(255,255,255,1)'); g1.addColorStop(1, 'rgba(255,255,255,0)');
        c.fillStyle = g1; c.fillRect(0, 0, w, h);
        var g2 = c.createLinearGradient(0, 0, 0, h);
        g2.addColorStop(0, 'rgba(0,0,0,0)'); g2.addColorStop(1, 'rgba(0,0,0,1)');
        c.fillStyle = g2; c.fillRect(0, 0, w, h);
        var mx = hsvC.s * w, my = (1 - hsvC.v) * h;
        c.strokeStyle = '#000'; c.lineWidth = 4; c.beginPath(); c.arc(mx, my, 9, 0, Math.PI * 2); c.stroke();
        c.strokeStyle = '#fff'; c.lineWidth = 2.4; c.beginPath(); c.arc(mx, my, 9, 0, Math.PI * 2); c.stroke();
      }
      function drawHueBar() {
        var s = colorSheetState;
        if (!s.hueCanvas) return;
        var cur = currentColorTargetGet();
        var rgb = hexToRgb(cur), hsvC = rgbToHsv(rgb.r, rgb.g, rgb.b);
        var c = s.hueCanvas.getContext('2d'), h = s.hueCanvas.height;
        var g = c.createLinearGradient(0, 0, 0, h);
        for (var i = 0; i <= 6; i++) g.addColorStop(i / 6, hsvToHex(i * 60, 1, 1));
        c.fillStyle = g; c.fillRect(0, 0, s.hueCanvas.width, h);
        var y = (hsvC.h / 360) * h;
        c.fillStyle = '#fff'; c.fillRect(0, y - 3, s.hueCanvas.width, 6);
        c.strokeStyle = 'rgba(0,0,0,0.5)'; c.lineWidth = 1.5; c.strokeRect(0, y - 3, s.hueCanvas.width, 6);
      }
      function swatchGridNode(colors, isRecent) {
        var grid = mk('div', 'sw-grid');
        (colors || []).forEach(function (c) {
          var b = mk('button', 'sw-item');
          b.style.background = c;
          b.title = c;
          b.addEventListener('click', function () { applyTargetColor(c, true); });
          grid.appendChild(b);
        });
        return grid;
      }

      /* ==========================================================================
       * 25. 图层面板（大触控行、缩略图、内联重命名、眼睛/锁、底部动作网格）
       * ========================================================================== */
      var layerListContainer = null, layerOpRange = null, layerOpVal = null, blendSelectEl = null;

      function layerTypeLabel(l) {
        return { raster: T('栅格图层', 'Raster'), shape: T('形状图层', 'Shape'), text: T('文字图层', 'Text'), adjustment: T('调整图层', 'Adjustment') }[l.type] || l.type;
      }
      function layerThumbUrl(l) {
        if (l._thumbUrl) return l._thumbUrl;
        var tw = 72, th = 62;
        var t = makeCanvas(tw, th), tc = t.getContext('2d');
        if (l.type === 'adjustment') {
          tc.fillStyle = getVar('--panel-3'); tc.fillRect(0, 0, tw, th);
          tc.fillStyle = getVar('--accent');
          [16, 30, 44].forEach(function (yy, idx) {
            tc.fillRect(12, yy, 48, 3);
            tc.beginPath(); tc.arc([44, 26, 50][idx], yy + 1.5, 5, 0, Math.PI * 2); tc.fill();
          });
        } else {
          var tmp = makeCanvas(doc.width, doc.height);
          var oldXform = xform; xform = null; // 缩略图不叠加未提交变换框
          drawLayerContent(tmp.getContext('2d'), l, true);
          xform = oldXform;
          var sc = Math.min(tw / doc.width, th / doc.height);
          tc.drawImage(tmp, (tw - doc.width * sc) / 2, (th - doc.height * sc) / 2, doc.width * sc, doc.height * sc);
        }
        try { l._thumbUrl = t.toDataURL(); } catch (e) { l._thumbUrl = ''; }
        return l._thumbUrl;
      }

      function openLayersSheet() {
        openSheet({
          id: 'layers', title: T('图层', 'Layers'), passive: true,
          headActions: [
            (function () {
              var b = iconBtn('props', function () { openPropsSheet(); }, T('当前图层属性', 'Layer properties'), 'sheet-close');
              b.innerHTML = svgIcon('adjust');
              return b;
            })()
          ],
          build: function (body) {
            var quick = mk('div', 'layers-quick-row');
            quick.appendChild(layerQuickBtn('plus', T('新建图层', 'New Layer'), function () { cmdNewLayer(); }));
            quick.appendChild(layerQuickBtn('adjust', T('调整图层', 'Adjustment'), function () { cmdNewAdjustmentLayer(); }));
            quick.appendChild(layerQuickBtn('open', T('图片入层', 'Add Image'), function () { openAsLayer(); }));
            body.appendChild(quick);

            var mix = mk('div', 'layer-mix-row');
            blendSelectEl = mk('select', 'text-input');
            BLEND_MODES.forEach(function (m) { var o = document.createElement('option'); o.value = m.id; o.textContent = blendLabel(m.id); blendSelectEl.appendChild(o); });
            blendSelectEl.addEventListener('change', function () {
              var l = activeLayer();
              if (l) { l.blend = blendSelectEl.value; pushHistory(T('混合模式', 'Blend Mode')); requestRender(true); renderLayersListIfOpen(); }
            });
            var opWrap = mk('div', 'layer-op-wrap');
            opWrap.appendChild(mk('span', 'opt-label', T('透明', 'Alpha')));
            layerOpRange = mk('input'); layerOpRange.type = 'range'; layerOpRange.min = 0; layerOpRange.max = 100; layerOpRange.step = 1; layerOpRange.className = 'touch-range';
            layerOpVal = mk('span', 'op-val', '100%');
            layerOpRange.addEventListener('input', function () {
              var l = activeLayer();
              if (l) { l.opacity = parseInt(layerOpRange.value, 10); layerOpVal.textContent = l.opacity + '%'; requestRender(true); }
            });
            layerOpRange.addEventListener('change', function () {
              pushHistory(T('不透明度', 'Opacity')); renderLayersListIfOpen(); syncLayerThumbsSoon();
            });
            opWrap.appendChild(layerOpRange); opWrap.appendChild(layerOpVal);
            mix.appendChild(blendSelectEl); mix.appendChild(opWrap);
            body.appendChild(mix);

            layerListContainer = mk('div', 'layer-list-m');
            body.appendChild(layerListContainer);
            renderLayersListIfOpen();

            var grid = mk('div', 'layer-action-grid');
            grid.appendChild(layerActionBtn('edit', T('重命名', 'Rename'), function () { startInlineRename(layerListContainer.querySelector('.lrow.selected'), activeLayer()); }));
            grid.appendChild(layerActionBtn('dup', T('复制', 'Duplicate'), function () { cmdDuplicateLayer(); }));
            grid.appendChild(layerActionBtn('up', T('上移', 'Up'), function () { moveLayer(1); }));
            grid.appendChild(layerActionBtn('down', T('下移', 'Down'), function () { moveLayer(-1); }));
            grid.appendChild(layerActionBtn('filter', T('栅格化', 'Rasterize'), function () { cmdRasterize(); }));
            grid.appendChild(layerActionBtn('merge', T('合并向下', 'Merge'), function () { cmdMergeDown(); }));
            grid.appendChild(layerActionBtn('more', T('更多', 'More'), function (ev) { openLayerMoreSheet(); }));
            grid.appendChild(layerActionBtn('trash', T('删除', 'Delete'), function () { confirmDeleteLayer(); }, 'danger'));
            body.appendChild(grid);

            var hint = mk('div', 'hint-note', T('点按图层切换绘制目标；画笔会画到当前选中的图层上。', 'Tap a layer to target it. Brush strokes go to the selected layer.'));
            body.appendChild(hint);
          },
          onClose: function () { layerListContainer = null; blendSelectEl = null; layerOpRange = null; }
        });
      }

      function layerQuickBtn(icon, text, fn) {
        var b = mk('button');
        b.innerHTML = svgIcon(icon) + '<span>' + text + '</span>';
        b.addEventListener('click', function () { if (!doc) { toast(T('请先打开图片', 'Open an image first')); return; } fn(); });
        return b;
      }
      function layerActionBtn(icon, text, fn, cls) {
        var b = mk('button', cls || '');
        b.innerHTML = svgIcon(icon) + '<span>' + text + '</span>';
        b.dataset.la = icon;
        b.addEventListener('click', function (ev) { ev.stopPropagation(); if (!doc) return; fn(ev); });
        return b;
      }
      function confirmDeleteLayer() {
        var l = activeLayer();
        if (!l) return;
        if (doc.layers.length <= 1) { toast(T('至少保留一个图层', 'Keep at least one layer')); return; }
        cmdDeleteLayer();
      }

      function renderLayersListIfOpen() {
        if (!layerListContainer) return;
        var activeIdNow = activeId;
        layerListContainer.innerHTML = '';
        if (!doc) return;
        if (blendSelectEl) blendSelectEl.value = activeLayer() ? activeLayer().blend : 'normal';
        var al = activeLayer();
        if (layerOpRange && al) { layerOpRange.value = al.opacity; layerOpVal.textContent = al.opacity + '%'; }

        // 最上层图层显示在列表最上方（符合所有手机修图软件直觉）
        for (var i = doc.layers.length - 1; i >= 0; i--) {
          layerListContainer.appendChild(buildLayerRow(doc.layers[i]));
        }
        var selRow = layerListContainer.querySelector('.lrow.selected');
        if (selRow) {
          // 让选中行滚入列表可视区（只滚容器本身）
          var top = selRow.offsetTop - layerListContainer.offsetTop;
          var bot = top + selRow.offsetHeight;
          if (top < layerListContainer.scrollTop) layerListContainer.scrollTop = top;
          else if (bot > layerListContainer.scrollTop + layerListContainer.clientHeight) layerListContainer.scrollTop = bot - layerListContainer.clientHeight;
        }
        updateLayerActionDisabled();
      }

      function buildLayerRow(l) {
        var row = mk('div', 'lrow' + (l.id === activeId ? ' selected' : '') + (l.visible ? '' : ' hidden-layer'));
        row.dataset.lid = String(l.id);
        var eye = mk('button', 'lic-btn' + (l.visible ? '' : ' off'));
        eye.innerHTML = svgIcon(l.visible ? 'eye' : 'eyeOff');
        eye.title = T('显示/隐藏', 'Toggle visibility');
        eye.addEventListener('click', function (e) { e.stopPropagation(); l.visible = !l.visible; pushHistory(T('图层可见性', 'Visibility')); renderLayersListIfOpen(); requestRender(true); });
        row.appendChild(eye);

        var th = mk('div', 'lthumb');
        if (l.type === 'adjustment') th.innerHTML = svgIcon('adjust');
        else {
          try {
            var im = mk('img'); im.alt = ''; im.src = layerThumbUrl(l);
            th.appendChild(im);
          } catch (e) {}
        }
        row.appendChild(th);

        var nw = mk('div', 'lname-wrap');
        nw.appendChild(mk('div', 'lname', l.name));
        nw.appendChild(mk('div', 'ltype', layerTypeLabel(l) + (l.locked ? ' · ' + T('已锁定', 'Locked') : '')));
        row.appendChild(nw);

        var ren = mk('button', 'lic-btn');
        ren.innerHTML = svgIcon('edit'); ren.style.opacity = '0.7';
        ren.title = T('重命名', 'Rename');
        ren.addEventListener('click', function (e) { e.stopPropagation(); startInlineRename(row, l); });
        row.appendChild(ren);

        var lock = mk('button', 'lic-btn' + (l.locked ? '' : ' off'));
        lock.innerHTML = svgIcon(l.locked ? 'lock' : 'unlock');
        lock.addEventListener('click', function (e) { e.stopPropagation(); l.locked = !l.locked; renderLayersListIfOpen(); });
        row.appendChild(lock);

        row.addEventListener('click', function () {
          activeId = l.id;
          renderLayersListIfOpen();
          buildOptionsBar();
          requestRender(true);
          updateChromeStatus();
        });
        row.addEventListener('dblclick', function (e) { e.stopPropagation(); startInlineRename(row, l); });
        row.addEventListener('contextmenu', function (e) { e.preventDefault(); activeId = l.id; renderLayersListIfOpen(); openLayerMoreSheet(); });
        return row;
      }

      function startInlineRename(row, l) {
        if (!row || !l) return;
        var nw = row.querySelector('.lname-wrap');
        if (!nw) return;
        nw.innerHTML = '';
        var inp = mk('input', 'rename-row-input');
        inp.value = l.name; inp.maxLength = 40;
        nw.appendChild(inp);
        inp.focus(); inp.select();
        var done = false;
        function commit(saveIt) {
          if (done) return;
          done = true;
          var v = inp.value.trim();
          if (saveIt && v && v !== l.name) { l.name = v; pushHistory(T('重命名图层', 'Rename Layer')); }
          renderLayersListIfOpen();
        }
        inp.addEventListener('blur', function () { commit(true); });
        inp.addEventListener('keydown', function (e) {
          e.stopPropagation();
          if (e.key === 'Enter') { e.preventDefault(); inp.blur(); }
          if (e.key === 'Escape') { e.preventDefault(); commit(false); }
        });
      }

      function updateLayerActionDisabled() {
        if (!layerListContainer) return;
        var parent = layerListContainer.parentElement;
        if (!parent) return;
        var l = activeLayer();
        var setD = function (icon, dis) { var b = parent.querySelector('[data-la="' + icon + '"]'); if (b) b.disabled = !!dis; };
        setD('dup', !l);
        setD('edit', !l);
        setD('trash', !doc || doc.layers.length <= 1);
        setD('merge', !l || layerIndex(activeId) <= 0 || (doc.layers[layerIndex(activeId) - 1] && doc.layers[layerIndex(activeId) - 1].type === 'adjustment'));
        setD('up', !l || layerIndex(activeId) >= doc.layers.length - 1);
        setD('down', !l || layerIndex(activeId) <= 0);
        setD('filter', !l || l.type === 'raster' || l.type === 'adjustment');
      }

      function openLayerMoreSheet() {
        var l = activeLayer();
        if (!l) return;
        openDialog({
          title: l.name, subtitle: layerTypeLabel(l), id: 'layer-more',
          build: function (body, ctrl) {
            var tiles = mk('div', 'menu-grid');
            function addTile(icon, label, fn, cls, dis) {
              var b = mk('button', 'menu-tile' + (cls ? ' ' + cls : ''));
              b.innerHTML = svgIcon(icon) + '<span>' + label + '</span>';
              b.disabled = !!dis;
              b.addEventListener('click', function () { closeDialog(); fn(); });
              tiles.appendChild(b);
            }
            addTile('up', T('置顶', 'To Top'), function () { moveLayerEdge(true); }, '', layerIndex(l.id) >= doc.layers.length - 1);
            addTile('down', T('置底', 'To Bottom'), function () { moveLayerEdge(false); }, '', layerIndex(l.id) <= 0);
            addTile('dup', T('复制为新层', 'Duplicate'), cmdDuplicateLayer);
            addTile('layers', T('通过拷贝新建', 'Copy Pixels to Layer'), function () { copySelection(false, true); }, '', l.type !== 'raster');
            addTile('adjust', T('下方新建调整层', 'Adjustment Above'), function () { cmdNewAdjustmentLayer(); });
            addTile('lock', l.locked ? T('解锁图层', 'Unlock') : T('锁定图层', 'Lock'), function () { l.locked = !l.locked; renderLayersListIfOpen(); });
            addTile('plus', T('上方新建图层', 'New Layer Above'), cmdNewLayer);
            addTile('merge', T('向下合并', 'Merge Down'), cmdMergeDown, '', layerIndex(l.id) <= 0);
            addTile('trash', T('删除图层', 'Delete'), cmdDeleteLayer, 'danger', doc.layers.length <= 1);
            body.appendChild(tiles);
          },
          actions: [{ label: T('关闭', 'Close'), cls: 'btn-plain' }]
        });
      }

      /* ==========================================================================
       * 26. 美化面板：预设 / 调色 / 特效滤镜（实时预览） / 构图尺寸
       * ========================================================================== */
      var beautyTab = 'preset', adjustTargetMode = 'layer', adjLiveLayer = null, presetThumbCache = null;
      var beautyBodyEl = null;

      function openBeautySheet(tab) {
        if (tab) beautyTab = tab;
        openSheet({
          id: 'beauty', title: T('美化 · 调整与滤镜', 'Enhance'), passive: true,
          build: function (body) {
            beautyBodyEl = body;
            var tabs = mk('div', 'tab-bar');
            var defs = [
              { id: 'preset', zh: '滤镜预设', en: 'Presets' },
              { id: 'adjust', zh: '调色', en: 'Adjust' },
              { id: 'fx', zh: '特效', en: 'Effects' },
              { id: 'compose', zh: '构图尺寸', en: 'Crop & Size' }
            ];
            var holder = mk('div', 'beauty-holder');
            function drawTabs() {
              tabs.innerHTML = '';
              defs.forEach(function (d) {
                var b = mk('button', beautyTab === d.id ? 'on' : '', IS_ZH ? d.zh : d.en);
                b.dataset.tab = d.id;
                b.addEventListener('click', function () {
                  beautyTab = d.id;
                  if (fxPreview) clearFilterPreview();
                  drawTabs(); renderBeautyContent(holder);
                });
                tabs.appendChild(b);
              });
            }
            drawTabs();
            body.appendChild(tabs);
            body.appendChild(holder);
            renderBeautyContent(holder);
          },
          onClose: function () {
            if (fxPreview) clearFilterPreview();
            beautyBodyEl = null;
            adjLiveLayer = null;
          }
        });
      }

      function ensureLayerAdjTarget() {
        if (adjustTargetMode === 'adj') {
          if (!adjLiveLayer || !findLayer(adjLiveLayer.id)) {
            // 先找当前是否已有调整图层可用，避免滑一下建一堆
            var l = activeLayer();
            if (l && l.type === 'adjustment') adjLiveLayer = l;
            else {
              cmdNewAdjustmentLayer();
              adjLiveLayer = activeLayer();
            }
          }
          return adjLiveLayer;
        }
        adjLiveLayer = null;
        return activeLayer();
      }

      function renderBeautyContent(holder) {
        holder.innerHTML = '';
        if (!doc) { holder.appendChild(mk('div', 'hint-note', T('请先打开一张图片。', 'Open an image first.'))); return; }

        if (beautyTab === 'preset') {
          var modeRow = mk('div', 'fgbg-tabs');
          modeRow.appendChild(mk('span', 'opt-label', T('应用方式', 'Apply to')));
          modeRow.appendChild(segDynamic([
            { value: 'layer', label: T('当前图层', 'Current Layer') },
            { value: 'adj', label: T('新建调整层', 'New Adjustment') }
          ], function () { return adjustTargetMode; }, function (v) { adjustTargetMode = v; }));
          holder.appendChild(modeRow);

          var grid = mk('div', 'preset-grid');
          var baseImg = getPresetBaseDataUrl();
          PRESETS.forEach(function (p) {
            var card = mk('button', 'preset-card');
            var thumb = mk('div', 'preset-thumb');
            var url = presetThumbUrl(p, baseImg);
            if (url) thumb.style.backgroundImage = 'url(' + url + ')';
            card.appendChild(thumb);
            card.appendChild(mk('div', 'preset-name', presetName(p)));
            card.addEventListener('click', function () {
              applyPresetTarget(p);
              renderBeautyContent(holder);
            });
            grid.appendChild(card);
          });
          holder.appendChild(grid);
          holder.appendChild(mk('div', 'hint-note', T('预设是非破坏性的（写入图层调整参数），不满意可随时撤销或换个预设。', 'Presets are non-destructive adjustments — undo or switch anytime.')));
          return;
        }

        if (beautyTab === 'adjust') {
          var modeRow2 = mk('div', 'fgbg-tabs');
          modeRow2.appendChild(mk('span', 'opt-label', T('调整对象', 'Target')));
          modeRow2.appendChild(segDynamic([
            { value: 'layer', label: T('当前图层', 'Current Layer') },
            { value: 'adj', label: T('新建调整层', 'Adjustment Layer') }
          ], function () { return adjustTargetMode; }, function (v) { adjustTargetMode = v; adjLiveLayer = null; renderBeautyContent(holder); }));
          holder.appendChild(modeRow2);

          var target = activeLayer();
          if (adjustTargetMode === 'adj' && adjLiveLayer && findLayer(adjLiveLayer.id)) target = adjLiveLayer;
          ADJ_DEFS.forEach(function (d) {
            var row = mk('div', 'adj-slider-row');
            row.appendChild(mk('span', 'adj-lbl', adjLabel(d)));
            var r = mk('input'); r.type = 'range'; r.className = 'touch-range';
            r.min = d.min; r.max = d.max; r.step = d.step || 1;
            var curL = (adjustTargetMode === 'adj' && adjLiveLayer) ? adjLiveLayer : activeLayer();
            var v0 = (curL && curL.adj) ? curL.adj[d.key] : d.def;
            r.value = v0; r.disabled = adjustTargetMode === 'layer' && (!curL || !curL.adj);
            var val = mk('button', 'opt-val-badge', fmtNum(v0) + d.unit); val.style.width = '54px';
            function applyAdj(v, commit) {
              var l = ensureLayerAdjTarget();
              if (!l || !l.adj) { toast(T('当前图层不支持调色', 'Layer does not support adjustments')); return; }
              l.adj[d.key] = parseFloat(v);
              val.textContent = fmtNum(v) + d.unit;
              requestRender(true);
              if (commit) { pushHistory(T('调整 · ', 'Adjust ') + adjLabel(d)); renderLayersListIfOpen(); }
            }
            r.addEventListener('input', function () { applyAdj(r.value, false); });
            r.addEventListener('change', function () { applyAdj(r.value, true); });
            val.addEventListener('click', function () { openSliderPopover(val, adjLabel(d), parseFloat(r.value), d.min, d.max, d.step || 1, function (v) { r.value = v; applyAdj(v, false); }, null, d.unit, function () { applyAdj(r.value, true); }); });
            var rst = iconBtn('reset', function () { r.value = d.def; applyAdj(d.def, true); }, T('重置此项', 'Reset'), 'adj-reset');
            row.appendChild(r); row.appendChild(val); row.appendChild(rst);
            holder.appendChild(row);
          });
          var resetAll = mbtn(T('重置当前图层全部调整', 'Reset All Adjustments'), 'btn-plain', function () {
            var l = activeLayer();
            if (l && l.adj) { l.adj = defaultAdj(); pushHistory(T('重置调整', 'Reset Adjustments')); renderBeautyContent(holder); requestRender(true); }
          });
          resetAll.style.cssText = 'width:100%;height:44px;border-radius:12px;margin-top:12px';
          holder.appendChild(resetAll);
          return;
        }

        if (beautyTab === 'fx') {
          var grid2 = mk('div', 'fx-grid-m');
          var iconsMap = { blur: 'compare', sharpen: 'target', mosaic: 'grid', noise: 'grid', emboss: 'layers', edges: 'wand', desaturate: 'color', invert: 'color', threshold: 'adjust', posterize: 'layers', sepia: 'color', bw: 'color' };
          Object.keys(FX_DEFS).forEach(function (id) {
            var b = mk('button', 'fx-card');
            b.innerHTML = svgIcon(iconsMap[id] || 'filter') + '<span>' + fxName(id) + '</span>';
            b.addEventListener('click', function () { openFilterPreviewModal(id); });
            grid2.appendChild(b);
          });
          holder.appendChild(grid2);
          holder.appendChild(mk('div', 'hint-note', T('点击特效后在原图上实时预览，确认无误再点「应用」，取消不会留下痕迹。', 'Filters preview live on your image. Apply to commit or cancel cleanly.')));
          if (sel) {
            holder.appendChild(mk('div', 'hint-note', T('当前存在选区：特效将只作用于选区内部。', 'A selection is active: effects apply inside it only.')));
          }
          return;
        }

        // compose：构图与尺寸
        var cropBtn = mbtn(T('进入裁剪工具', 'Open Crop Tool'), 'big-primary', function () {
          closeAllOverlays(true);
          setTool('crop');
        });
        cropBtn.style.marginBottom = '14px';
        holder.appendChild(cropBtn);

        var g = mk('div', 'menu-grid');
        g.style.gridTemplateColumns = 'repeat(3, 1fr)';
        function tile(icon, label, fn, primary) {
          var b = mk('button', 'menu-tile' + (primary ? ' primary' : ''));
          b.innerHTML = svgIcon(icon) + '<span>' + label + '</span>';
          b.addEventListener('click', function () { fn(); });
          g.appendChild(b);
        }
        tile('rotateL', T('左旋 90°', 'Rotate CCW'), function () { rotateDoc('ccw'); });
        tile('rotateR', T('右旋 90°', 'Rotate CW'), function () { rotateDoc('cw'); });
        tile('rotateR', T('旋转 180°', 'Rotate 180°'), function () { rotateDoc('180'); });
        tile('flipH', T('水平镜像', 'Flip H'), function () { flipDoc(true); });
        tile('flipV', T('垂直镜像', 'Flip V'), function () { flipDoc(false); });
        tile('crop', T('裁剪到选区', 'Crop to Sel'), function () { closeAllOverlays(true); cropToSelection(); });
        tile('fit', T('图像大小', 'Image Size'), cmdImageSizeDialog);
        tile('layers', T('画布大小', 'Canvas Size'), cmdCanvasSizeDialog);
        tile('merge', T('拼合图像', 'Flatten'), function () {
          closeAllOverlays(true);
          confirmDialog(T('拼合图像', 'Flatten Image'), T('将所有可见图层合并为一个图层（可用撤销恢复）。', 'Merge all visible layers into one (undoable).'), T('拼合', 'Flatten'), flattenImage);
        });
        holder.appendChild(g);
      }

      function applyPresetTarget(p) {
        if (!doc) return;
        var l = ensureLayerAdjTarget();
        if (!l) return;
        if (!l.adj) l.adj = defaultAdj();
        l.adj = Object.assign(defaultAdj(), p.adj);
        pushHistory(T('预设 · ', 'Preset · ') + presetName(p));
        syncAllUI();
        toast(T('已应用预设「', 'Applied preset "') + presetName(p) + T('」', '"'));
      }

      function getPresetBaseDataUrl() {
        if (!doc) return '';
        if (presetThumbCache && presetThumbCache.w === doc.width && presetThumbCache.h === doc.height && presetThumbCache.ref === doc.origCanvas) return presetThumbCache.data;
        var base = doc.origCanvas || compositeToNewCanvas();
        var maxW = 360;
        var sc = Math.min(1, maxW / base.width);
        var t = makeCanvas(base.width * sc, base.height * sc);
        t.getContext('2d').drawImage(base, 0, 0, t.width, t.height);
        var url = t.toDataURL('image/jpeg', 0.82);
        presetThumbCache = { w: doc.width, h: doc.height, ref: doc.origCanvas, data: url, canvas: t };
        presetThumbBlobCache = {};
        return url;
      }
      var presetThumbBlobCache = {};
      function presetThumbUrl(p, baseUrl) {
        if (presetThumbBlobCache[p.id]) return presetThumbBlobCache[p.id];
        if (!presetThumbCache || !presetThumbCache.canvas) return '';
        var src = presetThumbCache.canvas;
        var c = makeCanvas(src.width, src.height), ctx2 = c.getContext('2d');
        ctx2.filter = filterString(Object.assign(defaultAdj(), p.adj));
        ctx2.drawImage(src, 0, 0);
        try { presetThumbBlobCache[p.id] = c.toDataURL('image/jpeg', 0.8); } catch (e) { return ''; }
        return presetThumbBlobCache[p.id];
      }

      /* ---- 滤镜参数实时预览（不压暗画布，所见即所得） ---- */
      function openFilterPreviewModal(fxId) {
        var layer = fxTargetCheck();
        if (!layer) return;
        var def = FX_DEFS[fxId];
        var vals = {};
        def.params.forEach(function (p) { vals[p.k] = p.def; });

        // 若画布正在裁剪/变换，先清掉预览冲突
        clearFilterPreview();
        var hadSheet = sheetEntry;
        var savedView = { zoom: view.zoom, cx: view.cx, cy: view.cy };
        if (hadSheet) {
          // 暂时收起底层美化面板，把整个上半屏留给画布看实时预览；关闭预览后原样恢复
          var shEl = $('sheet');
          shEl.style.visibility = 'hidden';
          $('sheet-backdrop').classList.remove('visible');
        }
        openDialog({
          id: 'filter-preview', title: fxName(fxId), subtitle: sel ? T('实时预览 · 作用于选区', 'Live preview · selection only') : T('实时预览 · 作用于当前图层', 'Live preview · active layer'),
          bottomCard: true, noMask: true, maskClosable: true, headClose: true,
          onClose: function () {
            clearFilterPreview();
            if (hadSheet && sheetEntry === hadSheet) {
              $('sheet').style.visibility = '';
              $('sheet-backdrop').classList.add('visible');
            }
            view.zoom = savedView.zoom; view.cx = savedView.cx; view.cy = savedView.cy;
            applyViewGeometry(true);
          },
          actions: [
            { label: T('取消', 'Cancel'), cls: 'btn-plain' },
            { label: T('应用滤镜', 'Apply'), cls: 'btn-primary', close: true, fn: function () { applyFilterFull(fxId, vals); } }
          ],
          build: function (body) {
            if (!def.params.length) {
              var tip = mk('div', '', T('画布已实时显示效果，点击「应用滤镜」确认。', 'Canvas shows a live preview. Tap Apply to confirm.'));
              tip.style.cssText = 'font-size:13px;color:var(--text-2);padding:6px 0 12px;line-height:1.5';
              body.appendChild(tip);
            }
            def.params.forEach(function (p) {
              var wrap = mk('div', 'field-block');
              var head = mk('div', 'pop-title');
              var vLbl = mk('span', '', fmtNum(vals[p.k]) + (p.unit || ''));
              head.appendChild(mk('span', '', IS_ZH ? p.zh : p.en)); head.appendChild(vLbl);
              var line = mk('div', 'pop-slider-line');
              var r = mk('input'); r.type = 'range'; r.className = 'touch-range';
              r.min = p.min; r.max = p.max; r.step = p.step || 1; r.value = vals[p.k];
              var num = mk('input', 'pop-num'); num.type = 'number'; num.min = p.min; num.max = p.max; num.step = p.step || 1; num.value = vals[p.k];
              function upd(v) {
                v = clamp(parseFloat(v) || 0, p.min, p.max);
                vals[p.k] = v; r.value = v; num.value = v; vLbl.textContent = fmtNum(v) + (p.unit || '');
                setFilterPreview(fxId, vals);
              }
              r.addEventListener('input', function () { upd(r.value); });
              num.addEventListener('change', function () { upd(num.value); });
              line.appendChild(r); line.appendChild(num);
              wrap.appendChild(head); wrap.appendChild(line);
              body.appendChild(wrap);
            });
          }
        });
        // 初始立即触发一次预览（如反相/去色无参数滤镜）
        setFilterPreview(fxId, vals);
        setTimeout(function () {
          if (!dialogEntry || dialogEntry.id !== 'filter-preview' || !doc) return;
          var cardEl = document.querySelector('#dialog-wrap .dialog');
          var cardH = cardEl ? cardEl.offsetHeight : 230;
          var availH = Math.max(140, canvasViewport.clientHeight - cardH - 28);
          var z = Math.min((canvasViewport.clientWidth - 44) / doc.width, (availH - 16) / doc.height);
          z = clamp(z, ZOOM_MIN, 4);
          view.zoom = z;
          view.cx = (canvasViewport.clientWidth - doc.width * z) / 2;
          view.cy = 18 + Math.max(0, (availH - doc.height * z) / 2);
          applyViewGeometry(true);
        }, 60);
      }

      /* ==========================================================================
       * 27. 图层属性面板（形状/文字参数、位置微调、自由变换）
       * ========================================================================== */
      function openPropsSheet() {
        if (!doc) return;
        var l = activeLayer();
        if (!l) return;
        openSheet({
          id: 'props', title: T('图层属性', 'Layer Properties'), passive: true,
          subtitle: l.name,
          build: function (body) {
            body.innerHTML = '';
            if (l.type === 'text') {
              var editTa = mk('button', 'btn-plain', T('编辑文字内容与样式…', 'Edit Text & Style…'));
              editTa.style.cssText = 'width:100%;height:46px;border-radius:12px;margin-bottom:14px;font-size:14px';
              editTa.addEventListener('click', function () { openTextEditor(l, false); });
              body.appendChild(editTa);
            }
            if (l.type === 'shape') {
              addPropNum(body, T('宽度', 'Width'), l.box.w, 1, 10000, function (v) { l.box.w = v; });
              addPropNum(body, T('高度', 'Height'), l.box.h, 1, 10000, function (v) { l.box.h = v; });
              addPropNum(body, T('圆角半径', 'Corner Radius'), l.radius || 0, 0, 500, function (v) { l.radius = v; });
              var srow = mk('div', 'field-block');
              srow.appendChild(mk('div', 'field-label', T('形状种类', 'Shape Type')));
              var selS = mk('select', 'text-input');
              SHAPES.forEach(function (s) { var o = document.createElement('option'); o.value = s.id; o.textContent = IS_ZH ? s.zh : s.en; selS.appendChild(o); });
              selS.value = l.shape;
              selS.addEventListener('change', function () { l.shape = selS.value; pushHistory(T('修改形状', 'Change Shape')); requestRender(true); renderLayersListIfOpen(); });
              srow.appendChild(selS); body.appendChild(srow);

              addPropColor(body, T('填充颜色', 'Fill Color'), function () { return l.fill; }, function (h) { l.fill = h; });
              addPropNum(body, T('描边宽度', 'Stroke Width'), l.strokeWidth || 0, 0, 200, function (v) { l.strokeWidth = v; });
              addPropColor(body, T('描边颜色', 'Stroke Color'), function () { return l.stroke; }, function (h) { l.stroke = h; });
            }
            if (l.box || l.type === 'raster') {
              body.appendChild(mk('div', 'field-label', T('位置微调（点按或长按连续移动）', 'Position nudge (tap or hold)')));
              var centerBox = mk('div'); centerBox.style.textAlign = 'center'; centerBox.appendChild(nudgePadNode()); body.appendChild(centerBox);
            }
            var actRow = mk('div', 'layers-quick-row'); actRow.style.marginTop = '10px';
            actRow.appendChild(layerQuickBtn('move', T('自由变换', 'Free Transform'), function () { closeAllOverlays(true); startTransform(); }));
            if (l.type !== 'raster' && l.type !== 'adjustment') actRow.appendChild(layerQuickBtn('layers', T('栅格化', 'Rasterize'), cmdRasterize));
            body.appendChild(actRow);
          }
        });
      }

      function addPropNum(body, label, val, min, max, onLive) {
        var values = { v: Math.round(val * 100) / 100 };
        buildFieldRow(body, { key: 'v', label: label, type: 'number', min: min, max: max, value: values.v, step: 1 }, values, function () {
          onLive(values.v); requestRender(true);
        });
        // 数字输入 change 时记入历史（步进按钮每次点击由防抖统一记录）
        var blocks = body.querySelectorAll('.field-block');
        var lastBlock = blocks[blocks.length - 1];
        var inp = lastBlock.querySelector('input');
        var btns = lastBlock.querySelectorAll('.stepper-btn');
        var commitTimer = null;
        function scheduleCommit() { if (commitTimer) clearTimeout(commitTimer); commitTimer = setTimeout(function () { pushHistory(T('修改属性', 'Edit Property')); renderLayersListIfOpen(); }, 350); }
        inp.addEventListener('change', function () { scheduleCommit(); });
        btns.forEach(function (b) { b.addEventListener('click', scheduleCommit); });
      }
      function addPropColor(body, label, getFn, setFn) {
        var row = mk('div', 'field-block');
        var chip = colorChip(label + '：' + getFn().toUpperCase(), getFn, function () {
          openColorSheet({ title: label, get: getFn, set: function (h, commit) { setFn(h); requestRender(true); if (commit) { pushHistory(label); renderLayersListIfOpen(); chip.querySelector('span').textContent = label + '：' + h.toUpperCase(); chip._sync(); } } });
        });
        chip.style.width = '100%'; chip.style.height = '46px'; chip.style.borderRadius = '13px'; chip.style.paddingLeft = '10px';
        row.appendChild(chip); body.appendChild(row);
      }

      /* ==========================================================================
       * 28. 文字编辑弹窗（实时上画布、软键盘避让、确认/取消边界清晰）
       * ========================================================================== */
      function openTextEditor(layer, isNewLayer) {
        if (!layer || layer.type !== 'text') return;
        var backup = cloneLayerShallow(layer);
        backup.text = layer.text;
        var historyBeforeCount = editHistory.length, historyIdxBefore = histIndex;
        var vals = { text: layer.text, size: layer.size, font: layer.font, bold: layer.bold, italic: layer.italic, align: layer.align, color: layer.color };

        openDialog({
          id: 'text-editor', title: isNewLayer ? T('添加文字', 'Add Text') : T('编辑文字', 'Edit Text'), bottomCard: true,
          maskClosable: false, headClose: false,
          actions: [
            { label: T('取消', 'Cancel'), cls: 'btn-plain', fn: function () {
              if (isNewLayer) {
                // 新放置的文字层：回滚到放置前的历史快照
                gotoHistory(historyIdxBefore);
              } else {
                var idx = layerIndex(layer.id);
                if (idx >= 0) {
                  var restored = cloneLayerShallow(backup);
                  restored.canvas = layer.canvas;
                  doc.layers[idx] = restored;
                }
                syncAllUI();
              }
            } },
            { label: T('完成', 'Done'), cls: 'btn-primary', fn: function () {
              var l = findLayer(layer.id);
              if (l) {
                l.text = vals.text.trim() ? vals.text : '';
                if (!l.text.trim()) {
                  var idx2 = layerIndex(l.id);
                  if (idx2 >= 0) doc.layers.splice(idx2, 1);
                  activeId = doc.layers.length ? doc.layers[doc.layers.length - 1].id : null;
                } else {
                  l.name = l.text.split('\n')[0].slice(0, 12) || l.name;
                  measureTextLayer(l);
                }
                pushHistory(T('文字内容', 'Text Content'));
                rememberColor(l.color || fgColor);
              }
              setTool('move');
              syncAllUI();
            } }
          ],
          build: function (body) {
            var ta = mk('textarea', 'text-input');
            ta.value = layer.text; ta.placeholder = T('输入文字…', 'Type text…');
            ta.style.fontSize = '18px';
            ta.addEventListener('input', function () {
              vals.text = ta.value; layer.text = ta.value;
              measureTextLayer(layer); requestRender(true);
            });
            body.appendChild(ta);
            ta.parentElement && (ta.style.marginBottom = '12px', ta.style.marginTop = '2px');

            // 字体选择
            var fsSel = mk('select', 'text-input');
            FONTS.forEach(function (f) { var o = document.createElement('option'); o.value = f; o.textContent = f; fsSel.appendChild(o); });
            fsSel.value = layer.font;
            fsSel.addEventListener('change', function () { vals.font = layer.font = fsSel.value; opt.fontFamily = fsSel.value; measureTextLayer(layer); requestRender(true); });
            var fWrap = mk('div', 'field-block'); fWrap.style.marginTop = '10px';
            fWrap.appendChild(mk('div', 'field-label', T('字体', 'Font'))); fWrap.appendChild(fsSel); body.appendChild(fWrap);

            // 字号滑块 + B/I
            var szRow = mk('div', 'adj-slider-row');
            szRow.appendChild(mk('span', 'adj-lbl', T('字号', 'Size')));
            var szR = mk('input'); szR.type = 'range'; szR.min = 8; szR.max = 240; szR.step = 1; szR.value = layer.size; szR.className = 'touch-range';
            var szVal = mk('span', 'adj-val', layer.size + 'px');
            szR.addEventListener('input', function () { vals.size = layer.size = parseInt(szR.value, 10); szVal.textContent = layer.size + 'px'; opt.fontSize = layer.size; measureTextLayer(layer); requestRender(true); });
            szRow.appendChild(szR); szRow.appendChild(szVal);
            body.appendChild(szRow);

            var styleRow = mk('div', 'fgbg-tabs');
            var bBold = optPill('B 粗体', layer.bold, function () { layer.bold = vals.bold = !layer.bold; bBold.classList.toggle('on', layer.bold); measureTextLayer(layer); requestRender(true); });
            var bIt = optPill('I 斜体', layer.italic, function () { layer.italic = vals.italic = !layer.italic; bIt.classList.toggle('on', layer.italic); measureTextLayer(layer); requestRender(true); });
            styleRow.appendChild(bBold); styleRow.appendChild(bIt);
            styleRow.appendChild(segDynamic([
              { value: 'left', label: T('左对齐', 'Left') },
              { value: 'center', label: T('居中', 'Center') },
              { value: 'right', label: T('右对齐', 'Right') }
            ], function () { return layer.align; }, function (v) { layer.align = vals.align = v; requestRender(true); }));
            styleRow.style.flexWrap = 'wrap';
            body.appendChild(styleRow);

            // 颜色快捷色板
            var colLbl = mk('div', 'field-label'); colLbl.style.marginTop = '10px'; colLbl.textContent = T('文字颜色', 'Text Color');
            body.appendChild(colLbl);
            var colGrid = mk('div', 'sw-grid'); colGrid.style.gridTemplateColumns = 'repeat(9, 1fr)';
            ['#ffffff', '#000000', '#ff4d4f', '#faad14', '#52c41a', '#1677ff', '#722ed1', '#eb2f96', '#8c8c8c'].forEach(function (hex) {
              var b = mk('button', 'sw-item'); b.style.background = hex;
              b.addEventListener('click', function () { layer.color = vals.color = hex; setFg(hex); requestRender(true); });
              colGrid.appendChild(b);
            });
            body.appendChild(colGrid);

            setTimeout(function () { try { ta.focus(); } catch (e) {} }, 80);
          }
        });
      }

      /* ==========================================================================
       * 29. 导出面板 + 导出到 Scratch 项目（真实角色列表）
       * ========================================================================== */
      function openExportSheet() {
        if (!doc) { toast(T('请先打开或新建图片', 'Open or create an image first')); return; }
        closeAllOverlays(true);
        openSheet({
          id: 'export', title: T('导出与保存', 'Export & Save'), passive: false,
          build: function (body) {
            var st = { format: exportState.format, quality: exportState.quality, scale: exportState.scale || 1 };
            var pvWrap = mk('div', 'exp-preview-wrap');
            var pvImg = mk('img');
            pvWrap.appendChild(pvImg); body.appendChild(pvWrap);
            var dims = mk('div', 'exp-dims');
            body.appendChild(dims);

            function refreshPreview() {
              var out = renderExportCanvas(st.scale, st.format);
              dims.textContent = out.width + ' × ' + out.height + ' px · ' + (st.format === 'image/png' ? 'PNG 无损透明' : st.format === 'image/jpeg' ? 'JPG 高质量' : 'WebP 高效压缩');
              // 预览小图直接用 toDataURL 压缩到很小，不阻塞 UI
              var sc = Math.min(1, 300 / out.width);
              var small = makeCanvas(out.width * sc, out.height * sc);
              small.getContext('2d').drawImage(out, 0, 0, small.width, small.height);
              pvImg.src = small.toDataURL('image/png');
            }

            var fmtRow = mk('div', 'fmt-big-row');
            [['image/png', 'PNG', T('透明背景', 'Alpha')], ['image/jpeg', 'JPG', T('更小体积', 'Compact')], ['image/webp', 'WebP', T('现代格式', 'Modern')]].forEach(function (f) {
              var b = mk('button', st.format === f[0] ? 'on' : '');
              b.innerHTML = '<span>' + f[1] + '</span><small>' + f[2] + '</small>';
              b.addEventListener('click', function () {
                st.format = f[0];
                Array.prototype.forEach.call(fmtRow.children, function (c) { c.classList.remove('on'); });
                b.classList.add('on');
                qRow.style.display = f[0] === 'image/png' ? 'none' : '';
                refreshPreview();
              });
              fmtRow.appendChild(b);
            });
            body.appendChild(fmtRow);

            var qRow = mk('div', 'field-block');
            qRow.style.display = st.format === 'image/png' ? 'none' : '';
            body.appendChild(qRow);
            function drawQ() {
              qRow.innerHTML = '';
              var r = mk('input'); r.type = 'range'; r.min = 10; r.max = 100; r.value = Math.round(st.quality * 100); r.className = 'touch-range'; r.style.width = '100%';
              r.addEventListener('input', function () { st.quality = parseInt(r.value, 10) / 100; qLbl.textContent = r.value + '%'; });
              var head = mk('div', 'pop-title'); var qLbl = mk('span', '', Math.round(st.quality * 100) + '%');
              head.appendChild(mk('span', '', T('图片质量', 'Quality'))); head.appendChild(qLbl);
              qRow.appendChild(head); qRow.appendChild(r);
            }
            drawQ();

            body.appendChild(mk('div', 'field-label', T('导出尺寸', 'Export Scale')));
            var scaleRow = mk('div', 'seg-pills block'); scaleRow.style.marginBottom = '14px';
            [[1, '100%'], [0.5, '50%'], [0.25, '25%']].forEach(function (s) {
              var b = mk('button', Math.abs(st.scale - s[0]) < 0.01 ? 'on' : '', s[1]);
              b.style.flex = '1';
              b.addEventListener('click', function () {
                st.scale = s[0];
                Array.prototype.forEach.call(scaleRow.children, function (c) { c.classList.remove('on'); });
                b.classList.add('on');
                refreshPreview();
              });
              scaleRow.appendChild(b);
            });
            body.appendChild(scaleRow);
            refreshPreview();

            var saveBtn = mbtn(T('保存到手机…', 'Save to Device…'), 'big-primary', function () {
              closeAllOverlays(true);
              doExport(st);
            });
            body.appendChild(saveBtn);

            // Scratch 项目导入区
            var box = mk('div', 'scratch-box');
            body.appendChild(box);
            function drawScratchBox() {
              box.innerHTML = '';
              box.appendChild(mk('div', 'scratch-box-title', T('导出到 Scratch 项目', 'Export to Scratch Project')));
              if (scratchProjects.length) {
                box.appendChild(mk('p', '', T('检测到已打开的 Scratch 工程，可导入为指定角色造型或新建角色。', 'An open Scratch project was detected. Import as a costume or new sprite.')));
                var sb = mbtn(T('选择项目与角色…', 'Choose Project & Sprite…'), 'btn-primary', function () { closeAllOverlays(true); openScratchExportDialog(); });
                sb.style.cssText = 'width:100%;height:44px;border-radius:12px';
                box.appendChild(sb);
              } else {
                box.appendChild(mk('p', '', T('当前没有已打开的 Scratch 工程。你可以先保存 PNG 图片，或先切回 Scratch 编辑器打开一个项目再回来导出。', 'No open Scratch project detected. Save PNG or open a project in the Scratch editor first.')));
              }
            }
            drawScratchBox();
            refreshScratchAvailability().then(drawScratchBox);
          }
        });
      }

      /* Scratch 项目列表：由 bridge.js 的 listProjects() 提供（Android 端真实查询角色列表） */
      var scratchProjects = [];
      function ipcListProjectsSafe() {
        if (typeof IPC.listProjects !== 'function') return noopP([]);
        return IPC.listProjects().then(function (list) { return Array.isArray(list) ? list : []; }, function () { return []; });
      }
      function refreshScratchAvailability() {
        return ipcListProjectsSafe().then(function (list) {
          scratchProjects = list || [];
          updateScratchMenuBadge();
          return scratchProjects;
        });
      }
      var scratchMenuBtnEl = null;
      function updateScratchMenuBadge() {
        if (scratchMenuBtnEl) scratchMenuBtnEl.style.display = scratchProjects.length ? '' : 'none';
      }

      function openScratchExportDialog() {
        refreshScratchAvailability().then(function (list) {
          if (!list.length) { toast(T('未检测到已打开的 Scratch 项目', 'No open Scratch project detected')); return; }
          var state = { projectId: list[0].id, spriteId: undefined, name: currentBaseName() };
          openDialog({
            id: 'scratch-export', title: T('导出到 Scratch 项目', 'Export to Scratch'), bottomCard: true,
            actions: [{ label: T('取消', 'Cancel'), cls: 'btn-plain' }],
            build: function (body, ctrl) {
              var nameHolder = { name: state.name };
              buildFieldRow(body, { key: 'name', label: T('造型 / 角色名称', 'Costume / Sprite Name'), type: 'text', stepper: false, value: state.name }, nameHolder, function () { state.name = nameHolder.name; });

              var pBlock = mk('div', 'field-block');
              pBlock.appendChild(mk('div', 'field-label', T('选择角色（点击导入为该角色造型）', 'Tap a sprite to import as its costume')));
              var listEl = mk('div', 'sx-sprite-list');
              pBlock.appendChild(listEl);
              body.appendChild(pBlock);

              var sprites = [];
              (list[0].sprites || []).forEach(function (s) { if (!s.isStage) sprites.push(s); });
              if (!sprites.length) {
                var empty = mk('div', 'sx-sprite-row', T('该项目暂时没有普通角色，可点击下方按钮新建角色', 'No non-stage sprites in this project yet.'));
                empty.style.color = 'var(--text-3)'; listEl.appendChild(empty);
              }
              sprites.forEach(function (sp) {
                var row = mk('button', 'sx-sprite-row');
                row.innerHTML = '<span style="color:var(--accent)">●</span><span>' + escapeHtml(sp.name || '(未命名)') + '</span><span class="sx-count">' + (sp.costumeCount || 0) + T(' 造型', ' costumes') + '</span>';
                row.style.textAlign = 'left';
                row.addEventListener('click', function () { doScratchImport(state.projectId, sp.id, false, state.name); });
                listEl.appendChild(row);
              });

              var newSpBtn = mbtn(T('＋ 导入为新角色', '+ Import as New Sprite'), 'big-primary', function () {
                doScratchImport(state.projectId, null, true, state.name);
              });
              newSpBtn.style.marginTop = '12px';
              body.appendChild(newSpBtn);
            }
          });
        });
      }
      function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; });
      }

      function doScratchImport(projectId, spriteId, asNewSprite, name) {
        name = (name && String(name).trim()) || currentBaseName();
        var dataUrl = compositeToNewCanvas().toDataURL('image/png');
        closeDialog();
        showBusy(T('正在导入到 Scratch 项目…', 'Importing to Scratch project…'));
        Promise.resolve(IPC.importToProject({
          projectId: projectId, spriteId: spriteId, name: name, dataUrl: dataUrl, asNewSprite: !!asNewSprite
        })).then(function (res) {
          hideBusy();
          if (res && res.success) toast(T('已导入到 Scratch 项目：', 'Imported to Scratch project: ') + name);
          else toast(T('导入失败：', 'Import failed: ') + ((res && res.error) || T('未知错误', 'unknown error')));
        }, function (err) {
          hideBusy();
          toast(T('导入失败：', 'Import failed: ') + ((err && err.message) || err));
        });
      }

      /* ==========================================================================
       * 30. 主菜单 / 全部工具 / 历史 / 帮助 / 新建与尺寸弹窗 / 画布右键菜单
       * ========================================================================== */
      function openMainMenu() {
        closeFloatingPopovers();
        openSheet({
          id: 'menu', title: T('菜单', 'Menu'), passive: false,
          build: function (body) {
            var fileTitle = mk('div', 'menu-sec-title', T('文件与工程', 'File & Project'));
            body.appendChild(fileTitle);
            var g1 = mk('div', 'menu-grid');
            function tile(grid, icon, label, fn, cls, disabled) {
              var b = mk('button', 'menu-tile' + (cls ? ' ' + cls : ''));
              b.innerHTML = svgIcon(icon) + '<span>' + label + '</span>';
              if (disabled) b.disabled = true;
              b.addEventListener('click', function () { if (!cls || cls.indexOf('keep-open') < 0) closeAllOverlays(true); fn(); });
              grid.appendChild(b);
              return b;
            }
            tile(g1, 'open', T('打开图片', 'Open'), openImage, 'primary');
            tile(g1, 'plus', T('新建画布', 'New'), cmdNewDocDialog);
            tile(g1, 'exportScratch', T('导出/保存', 'Export'), function () { openExportSheet(); }, 'primary');
            tile(g1, 'layers', T('图片作为图层', 'Open as Layer'), openAsLayer, '', !doc);
            scratchMenuBtnEl = tile(g1, 'exportScratch', T('导出到 Scratch', 'To Scratch'), openScratchExportDialog, '', false);
            scratchMenuBtnEl.style.display = scratchProjects.length ? '' : 'none';
            tile(g1, 'closeWin', T('关闭编辑器', 'Close Editor'), function () { closeEditorWindow(); });
            body.appendChild(g1);

            body.appendChild(mk('div', 'menu-sec-title', T('编辑与选区', 'Edit & Selection')));
            var g2 = mk('div', 'menu-grid');
            tile(g2, 'undo', T('撤销', 'Undo'), undo, '', !canUndo());
            tile(g2, 'redo', T('重做', 'Redo'), redo, '', !canRedo());
            tile(g2, 'reset', T('历史记录', 'History'), openHistorySheet);
            tile(g2, 'dup', T('拷贝为新层', 'Copy to Layer'), function () { copySelection(false, true); }, '', !doc);
            tile(g2, 'layers', T('粘贴为新层', 'Paste Layer'), pasteClipboard, '', !clipboard && !doc);
            tile(g2, 'crop', T('自由变换', 'Free Transform'), startTransform, '', !doc);
            body.appendChild(g2);

            body.appendChild(mk('div', 'menu-sec-title', T('选区操作', 'Selections')));
            var gSel = mk('div', 'menu-grid');
            tile(gSel, 'marquee', T('全选', 'Select All'), function () { selectAll(); }, '', !doc);
            tile(gSel, 'close', T('取消选择', 'Deselect'), function () { deselect(true); }, '', !sel);
            tile(gSel, 'redo', T('反选', 'Inverse'), function () { invertSelection(); }, '', !doc);
            tile(gSel, 'filter', T('羽化选区…', 'Feather…'), cmdFeatherDialog, '', !sel);
            tile(gSel, 'download', T('填充前景色', 'Fill FG'), function () { fillSelection(fgColor); }, '', !doc);
            tile(gSel, 'download', T('填充背景色', 'Fill BG'), function () { fillSelection(bgColor); }, '', !doc);
            body.appendChild(gSel);

            body.appendChild(mk('div', 'menu-sec-title', T('视图', 'View')));
            var viewBox = mk('div');
            viewBox.appendChild(toggleSwitch(T('显示网格', 'Show Grid'), T('50 像素网格参考线', '50px guide grid'), function () { return view.grid; }, function (v) { view.grid = v; requestRender(false); }));
            viewBox.appendChild(toggleSwitch(T('显示标尺', 'Show Rulers'), T('顶部与左侧像素刻度', 'Pixel rulers on edges'), function () { return view.rulers; }, function (v) { view.rulers = v; drawRulers(); }));
            viewBox.appendChild(toggleSwitch(T('像素网格', 'Pixel Grid'), T('放大到 800% 以上显示单个像素格', 'Pixel boundaries at high zoom'), function () { return view.pixelGrid; }, function (v) { view.pixelGrid = v; requestRender(false); }));
            viewBox.appendChild(toggleSwitch(T('像素级清晰缩放', 'Pixelated Zoom'), T('高倍放大时保持锐利像素边缘', 'Crisp pixels when zoomed in'), function () { return view.pixelGrid; }, function (v) { view.pixelGrid = v; applyViewGeometry(true); }));
            body.appendChild(viewBox);

            var gV = mk('div', 'menu-grid'); gV.style.marginTop = '8px';
            tile(gV, 'fit', T('适应屏幕', 'Fit Screen'), fitZoom, '', !doc);
            tile(gV, 'zoom100', '100% ' + T('原大小', 'Actual'), function () { setZoom(1); }, '', !doc);
            tile(gV, 'toolbox', T('全部工具', 'All Tools'), openToolboxSheet);
            body.appendChild(gV);

            body.appendChild(mk('div', 'menu-sec-title', T('帮助', 'Help')));
            var gH = mk('div', 'menu-grid');
            tile(gH, 'info', T('触屏手势指南', 'Touch Guide'), openHelpDialog);
            tile(gH, 'keyboard', T('键盘快捷键', 'Shortcuts'), openShortcutsDialog);
            tile(gH, 'info', T('关于编辑器', 'About'), function () {
              openDialog({ title: T('图片编辑器', 'Image Editor'), centered: true, build: function (b) {
                var p = mk('div', 'hint-note', T('NeoWarp 触屏分层图片编辑器 · 支持画笔、形状、文字、图层、选区、抠图魔棒、裁剪变换、调色与滤镜，可导出 PNG/JPG/WebP 或直接导入 Scratch 造型。', 'NeoWarp touch-first layered image editor.'));
                p.style.fontSize = '13.5px'; b.appendChild(p);
              }, actions: [{ label: T('知道了', 'OK'), cls: 'btn-primary' }] });
            });
            body.appendChild(gH);
          }
        });
      }

      function openToolboxSheet() {
        openSheet({
          id: 'toolbox', title: T('全部工具', 'All Tools'), passive: true,
          build: function (body) {
            var grid = mk('div', 'tools-grid');
            TOOLS.forEach(function (t) {
              var b = mk('button', 'tool-card' + (tool === t.id ? ' on' : ''));
              b.innerHTML = toolIcon(t.id) + '<span>' + toolLabel(t.id, true) + '</span>';
              b.addEventListener('click', function () {
                if (!doc && t.id === 'crop') { toast(T('请先打开图片', 'Open an image first')); return; }
                closeAllOverlays(true);
                setTool(t.id);
              });
              grid.appendChild(b);
            });
            body.appendChild(grid);
            body.appendChild(mk('div', 'hint-note', T('小技巧：点按底部已选中的工具可折叠/展开参数栏；在画布上随时双指缩放或平移。', 'Tip: tap the active tool again to collapse options. Two fingers always pan & zoom.')));
          }
        });
      }

      function openHistorySheet() {
        openSheet({
          id: 'history', title: T('历史记录', 'History'), passive: true,
          build: function (body) {
            function draw() {
              body.innerHTML = '';
              editHistory.forEach(function (h, i) {
                var row = mk('button', 'hist-row' + (i === histIndex ? ' current' : '') + (i > histIndex ? ' future' : ''));
                row.innerHTML = '<span>' + (i === 0 ? '●' : '○') + '</span><span>' + escapeHtml(h.name) + '</span>';
                row.addEventListener('click', function () { gotoHistory(i); draw(); });
                body.appendChild(row);
              });
              var cur = body.querySelector('.current');
              if (cur && cur.scrollIntoView) setTimeout(function () { try { cur.scrollIntoView({ block: 'nearest' }); } catch (e) {} }, 50);
            }
            draw();
          }
        });
      }
      function refreshHistoryList() {
        // 历史面板打开时刷新列表
        if (sheetEntry && sheetEntry.id === 'history') {
          var body = $('sheet-body');
          if (body) { sheetEntry.onClose && 0; rebuildHistoryInPlace(body); }
        }
      }
      function rebuildHistoryInPlace(body) {
        body.innerHTML = '';
        editHistory.forEach(function (h, i) {
          var row = mk('button', 'hist-row' + (i === histIndex ? ' current' : '') + (i > histIndex ? ' future' : ''));
          row.innerHTML = '<span>' + (i === 0 ? '●' : '○') + '</span><span>' + escapeHtml(h.name) + '</span>';
          row.addEventListener('click', function () { gotoHistory(i); rebuildHistoryInPlace(body); });
          body.appendChild(row);
        });
      }

      function openHelpDialog() {
        openDialog({
          title: T('触屏手势与技巧', 'Touch Gestures & Tips'), bottomCard: true,
          actions: [{ label: T('知道了', 'Got it'), cls: 'btn-primary' }],
          build: function (body) {
            var tips = [
              [T('双指缩放与平移', 'Two-finger pan & zoom'), T('任何工具下都可以用两根手指缩放、移动画布，不会误画线条。', 'Two fingers always pan/zoom the canvas without painting.')],
              [T('单指作画，双指撤回误触', 'Second finger cancels stroke'), T('画错一笔时，不松第一根手指的同时放上第二根手指即可取消当前这一笔。', 'Put a second finger down mid-stroke to cancel the current stroke.')],
              [T('点按 vs 拖动', 'Tap vs drag'), T('用形状工具轻点一下直接放置标准大小形状；拖动则自由控制大小。', 'Tap with Shape tool to place a default shape, or drag to size.')],
              [T('裁剪与变换手柄', 'Large handles'), T('裁剪框四角和边缘手柄都可直接拖动，底部显示实时像素尺寸，按 ✓ 应用。', 'Drag crop corners or edges; tap Apply when happy.')],
              [T('再次点击当前工具', 'Tap active tool again'), T('收起/展开上方参数栏，让画布占满整屏。', 'Collapses or expands the tool options bar.')],
              [T('系统返回手势', 'Android back gesture'), T('侧滑返回会先关闭打开的浮层，再退出未保存确认，不会直接丢失作品。', 'Back dismisses sheets first, then asks to save unsaved edits.')]
            ];
            tips.forEach(function (t) {
              var box = mk('div'); box.style.cssText = 'margin-bottom:14px;padding:11px 13px;border-radius:12px;background:var(--panel-2)';
              var h = mk('div', '', t[0]); h.style.cssText = 'font-weight:600;font-size:14px;margin-bottom:4px;color:var(--accent)';
              var p = mk('div', '', t[1]); p.style.cssText = 'font-size:12.5px;color:var(--text-2);line-height:1.55';
              box.appendChild(h); box.appendChild(p); body.appendChild(box);
            });
          }
        });
      }

      function openShortcutsDialog() {
        var rows = [
          ['B / E / V', T('画笔 / 橡皮 / 移动', 'Brush / Eraser / Move')],
          ['M / L / W / I', T('选框 / 套索 / 魔棒 / 吸管', 'Marquee / Lasso / Wand / Picker')],
          ['C / T / U / G', T('裁剪 / 文字 / 形状 / 油漆桶', 'Crop / Text / Shape / Bucket')],
          ['Ctrl + Z / Shift+Z', T('撤销 / 重做', 'Undo / Redo')],
          ['Ctrl + S / Ctrl + O', T('导出 / 打开', 'Export / Open')],
          ['Ctrl + T', T('自由变换', 'Free Transform')],
          ['[ / ]', T('缩小 / 放大笔刷', 'Brush size down / up')],
          ['X / D', T('交换 / 默认前景背景色', 'Swap / Reset colors')],
          ['Space + 拖动', T('临时抓手平移画布', 'Hold Space to pan')],
          ['Enter / Esc', T('确认裁剪/变换 · 取消', 'Commit crop/transform · Cancel')]
        ];
        openDialog({
          title: T('键盘快捷键（外接键盘）', 'Keyboard Shortcuts'), bottomCard: true,
          actions: [{ label: T('关闭', 'Close'), cls: 'btn-primary' }],
          build: function (body) {
            rows.forEach(function (r) {
              var row = mk('div', 'switch-row');
              row.appendChild(mk('span', 'switch-title', r[1]));
              var k = mk('span', 'opt-val-badge', r[0]); k.style.height = '30px'; k.style.padding = '0 10px';
              row.appendChild(k); body.appendChild(row);
            });
          }
        });
      }

      function cmdNewDocDialog() {
        var values = { w: 1080, h: 1080, bg: 'white' };
        var presetsRow = null;
        openDialog({
          id: 'new-doc', title: T('新建画布', 'New Canvas'), bottomCard: true,
          actions: [
            { label: T('取消', 'Cancel'), cls: 'btn-plain' },
            { label: T('创建', 'Create'), cls: 'btn-primary', fn: function () {
              closeAllOverlays(true);
              newDocument(values.w, values.h, values.bg);
            } }
          ],
          build: function (body) {
            var pWrap = mk('div', 'field-block');
            pWrap.appendChild(mk('div', 'field-label', T('常用尺寸模板', 'Presets')));
            var chips = mk('div', 'seg-pills');
            var presets = [
              { t: '1:1 方图', w: 1080, h: 1080 },
              { t: '壁纸 9:20', w: 1080, h: 2400 },
              { t: '横屏 16:9', w: 1920, h: 1080 },
              { t: '小角色 64px', w: 64, h: 64 }
            ];
            var wIn, hIn;
            presets.forEach(function (p) {
              var b = mk('button', '', p.t); b.style.flex = '1'; b.style.fontSize = '11.5px'; b.style.padding = '0 5px';
              b.addEventListener('click', function () {
                values.w = wIn.value = p.w; values.h = hIn.value = p.h;
              });
              chips.appendChild(b);
            });
            pWrap.appendChild(chips); body.appendChild(pWrap);

            buildFieldRow(body, { key: 'w', label: T('宽度 (px)', 'Width (px)'), type: 'number', min: 1, max: 10000, step: 10, value: values.w }, values);
            wIn = body.querySelector('[data-fkey="w"]');
            buildFieldRow(body, { key: 'h', label: T('高度 (px)', 'Height (px)'), type: 'number', min: 1, max: 10000, step: 10, value: values.h }, values);
            hIn = body.querySelector('[data-fkey="h"]');
            buildFieldRow(body, { key: 'bg', label: T('背景', 'Background'), type: 'select', value: 'white', options: [
              { v: 'white', t: T('白色背景', 'White') }, { v: 'transparent', t: T('透明背景（适合 Scratch 造型）', 'Transparent (for Scratch costumes)') }, { v: 'color', t: T('当前前景色', 'Foreground color') }
            ] }, values);
          }
        });
      }

      function cmdImageSizeDialog() {
        closeAllOverlays(true);
        if (!doc) return;
        var values = { w: doc.width, h: doc.height, lock: true };
        var ratio = doc.width / doc.height;
        var lockRowRef = null;
        openDialog({
          id: 'img-size', title: T('图像大小', 'Image Size'), subtitle: T('当前：', 'Current: ') + doc.width + ' × ' + doc.height + ' px', bottomCard: true,
          onChange: function (key, inp) {
            if (!values.lock) return;
            if (key === 'w' && inp) {
              var w = parseFloat(inp.value) || 1;
              values.h = Math.max(1, Math.round(w / ratio));
              var hIn = document.querySelector('[data-fkey="h"]'); if (hIn) hIn.value = values.h;
            } else if (key === 'h' && inp) {
              var h = parseFloat(inp.value) || 1;
              values.w = Math.max(1, Math.round(h * ratio));
              var wIn = document.querySelector('[data-fkey="w"]'); if (wIn) wIn.value = values.w;
            }
          },
          actions: [
            { label: T('取消', 'Cancel'), cls: 'btn-plain' },
            { label: T('应用', 'Apply'), cls: 'btn-primary', fn: function () { resizeImage(values.w, values.h); } }
          ],
          build: function (body) {
            body.appendChild(toggleSwitch(T('锁定宽高比例', 'Lock aspect ratio'), T('缩放不变形', 'Prevent stretching'), function () { return values.lock; }, function (v) { values.lock = v; }));
            buildFieldRow(body, { key: 'w', label: T('宽度 (px)', 'Width (px)'), type: 'number', min: 1, max: 10000, step: 10, value: values.w }, values, function (k, inp) {
              if (values.lock && k === 'w' && inp) { values.h = Math.max(1, Math.round(values.w / ratio)); var hi = body.querySelector('[data-fkey="h"]'); if (hi) hi.value = values.h; }
            });
            buildFieldRow(body, { key: 'h', label: T('高度 (px)', 'Height (px)'), type: 'number', min: 1, max: 10000, step: 10, value: values.h }, values, function (k, inp) {
              if (values.lock && k === 'h' && inp) { values.w = Math.max(1, Math.round(values.h * ratio)); var wi = body.querySelector('[data-fkey="w"]'); if (wi) wi.value = values.w; }
            });
          }
        });
      }

      function cmdCanvasSizeDialog() {
        closeAllOverlays(true);
        if (!doc) return;
        var values = { w: doc.width, h: doc.height, anchor: 'cc' };
        showFormDialog({
          title: T('画布大小', 'Canvas Size'), subtitle: T('扩大画布可留白边，锚点决定原图位置', 'Extend canvas; anchor sets origin'),
          fields: [
            { key: 'w', label: T('宽度 (px)', 'Width (px)'), type: 'number', min: 1, max: 10000, step: 10, value: values.w },
            { key: 'h', label: T('高度 (px)', 'Height (px)'), type: 'number', min: 1, max: 10000, step: 10, value: values.h },
            { key: 'anchor', label: T('定位锚点', 'Anchor'), type: 'anchor', value: 'cc' }
          ],
          onOk: function (v) { resizeCanvas(v.w, v.h, v.anchor); }
        });
      }

      function cmdFeatherDialog() {
        if (!sel) { toast(T('请先建立选区', 'Create a selection first')); return; }
        showFormDialog({
          title: T('羽化选区', 'Feather Selection'),
          fields: [{ key: 'r', label: T('羽化半径 (px)', 'Radius (px)'), type: 'number', min: 1, max: 150, step: 1, value: 5 }],
          onOk: function (v) { featherSelection(v.r); }
        });
      }

      function openCanvasContextMenu(clientX, clientY) {
        if (!doc) return;
        var anchor = { getBoundingClientRect: function () { return { left: clientX, top: clientY, right: clientX, bottom: clientY, width: 0, height: 0 }; } };
        openPopover(anchor, function (body, close) {
          body.style.padding = '6px'; body.style.minWidth = '210px';
          var items = [
            [T('全选', 'Select All'), selectAll],
            [T('取消选择', 'Deselect'), function () { deselect(true); }],
            [T('反选', 'Inverse'), invertSelection],
            ['-', null],
            [T('复制', 'Copy'), function () { copySelection(false); }],
            [T('拷贝为新图层', 'Copy to Layer'), function () { copySelection(false, true); }],
            [T('剪切', 'Cut'), function () { copySelection(true); }],
            [T('粘贴', 'Paste'), pasteClipboard],
            ['-', null],
            [T('自由变换', 'Free Transform'), startTransform],
            [T('填充前景色', 'Fill Foreground'), function () { fillSelection(fgColor); }],
            [T('适应屏幕', 'Fit to Screen'), fitZoom]
          ];
          items.forEach(function (it) {
            if (it[0] === '-') { var s = mk('div'); s.style.cssText = 'height:1px;background:var(--border);margin:4px 6px'; body.appendChild(s); return; }
            var b = mk('button', '', it[0]);
            b.style.cssText = 'width:100%;height:42px;text-align:left;padding:0 12px;border-radius:10px;font-size:13.5px;color:var(--text)';
            b.addEventListener('click', function () { close(); it[1](); });
            body.appendChild(b);
          });
        });
      }
