      /* ==========================================================================
       * 21. 通用 DOM 与提示工具
       * ========================================================================== */
      var activeToast = null, activeToastTimer = null;
      function toast(msg) {
        var wrap = $('toast-wrap');
        if (!wrap) return;
        if (activeToast) { try { activeToast.remove(); } catch (e) {} }
        if (activeToastTimer) clearTimeout(activeToastTimer);
        var d = document.createElement('div');
        d.className = 'toast-item';
        d.textContent = msg;
        wrap.appendChild(d);
        activeToast = d;
        activeToastTimer = setTimeout(function () {
          d.classList.add('out');
          setTimeout(function () { try { d.remove(); } catch (e) {} }, 220);
          if (activeToast === d) activeToast = null;
        }, 2200);
      }

      function mk(tag, cls, text) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
      }
      function mbtn(label, cls, fn, title) {
        var b = mk('button', cls, label);
        if (title) b.title = title;
        if (fn) b.addEventListener('click', function (ev) { ev.stopPropagation(); fn(ev); });
        return b;
      }
      function iconBtn(iconPaths, fn, title, cls) {
        var b = mk('button', cls || 'icon-btn');
        b.innerHTML = svgIcon(iconPaths);
        if (title) b.title = title;
        if (fn) b.addEventListener('click', function (ev) { ev.stopPropagation(); fn(ev); });
        return b;
      }

      /* 触控友好的分段选择器（按当前值函数动态刷新选中态） */
      function segDynamic(items, getVal, onSelect, cls) {
        var wrap = mk('div', cls || 'seg-pills');
        var btns = [];
        items.forEach(function (it) {
          var b = mk('button', (getVal() === it.value ? 'on' : ''), it.label);
          b.addEventListener('click', function (ev) {
            ev.stopPropagation();
            onSelect(it.value);
            btns.forEach(function (bb, idx) { bb.classList.toggle('on', items[idx].value === getVal()); });
          });
          btns.push(b);
          wrap.appendChild(b);
        });
        return wrap;
      }

      function toggleSwitch(title, desc, getVal, onToggle) {
        var row = mk('div', 'switch-row');
        var info = mk('div', 'switch-info');
        info.appendChild(mk('div', 'switch-title', title));
        if (desc) info.appendChild(mk('div', 'switch-desc', desc));
        var sw = mk('button', 'toggle-pill' + (getVal() ? ' on' : ''));
        function flip(ev) {
          if (ev) ev.stopPropagation();
          onToggle(!getVal());
          sw.classList.toggle('on', !!getVal());
        }
        sw.addEventListener('click', flip);
        row.addEventListener('click', function (ev) { if (ev.target !== sw) flip(ev); });
        row.flipBtn = sw;
        return row;
      }

      function colorChip(label, getColor, onClick) {
        var b = mk('button', 'color-chip-btn');
        var dot = mk('span', 'dot');
        dot.style.background = getColor();
        b.appendChild(dot);
        if (label) b.appendChild(mk('span', '', label));
        b._sync = function () { dot.style.background = getColor(); };
        b.addEventListener('click', function (ev) { ev.stopPropagation(); onClick(); });
        return b;
      }

      /* ==========================================================================
       * 22. 浮层栈 + Android 返回手势同步拦截
       * ==========================================================================
       * uiStack 按打开顺序保存：sheet（底部浮层/侧边面板）、dialog（模态对话框）、
       * popover（参数小浮窗）。每打开一项同步 rpcSync 通知 Java「有内层浮层可关」，
       * Android 硬件返回/侧滑手势优先关浮层，绝不误关整个编辑器（也不污染 WebView 历史）。
       */
      var uiStack = [];
      var sheetEntry = null;    // 当前 #sheet 对应条目
      var dialogEntry = null;   // 当前 #dialog-wrap 对应条目
      var popEntry = null;      // 当前 #popover 对应条目
      var lastBackIntercept = null;

      function syncBackIntercept() {
        var need = uiStack.length > 0 || !!xform || (tool === 'crop' && !!cropRect && !!doc) || !!sel;
        if (need === lastBackIntercept) return;
        lastBackIntercept = need;
        try { IPC.setUiBackIntercept(need); } catch (e) {}
      }

      window.__nwUiBack = function () {
        var handled = handleLocalBack();
        lastBackIntercept = null;
        syncBackIntercept();
        return handled;
      };

      function handleLocalBack() {
        if (uiStack.length) {
          closeOverlayEntry(uiStack[uiStack.length - 1]);
          return true;
        }
        if (xform) { cancelTransform(); return true; }
        if (tool === 'crop') { setTool('move'); return true; }
        if (sel) { deselect(true); return true; }
        return false;
      }

      function closeOverlayEntry(entry) {
        var i = uiStack.indexOf(entry);
        if (i < 0) return;
        uiStack.splice(i, 1);
        if (entry.kind === 'popover') {
          if (popEntry === entry) { popEntry = null; hidePopoverDom(); }
        } else if (entry.kind === 'dialog') {
          if (dialogEntry === entry) { dialogEntry = null; hideDialogDom(); }
          else if (entry.domClose) entry.domClose();
        } else if (entry.kind === 'sheet') {
          if (sheetEntry === entry) { sheetEntry = null; hideSheetDom(); }
        }
        if (entry.onClose) { try { entry.onClose(); } catch (e) {} }
        updateSheetDockHighlight();
        updateChromeStatus();
        lastBackIntercept = null;
        syncBackIntercept();
      }

      function closeAllOverlays(silent) {
        closeFloatingPopovers();
        if (dialogEntry) closeOverlayEntry(dialogEntry);
        if (sheetEntry) closeOverlayEntry(sheetEntry);
        // 兜底清空残余
        while (uiStack.length) closeOverlayEntry(uiStack[uiStack.length - 1]);
      }
      function closeFloatingPopovers() {
        if (popEntry) closeOverlayEntry(popEntry);
      }

      /* ---- Sheet（底部浮层；横屏/宽屏自动变右侧停靠面板） ---- */
      var sheetConfig = null;
      function openSheet(cfg) {
        // 先关旧 popover；若已有 sheet，替换内容但保留历史拦截（不重建栈）
        closeFloatingPopovers();
        if (dialogEntry) closeOverlayEntry(dialogEntry);
        if (sheetEntry) {
          var old = sheetEntry;
          sheetEntry = null;
          var idx = uiStack.indexOf(old);
          if (idx >= 0) uiStack.splice(idx, 1);
          if (old.onClose) { try { old.onClose(); } catch (e) {} }
        }
        var sheetEl = $('sheet'), body = $('sheet-body');
        sheetEl.className = 'sheet';
        $('sheet-title').textContent = cfg.title || '';
        $('sheet-sub').textContent = cfg.subtitle || '';
        $('sheet-sub').style.display = cfg.subtitle ? '' : 'none';
        var headExtra = $('sheet-head-actions');
        headExtra.innerHTML = '';
        if (cfg.headActions) cfg.headActions.forEach(function (b) { headExtra.appendChild(b); });
        body.innerHTML = '';
        sheetConfig = cfg;
        cfg.build(body);

        var passive = cfg.passive !== false; // 默认非模态：打开面板也能直接在上方画布作画
        var backdrop = $('sheet-backdrop');
        backdrop.classList.toggle('passive', passive);
        backdrop.classList.toggle('dim-modal', !passive);
        backdrop.classList.add('visible');
        sheetEl.classList.add('visible');

        var entry = {
          kind: 'sheet', id: cfg.id || 'sheet', onClose: cfg.onClose,
          closeOnMask: !passive
        };
        sheetEntry = entry;
        uiStack.push(entry);
        // 抽屉下拉手势：拖动 handle 向下超过 90px 关闭
        attachSheetDrag(sheetEl);
        updateSheetDockHighlight();
        lastBackIntercept = null;
        syncBackIntercept();
        return entry;
      }

      function hideSheetDom() {
        var s = $('sheet');
        s.classList.remove('visible');
        $('sheet-backdrop').classList.remove('visible', 'passive', 'dim-modal');
        sheetConfig = null;
      }

      function attachSheetDrag(sheetEl) {
        var handle = $('sheet-handle');
        if (handle._bound) return;
        handle._bound = true;
        var startY = 0, dragging = false;
        handle.addEventListener('pointerdown', function (e) {
          if (window.innerWidth < 820 && !(window.innerHeight < 600 && window.innerWidth > window.innerHeight)) {
            dragging = true; startY = e.clientY;
            try { handle.setPointerCapture(e.pointerId); } catch (err) {}
            e.preventDefault();
          }
        });
        handle.addEventListener('pointermove', function (e) {
          if (!dragging || !sheetEntry) return;
          var dy = e.clientY - startY;
          if (dy > 0) sheetEl.style.transform = 'translateY(' + dy + 'px)';
        });
        function endDrag(e) {
          if (!dragging) return;
          dragging = false;
          var dy = e.clientY - startY;
          sheetEl.style.transform = '';
          if (sheetEntry && dy > 80) closeOverlayEntry(sheetEntry);
        }
        handle.addEventListener('pointerup', endDrag);
        handle.addEventListener('pointercancel', endDrag);
      }

      function updateSheetDockHighlight() {
        var id = sheetEntry ? sheetEntry.id : null;
        $('dock-layers').classList.toggle('active', id === 'layers');
        $('dock-beauty').classList.toggle('active', id === 'beauty');
        $('dock-color').classList.toggle('active', id === 'color');
      }

      /* ---- Dialog（模态对话框 / 不遮挡画布的实时预览卡） ---- */
      function ensureDialogDom() {
        var wrap = $('dialog-wrap');
        if (!wrap) {
          var backdrop = mk('div'); backdrop.id = 'dialog-backdrop'; backdrop.className = 'dialog-backdrop';
          backdrop.addEventListener('pointerdown', function () { if (dialogEntry && dialogEntry.maskClosable !== false) closeOverlayEntry(dialogEntry); });
          document.body.appendChild(backdrop);
          wrap = mk('div'); wrap.id = 'dialog-wrap'; wrap.className = 'dialog-wrap';
          document.body.appendChild(wrap);
        }
        return wrap;
      }
      function hideDialogDom() {
        var wrap = $('dialog-wrap'), bd = $('dialog-backdrop');
        if (wrap) { wrap.className = 'dialog-wrap'; wrap.innerHTML = ''; }
        if (bd) bd.className = 'dialog-backdrop';
        updateKeyboardInsets();
      }

      function openDialog(cfg) {
        closeFloatingPopovers();
        if (dialogEntry) closeOverlayEntry(dialogEntry);
        var wrap = ensureDialogDom();
        var bd = $('dialog-backdrop');
        wrap.className = 'dialog-wrap' + (cfg.bottomCard ? ' no-mask' : (cfg.centered === false ? '' : ' centered'));
        bd.className = 'dialog-backdrop visible' + (cfg.noMask ? ' transparent' : '');
        wrap.innerHTML = '';
        var dlg = mk('div', 'dialog');
        var head = mk('div', 'dialog-head');
        var titleWrap = mk('div', 'dialog-title', cfg.title || '');
        if (cfg.subtitle) { var s = mk('div', 'sheet-subtitle', cfg.subtitle); titleWrap.appendChild(s); }
        head.appendChild(titleWrap);
        if (cfg.headClose !== false) {
          head.appendChild(iconBtn('close', function () { closeOverlayEntry(dialogEntry); }, T('关闭', 'Close'), 'sheet-close'));
        }
        dlg.appendChild(head);
        var body = mk('div', 'dialog-body');
        dlg.appendChild(body);
        var actionsEl = null;
        if (cfg.actions) {
          actionsEl = mk('div', 'dialog-actions');
          cfg.actions.forEach(function (a) {
            var b = mk('button', a.cls || 'btn-plain', a.label);
            b.addEventListener('click', function (ev) {
              ev.stopPropagation();
              if (a.close !== false) closeOverlayEntry(dialogEntry);
              if (a.fn) a.fn();
            });
            actionsEl.appendChild(b);
          });
          dlg.appendChild(actionsEl);
        }
        wrap.appendChild(dlg);
        var entry = { kind: 'dialog', id: cfg.id || 'dialog', onClose: cfg.onClose, maskClosable: cfg.maskClosable !== false };
        dialogEntry = entry;
        uiStack.push(entry);
        if (cfg.build) cfg.build(body, { close: function () { closeOverlayEntry(entry); }, actionsEl: actionsEl, dlg: dlg });
        updateKeyboardInsets();
        syncKeyboardTracking();
        lastBackIntercept = null;
        syncBackIntercept();
        return entry;
      }

      function closeDialog() { if (dialogEntry) closeOverlayEntry(dialogEntry); }

      // 软键盘弹起时保证输入框和底部按钮可见
      var kbRaf = 0;
      function updateKeyboardInsets() {
        if (kbRaf) return;
        kbRaf = requestAnimationFrame(function () {
          kbRaf = 0;
          var wrap = $('dialog-wrap');
          var kb = 0;
          if (window.visualViewport) {
            var vv = window.visualViewport;
            kb = Math.max(0, window.innerHeight - (vv.height + vv.offsetTop));
          }
          document.documentElement.style.setProperty('--kb-inset', Math.round(kb) + 'px');
          var ae = document.activeElement;
          if (wrap && ae && /INPUT|TEXTAREA|SELECT/.test(ae.tagName) && wrap.contains(ae)) {
            setTimeout(function () { try { ae.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) {} }, 80);
          }
        });
      }
      var kbListenersBound = false;
      function syncKeyboardTracking() {
        if (kbListenersBound || !window.visualViewport) return;
        kbListenersBound = true;
        window.visualViewport.addEventListener('resize', function () { updateKeyboardInsets(); drawRulers(); });
        window.visualViewport.addEventListener('scroll', updateKeyboardInsets);
      }

      /* ---- Popover（参数滑块等小浮窗） ---- */
      function hidePopoverDom() {
        var p = $('popover'), bd = $('popover-backdrop');
        p.classList.remove('visible');
        bd.classList.remove('visible');
      }
      function openPopover(anchorEl, buildFn, opts3) {
        closeFloatingPopovers();
        var p = $('popover'), bd = $('popover-backdrop');
        p.innerHTML = '';
        p.style.left = '0px'; p.style.top = '0px';
        buildFn(p, function () { closeFloatingPopovers(); });
        var r = anchorEl ? anchorEl.getBoundingClientRect() : { left: innerWidth / 2, top: innerHeight / 2, bottom: innerHeight / 2, width: 0 };
        p.classList.add('visible');
        bd.classList.add('visible');
        var pw = p.offsetWidth || 260, ph = p.offsetHeight || 120;
        var left = clamp(r.left + r.width / 2 - pw / 2, 12, window.innerWidth - pw - 12);
        var top = r.top - ph - 8;
        if (top < 60) top = Math.min(window.innerHeight - ph - 90, r.bottom + 8);
        top = Math.max(8, top);
        p.style.left = Math.round(left) + 'px';
        p.style.top = Math.round(top) + 'px';
        var entry = { kind: 'popover', id: 'popover' };
        popEntry = entry;
        uiStack.push(entry);
        lastBackIntercept = null;
        syncBackIntercept();
      }

      /* 通用滑块参数小浮窗：标题 + 滑块 + 数字框 + 快捷档 */
      function openSliderPopover(anchorEl, label, getVal, min, max, step, onInput, presets, unit, onCommit) {
        openPopover(anchorEl, function (body, close) {
          var valSpan = mk('span', '', fmtNum(getVal()) + (unit || ''));
          var title = mk('div', 'pop-title');
          title.appendChild(mk('span', '', label)); title.appendChild(valSpan);
          body.appendChild(title);
          var line = mk('div', 'pop-slider-line');
          var range = mk('input');
          range.type = 'range'; range.min = min; range.max = max; range.step = step || 1;
          range.value = getVal(); range.className = 'touch-range';
          var num = mk('input', 'pop-num');
          num.type = 'number'; num.min = min; num.max = max; num.step = step || 1; num.value = getVal();
          function apply(v) {
            v = clamp(parseFloat(v) || 0, min, max);
            range.value = v; num.value = v; valSpan.textContent = fmtNum(v) + (unit || '');
            onInput(v);
          }
          range.addEventListener('input', function () { apply(range.value); });
          num.addEventListener('change', function () { apply(num.value); });
          if (onCommit) {
            range.addEventListener('change', function () { onCommit(); });
            num.addEventListener('change', function () { onCommit(); });
          }
          line.appendChild(range); line.appendChild(num);
          body.appendChild(line);
          if (presets && presets.length) {
            var chips = mk('div', 'seg-pills');
            chips.style.marginTop = '10px'; chips.style.width = '100%';
            presets.forEach(function (pv) {
              var b = mk('button', '', fmtNum(pv) + (unit || ''));
              b.style.flex = '1';
              b.addEventListener('click', function () { apply(pv); });
              chips.appendChild(b);
            });
            body.appendChild(chips);
          }
        });
      }
      function fmtNum(v) { return Math.round(v * 100) / 100; }

      /* ---- 通用表单弹窗（大号输入框 + 步进按钮 + 可选比例锁 + 锚点九宫格） ---- */
      function buildFieldRow(container, f, values, onChange) {
        var block = mk('div', 'field-block');
        var lblRow = mk('label', 'field-label', f.label);
        block.appendChild(lblRow);
        if (f.type === 'select') {
          var s = mk('select', 'text-input');
          (f.options || []).forEach(function (o) { var op = document.createElement('option'); op.value = o.v; op.textContent = o.t; s.appendChild(op); });
          s.value = values[f.key];
          s.addEventListener('change', function () { values[f.key] = s.value; if (f.onChange) f.onChange(s.value, values); onChange && onChange(f.key); });
          block.appendChild(s);
        } else if (f.type === 'anchor') {
          var aw = mk('div', 'anchor-wrap');
          var grid = mk('div', 'anchor-grid');
          ['tl','tc','tr','cl','cc','cr','bl','bc','br'].forEach(function (pos) {
            var b = mk('button', values[f.key] === pos ? 'on' : '');
            b.dataset.pos = pos; b.title = pos;
            b.addEventListener('click', function (ev) {
              ev.preventDefault(); values[f.key] = pos;
              Array.prototype.forEach.call(grid.children, function (c) { c.classList.toggle('on', c.dataset.pos === pos); });
            });
            grid.appendChild(b);
          });
          aw.appendChild(grid);
          block.appendChild(aw);
        } else if (f.type === 'toggle') {
          block.appendChild(toggleSwitch(f.label, f.desc, function () { return !!values[f.key]; }, function (v) { values[f.key] = v; onChange && onChange(f.key); }));
          lblRow.style.display = 'none';
        } else {
          var row = mk('div', 'stepper-row');
          var step = f.step || 1;
          var inp = mk('input', 'text-input');
          inp.type = f.type === 'number' ? 'number' : 'text';
          if (f.type === 'number') { inp.min = f.min; inp.max = f.max; inp.step = step; inp.inputMode = f.step && f.step < 1 ? 'decimal' : 'numeric'; }
          inp.value = values[f.key];
          inp.dataset.fkey = f.key;
          inp.addEventListener('input', function () {
            values[f.key] = f.type === 'number' ? (parseFloat(inp.value) || 0) : inp.value;
            onChange && onChange(f.key, inp);
          });
          inp.addEventListener('change', function () {
            if (f.type === 'number') {
              var v = clamp(parseFloat(inp.value) || f.min || 1, f.min, f.max);
              values[f.key] = v; inp.value = v; onChange && onChange(f.key, inp);
            }
          });
          if (f.stepper !== false && f.type === 'number') {
            var minus = mk('button', 'stepper-btn'); minus.innerHTML = svgIcon('minus'); minus.type = 'button';
            var plus = mk('button', 'stepper-btn'); plus.innerHTML = svgIcon('plus'); plus.type = 'button';
            minus.addEventListener('click', function (ev) { ev.preventDefault(); stepBy(-step); });
            plus.addEventListener('click', function (ev) { ev.preventDefault(); stepBy(step); });
            function stepBy(d) {
              var v = clamp((parseFloat(inp.value) || 0) + d, f.min, f.max);
              v = Math.round(v * 1000) / 1000;
              values[f.key] = v; inp.value = v;
              onChange && onChange(f.key, inp);
            }
            row.appendChild(minus); row.appendChild(inp); row.appendChild(plus);
          } else row.appendChild(inp);
          block.appendChild(row);
        }
        container.appendChild(block);
        return block;
      }

      function showFormDialog(cfg) {
        var values = {};
        (cfg.fields || []).forEach(function (f) { values[f.key] = f.value; });
        return openDialog({
          title: cfg.title, subtitle: cfg.subtitle, bottomCard: cfg.bottomCard, id: cfg.id || 'form',
          actions: [
            { label: T('取消', 'Cancel'), cls: 'btn-plain' },
            { label: cfg.okText || T('确定', 'OK'), cls: 'btn-primary', fn: function () { cfg.onOk(values); } }
          ],
          build: function (body) {
            cfg.fields.forEach(function (f) { buildFieldRow(body, f, values, cfg.onChange); });
            if (cfg.buildExtra) cfg.buildExtra(body, values);
          }
        });
      }

      function confirmDialog(title, message, okText, onOk, danger) {
        openDialog({
          title: title, centered: true,
          actions: [
            { label: T('取消', 'Cancel'), cls: 'btn-plain' },
            { label: okText || T('确定', 'OK'), cls: danger ? 'btn-danger' : 'btn-primary', fn: onOk }
          ],
          build: function (body) { var p = mk('div', '', message); p.style.cssText = 'font-size:14px;line-height:1.65;color:var(--text-2);padding-bottom:4px'; body.appendChild(p); }
        });
      }

      /* ==========================================================================
       * 23. 顶栏 / 底部工具坞 / 参数选项栏 / 画布浮动条
       * ========================================================================== */
      function updateUndoRedoButtons() {
        $('btn-undo').disabled = !canUndo();
        $('btn-redo').disabled = !canRedo();
      }
      function refreshUndoButtonsAlias() { updateUndoRedoButtons(); }

      function buildToolDock() {
        var strip = $('toolbar');
        strip.innerHTML = '';
        TOOLS.forEach(function (t) {
          var b = mk('button', 'tool-item' + (tool === t.id ? ' active' : ''));
          b.dataset.tool = t.id;
          b.title = toolLabel(t.id, true);
          b.innerHTML = toolIcon(t.id) + '<span class="t-label">' + toolLabel(t.id, false) + '</span>';
          b.addEventListener('click', function () {
            if (tool === t.id && !xform) {
              // 再点一次当前工具：展开/收起参数栏，方便纯手绘
              toggleOptionsBar();
            } else {
              if (!doc && t.id === 'crop') { toast(T('请先打开图片', 'Open an image first')); return; }
              closeFloatingPopovers();
              setTool(t.id);
            }
          });
          // 长按工具按钮打开全部工具面板
          b.addEventListener('contextmenu', function (e) { e.preventDefault(); openToolboxSheet(); });
          strip.appendChild(b);
        });
        // 自动把当前工具滚到可见区域（按 strip 内实际矩形计算，不依赖 offsetParent）
        var activeBtn = strip.querySelector('.tool-item.active');
        if (activeBtn && strip.clientWidth > 0) {
          var sr = strip.getBoundingClientRect(), br = activeBtn.getBoundingClientRect();
          var targetLeft = strip.scrollLeft + (br.left - sr.left) - (strip.clientWidth - br.width) / 2;
          strip.scrollLeft = Math.max(0, Math.round(targetLeft));
        }
        $('dock-fg').style.background = fgColor;
        $('dock-bg').style.background = bgColor;
        updateSheetDockHighlight();
        syncBackIntercept();
      }

      var optionsCollapsed = false;
      function expandOptionsBar() {
        optionsCollapsed = false;
        $('options-dock').classList.remove('collapsed');
        $('btn-options-collapse').setAttribute('data-expand-label', T('展开参数', 'Show options'));
      }
      function toggleOptionsBar() {
        optionsCollapsed = !optionsCollapsed;
        $('options-dock').classList.toggle('collapsed', optionsCollapsed);
        $('btn-options-collapse').setAttribute('data-expand-label', T('展开参数', 'Show options'));
      }

      /* 非线性笔刷尺寸映射：小笔刷段（1~30px）占滑块一半行程，手机上好调！ */
      function sizeToSlider(size, max) { return Math.round(Math.sqrt(clamp(size - 1, 0, max - 1) / (max - 1)) * 1000); }
      function sliderToSize(v, max) { var t = v / 1000; return Math.round(1 + t * t * (max - 1)); }

      function optTag(text, iconPaths) {
        var d = mk('div', 'opt-tool-tag');
        d.innerHTML = svgIcon(iconPaths || TOOL_ICONS[tool] || TOOL_ICONS.move) + '<span>' + text + '</span>';
        return d;
      }
      function optGroup(label) {
        var g = mk('div', 'opt-group');
        if (label) g.appendChild(mk('span', 'opt-label', label));
        return g;
      }
      function optPill(label, on, onClick, iconPaths) {
        var b = mk('button', 'opt-pill' + (on ? ' on' : ''));
        if (iconPaths) b.innerHTML = svgIcon(iconPaths) + (label ? '<span>' + label + '</span>' : '');
        else b.textContent = label;
        b.addEventListener('click', function (ev) { ev.stopPropagation(); onClick(ev, b); });
        return b;
      }
      function inlineSlider(label, getVal, min, max, onInput, opts3) {
        opts3 = opts3 || {};
        var g = optGroup(label);
        var r = mk('input'); r.type = 'range'; r.className = 'touch-range';
        r.min = opts3.nonLinear ? sizeToSlider(min, max) : min;
        r.max = opts3.nonLinear ? 1000 : max;
        r.step = opts3.nonLinear ? 1 : (opts3.step || 1);
        r.value = opts3.nonLinear ? sizeToSlider(getVal(), max) : getVal();
        var badge = mk('button', 'opt-val-badge', fmtNum(getVal()) + (opts3.unit || ''));
        badge.title = T('点击精确输入', 'Tap to type exact value');
        r.addEventListener('input', function () {
          var v = opts3.nonLinear ? sliderToSize(parseFloat(r.value), max) : parseFloat(r.value);
          badge.textContent = fmtNum(v) + (opts3.unit || '');
          onInput(v);
        });
        r.addEventListener('change', function () { if (opts3.onCommit) opts3.onCommit(); saveOpt(); });
        badge.addEventListener('click', function (ev) {
          ev.stopPropagation();
          openSliderPopover(badge, label, getVal(), min, max, opts3.step || 1, function (v) {
            r.value = opts3.nonLinear ? sizeToSlider(v, max) : v;
            badge.textContent = fmtNum(v) + (opts3.unit || '');
            onInput(v); saveOpt();
          }, opts3.presets, opts3.unit);
        });
        g.appendChild(r); g.appendChild(badge);
        return g;
      }
      function paramChip(label, getVal, min, max, onChange, opts3) {
        opts3 = opts3 || {};
        var b = optPill(label + ' ' + fmtNum(getVal()) + (opts3.unit || ''), false, function (ev, btn) {
          openSliderPopover(btn, label, getVal(), min, max, opts3.step || 1, function (v) {
            onChange(v);
            btn.textContent = label + ' ' + fmtNum(v) + (opts3.unit || '');
          }, opts3.presets, opts3.unit, function () {
            if (opts3.onCommit) opts3.onCommit(); else saveOpt();
          });
        });
        b.style.minWidth = '44px';
        return b;
      }
      function selModeSeg() {
        return segDynamic([
          { value: 'new', label: T('新建', 'New') },
          { value: 'add', label: T('加选', 'Add') },
          { value: 'sub', label: T('减选', 'Sub') },
          { value: 'intersect', label: T('交集', 'And') }
        ], function () { return opt.selMode; }, function (v) { opt.selMode = v; saveOpt(); toast(T('选区模式：', 'Selection mode: ') + (v === 'new' ? T('新建', 'New') : v === 'add' ? T('加选', 'Add') : v === 'sub' ? T('减选', 'Subtract') : T('交集', 'Intersect'))); });
      }

      function buildOptionsBar(resetScroll) {
        var bar = $('optionsbar');
        if (!bar) return;
        bar.innerHTML = '';
        if (resetScroll) { bar.scrollLeft = 0; expandOptionsBar(); }
        bar.appendChild(optTag(toolLabel(tool, false), TOOL_ICONS[tool]));

        if (xform) {
          bar.appendChild(optPill(T('锁比例', 'Aspect'), xform.lockAspect, function () { xform.lockAspect = !xform.lockAspect; opt.xformAspect = xform.lockAspect; saveOpt(); buildOptionsBar(); }));
          bar.appendChild(optPill('-15°', false, function () { rotateXformBy(-15); }));
          bar.appendChild(optPill('+15°', false, function () { rotateXformBy(15); }));
          bar.appendChild(optPill(T('水平翻转', 'Flip H'), xform.flipX, function () { xform.flipX = !xform.flipX; buildOptionsBar(); requestRender(true); }));
          bar.appendChild(optPill(T('垂直翻转', 'Flip V'), xform.flipY, function () { xform.flipY = !xform.flipY; buildOptionsBar(); requestRender(true); }));
          bar.appendChild(optPill(T('数值调整', 'Numeric'), false, function (ev, btn) { openXformNumericPopover(btn); }, UI_ICONS.edit));
          return;
        }

        switch (tool) {
          case 'move': {
            if (sel) {
              bar.appendChild(segDynamic([
                { value: 'layer', label: T('移动整层', 'Layer') },
                { value: 'selection', label: T('移动选区内容', 'Selection') }
              ], function () { return opt.moveScope; }, function (v) { opt.moveScope = v; saveOpt(); }));
            }
            bar.appendChild(optPill(T('自由变换', 'Transform'), false, function () { startTransform(); }, TOOL_ICONS.move));
            bar.appendChild(optPill(T('微调位置', 'Nudge'), false, function (ev, b) { openNudgePopover(b); }, UI_ICONS.target));
            var l = activeLayer();
            if (l && l.type === 'text') bar.appendChild(optPill(T('编辑文字', 'Edit Text'), false, function () { openTextEditor(l, false); }, UI_ICONS.edit));
            if (l && l.type === 'shape') bar.appendChild(optPill(T('形状属性', 'Properties'), false, function () { openPropsSheet(); }, UI_ICONS.edit));
            bar.appendChild(optPill(T('复制图层', 'Duplicate'), false, function () { cmdDuplicateLayer(); }, UI_ICONS.dup));
            break;
          }
          case 'brush':
            bar.appendChild(inlineSlider(T('大小', 'Size'), function () { return opt.brushSize; }, 1, 400, function (v) { opt.brushSize = v; drawOverlaySoon(); }, { nonLinear: true, presets: [3, 8, 16, 32, 64, 128] }));
            bar.appendChild(paramChip(T('硬度', 'Hardness'), function () { return Math.round(opt.brushHardness * 100); }, 0, 100, function (v) { opt.brushHardness = v / 100; }, { presets: [20, 50, 80, 100], unit: '%' }));
            bar.appendChild(paramChip(T('不透明', 'Opacity'), function () { return opt.brushOpacity; }, 1, 100, function (v) { opt.brushOpacity = v; }, { presets: [20, 50, 80, 100], unit: '%' }));
            bar.appendChild(colorChip(T('颜色', 'Color'), function () { return fgColor; }, function () { openColorSheet({ mode: 'fg' }); }));
            bar.appendChild(optPill(T('压感', 'Pressure'), opt.penPressure, function () { opt.penPressure = !opt.penPressure; saveOpt(); buildOptionsBar(); toast(T('触控笔压感：', 'Stylus pressure: ') + (opt.penPressure ? T('已开启', 'On') : T('已关闭', 'Off'))); }));
            break;
          case 'eraser':
            bar.appendChild(inlineSlider(T('大小', 'Size'), function () { return opt.eraserSize; }, 1, 400, function (v) { opt.eraserSize = v; drawOverlaySoon(); }, { nonLinear: true, presets: [8, 16, 32, 64, 120] }));
            bar.appendChild(paramChip(T('硬度', 'Hardness'), function () { return Math.round(opt.eraserHardness * 100); }, 0, 100, function (v) { opt.eraserHardness = v / 100; }, { presets: [20, 50, 80, 100], unit: '%' }));
            bar.appendChild(paramChip(T('不透明', 'Opacity'), function () { return opt.eraserOpacity; }, 1, 100, function (v) { opt.eraserOpacity = v; }, { presets: [20, 50, 80, 100], unit: '%' }));
            bar.appendChild(optPill(T('切换画笔', 'Brush'), false, function () { setTool('brush'); }, TOOL_ICONS.brush));
            break;
          case 'marquee':
          case 'lasso':
            bar.appendChild(selModeSeg());
            bar.appendChild(paramChip(T('羽化', 'Feather'), function () { return opt.marqueeFeather; }, 0, 100, function (v) { opt.marqueeFeather = v; }, { unit: 'px', presets: [0, 2, 5, 10, 20] }));
            if (tool === 'marquee') {
              bar.appendChild(optPill(T('正方形', 'Square'), opt.marqueeSquare, function () { opt.marqueeSquare = !opt.marqueeSquare; saveOpt(); buildOptionsBar(); }));
              bar.appendChild(optPill(T('中心出发', 'From center'), opt.marqueeFromCenter, function () { opt.marqueeFromCenter = !opt.marqueeFromCenter; saveOpt(); buildOptionsBar(); }));
            }
            if (sel) bar.appendChild(optPill(T('取消选区', 'Deselect'), false, function () { deselect(true); }));
            break;
          case 'wand':
            bar.appendChild(selModeSeg());
            bar.appendChild(paramChip(T('容差', 'Tolerance'), function () { return opt.wandTolerance; }, 0, 255, function (v) { opt.wandTolerance = v; }, { presets: [8, 16, 32, 64, 100] }));
            bar.appendChild(optPill(T('连续', 'Contiguous'), opt.wandContiguous, function () { opt.wandContiguous = !opt.wandContiguous; saveOpt(); buildOptionsBar(); }));
            bar.appendChild(optPill(T('全图取样', 'All layers'), opt.sampleAll, function () { opt.sampleAll = !opt.sampleAll; saveOpt(); buildOptionsBar(); }));
            break;
          case 'crop':
            bar.appendChild(optPill(T('自由', 'Free'), cropAspect === 0, function () { setCropAspect(0); }));
            bar.appendChild(optPill(T('原图', 'Orig'), cropAspect === -1, function () { setCropAspect(doc ? doc.width / doc.height : 1); cropAspect = -1; if (uiHooks.buildOptionsBar) uiHooks.buildOptionsBar(); }));
            [[1, '1:1'], [4 / 3, '4:3'], [3 / 4, '3:4'], [16 / 9, '16:9'], [9 / 16, '9:16']].forEach(function (pair) {
              bar.appendChild(optPill(pair[1], Math.abs(cropAspect - pair[0]) < 0.001, function () { setCropAspect(pair[0]); }));
            });
            bar.appendChild(optPill(T('重设选框', 'Reset'), false, function () { resetCropRect(cropAspect === -1 && doc ? doc.width / doc.height : cropAspect); }));
            bar.appendChild(optPill(T('左旋90°', 'Rotate -90°'), false, function () { rotateWithCrop('ccw'); }, UI_ICONS.rotateL));
            bar.appendChild(optPill(T('右旋90°', 'Rotate +90°'), false, function () { rotateWithCrop('cw'); }, UI_ICONS.rotateR));
            break;
          case 'eyedropper':
            bar.appendChild(segDynamic([
              { value: false, label: T('前景色', 'FG Color') },
              { value: true, label: T('背景色', 'BG Color') }
            ], function () { return opt.eyedropToBg; }, function (v) { opt.eyedropToBg = v; saveOpt(); }));
            bar.appendChild(optPill(T('全图取样', 'Sample All'), opt.sampleAll, function () { opt.sampleAll = !opt.sampleAll; saveOpt(); buildOptionsBar(); }));
            bar.appendChild(colorChip(T('当前色', 'Color'), function () { return opt.eyedropToBg ? bgColor : fgColor; }, function () { openColorSheet({ mode: opt.eyedropToBg ? 'bg' : 'fg' }); }));
            break;
          case 'bucket':
            bar.appendChild(paramChip(T('容差', 'Tolerance'), function () { return opt.bucketTolerance; }, 0, 255, function (v) { opt.bucketTolerance = v; }, { presets: [8, 16, 32, 64, 100] }));
            bar.appendChild(paramChip(T('不透明', 'Opacity'), function () { return opt.bucketOpacity; }, 1, 100, function (v) { opt.bucketOpacity = v; }, { unit: '%' }));
            bar.appendChild(optPill(T('连续区域', 'Contiguous'), opt.bucketContiguous, function () { opt.bucketContiguous = !opt.bucketContiguous; saveOpt(); buildOptionsBar(); }));
            bar.appendChild(optPill(T('全图取样', 'Sample All'), opt.bucketAllLayers, function () { opt.bucketAllLayers = !opt.bucketAllLayers; saveOpt(); buildOptionsBar(); }));
            bar.appendChild(segDynamic([
              { value: false, label: T('填前景色', 'FG') },
              { value: true, label: T('填背景色', 'BG') }
            ], function () { return !!opt.bucketUseBg; }, function (v) { opt.bucketUseBg = v; saveOpt(); }));
            break;
          case 'gradient':
            bar.appendChild(segDynamic([
              { value: 'linear', label: T('线性', 'Linear') },
              { value: 'radial', label: T('径向', 'Radial') }
            ], function () { return opt.gradType; }, function (v) { opt.gradType = v; saveOpt(); }));
            bar.appendChild(paramChip(T('不透明', 'Opacity'), function () { return opt.gradOpacity; }, 1, 100, function (v) { opt.gradOpacity = v; }, { unit: '%' }));
            bar.appendChild(optPill(T('反向', 'Reverse'), opt.gradReverse, function () { opt.gradReverse = !opt.gradReverse; saveOpt(); buildOptionsBar(); }));
            bar.appendChild(optPill(T('交换颜色', 'Swap'), false, function () { swapFgBg(); buildOptionsBar(); }, UI_ICONS.swap));
            break;
          case 'text': {
            var tl = activeLayer();
            if (tl && tl.type === 'text') {
              bar.appendChild(optPill(T('编辑内容', 'Edit Text'), true, function () { openTextEditor(tl, false); }, UI_ICONS.edit));
              bar.appendChild(paramChip(T('字号', 'Size'), function () { return Math.round(tl.size); }, 6, 300, function (v) { tl.size = Math.max(4, v); measureTextLayer(tl); requestRender(true); }, { onCommit: function () { pushHistory(T('字号', 'Font Size')); syncLayerThumbsSoon(); } }));
              bar.appendChild(optPill('B', !!tl.bold, function () { tl.bold = !tl.bold; pushHistory(T('加粗', 'Bold')); syncAllUI(); }));
              bar.appendChild(optPill('I', !!tl.italic, function () { tl.italic = !tl.italic; pushHistory(T('斜体', 'Italic')); syncAllUI(); }));
              bar.appendChild(colorChip(T('字色', 'Color'), function () { return tl.color; }, function () { openColorSheet({ title: T('文字颜色', 'Text Color'), get: function () { return tl.color; }, set: function (h) { tl.color = h; fgColor = h; pushHistory(T('文字颜色', 'Text Color')); requestRender(true); } }); }));
            } else {
              var fs = mk('select', 'text-input');
              fs.style.cssText = 'height:38px;width:116px;font-size:12.5px;padding:0 8px;border-radius:19px;';
              FONTS.forEach(function (f) { var o = document.createElement('option'); o.value = f; o.textContent = f.split(' ')[0]; fs.appendChild(o); });
              fs.value = opt.fontFamily;
              fs.addEventListener('change', function () { opt.fontFamily = fs.value; saveOpt(); });
              var fg = optGroup(T('字体', 'Font')); fg.appendChild(fs); bar.appendChild(fg);
              bar.appendChild(optPill('B', opt.fontBold, function () { opt.fontBold = !opt.fontBold; saveOpt(); buildOptionsBar(); }));
              bar.appendChild(optPill('I', opt.fontItalic, function () { opt.fontItalic = !opt.fontItalic; saveOpt(); buildOptionsBar(); }));
            }
            bar.appendChild(paramChip(T('新字大小', 'New Size'), function () { return opt.fontSize; }, 8, 300, function (v) { opt.fontSize = v; }, { unit: 'px' }));
            break;
          }
          case 'shape':
            bar.appendChild(optPill(shapeLabel(opt.shapeId), false, function (ev, b) { openShapePicker(b); }, SHAPE_ICONS[opt.shapeId]));
            bar.appendChild(colorChip(opt.shapeCustomFill ? T('填充', 'Fill') : T('跟随前景色', 'FG Fill'), function () { return opt.shapeCustomFill ? opt.shapeFill : fgColor; }, function () {
              openColorSheet({ title: T('形状填充色', 'Shape Fill'), get: function () { return opt.shapeCustomFill ? opt.shapeFill : fgColor; }, set: function (h) { opt.shapeCustomFill = true; opt.shapeFill = h; saveOpt(); buildOptionsBar(); } });
            }));
            bar.appendChild(optPill(T('跟前景色', 'Use FG'), !opt.shapeCustomFill, function () { opt.shapeCustomFill = false; saveOpt(); buildOptionsBar(); }));
            bar.appendChild(paramChip(T('描边', 'Stroke'), function () { return opt.shapeStrokeWidth; }, 0, 60, function (v) { opt.shapeStrokeWidth = v; }, { unit: 'px' }));
            bar.appendChild(colorChip(T('描边色', 'Stroke'), function () { return opt.shapeStroke; }, function () {
              openColorSheet({ title: T('描边颜色', 'Stroke Color'), get: function () { return opt.shapeStroke; }, set: function (h) { opt.shapeStroke = h; saveOpt(); buildOptionsBar(); } });
            }));
            if (opt.shapeId === 'rounded' || opt.shapeId === 'rect') bar.appendChild(paramChip(T('圆角', 'Radius'), function () { return opt.shapeRadius; }, 0, 200, function (v) { opt.shapeRadius = v; }, { unit: 'px' }));
            bar.appendChild(optPill(T('正形', 'Uniform'), opt.shapeSquare, function () { opt.shapeSquare = !opt.shapeSquare; saveOpt(); buildOptionsBar(); }));
            break;
          case 'zoom':
            bar.appendChild(optPill(T('缩小', 'Zoom Out'), false, function () { setZoom(zoomNiceFactor(1 / 1.5)); }, UI_ICONS.minus));
            bar.appendChild(optPill(T('放大', 'Zoom In'), false, function () { setZoom(zoomNiceFactor(1.5)); }, UI_ICONS.plus));
            bar.appendChild(optPill(T('适应屏幕', 'Fit'), false, function () { fitZoom(); }, UI_ICONS.fit));
            bar.appendChild(optPill('100%', false, function () { setZoom(1); }));
            break;
          case 'hand':
            bar.appendChild(optPill(T('适应屏幕', 'Fit'), false, function () { fitZoom(); }, UI_ICONS.fit));
            bar.appendChild(optPill('100%', false, function () { setZoom(1); }));
            bar.appendChild(optPill(T('网格', 'Grid'), view.grid, function () { view.grid = !view.grid; buildOptionsBar(); requestRender(false); }, UI_ICONS.grid));
            break;
        }
      }

      function rotateWithCrop(dir) {
        if (!doc) return;
        var ow = doc.width, oh = doc.height, cr = cropRect;
        rotateDoc(dir);
        if (cr) {
          var cx = cr.x + cr.w / 2, cy = cr.y + cr.h / 2, nx, ny;
          if (dir === 'cw') { nx = oh - cy; ny = cx; }
          else if (dir === 'ccw') { nx = cy; ny = ow - cx; }
          else { nx = ow - cx; ny = oh - cy; }
          var w = dir === '180' ? cr.w : cr.h, h = dir === '180' ? cr.h : cr.w;
          cropRect = { x: clamp(nx - w / 2, 0, doc.width - w), y: clamp(ny - h / 2, 0, doc.height - h), w: w, h: h };
          drawOverlay();
        }
      }

      function openXformNumericPopover(anchor) {
        if (!xform) return;
        openPopover(anchor, function (body, close) {
          body.appendChild(mk('div', 'pop-title', T('变换数值（像素）', 'Transform values (px)')));
          var fields = [
            { key: 'cx', label: T('中心 X', 'Center X'), get: function () { return Math.round(xform.box.cx); }, set: function (v) { xform.box.cx = v; } },
            { key: 'cy', label: T('中心 Y', 'Center Y'), get: function () { return Math.round(xform.box.cy); }, set: function (v) { xform.box.cy = v; } },
            { key: 'w', label: T('宽度', 'Width'), get: function () { return Math.round(xform.box.w); }, set: function (v) { xform.box.w = Math.max(4, v); } },
            { key: 'h', label: T('高度', 'Height'), get: function () { return Math.round(xform.box.h); }, set: function (v) { xform.box.h = Math.max(4, v); } },
            { key: 'deg', label: T('角度°', 'Angle °'), get: function () { return Math.round(xform.box.rot * 180 / Math.PI); }, set: function (v) { xform.box.rot = v * Math.PI / 180; } }
          ];
          var grid = mk('div', 'form-grid-2');
          fields.forEach(function (f) {
            var wrap = mk('div');
            wrap.appendChild(mk('div', 'field-label', f.label));
            var inp = mk('input', 'text-input');
            inp.type = 'number'; inp.value = f.get(); inp.style.height = '40px'; inp.style.width = '100%';
            inp.addEventListener('input', function () {
              var v = parseFloat(inp.value);
              if (isFinite(v)) { f.set(v); drawOverlay(); requestRender(true); }
            });
            wrap.appendChild(inp); grid.appendChild(wrap);
          });
          body.appendChild(grid);
        });
      }

      function openNudgePopover(anchor) {
        openPopover(anchor, function (body, close) {
          body.appendChild(mk('div', 'pop-title', T('精确微调图层位置', 'Nudge layer position')));
          body.appendChild(nudgePadNode());
          var row = mk('div', 'seg-pills'); row.style.marginTop = '8px';
          [['1px', 1], ['10px', 10], ['25px', 25]].forEach(function (s, i) {
            var b = mk('button', i === 0 ? 'on' : '', s[0]);
            b.addEventListener('click', function () { Array.prototype.forEach.call(row.children, function (c) { c.classList.remove('on'); }); b.classList.add('on'); nudgeStep = s[1]; });
            row.appendChild(b);
          });
          body.appendChild(row);
        });
      }
      var nudgeStep = 1;
      function nudgePadNode() {
        var pad = mk('div', 'nudge-pad');
        pad.style.gridTemplateColumns = 'repeat(3, 54px)';
        function holdable(btn, dx, dy) {
          var rep = null, initT = null;
          function stop() { if (rep) clearInterval(rep); if (initT) clearTimeout(initT); rep = initT = null; }
          btn.addEventListener('pointerdown', function (e) {
            e.preventDefault();
            nudgeLayer(dx * nudgeStep, dy * nudgeStep, false);
            initT = setTimeout(function () { rep = setInterval(function () { nudgeLayer(dx * nudgeStep, dy * nudgeStep, false); }, 80); }, 320);
          });
          ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (ev) { btn.addEventListener(ev, stop); });
        }
        var spacer1 = mk('span'), spacer2 = mk('span');
        var up = mk('button', '', '↑'), left = mk('button', '', '←'), down = mk('button', '', '↓'), right = mk('button', '', '→');
        var center = mk('button', '', '1:1'); center.style.fontSize = '12px'; center.title = '复位微调步长';
        center.addEventListener('click', function () { nudgeStep = 1; toast('微调步长 1px'); });
        holdable(up, 0, -1); holdable(left, -1, 0); holdable(down, 0, 1); holdable(right, 1, 0);
        pad.appendChild(spacer1); pad.appendChild(up); pad.appendChild(spacer2);
        pad.appendChild(left); pad.appendChild(center); pad.appendChild(right);
        pad.appendChild(mk('span')); pad.appendChild(down); pad.appendChild(mk('span'));
        return pad;
      }

      function openShapePicker(anchor) {
        openPopover(anchor, function (body, close) {
          body.style.padding = '6px';
          var grid = mk('div', 'tools-grid');
          grid.style.gridTemplateColumns = 'repeat(4, 1fr)';
          grid.style.gap = '6px';
          SHAPES.forEach(function (s) {
            var b = mk('button', 'tool-card' + (opt.shapeId === s.id ? ' on' : ''));
            b.style.minHeight = '66px';
            b.innerHTML = '<svg viewBox="0 0 24 24">' + (SHAPE_ICONS[s.id] || '') + '</svg><span style="font-size:11px">' + (IS_ZH ? s.zh : s.en) + '</span>';
            b.addEventListener('click', function () {
              opt.shapeId = s.id; saveOpt();
              close(); buildOptionsBar();
            });
            grid.appendChild(b);
          });
          body.appendChild(grid);
        });
      }

      function updateSelectionBar() {
        var bar = $('selection-bar');
        if (!bar) return;
        var show = !!sel && !xform && tool !== 'crop' && !!doc;
        bar.hidden = !show;
        // 移动选区条避开左下缩放胶囊：居中偏右即可（max-width 已留边）
        if (!show) return;
        var sig = 'sel:' + sel.kind + ':' + opt.selMode;
        if (bar.dataset.sig === sig) return;
        bar.dataset.sig = sig;
        bar.innerHTML = '';
        bar.appendChild(mbtn(T('取消选区', 'Deselect'), 'sel-chip primary', function () { deselect(true); }));
        bar.appendChild(mbtn(T('反选', 'Inverse'), 'sel-chip', function () { invertSelection(); }));
        bar.appendChild(mbtn(T('变换', 'Transform'), 'sel-chip', function () { startTransform(); }));
        bar.appendChild(mbtn(T('复制', 'Copy'), 'sel-chip', function () { copySelection(false); }));
        bar.appendChild(mbtn(T('拷贝为新图层', 'Via copy'), 'sel-chip', function () { copySelection(false, true); }));
        bar.appendChild(mbtn(T('剪切', 'Cut'), 'sel-chip', function () { copySelection(true); }));
        bar.appendChild(mbtn(T('填充前景色', 'Fill'), 'sel-chip', function () { fillSelection(fgColor); }));
        bar.appendChild(mbtn(T('清除', 'Clear'), 'sel-chip', function () { clearSelectionArea(); }));
        bar.appendChild(mbtn(T('裁剪到选区', 'Crop'), 'sel-chip', function () { cropToSelection(); }));
      }
      function onSelectionChanged() {
        var bar = $('selection-bar');
        if (bar) bar.dataset.sig = ''; // 强制重建
        updateSelectionBar();
        syncBackIntercept();
      }

      function updateModeActionBar() {
        var bar = $('mode-action-bar');
        if (!bar) return;
        if (tool === 'crop' && cropRect && !xform) {
          bar.hidden = false;
          var sig = 'crop';
          if (bar.dataset.sig !== sig) {
            bar.dataset.sig = sig;
            bar.innerHTML = '';
            bar.appendChild(mbtn(T('取消', 'Cancel'), 'ma-btn', function () { setTool('move'); }));
            var info = mk('span', 'ma-info', ''); info.id = 'crop-live-dims'; bar.appendChild(info);
            bar.appendChild(makeMaBtn(T('应用裁剪', 'Crop'), 'ma-btn primary', function () { applyCrop(); }, UI_ICONS.check));
          }
          var d = $('crop-live-dims');
          if (d) d.textContent = Math.round(cropRect.w) + '×' + Math.round(cropRect.h);
        } else if (xform) {
          bar.hidden = false;
          var sig2 = 'xform';
          if (bar.dataset.sig !== sig2) {
            bar.dataset.sig = sig2;
            bar.innerHTML = '';
            bar.appendChild(makeMaBtn(T('取消', 'Cancel'), 'ma-btn', function () { cancelTransform(); }, UI_ICONS.close));
            bar.appendChild(makeMaBtn(T('应用变换', 'Apply'), 'ma-btn primary', function () { commitTransform(); }, UI_ICONS.check));
          }
        } else {
          bar.hidden = true;
          bar.dataset.sig = '';
          bar.innerHTML = '';
        }
        // 裁剪/变换时隐藏左下角缩放胶囊，避免与底部操作条重叠
        var zp = $('zoom-pill');
        if (zp) zp.style.bottom = (bar.hidden ? 12 : 68) + 'px';
      }
      function makeMaBtn(label, cls, fn, iconPaths) {
        var b = mk('button', cls);
        b.innerHTML = svgIcon(iconPaths || (label.indexOf('取消') === 0 || label.indexOf('Cancel') === 0 ? UI_ICONS.close : UI_ICONS.check)) + '<span>' + label + '</span>';
        b.addEventListener('click', function (ev) { ev.stopPropagation(); fn(); });
        return b;
      }

      function updateChromeStatus() {
        if (!$('doc-sub')) return;
        var dims = doc ? (doc.width + ' × ' + doc.height + ' px') : '';
        $('doc-sub').textContent = (doc ? toolLabel(tool, true) + ' · ' + dims : T('准备就绪', 'Ready'));
        var zPct = view.zoom * 100;
        $('btn-zoom-val').textContent = (zPct < 10 ? Math.round(zPct * 10) / 10 : Math.round(zPct)) + '%';
        $('btn-grid').classList.toggle('on', view.grid);
        $('view-pill-left').style.display = doc ? '' : 'none';
        $('view-pill-right').style.display = (doc && doc.origCanvas && tool !== 'crop' && !xform) ? '' : 'none';
        $('zoom-pill').style.display = doc ? '' : 'none';
        $('layer-badge').textContent = doc ? String(doc.layers.length) : '0';
        var optsDock = $('options-dock');
        if (optsDock) optsDock.style.display = doc ? '' : 'none';
        updateModeActionBar();
        updateSelectionBar();
        lastBackIntercept = null;
        syncBackIntercept();
      }

      function updateEmptyState() {
        var es = $('empty-state');
        if (es) es.hidden = !!doc;
        if (canvasStage) canvasStage.style.visibility = doc ? 'visible' : 'hidden';
      }

      function syncAllUI() {
        updateUndoRedoButtons();
        renderLayersListIfOpen();
        buildOptionsBar();
        requestRender(true);
        updateChromeStatus();
      }
