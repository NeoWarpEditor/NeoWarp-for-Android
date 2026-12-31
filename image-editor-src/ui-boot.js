      /* ==========================================================================
       * 31. 键盘快捷键（外接键盘 / 桌面浏览器）
       * ========================================================================== */
      function inField() {
        var a = document.activeElement;
        return !!(a && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable));
      }
      function adjustBrushSize(delta) {
        if (tool === 'eraser') opt.eraserSize = clamp(opt.eraserSize + delta, 1, 400);
        else opt.brushSize = clamp(opt.brushSize + delta, 1, 400);
        saveOpt(); buildOptionsBar();
      }
      function onKeyDown(e) {
        var ctrl = e.ctrlKey || e.metaKey;
        if (e.key === 'Escape') { e.preventDefault(); handleLocalBack(); return; }
        if (inField()) return;
        if (e.key === 'Enter') {
          if (xform) { commitTransform(); e.preventDefault(); }
          else if (tool === 'crop') { applyCrop(); e.preventDefault(); }
          return;
        }
        if (ctrl) {
          var k = e.key.toLowerCase();
          if (k === 'n') { e.preventDefault(); cmdNewDocDialog(); return; }
          if (k === 'o') { e.preventDefault(); openImage(); return; }
          if (k === 's') { e.preventDefault(); openExportSheet(); return; }
          if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
          if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redo(); return; }
          if (k === 'a') { e.preventDefault(); selectAll(); return; }
          if (k === 'd') { e.preventDefault(); deselect(); return; }
          if (k === 'i' && e.shiftKey) { e.preventDefault(); invertSelection(); return; }
          if (k === 'c') { if (!window.getSelection || !String(window.getSelection())) { e.preventDefault(); copySelection(false); } return; }
          if (k === 'x') { e.preventDefault(); copySelection(true); return; }
          // Ctrl+V 交给原生 paste 事件处理（支持系统剪贴板图片），若未触发则由 paste 兜底内部剪贴板
          if (k === 't') { e.preventDefault(); startTransform(); return; }
          if (k === 'j') { e.preventDefault(); cmdDuplicateLayer(); return; }
          if (k === 'e') { e.preventDefault(); cmdMergeDown(); return; }
          if (k === '0') { e.preventDefault(); fitZoom(); return; }
          if (k === '1') { e.preventDefault(); setZoom(1); return; }
          if (k === '=' || k === '+') { e.preventDefault(); setZoom(zoomNiceFactor(1.5)); return; }
          if (k === '-') { e.preventDefault(); setZoom(zoomNiceFactor(1 / 1.5)); return; }
          return;
        }
        if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); clearSelectionArea(); return; }
        if (e.code === 'Space') { spaceDown = true; canvasViewport.style.cursor = 'grab'; e.preventDefault(); return; }
        if (e.key === '[') { adjustBrushSize(-Math.max(1, Math.round(opt.brushSize * 0.18))); return; }
        if (e.key === ']') { adjustBrushSize(Math.max(1, Math.round(opt.brushSize * 0.18))); return; }
        if (e.key === 'x' || e.key === 'X') { swapFgBg(); buildOptionsBar(); return; }
        if (e.key === 'd' || e.key === 'D') { resetFgBg(); buildOptionsBar(); return; }
        if (e.key.indexOf('Arrow') === 0 && doc) {
          var step = e.shiftKey ? 10 : 1;
          var d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
          if (d) { e.preventDefault(); nudgeLayer(d[0], d[1], false); }
          return;
        }
        var up = e.key.toUpperCase();
        for (var i = 0; i < TOOLS.length; i++) {
          if (TOOLS[i].key === up && !e.altKey) {
            if (up === 'G') setTool(tool === 'bucket' ? 'gradient' : 'bucket');
            else setTool(TOOLS[i].id);
            return;
          }
        }
      }
      function onKeyUp(e) {
        if (e.code === 'Space') { spaceDown = false; canvasViewport.style.cursor = toolCursor(); }
      }

      /* ==========================================================================
       * 32. 多语言切换时原地刷新 UI 文案
       * ========================================================================== */
      function rebuildAllTextUI() {
        documentTitle(docTitle);
        $('btn-back').title = T('返回', 'Back');
        $('btn-undo').title = T('撤销', 'Undo');
        $('btn-redo').title = T('重做', 'Redo');
        $('btn-save-top').title = T('导出与保存', 'Export & Save');
        $('btn-save-top').innerHTML = svgIcon('download') + '<span>' + T('导出', 'Export') + '</span>';
        $('btn-more').title = T('菜单', 'Menu');
        $('dock-layers').querySelector('span').textContent = T('图层', 'Layers');
        $('dock-beauty').querySelector('span').textContent = T('美化', 'Enhance');
        $('btn-fit').title = T('适应屏幕', 'Fit to screen');
        $('btn-grid').title = T('网格', 'Grid');
        $('btn-compare').innerHTML = svgIcon('compare') + '<span>' + T('原图', 'Original') + '</span>';
        $('btn-options-collapse').setAttribute('data-expand-label', T('展开参数', 'Show options'));
        document.title = T('图片编辑器', 'Image Editor');
        var emptyTitle = document.querySelector('.empty-card h2');
        if (emptyTitle) emptyTitle.textContent = T('图片编辑器', 'Image Editor');
        buildToolDock();
        buildOptionsBar();
        updateChromeStatus();
        // 若当前有打开的面板，重新打开以刷新文字
        var sid = sheetEntry ? sheetEntry.id : null;
        if (sid === 'layers') openLayersSheet();
        else if (sid === 'beauty') openBeautySheet(beautyTab);
        else if (sid === 'color') openColorSheet({ mode: colorSheetState.mode });
        else if (sid === 'menu') openMainMenu();
        else if (sid === 'toolbox') openToolboxSheet();
      }

      /* ==========================================================================
       * 33. 初始化
       * ========================================================================== */
      var lastOrientLandscape = window.innerWidth > window.innerHeight;
      function init() {
        canvasViewport = $('canvas-viewport');
        canvasStage = $('canvas-stage');
        canvas = $('canvas'); ctx = canvas.getContext('2d');
        overlay = $('overlay'); octx = overlay.getContext('2d');
        checkerEl = $('checker');
        rulerH = $('ruler-h'); rulerV = $('ruler-v');
        rhCtx = rulerH.getContext('2d'); rvCtx = rulerV.getContext('2d');

        document.documentElement.setAttribute('data-theme', 'dark');
        IPC.getTheme().then(function (t) { applyTheme(t); }, function () {});
        if (typeof IPC.onThemeChanged === 'function') IPC.onThemeChanged(function (d) { applyTheme(d); });
        if (typeof IPC.getLocale === 'function') {
          IPC.getLocale().then(function (loc) {
            if (setLocaleCode(loc)) rebuildAllTextUI();
          }, function () {});
        }
        if (typeof IPC.onLocaleChanged === 'function') {
          IPC.onLocaleChanged(function (d) {
            var loc = (d && typeof d === 'object') ? (d.locale || d.value) : d;
            if (setLocaleCode(loc)) rebuildAllTextUI();
          });
        }

        // 顶栏
        $('btn-back').innerHTML = svgIcon('back');
        $('btn-back').title = T('返回', 'Back');
        $('btn-back').addEventListener('click', function () {
          if (!handleLocalBack()) closeEditorWindow();
        });
        $('btn-undo').innerHTML = svgIcon('undo');
        $('btn-undo').title = T('撤销', 'Undo');
        $('btn-undo').addEventListener('click', undo);
        // 长按撤销弹出历史列表
        (function () {
          var t = null;
          $('btn-undo').addEventListener('pointerdown', function () { t = setTimeout(function () { t = null; openHistorySheet(); }, 520); });
          ['pointerup', 'pointerleave', 'pointercancel'].forEach(function (ev) { $('btn-undo').addEventListener(ev, function () { if (t) { clearTimeout(t); t = null; } }); });
        })();
        $('btn-redo').innerHTML = svgIcon('redo');
        $('btn-redo').title = T('重做', 'Redo');
        $('btn-redo').addEventListener('click', redo);
        $('btn-save-top').innerHTML = svgIcon('download') + '<span>' + T('导出', 'Export') + '</span>';
        $('btn-save-top').addEventListener('click', openExportSheet);
        $('btn-more').innerHTML = svgIcon('more');
        $('btn-more').title = T('菜单', 'Menu');
        $('btn-more').addEventListener('click', openMainMenu);

        // 底部坞
        $('dock-layers').innerHTML = svgIcon('layers') + '<span>' + T('图层', 'Layers') + '</span><em id="layer-badge" class="layer-badge">0</em>';
        $('dock-layers').addEventListener('click', function () {
          if (!doc) { toast(T('请先打开或新建图片', 'Open or create an image first')); return; }
          if (sheetEntry && sheetEntry.id === 'layers') closeOverlayEntry(sheetEntry);
          else openLayersSheet();
        });
        $('dock-beauty').innerHTML = svgIcon('adjust') + '<span>' + T('美化', 'Enhance') + '</span>';
        $('dock-beauty').addEventListener('click', function () {
          if (!doc) { toast(T('请先打开或新建图片', 'Open or create an image first')); return; }
          if (sheetEntry && sheetEntry.id === 'beauty') closeOverlayEntry(sheetEntry);
          else openBeautySheet();
        });
        $('dock-color').addEventListener('click', function () {
          if (sheetEntry && sheetEntry.id === 'color') closeOverlayEntry(sheetEntry);
          else openColorSheet({ mode: 'fg' });
        });
        $('dock-swap').innerHTML = svgIcon('swap');
        $('dock-swap').addEventListener('click', function (e) { e.stopPropagation(); swapFgBg(); buildOptionsBar(); });

        // 参数栏折叠
        $('btn-options-collapse').innerHTML = svgIcon('chevDown');
        $('btn-options-collapse').addEventListener('click', toggleOptionsBar);

        // 画布浮动胶囊
        $('btn-fit').innerHTML = svgIcon('fit');
        $('btn-fit').title = T('适应屏幕', 'Fit');
        $('btn-fit').addEventListener('click', fitZoom);
        $('btn-grid').innerHTML = svgIcon('grid');
        $('btn-grid').title = T('网格', 'Grid');
        $('btn-grid').addEventListener('click', function () { view.grid = !view.grid; requestRender(false); });
        $('btn-compare').innerHTML = svgIcon('compare') + '<span>' + T('原图', 'Original') + '</span>';
        (function () {
          var b = $('btn-compare');
          function on(e) { e.preventDefault(); b.classList.add('holding'); setCompareOriginal(true); }
          function off() { b.classList.remove('holding'); setCompareOriginal(false); }
          b.addEventListener('pointerdown', on);
          b.addEventListener('pointerup', off);
          b.addEventListener('pointerleave', off);
          b.addEventListener('pointercancel', off);
        })();
        $('btn-zoom-out').innerHTML = svgIcon('minus');
        $('btn-zoom-in').innerHTML = svgIcon('plus');
        $('btn-zoom-out').addEventListener('click', function () { setZoom(zoomNiceFactor(1 / 1.5)); });
        $('btn-zoom-in').addEventListener('click', function () { setZoom(zoomNiceFactor(1.5)); });
        $('btn-zoom-val').addEventListener('click', function (ev) {
          var btn = ev.currentTarget;
          openPopover(btn, function (body, close) {
            body.appendChild(mk('div', 'pop-title', T('视图缩放', 'Zoom Level')));
            var row = mk('div', 'seg-pills');
            [['25%', 0.25], ['50%', 0.5], ['100%', 1], ['200%', 2], ['400%', 4]].forEach(function (z) {
              var b = mk('button', '', z[0]); b.style.flex = '1';
              b.addEventListener('click', function () { close(); setZoom(z[1]); });
              row.appendChild(b);
            });
            body.appendChild(row);
            var b2 = mk('button', 'btn-plain', T('适应屏幕', 'Fit to screen'));
            b2.style.cssText = 'width:100%;height:40px;border-radius:10px;margin-top:10px';
            b2.addEventListener('click', function () { close(); fitZoom(); });
            body.appendChild(b2);
          });
        });

        // 空状态按钮
        $('btn-open-empty').innerHTML = svgIcon('open') + '<span>' + T('打开图片', 'Open Image') + '</span>';
        $('btn-new-empty').innerHTML = svgIcon('plus') + '<span>' + T('新建画布', 'New Canvas') + '</span>';
        $('btn-open-empty').addEventListener('click', openImage);
        $('btn-new-empty').addEventListener('click', cmdNewDocDialog);

        // Sheet 背景与 Popover 背景点击关闭
        $('sheet-backdrop').addEventListener('click', function () {
          if (sheetEntry && sheetEntry.closeOnMask) closeOverlayEntry(sheetEntry);
        });
        $('sheet-close').addEventListener('click', function () { if (sheetEntry) closeOverlayEntry(sheetEntry); });
        $('popover-backdrop').addEventListener('click', function () { closeFloatingPopovers(); });

        // 画布指针事件（统一挂在整个 canvasViewport 上，覆盖灰色工作区与 overlay）
        canvasViewport.addEventListener('pointerdown', onViewportPointerDown);
        canvasViewport.addEventListener('pointermove', onViewportPointerMove);
        canvasViewport.addEventListener('pointerup', onViewportPointerUp);
        canvasViewport.addEventListener('pointercancel', onViewportPointerUp);
        canvasViewport.addEventListener('contextmenu', function (e) { e.preventDefault(); if (!e.pointerType || e.pointerType !== 'touch') onCanvasContext(e); });
        canvasViewport.addEventListener('pointerleave', function (e) {
          if (e.pointerType === 'mouse' && !session) { lastPointer.inside = false; drawOverlaySoon(); }
        });
        canvasViewport.addEventListener('wheel', function (e) {
          if (!doc) return;
          e.preventDefault();
          if (e.ctrlKey || e.metaKey || e.altKey) {
            var factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
            setZoom(view.zoom * factor, e.clientX, e.clientY);
          } else {
            panBy(-(e.deltaX || 0), -(e.deltaY || 0));
          }
        }, { passive: false });

        // 文本内联提示：双击文字图层可用 text 工具点按编辑（保持简单：move 双击文字 -> 编辑）
        // 用双击画布检测编辑文字（桌面/触屏均可）
        var lastTapTime = 0, lastTapPos = null;
        canvasViewport.addEventListener('pointerup', function (e) {
          if (tool !== 'move' || !doc || xform) return;
          if (pinch || pinchRemainder || (activePtrs.size > 0)) { lastTapTime = 0; return; }
          var now = performance.now();
          if (lastTapPos && now - lastTapTime < 320 && Math.hypot(e.clientX - lastTapPos.x, e.clientY - lastTapPos.y) < 18) {
            var p = screenToDoc(e.clientX, e.clientY);
            var hit = hitTestTextLayer(p);
            if (hit) { openTextEditor(hit, false); lastTapTime = 0; return; }
          }
          lastTapTime = now; lastTapPos = { x: e.clientX, y: e.clientY };
        });

        // UI hooks
        uiHooks.buildToolDock = buildToolDock;
        uiHooks.buildOptionsBar = buildOptionsBar;
        uiHooks.onToolChanged = function (id) { buildOptionsBar(true); updateModeActionBar(); syncBackIntercept(); };
        uiHooks.openTextEditor = openTextEditor;
        uiHooks.openCanvasContextMenu = openCanvasContextMenu;
        uiHooks.onPickFinished = function (hex) {
          if (colorPickReturn) {
            var ret = colorPickReturn; colorPickReturn = null;
            var prevTool = ret.prevTool || 'brush';
            if (prevTool === 'eyedropper' || prevTool === 'crop') prevTool = 'brush';
            setTool(prevTool);
            openColorSheet({ mode: ret.mode, get: ret.custom ? ret.custom.get : undefined, set: ret.custom ? ret.custom.set : undefined, title: ret.customTitle });
          }
        };

        window.addEventListener('keydown', onKeyDown);
        window.addEventListener('keyup', onKeyUp);
        window.addEventListener('blur', function () { spaceDown = false; });

        // 窗口尺寸 / 旋转 / 键盘
        window.addEventListener('resize', function () {
          drawRulers();
          updateKeyboardInsets();
          var nowLandscape = window.innerWidth > window.innerHeight;
          if (nowLandscape !== lastOrientLandscape) {
            lastOrientLandscape = nowLandscape;
            setTimeout(function () { if (doc) fitZoom(); }, 80);
          }
        });

        // 原生系统剪贴板粘贴图片支持
        window.addEventListener('paste', function (e) {
          var items = e.clipboardData && e.clipboardData.items;
          if (items) {
            for (var i = 0; i < items.length; i++) {
              if (items[i].type && items[i].type.indexOf('image/') === 0) {
                var f = items[i].getAsFile();
                if (f) {
                  e.preventDefault();
                  var rd = new FileReader();
                  rd.onload = function () {
                    var im = new Image();
                    im.onload = function () {
                      if (!doc) loadImageAsDocument(im, T('粘贴的图片', 'Pasted Image'));
                      else importImageAsLayer(im, T('粘贴的图片', 'Pasted Image'));
                    };
                    im.src = String(rd.result);
                  };
                  rd.readAsDataURL(f);
                  return;
                }
              }
            }
          }
          if (!inField()) { e.preventDefault(); pasteClipboard(); }
        });

        // 桌面拖拽图片打开
        document.addEventListener('dragover', function (e) { e.preventDefault(); });
        document.addEventListener('drop', function (e) {
          e.preventDefault();
          var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
          if (!file || file.type.indexOf('image/') !== 0) return;
          var rd = new FileReader();
          rd.onload = function () {
            var im = new Image();
            im.onload = function () { loadImageAsDocument(im, file.name); };
            im.src = String(rd.result);
          };
          rd.readAsDataURL(file);
        });

        // 主题/语言广播、Scratch 工程可用性刷新
        if (typeof IPC.onProjectsChanged === 'function') IPC.onProjectsChanged(function () { refreshScratchAvailability(); });
        window.addEventListener('focus', function () { refreshScratchAvailability(); });
        document.addEventListener('visibilitychange', function () { if (!document.hidden) refreshScratchAvailability(); });
        refreshScratchAvailability();

        // 支持 openWindow 携带图片 payload 直接打开（例如未来从编辑器造型直接调起）
        try {
          if (window.__nw && typeof window.__nw.getWindowPayload === 'function') {
            window.__nw.getWindowPayload().then(function (p) {
              if (!p) return;
              if (typeof p === 'string') { try { p = JSON.parse(p); } catch (e) { return; } }
              if (p && p.dataUrl && !doc) {
                var im = new Image();
                im.onload = function () { loadImageAsDocument(im, p.name); };
                im.src = p.dataUrl;
              }
            }, function () {});
          }
        } catch (e) {}

        documentTitle(T('未命名', 'Untitled'));
        buildToolDock();
        buildOptionsBar();
        updateUndoRedoButtons();
        updateChromeStatus();
        updateEmptyState();
        drawRulers();
      }

      function hitTestTextLayer(p) {
        if (!doc) return null;
        for (var i = doc.layers.length - 1; i >= 0; i--) {
          var l = doc.layers[i];
          if (!l.visible || l.type !== 'text') continue;
          var b = l.box;
          if (p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h) return l;
        }
        return null;
      }

      // 测试与调试句柄（不影响正常 UI）
      window.__NWImageEditor = {
        getDoc: function () { return doc; },
        getTool: function () { return tool; },
        getOpt: function () { return opt; },
        getSel: function () { return sel; },
        getView: function () { return view; },
        getXform: function () { return xform; },
        getCropRect: function () { return cropRect; },
        getHistoryLength: function () { return editHistory.length; },
        getHistIndex: function () { return histIndex; },
        isDirty: function () { return isDirty(); },
        getUiStackLength: function () { return uiStack.length; },
        getFg: function () { return fgColor; },
        getBg: function () { return bgColor; },
        setFg: setFg, setBg: setBg,
        newDocument: newDocument,
        loadImageAsDocument: loadImageAsDocument,
        setTool: setTool,
        undo: undo, redo: redo,
        screenToDoc: screenToDoc, docToScreen: docToScreen, setZoom: setZoom, fitZoom: fitZoom,
        getCropHandlePts: function () { return cropRect ? getCropHandlePts(cropRect) : []; },
        getXformHandleScreenPts: function () {
          if (!xform) return [];
          return getXformHandleLocal(xform.box).map(function (pt) {
            var d = localToDoc(xform.box, pt.x, pt.y);
            return { id: pt.id, docX: d.x, docY: d.y, screen: docToScreen(d.x, d.y) };
          });
        },
        openColorSheet: openColorSheet, openLayersSheet: openLayersSheet, openBeautySheet: openBeautySheet,
        openExportSheet: openExportSheet, openTextEditor: openTextEditor, openMainMenu: openMainMenu,
        handleLocalBack: handleLocalBack, applyTheme: applyTheme, applyPreset: applyPreset
      };
