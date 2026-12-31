      /* ==========================================================================
       * 1. 语言 / IPC / 主题 / 本地偏好
       * ========================================================================== */
      var IS_ZH = (navigator.language || 'zh-CN').toLowerCase().indexOf('zh') === 0;
      function T(zh, en) { return IS_ZH ? zh : en; }
      function setLocaleCode(loc) {
        if (!loc) return false;
        var next = String(loc).toLowerCase().indexOf('zh') === 0;
        if (next === IS_ZH) return false;
        IS_ZH = next;
        return true;
      }

      var basePreload = window.ImageEditorPreload || {};
      function noopP(v) { return Promise.resolve(v); }
      function openViaFileInput(asLayer) {
        return new Promise(function (resolve) {
          var inp = document.createElement('input');
          inp.type = 'file'; inp.accept = 'image/*';
          inp.style.position = 'fixed'; inp.style.left = '-9999px';
          document.body.appendChild(inp);
          var done = false;
          function finish(val) { if (done) return; done = true; try { inp.remove(); } catch (e) {} resolve(val); }
          inp.addEventListener('change', function () {
            var f = inp.files && inp.files[0];
            if (!f) { finish(null); return; }
            var rd = new FileReader();
            rd.onload = function () { finish({ name: f.name, dataUrl: String(rd.result), mime: f.type }); };
            rd.onerror = function () { finish(null); };
            rd.readAsDataURL(f);
          });
          setTimeout(function () { try { inp.click(); } catch (e) { finish(null); } }, 20);
          window.addEventListener('focus', function onf() {
            setTimeout(function () { window.removeEventListener('focus', onf); if (!done && (!inp.files || !inp.files.length)) finish(null); }, 600);
          });
        });
      }
      var IPC = {
        getTheme: basePreload.getTheme || function () { return noopP('dark'); },
        themeApplied: basePreload.themeApplied || function () {},
        openFile: basePreload.openFile || function () { return openViaFileInput(); },
        saveFile: basePreload.saveFile || function (payload) {
          try {
            var a = document.createElement('a');
            a.href = payload.dataUrl || payload.dataURL || payload;
            a.download = payload.name || payload.defaultName || 'image.png';
            document.body.appendChild(a); a.click(); a.remove();
            return noopP({ name: a.download });
          } catch (e) { return noopP(null); }
        },
        listProjects: basePreload.listProjects || function () { return noopP([]); },
        importToProject: basePreload.importToProject || function () { return noopP({ success: false, error: T('当前环境不支持', 'Not supported') }); },
        onProjectsChanged: basePreload.onProjectsChanged || function () {},
        getLocale: basePreload.getLocale || function () {
          if (window.__nw && typeof window.__nw.inv === 'function') return window.__nw.inv('getLocale');
          return noopP(null);
        },
        onThemeChanged: basePreload.onThemeChanged || function () {},
        onLocaleChanged: basePreload.onLocaleChanged || function () {},
        setUiBackIntercept: basePreload.setUiBackIntercept || function (enabled) {
          try {
            if (window.NeoWarpAndroid && typeof window.NeoWarpAndroid.rpcSync === 'function') {
              window.NeoWarpAndroid.rpcSync('image-editor', 'setUiBackIntercept', JSON.stringify({ enabled: !!enabled }));
            }
          } catch (e) {}
        }
      };

      /* localStorage 偏好（记住笔刷大小/硬度、最近用色、裁剪比例等） */
      var PREF_KEY = 'nw-mobile-image-editor-v1';
      var prefs = { recentColors: ['#ff4d4f', '#ff9f1a', '#ffd666', '#52c41a', '#36cfc9', '#1677ff', '#722ed1', '#eb2f96', '#000000', '#ffffff'] };
      try {
        var savedPrefs = JSON.parse(localStorage.getItem(PREF_KEY) || 'null');
        if (savedPrefs && typeof savedPrefs === 'object') Object.assign(prefs, savedPrefs);
      } catch (e) {}
      function savePrefs() {
        try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch (e) {}
      }
      function rememberColor(hex) {
        if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return;
        hex = hex.toLowerCase();
        prefs.recentColors = (prefs.recentColors || []).filter(function (c) { return c.toLowerCase() !== hex; });
        prefs.recentColors.unshift(hex);
        if (prefs.recentColors.length > 18) prefs.recentColors.length = 18;
        savePrefs();
      }

      function applyTheme(theme) {
        var t = (typeof theme === 'object' && theme) ? (theme.theme || theme.value) : theme;
        t = t === 'light' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', t);
        try { IPC.themeApplied(t); } catch (e) {}
        if (typeof requestRender === 'function') { drawOverlaySoon(); drawRulers(); }
      }

      /* ==========================================================================
       * 2. 常量：图标 / 工具 / 形状 / 混合模式 / 调整 / 预设 / 色板
       * ========================================================================== */
      var UI_ICONS = {
        back: '<path d="M15 18l-6-6 6-6"/>',
        close: '<path d="M18 6 6 18M6 6l12 12"/>',
        check: '<path d="m5 12 5 5L20 7"/>',
        undo: '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-15-6.7L3 13"/>',
        redo: '<path d="M21 7v6h-6"/><path d="M3 17a9 9 0 0 1 15-6.7L21 13"/>',
        more: '<circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/>',
        plus: '<path d="M12 5v14M5 12h14"/>',
        minus: '<path d="M5 12h14"/>',
        download: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>',
        open: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
        layers: '<path d="m12 3 9 5-9 5-9-5 9-5z"/><path d="m3 12 9 5 9-5"/><path d="m3 16 9 5 9-5"/>',
        adjust: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
        color: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18"/>',
        eye: '<path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/>',
        eyeOff: '<path d="m3 3 18 18"/><path d="M10.6 5.7A10 10 0 0 1 12 5.5c6.5 0 10 6.5 10 6.5a17 17 0 0 1-3.2 3.9M6.3 6.5A17.6 17.6 0 0 0 2 12s3.5 6.5 10 6.5c1.7 0 3.2-.4 4.5-1"/>',
        lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
        unlock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 7-2.6"/>',
        dup: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
        trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>',
        up: '<path d="m6 15 6-6 6 6"/>',
        down: '<path d="m6 9 6 6 6-6"/>',
        chevUp: '<path d="m6 15 6-6 6 6"/>',
        chevDown: '<path d="m6 9 6 6 6-6"/>',
        chevRight: '<path d="m9 6 6 6-6 6"/>',
        merge: '<path d="M12 3v10"/><path d="m7 9 5 5 5-5"/><path d="M5 20h14"/>',
        grid: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18M15 3v18"/>',
        fit: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
        compare: '<path d="M12 3v18"/><path d="M8 7H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h3M16 7h3a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-3"/>',
        rotateL: '<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 3v5h5"/>',
        rotateR: '<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v5h-5"/>',
        flipH: '<path d="M12 3v18"/><path d="m8 7-5 5 5 5V7zM16 7l5 5-5 5V7z"/>',
        flipV: '<path d="M3 12h18"/><path d="m7 8 5-5 5 5H7zM7 16l5 5 5-5H7z"/>',
        swap: '<path d="M7 4h13l-3-3M17 20H4l3 3"/><path d="M20 4l-3 3M4 20l3-3"/>',
        reset: '<path d="M3 12a9 9 0 1 0 2.6-6.4"/><path d="M3 3v5h5"/>',
        edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
        exportScratch: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>',
        keyboard: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M7 14h10"/>',
        toolbox: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13h18"/>',
        filter: '<path d="M4 4h16l-6 8v6l-4 2v-8z"/>',
        info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/>',
        target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>'
      };
      function svgIcon(paths, cls) {
        return '<svg viewBox="0 0 24 24"' + (cls ? ' class="' + cls + '"' : '') + '>' + (UI_ICONS[paths] || paths || '') + '</svg>';
      }

      var TOOL_ICONS = {
        move: '<path d="M12 3v18M3 12h18"/><path d="m9 6 3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3"/>',
        marquee: '<rect x="3.5" y="3.5" width="17" height="17" rx="1.5" stroke-dasharray="3.5 2.5"/>',
        lasso: '<path d="M7 13c-1.8-2.4.5-7 5.3-7s7.7 3.3 6.2 7-5.5 5-7.2 3.6c-1.2-1 .2-2.6 2-2.1"/><path d="M9 16.5c-1 2.4.2 4 2.3 4.2"/>',
        wand: '<path d="M15 4V2M15 10V8M11 6H9M21 6h-2M17.8 3.2l-1.4 1.4M17.8 8.8l-1.4-1.4M12.2 3.2l1.4 1.4"/><path d="m3 21 9-9"/>',
        crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/>',
        eyedropper: '<path d="m19 3-1.5 1.5"/><path d="M14.5 6.5 6 15v3h3l8.5-8.5"/><path d="M16 5l3 3"/>',
        brush: '<path d="M4 20c0-2 1-3 2.5-3.5"/><path d="M9.5 16.5 19 7a2.1 2.1 0 0 0-3-3L6.5 13.5"/><path d="M6.5 13.5c-1.6.6-2.5 2-2.5 4 2 0 3.4-.9 4-2.5"/>',
        eraser: '<path d="m7 20 9.5-9.5a2 2 0 0 0 0-2.8l-2.2-2.2a2 2 0 0 0-2.8 0L4 13.5 7 20z"/><path d="M20 20h-9"/>',
        bucket: '<path d="M5 11 11.5 4.5a1.5 1.5 0 0 1 2 0l4 4a1.5 1.5 0 0 1 0 2L11 17z"/><path d="M4 11h13"/><path d="M19 15s1.5 2 1.5 3a1.5 1.5 0 0 1-3 0c0-1 1.5-3 1.5-3z"/>',
        gradient: '<defs><linearGradient id="nwg-grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="currentColor"/><stop offset="1" stop-color="currentColor" stop-opacity=".2"/></linearGradient></defs><rect x="4" y="4" width="16" height="16" rx="3" fill="url(#nwg-grad)" stroke="none"/><rect x="4" y="4" width="16" height="16" rx="3"/>',
        text: '<path d="M4 6V4h16v2"/><path d="M12 4v16"/><path d="M9 20h6"/>',
        shape: '<rect x="3" y="3" width="9" height="9" rx="1.5"/><circle cx="16.5" cy="16.5" r="4.5"/>',
        zoom: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/><path d="M8 11h6M11 8v6"/>',
        hand: '<path d="M8 12V6a1.5 1.5 0 0 1 3 0v5"/><path d="M11 11V5a1.5 1.5 0 0 1 3 0v6"/><path d="M14 11V6.5a1.5 1.5 0 0 1 3 0V13"/><path d="M17 11a1.5 1.5 0 0 1 3 0v3a7 7 0 0 1-7 7h-2a7 7 0 0 1-7-7v-2.5a1.5 1.5 0 0 1 3 0"/>'
      };
      function toolIcon(id) { return svgIcon(TOOL_ICONS[id] || TOOL_ICONS.move); }

      var TOOLS = [
        { id: 'move',       zh: '移动',   fullZh: '移动工具',   en: 'Move',     fullEn: 'Move',           key: 'V' },
        { id: 'brush',      zh: '画笔',   fullZh: '画笔工具',   en: 'Brush',    fullEn: 'Brush',          key: 'B' },
        { id: 'eraser',     zh: '橡皮',   fullZh: '橡皮擦',     en: 'Eraser',   fullEn: 'Eraser',         key: 'E' },
        { id: 'crop',       zh: '裁剪',   fullZh: '裁剪旋转',   en: 'Crop',     fullEn: 'Crop',           key: 'C' },
        { id: 'marquee',    zh: '选框',   fullZh: '矩形选框',   en: 'Rect',     fullEn: 'Marquee',        key: 'M' },
        { id: 'lasso',      zh: '套索',   fullZh: '套索选区',   en: 'Lasso',    fullEn: 'Lasso',          key: 'L' },
        { id: 'wand',       zh: '魔棒',   fullZh: '魔棒选区',   en: 'Wand',     fullEn: 'Magic Wand',     key: 'W' },
        { id: 'eyedropper', zh: '吸管',   fullZh: '吸管取色',   en: 'Picker',   fullEn: 'Eyedropper',     key: 'I' },
        { id: 'bucket',     zh: '油漆桶', fullZh: '油漆桶填充', en: 'Bucket',   fullEn: 'Paint Bucket',   key: 'G' },
        { id: 'gradient',   zh: '渐变',   fullZh: '渐变填充',   en: 'Gradient', fullEn: 'Gradient',       key: 'G' },
        { id: 'shape',      zh: '形状',   fullZh: '形状绘制',   en: 'Shape',    fullEn: 'Shape',          key: 'U' },
        { id: 'text',       zh: '文字',   fullZh: '文字工具',   en: 'Text',     fullEn: 'Text',           key: 'T' },
        { id: 'zoom',       zh: '缩放',   fullZh: '缩放视图',   en: 'Zoom',     fullEn: 'Zoom',           key: 'Z' },
        { id: 'hand',       zh: '抓手',   fullZh: '抓手平移',   en: 'Hand',     fullEn: 'Hand',           key: 'H' }
      ];
      function toolLabel(id, full) {
        for (var i = 0; i < TOOLS.length; i++) {
          if (TOOLS[i].id === id) {
            var t = TOOLS[i];
            return IS_ZH ? (full ? t.fullZh : t.zh) : (full ? t.fullEn : t.en);
          }
        }
        return id;
      }

      var SHAPES = [
        { id: 'rect', zh: '矩形', en: 'Rectangle' },
        { id: 'rounded', zh: '圆角矩形', en: 'Rounded' },
        { id: 'ellipse', zh: '椭圆', en: 'Ellipse' },
        { id: 'triangle', zh: '三角形', en: 'Triangle' },
        { id: 'diamond', zh: '菱形', en: 'Diamond' },
        { id: 'star', zh: '五角星', en: 'Star' },
        { id: 'pentagon', zh: '五边形', en: 'Pentagon' },
        { id: 'hexagon', zh: '六边形', en: 'Hexagon' },
        { id: 'heart', zh: '心形', en: 'Heart' },
        { id: 'arrow', zh: '箭头', en: 'Arrow' },
        { id: 'line', zh: '直线', en: 'Line' },
        { id: 'ring', zh: '圆环', en: 'Ring' }
      ];
      var SHAPE_ICONS = {
        rect: '<rect x="4" y="6" width="16" height="12" rx="1"/>',
        rounded: '<rect x="4" y="6" width="16" height="12" rx="4"/>',
        ellipse: '<ellipse cx="12" cy="12" rx="8" ry="6.5"/>',
        triangle: '<path d="M12 5l8 14H4l8-14z"/>',
        diamond: '<path d="M12 4l8 8-8 8-8-8 8-8z"/>',
        star: '<path d="M12 4l2.4 5 5.6.7-4.1 3.8 1.1 5.5-5-2.8-5 2.8 1.1-5.5L4 9.7 9.6 9 12 4z"/>',
        pentagon: '<path d="M12 4l7.6 5.5-2.9 8.9H7.3L4.4 9.5 12 4z"/>',
        hexagon: '<path d="M12 4l7 4v8l-7 4-7-4V8l7-4z"/>',
        heart: '<path d="M12 20s-7-4.6-7-9.5C5 7.5 7 6 9 6c1.4 0 2.5.8 3 1.8C12.5 6.8 13.6 6 15 6c2 0 4 1.5 4 4.5 0 4.9-7 9.5-7 9.5z"/>',
        arrow: '<path d="M4 10h9V5l7 7-7 7v-5H4v-4z"/>',
        line: '<path d="M4 19 20 5"/>',
        ring: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.5"/>'
      };
      function shapeLabel(id) {
        for (var i = 0; i < SHAPES.length; i++) if (SHAPES[i].id === id) return IS_ZH ? SHAPES[i].zh : SHAPES[i].en;
        return id;
      }

      var BLEND_MODES = [
        { id: 'normal', zh: '正常', en: 'Normal' },
        { id: 'multiply', zh: '正片叠底', en: 'Multiply' },
        { id: 'screen', zh: '滤色', en: 'Screen' },
        { id: 'overlay', zh: '叠加', en: 'Overlay' },
        { id: 'darken', zh: '变暗', en: 'Darken' },
        { id: 'lighten', zh: '变亮', en: 'Lighten' },
        { id: 'color-dodge', zh: '颜色减淡', en: 'Color Dodge' },
        { id: 'color-burn', zh: '颜色加深', en: 'Color Burn' },
        { id: 'hard-light', zh: '强光', en: 'Hard Light' },
        { id: 'soft-light', zh: '柔光', en: 'Soft Light' },
        { id: 'difference', zh: '差值', en: 'Difference' },
        { id: 'exclusion', zh: '排除', en: 'Exclusion' },
        { id: 'hue', zh: '色相', en: 'Hue' },
        { id: 'saturation', zh: '饱和度', en: 'Saturation' },
        { id: 'color', zh: '颜色', en: 'Color' },
        { id: 'luminosity', zh: '明度', en: 'Luminosity' }
      ];
      function blendLabel(id) {
        for (var i = 0; i < BLEND_MODES.length; i++) if (BLEND_MODES[i].id === id) return IS_ZH ? BLEND_MODES[i].zh : BLEND_MODES[i].en;
        return id;
      }
      function canvasBlend(id) { return id === 'normal' || !id ? 'source-over' : id; }

      var ADJ_DEFS = [
        { key: 'brightness', zh: '亮度', en: 'Brightness', min: 0, max: 200, def: 100, unit: '%' },
        { key: 'contrast',   zh: '对比度', en: 'Contrast', min: 0, max: 200, def: 100, unit: '%' },
        { key: 'saturate',   zh: '饱和度', en: 'Saturation', min: 0, max: 300, def: 100, unit: '%' },
        { key: 'hue',        zh: '色温/色相', en: 'Hue', min: -180, max: 180, def: 0, unit: '°' },
        { key: 'blur',       zh: '模糊', en: 'Blur', min: 0, max: 40, def: 0, unit: 'px', step: 0.5 },
        { key: 'grayscale',  zh: '黑白', en: 'Grayscale', min: 0, max: 100, def: 0, unit: '%' },
        { key: 'sepia',      zh: '暖褐', en: 'Sepia', min: 0, max: 100, def: 0, unit: '%' },
        { key: 'invert',     zh: '反相', en: 'Invert', min: 0, max: 100, def: 0, unit: '%' }
      ];
      function adjLabel(d) { return IS_ZH ? d.zh : d.en; }
      function defaultAdj() { var a = {}; ADJ_DEFS.forEach(function (d) { a[d.key] = d.def; }); return a; }

      var PRESETS = [
        { id: 'none',    zh: '原图',   en: 'Original', adj: {} },
        { id: 'fresh',   zh: '清透',   en: 'Fresh',    adj: { brightness: 108, contrast: 106, saturate: 118 } },
        { id: 'mono',    zh: '黑白',   en: 'Mono',     adj: { grayscale: 100, contrast: 110 } },
        { id: 'vintage', zh: '胶片',   en: 'Vintage',  adj: { sepia: 38, contrast: 96, brightness: 106, saturate: 88 } },
        { id: 'cool',    zh: '冷蓝',   en: 'Cool',     adj: { hue: -16, saturate: 116, brightness: 103 } },
        { id: 'warm',    zh: '暖阳',   en: 'Warm',     adj: { sepia: 20, saturate: 126, brightness: 105 } },
        { id: 'cinema',  zh: '电影感', en: 'Cinema',   adj: { contrast: 122, saturate: 116, brightness: 96, hue: -6 } },
        { id: 'soft',    zh: '奶油柔焦', en: 'Soft',   adj: { brightness: 110, contrast: 90, saturate: 95, blur: 0.6 } },
        { id: 'punch',   zh: '浓郁',   en: 'Punch',    adj: { contrast: 118, saturate: 138 } }
      ];
      function presetName(p) { return IS_ZH ? p.zh : p.en; }

      var SWATCHES = [
        '#000000','#2b2b2b','#555555','#808080','#aaaaaa','#d4d4d4','#ffffff',
        '#ff4d4f','#e60000','#a8071a','#ff7a45','#fa8c16','#faad14','#fadb14',
        '#a0d911','#52c41a','#13c2c2','#00b8d9','#1677ff','#2f54eb','#722ed1',
        '#9254de','#eb2f96','#ff85c0','#ffc069','#ffd666','#ffccc7','#ffe7ba',
        '#b7eb8f','#87e8de','#91caff','#adc6ff','#d3adf7','#ffadd2','#8c5a3c','#595959'
      ];

      var FONTS = ['HarmonyOS Sans SC', 'sans-serif', 'serif', 'monospace', 'Microsoft YaHei', 'PingFang SC', 'Noto Sans SC', 'SimHei', 'SimSun', 'Arial', 'Georgia', 'Impact', 'Courier New'];

      var ZOOM_MIN = 0.04, ZOOM_MAX = 32;
      var HISTORY_MAX = 20;
      var HISTORY_BUDGET_MB = (function () {
        var dm = navigator.deviceMemory || 4;
        return clamp(dm * 48, 96, 240);
      })();

      /* ==========================================================================
       * 3. 全局状态
       * ========================================================================== */
      function $(id) { return document.getElementById(id); }
      var canvasViewport, canvasStage, canvas, ctx, overlay, octx, checkerEl;
      var rhCtx = null, rvCtx = null, rulerH, rulerV, rulerCorner;

      var doc = null;                 // { width, height, layers: [], origCanvas }
      var docTitle = T('未命名', 'Untitled');
      var activeId = null;
      var view = { zoom: 1, cx: 0, cy: 0, grid: false, rulers: false, pixelGrid: true };
      var tool = 'move';
      var lastTool = 'move';
      var fgColor = '#000000';
      var bgColor = '#ffffff';
      var hsv = { h: 0, s: 0, v: 0 };
      var clipboard = null;
      var sel = null;                 // { mask, bounds, outline, kind, _tint }
      var editHistory = [];           // [{ id, name, width, height, layers, activeId, mem }]
      var histIndex = -1;
      var histCounter = 0;
      var savedHistId = 0;            // 最近一次保存/打开/新建对应的历史 id
      var exitAfterSave = false;
      var cropRect = null;
      var cropAspect = 0;
      var xform = null;               // { id, orig:{...}, box:{...}, handle, start, ... }
      var session = null;             // 当前单指会话（提交前不污染 layer.canvas）
      var layerSeq = 1;
      var shapeSeq = 1;
      var textSeq = 1;
      var spaceDown = false;
      var lastPointer = { x: 0, y: 0, inside: false };
      var fxPreview = null;           // { layerId, canvas } 滤镜实时预览（未提交）
      var compareOriginal = false;    // 按住「原图」对比
      var nudgeTimers = { timer: null };

      var opt = {
        marqueeMode: 'new', marqueeFeather: 0, marqueeSquare: false, marqueeFromCenter: false,
        wandTolerance: 32, wandContiguous: true, wandMode: 'new', wandSquare: false, sampleAll: false,
        brushSize: 24, brushHardness: 0.8, brushOpacity: 100, penPressure: false,
        eraserSize: 32, eraserHardness: 0.75, eraserOpacity: 100,
        bucketTolerance: 32, bucketOpacity: 100, bucketContiguous: true, bucketAllLayers: false,
        gradType: 'linear', gradReverse: false, gradOpacity: 100,
        fontFamily: FONTS[0], fontSize: 48, fontBold: false, fontItalic: false, fontAlign: 'left',
        shapeId: 'rect', shapeFill: '#4a9eff', shapeStroke: '#ffffff', shapeStrokeWidth: 0, shapeRadius: 16,
        shapeSquare: false, shapeFromCenter: false, shapeCustomFill: false,
        eyedropToBg: false, selMode: 'new', moveScope: 'layer', xformAspect: true
      };
      try {
        var savedOpt = prefs.opt || null;
        if (savedOpt) Object.keys(opt).forEach(function (k) { if (Object.prototype.hasOwnProperty.call(savedOpt, k)) opt[k] = savedOpt[k]; });
      } catch (e) {}
      function saveOpt() { prefs.opt = opt; savePrefs(); }

      /* ==========================================================================
       * 4. 颜色与画布工具函数
       * ========================================================================== */
      function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
      function makeCanvas(w, h) {
        var c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w));
        c.height = Math.max(1, Math.round(h));
        return c;
      }
      function cloneCanvas(src) {
        var c = makeCanvas(src.width, src.height);
        c.getContext('2d').drawImage(src, 0, 0);
        return c;
      }
      function normalizeHex(v) {
        var h = String(v || '').trim().replace(/^#/, '');
        if (/^[0-9a-fA-F]{3}$/.test(h)) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
        if (!/^[0-9a-fA-F]{6}$/.test(h)) return null;
        return '#' + h.toLowerCase();
      }
      function hexToRgb(hex) {
        var h = normalizeHex(hex) || '#000000';
        var n = parseInt(h.slice(1), 16);
        return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
      }
      function rgbToHex(r, g, b) {
        function p(x) { var s = clamp(Math.round(x), 0, 255).toString(16); return s.length < 2 ? '0' + s : s; }
        return '#' + p(r) + p(g) + p(b);
      }
      function rgbToHsv(r, g, b) {
        r /= 255; g /= 255; b /= 255;
        var max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, h = 0;
        if (d !== 0) {
          if (max === r) h = ((g - b) / d) % 6;
          else if (max === g) h = (b - r) / d + 2;
          else h = (r - g) / d + 4;
          h *= 60; if (h < 0) h += 360;
        }
        return { h: h, s: max === 0 ? 0 : d / max, v: max };
      }
      function hsvToRgb(h, s, v) {
        h = ((h % 360) + 360) % 360;
        var c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c, r = 0, g = 0, b = 0;
        if (h < 60) { r = c; g = x; } else if (h < 120) { r = x; g = c; } else if (h < 180) { g = c; b = x; }
        else if (h < 240) { g = x; b = c; } else if (h < 300) { r = x; b = c; } else { r = c; b = x; }
        return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
      }
      function hsvToHex(h, s, v) { var c = hsvToRgb(h, s, v); return rgbToHex(c.r, c.g, c.b); }

      var colorListeners = [];
      function onColorChange(fn) { colorListeners.push(fn); }
      function notifyColorChange() {
        for (var i = 0; i < colorListeners.length; i++) { try { colorListeners[i](); } catch (e) {} }
      }
      function setFg(hex, remember) {
        var n = normalizeHex(hex);
        if (!n) return;
        fgColor = n;
        var rgb = hexToRgb(n);
        hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
        if (remember !== false) rememberColor(n);
        notifyColorChange();
      }
      function setBg(hex, remember) {
        var n = normalizeHex(hex);
        if (!n) return;
        bgColor = n;
        if (remember !== false) rememberColor(n);
        notifyColorChange();
      }
      function swapFgBg() {
        var t = fgColor; fgColor = bgColor; bgColor = t;
        var rgb = hexToRgb(fgColor); hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
        notifyColorChange();
      }
      function resetFgBg() { setFg('#000000', false); setBg('#ffffff', false); }

      function getVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888888'; }

      /* ==========================================================================
       * 5. 图层模型（Copy-on-Write：快照共享 canvas 引用，任何像素修改都生成新 canvas）
       * ========================================================================== */
      function docSize() { return doc ? { w: doc.width, h: doc.height } : { w: 0, h: 0 }; }
      function activeLayer() {
        if (!doc) return null;
        for (var i = 0; i < doc.layers.length; i++) if (doc.layers[i].id === activeId) return doc.layers[i];
        return null;
      }
      function layerIndex(id) {
        if (!doc) return -1;
        for (var i = 0; i < doc.layers.length; i++) if (doc.layers[i].id === id) return i;
        return -1;
      }
      function findLayer(id) {
        var i = layerIndex(id);
        return i < 0 ? null : doc.layers[i];
      }
      function createRasterLayer(name, w, h) {
        return {
          id: layerSeq++, type: 'raster', name: name || T('图层', 'Layer'),
          canvas: makeCanvas(w || (doc ? doc.width : 100), h || (doc ? doc.height : 100)),
          visible: true, opacity: 100, blend: 'normal', locked: false, adj: defaultAdj()
        };
      }
      function createShapeLayer(shapeId, box) {
        var fill = opt.shapeCustomFill ? opt.shapeFill : fgColor;
        return {
          id: layerSeq++, type: 'shape', name: T('形状 ', 'Shape ') + (shapeSeq++),
          shape: shapeId, box: { x: box.x, y: box.y, w: box.w, h: box.h, rot: 0 },
          fill: fill, stroke: opt.shapeStroke, strokeWidth: opt.shapeStrokeWidth, radius: opt.shapeRadius,
          visible: true, opacity: 100, blend: 'normal', locked: false, adj: defaultAdj()
        };
      }
      function createTextLayer(text, box) {
        return {
          id: layerSeq++, type: 'text', name: (String(text).split('\n')[0] || T('文字', 'Text')).slice(0, 12),
          text: text, box: { x: box.x, y: box.y, w: box.w, h: box.h, rot: 0 },
          font: opt.fontFamily, size: opt.fontSize, bold: opt.fontBold, italic: opt.fontItalic,
          align: opt.fontAlign, color: fgColor, lineHeight: 1.25,
          visible: true, opacity: 100, blend: 'normal', locked: false, adj: defaultAdj()
        };
      }
      function createAdjustmentLayer() {
        return {
          id: layerSeq++, type: 'adjustment', name: T('调整图层 ', 'Adjustment ') + (layerSeq - 1),
          adj: defaultAdj(), visible: true, opacity: 100, blend: 'normal', locked: false
        };
      }
      function fontString(layer) {
        return (layer.italic ? 'italic ' : '') + (layer.bold ? '700 ' : '400 ') + layer.size + 'px "' + layer.font + '", sans-serif';
      }
      function measureTextLayer(layer) {
        var m = makeCanvas(1, 1).getContext('2d');
        m.font = fontString(layer);
        var lines = String(layer.text || '').split('\n'), maxW = 0;
        for (var i = 0; i < lines.length; i++) maxW = Math.max(maxW, m.measureText(lines[i] || ' ').width);
        layer.box.w = Math.max(24, maxW + 8);
        layer.box.h = Math.max(layer.size, lines.length * layer.size * layer.lineHeight);
      }
      function layerBounds(layer) {
        if (!layer) return null;
        if (layer.type === 'raster') {
          var b = doc.width / 2, c = doc.height / 2;
          if (xform && xform.id === layer.id) return { x: xform.box.cx - xform.box.w / 2, y: xform.box.cy - xform.box.h / 2, w: xform.box.w, h: xform.box.h, cx: xform.box.cx, cy: xform.box.cy, rot: xform.box.rot };
          return { x: 0, y: 0, w: doc.width, h: doc.height, cx: b, cy: c, rot: 0 };
        }
        var bx = layer.box;
        if (!bx) return null;
        var bb = bx;
        if (xform && xform.id === layer.id) bb = { x: xform.box.cx - xform.box.w / 2, y: xform.box.cy - xform.box.h / 2, w: xform.box.w, h: xform.box.h, rot: xform.box.rot };
        return { x: bb.x, y: bb.y, w: bb.w, h: bb.h, cx: bb.x + bb.w / 2, cy: bb.y + bb.h / 2, rot: bb.rot || 0 };
      }
      function paintTarget(quiet) {
        var layer = activeLayer();
        if (!layer) { if (!quiet) toast(T('请先打开或新建文档', 'Open or create a document first')); return null; }
        if (layer.type !== 'raster') { if (!quiet) toast(T('当前是矢量图层，请先「栅格化」再绘制', 'Rasterize this layer first to paint')); return null; }
        if (layer.locked) { if (!quiet) toast(T('图层已锁定', 'Layer is locked')); return null; }
        return layer;
      }

      function buildShapePath(layer) {
        var p = new Path2D();
        var b = layer.box;
        var x = b.x, y = b.y, w = b.w, h = b.h;
        switch (layer.shape) {
          case 'rect': p.rect(x, y, w, h); break;
          case 'rounded': {
            var r = Math.min(layer.radius || 0, Math.abs(w), Math.abs(h) / 2 || w / 2);
            r = Math.min(r, Math.min(Math.abs(w), Math.abs(h)) / 2);
            if (p.roundRect) p.roundRect(x, y, w, h, r);
            else { p.moveTo(x + r, y); p.arcTo(x + w, y, x + w, y + h, r); p.arcTo(x + w, y + h, x, y + h, r); p.arcTo(x, y + h, x, y, r); p.arcTo(x, y, x + w, y, r); p.closePath(); }
            break;
          }
          case 'ellipse': p.ellipse(x + w / 2, y + h / 2, Math.abs(w) / 2, Math.abs(h) / 2, 0, 0, Math.PI * 2); break;
          case 'triangle': p.moveTo(x + w / 2, y); p.lineTo(x + w, y + h); p.lineTo(x, y + h); p.closePath(); break;
          case 'diamond': p.moveTo(x + w / 2, y); p.lineTo(x + w, y + h / 2); p.lineTo(x + w / 2, y + h); p.lineTo(x, y + h / 2); p.closePath(); break;
          case 'star': {
            var ox2 = x + w / 2, oy2 = y + h / 2, R = Math.min(Math.abs(w), Math.abs(h)) / 2, r2 = R * 0.42;
            var sw = w / (Math.min(Math.abs(w), Math.abs(h)) || 1), sh = h / (Math.min(Math.abs(w), Math.abs(h)) || 1);
            for (var i = 0; i < 10; i++) {
              var a = -Math.PI / 2 + i * Math.PI / 5, rad = i % 2 === 0 ? R : r2;
              var px = ox2 + Math.cos(a) * rad * sw, py = oy2 + Math.sin(a) * rad * sh;
              if (i === 0) p.moveTo(px, py); else p.lineTo(px, py);
            }
            p.closePath(); break;
          }
          case 'pentagon': case 'hexagon': {
            var n = layer.shape === 'pentagon' ? 5 : 6;
            for (var k = 0; k < n; k++) {
              var an = -Math.PI / 2 + k * Math.PI * 2 / n;
              var qx = x + w / 2 + Math.cos(an) * w / 2, qy = y + h / 2 + Math.sin(an) * h / 2;
              if (k === 0) p.moveTo(qx, qy); else p.lineTo(qx, qy);
            }
            p.closePath(); break;
          }
          case 'heart': {
            var cx = x + w / 2;
            p.moveTo(cx, y + h * 0.28);
            p.bezierCurveTo(cx + w * 0.06, y + h * 0.06, cx + w * 0.5, y + h * 0.02, cx + w * 0.5, y + h * 0.26);
            p.bezierCurveTo(cx + w * 0.5, y + h * 0.42, cx + w * 0.3, y + h * 0.58, cx, y + h * 0.92);
            p.bezierCurveTo(cx - w * 0.3, y + h * 0.58, cx - w * 0.5, y + h * 0.42, cx - w * 0.5, y + h * 0.26);
            p.bezierCurveTo(cx - w * 0.5, y + h * 0.02, cx - w * 0.06, y + h * 0.06, cx, y + h * 0.28);
            p.closePath(); break;
          }
          case 'arrow':
            p.moveTo(x, y + h * 0.32); p.lineTo(x + w * 0.55, y + h * 0.32); p.lineTo(x + w * 0.55, y);
            p.lineTo(x + w, y + h / 2); p.lineTo(x + w * 0.55, y + h); p.lineTo(x + w * 0.55, y + h * 0.68);
            p.lineTo(x, y + h * 0.68); p.closePath(); break;
          case 'line': p.moveTo(x, y + h); p.lineTo(x + w, y); break;
          case 'ring':
            p.ellipse(x + w / 2, y + h / 2, Math.abs(w) / 2, Math.abs(h) / 2, 0, 0, Math.PI * 2);
            p.ellipse(x + w / 2, y + h / 2, Math.max(1, Math.abs(w) * 0.16), Math.max(1, Math.abs(h) * 0.16), 0, 0, Math.PI * 2); break;
          default: p.rect(x, y, w, h);
        }
        return p;
      }

      /* ==========================================================================
       * 6. 历史记录：COW 浅拷贝 + 像素预算淘汰（防手机 WebView OOM）
       * ========================================================================== */
      function cloneLayerShallow(l) {
        var copy = {};
        for (var k in l) {
          if (!Object.prototype.hasOwnProperty.call(l, k) || k.charAt(0) === '_') continue;
          if (k === 'box' && l.box) copy.box = { x: l.box.x, y: l.box.y, w: l.box.w, h: l.box.h, rot: l.box.rot };
          else if (k === 'adj' && l.adj) copy.adj = Object.assign({}, l.adj);
          else copy[k] = l[k]; // canvas 共享引用：像素修改一律新建 canvas 后替换，绝不原地改
        }
        copy._thumbUrl = null;
        return copy;
      }
      function estimateSnapshotMB(layers) {
        var seen = [], bytes = 0;
        for (var i = 0; i < layers.length; i++) {
          var c = layers[i].canvas;
          if (!c) continue;
          var dup = false;
          for (var j = 0; j < seen.length; j++) if (seen[j] === c) { dup = true; break; }
          if (!dup) { seen.push(c); bytes += c.width * c.height * 4; }
        }
        return bytes / 1048576;
      }
      function snapshotDoc(name) {
        return {
          id: ++histCounter, name: name || T('编辑', 'Edit'),
          width: doc.width, height: doc.height,
          layers: doc.layers.map(cloneLayerShallow),
          activeId: activeId, mem: estimateSnapshotMB(doc.layers)
        };
      }
      function restoreSnapshot(snap) {
        doc.width = snap.width; doc.height = snap.height;
        doc.layers = snap.layers.map(cloneLayerShallow);
        activeId = snap.activeId;
      }
      function pushHistory(name) {
        if (!doc) return;
        doc.layers.forEach(function (l) { l._thumbUrl = null; });
        var snap = snapshotDoc(name);
        editHistory.splice(histIndex + 1);
        editHistory.push(snap);
        histIndex = editHistory.length - 1;
        var totalMem = 0;
        for (var i = 0; i < editHistory.length; i++) totalMem += editHistory[i].mem;
        while (editHistory.length > 2 && (editHistory.length > HISTORY_MAX || totalMem > HISTORY_BUDGET_MB)) {
          totalMem -= editHistory[1].mem;   // 尽量保留第 0 帧「初始状态」供一键还原
          editHistory.splice(1, 1);
          histIndex--;
        }
        refreshHistoryList();
        updateUndoRedoButtons();
        reportDirty();
      }
      function isDirty() {
        if (!doc || histIndex < 0 || !editHistory[histIndex]) return false;
        return editHistory[histIndex].id !== savedHistId;
      }
      function markSavedNow() {
        if (doc && histIndex >= 0 && editHistory[histIndex]) savedHistId = editHistory[histIndex].id;
        reportDirty();
      }
      function reportDirty() {
        try { window.__nw.setDirty(isDirty()); } catch (e) {}
      }
      function closeEditorWindow() {
        if (window.__nw && typeof window.__nw.closeSelf === 'function') window.__nw.closeSelf();
        else { try { window.close(); } catch (e) {} }
      }
      window.__nwOnExitSave = function () {
        exitAfterSave = true;
        doExport({ skipDialog: true });
      };
      function gotoHistory(i) {
        if (i < 0 || i >= editHistory.length || i === histIndex || !doc) return;
        cancelAllTransient(true);
        histIndex = i;
        restoreSnapshot(editHistory[i]);
        sel = null;
        invalidateComposite();
        syncAllUI();
        refreshHistoryList();
        updateUndoRedoButtons();
        reportDirty();
      }
      function undo() { if (histIndex > 0) gotoHistory(histIndex - 1); else toast(T('没有可撤销的操作', 'Nothing to undo')); }
      function redo() { if (histIndex < editHistory.length - 1) gotoHistory(histIndex + 1); else toast(T('没有可重做的操作', 'Nothing to redo')); }
      function canUndo() { return histIndex > 0; }
      function canRedo() { return histIndex >= 0 && histIndex < editHistory.length - 1; }

      /* ==========================================================================
       * 7. 合成渲染（直接绘制到 #canvas，无逐帧画布分配；视图缩放/平移只动 CSS）
       * ========================================================================== */
      function filterString(adj) {
        if (!adj) return 'none';
        var p = [];
        if (adj.brightness !== 100) p.push('brightness(' + adj.brightness + '%)');
        if (adj.contrast !== 100) p.push('contrast(' + adj.contrast + '%)');
        if (adj.saturate !== 100) p.push('saturate(' + adj.saturate + '%)');
        if (adj.hue !== 0) p.push('hue-rotate(' + adj.hue + 'deg)');
        if (adj.blur > 0) p.push('blur(' + adj.blur + 'px)');
        if (adj.grayscale > 0) p.push('grayscale(' + adj.grayscale + '%)');
        if (adj.sepia > 0) p.push('sepia(' + adj.sepia + '%)');
        if (adj.invert > 0) p.push('invert(' + adj.invert + '%)');
        return p.length ? p.join(' ') : 'none';
      }
      function adjIsNeutral(adj) {
        if (!adj) return true;
        for (var i = 0; i < ADJ_DEFS.length; i++) if (adj[ADJ_DEFS[i].key] !== ADJ_DEFS[i].def) return false;
        return true;
      }
      var adjSnapBuf = null, stackBuf = null;
      function drawLayerContent(c, layer, ignoreAdj) {
        c.save();
        c.globalAlpha = (layer.opacity == null ? 100 : layer.opacity) / 100;
        c.globalCompositeOperation = canvasBlend(layer.blend);
        var f = ignoreAdj ? 'none' : filterString(layer.adj);
        if (f !== 'none') c.filter = f;

        if (layer.type === 'raster') {
          if (fxPreview && fxPreview.layerId === layer.id && fxPreview.canvas) {
            c.drawImage(fxPreview.canvas, 0, 0, doc.width, doc.height);
          } else if (session && session.previewLayerId === layer.id && session.previewCanvas) {
            c.drawImage(session.previewCanvas, 0, 0);
          } else if (xform && xform.id === layer.id) {
            var b = xform.box;
            var fx = xform.flipX ? -1 : 1, fy = xform.flipY ? -1 : 1;
            c.translate(b.cx, b.cy); c.rotate(b.rot); c.scale(b.w / doc.width * fx, b.h / doc.height * fy);
            c.drawImage(layer.canvas, -doc.width / 2, -doc.height / 2);
          } else {
            c.drawImage(layer.canvas, 0, 0);
          }
        } else if (layer.type === 'shape') {
          var bx = layer.box;
          var lb = (xform && xform.id === layer.id)
            ? { x: xform.box.cx - xform.box.w / 2, y: xform.box.cy - xform.box.h / 2, w: xform.box.w, h: xform.box.h, rot: xform.box.rot }
            : bx;
          var drawL = Object.assign({}, layer, { box: lb });
          var path = buildShapePath(drawL);
          if (lb.rot) { c.translate(lb.x + lb.w / 2, lb.y + lb.h / 2); c.rotate(lb.rot); c.translate(-(lb.x + lb.w / 2), -(lb.y + lb.h / 2)); }
          if (layer.shape === 'line') {
            c.strokeStyle = layer.fill; c.lineWidth = Math.max(1, layer.strokeWidth || 2);
            c.lineCap = 'round'; c.stroke(path);
          } else {
            c.fillStyle = layer.fill;
            if (layer.shape === 'ring') c.fill(path, 'evenodd'); else c.fill(path);
            if (layer.strokeWidth > 0) { c.strokeStyle = layer.stroke; c.lineWidth = layer.strokeWidth; c.stroke(path); }
          }
        } else if (layer.type === 'text') {
          var bb0 = layer.box;
          var tb = { x: bb0.x, y: bb0.y, w: bb0.w, h: bb0.h, rot: bb0.rot || 0 };
          if (xform && xform.id === layer.id) {
            var xb = xform.box;
            c.translate(xb.cx, xb.cy); c.rotate(xb.rot);
            c.scale(xb.w / Math.max(1, bb0.w), xb.h / Math.max(1, bb0.h));
            c.translate(-(bb0.x + bb0.w / 2), -(bb0.y + bb0.h / 2));
          } else if (tb.rot) {
            c.translate(tb.x + tb.w / 2, tb.y + tb.h / 2); c.rotate(tb.rot); c.translate(-(tb.x + tb.w / 2), -(tb.y + tb.h / 2));
          }
          c.font = fontString(layer);
          c.textBaseline = 'top';
          c.fillStyle = layer.color;
          var lines = String(layer.text || '').split('\n');
          var lh = layer.size * layer.lineHeight;
          for (var i = 0; i < lines.length; i++) {
            var tx = tb.x;
            if (layer.align === 'center') { c.textAlign = 'center'; tx = tb.x + tb.w / 2; }
            else if (layer.align === 'right') { c.textAlign = 'right'; tx = tb.x + tb.w; }
            else { c.textAlign = 'left'; }
            c.fillText(lines[i], tx, tb.y + i * lh);
          }
        }
        c.restore();
      }

      function renderLayersOnto(targetCanvas, ignoreCompare) {
        var tc = targetCanvas.getContext('2d');
        tc.save();
        tc.setTransform(1, 0, 0, 1, 0, 0);
        tc.globalAlpha = 1; tc.globalCompositeOperation = 'source-over'; tc.filter = 'none';
        tc.clearRect(0, 0, targetCanvas.width, targetCanvas.height);
        if (!ignoreCompare && compareOriginal && doc.origCanvas) {
          tc.drawImage(doc.origCanvas, 0, 0);
          tc.restore();
          return;
        }
        var needsSnap = false;
        for (var i = 0; i < doc.layers.length; i++) {
          var al = doc.layers[i];
          if (al.visible && al.type === 'adjustment' && !adjIsNeutral(al.adj)) { needsSnap = true; break; }
        }
        if (needsSnap) {
          if (!stackBuf || stackBuf.width !== doc.width || stackBuf.height !== doc.height) {
            stackBuf = makeCanvas(doc.width, doc.height);
            adjSnapBuf = makeCanvas(doc.width, doc.height);
          }
          var sc = stackBuf.getContext('2d');
          sc.save();
          sc.setTransform(1, 0, 0, 1, 0, 0);
          sc.clearRect(0, 0, doc.width, doc.height);
          for (var k = 0; k < doc.layers.length; k++) {
            var ly = doc.layers[k];
            if (!ly.visible) continue;
            if (ly.type === 'adjustment') {
              if (adjIsNeutral(ly.adj)) continue;
              var ac = adjSnapBuf.getContext('2d');
              ac.save();
              ac.setTransform(1, 0, 0, 1, 0, 0);
              ac.globalAlpha = 1; ac.globalCompositeOperation = 'source-over'; ac.filter = 'none';
              ac.clearRect(0, 0, doc.width, doc.height);
              ac.drawImage(stackBuf, 0, 0);
              ac.restore();
              sc.save();
              sc.setTransform(1, 0, 0, 1, 0, 0);
              sc.globalAlpha = 1; sc.globalCompositeOperation = 'source-over';
              sc.clearRect(0, 0, doc.width, doc.height);
              sc.filter = filterString(ly.adj);
              sc.globalAlpha = (ly.opacity == null ? 100 : ly.opacity) / 100;
              sc.drawImage(adjSnapBuf, 0, 0);
              sc.restore();
            } else {
              drawLayerContent(sc, ly);
            }
          }
          sc.restore();
          tc.drawImage(stackBuf, 0, 0);
        } else {
          for (var j = 0; j < doc.layers.length; j++) {
            var lay = doc.layers[j];
            if (lay.visible && lay.type !== 'adjustment') drawLayerContent(tc, lay);
          }
        }
        tc.restore();
      }
      function compositeInto(c) {
        renderLayersOnto(canvas, false);
      }
      function compositeToNewCanvas() {
        var off = makeCanvas(doc.width, doc.height);
        renderLayersOnto(off, true); // 导出时永远导出编辑后的效果，而非「按住看原图」
        return off;
      }
      function compositeOffscreen(oc, targetCanvas) {
        renderLayersOnto(targetCanvas, true);
      }

      var renderRaf = 0, overlayRaf = 0, needBitmapRender = true;
      function invalidateComposite() { needBitmapRender = true; }
      function requestRender(withBitmap) {
        if (withBitmap) needBitmapRender = true;
        if (renderRaf) return;
        renderRaf = requestAnimationFrame(function () {
          renderRaf = 0;
          doRender();
        });
      }
      function drawOverlaySoon() {
        if (overlayRaf) return;
        overlayRaf = requestAnimationFrame(function () { overlayRaf = 0; drawOverlay(); });
      }
      function setCompareOriginal(on) {
        on = !!on && !!(doc && doc.origCanvas);
        if (compareOriginal === on) return;
        compareOriginal = on;
        requestRender(true);
      }
      function doRender() {
        updateEmptyState();
        if (!doc) return;
        if (needBitmapRender) {
          if (typeof beforeCompositeHook === 'function') beforeCompositeHook();
          needBitmapRender = false;
          if (canvas.width !== doc.width || canvas.height !== doc.height) { canvas.width = doc.width; canvas.height = doc.height; }
          compositeInto(ctx);
        }
        drawOverlay();
        drawRulers();
        updateChromeStatus();
      }

      /* ==========================================================================
       * 8. 视图变换（纯 CSS 定位 + 缩放，pinch/pan 零重合成）
       * ========================================================================== */
      function applyViewGeometry(updateOverlay) {
        if (!doc) return;
        var z = view.zoom;
        canvasStage.style.width = Math.round(doc.width * z * 100) / 100 + 'px';
        canvasStage.style.height = Math.round(doc.height * z * 100) / 100 + 'px';
        canvasStage.style.left = view.cx + 'px';
        canvasStage.style.top = view.cy + 'px';
        canvas.style.width = (doc.width * z) + 'px';
        canvas.style.height = (doc.height * z) + 'px';
        overlay.style.width = (doc.width * z) + 'px';
        overlay.style.height = (doc.height * z) + 'px';
        canvas.style.imageRendering = (view.zoom >= 4 && view.pixelGrid) ? 'pixelated' : 'auto';
        checkerEl.style.backgroundSize = (16 * Math.max(0.5, Math.min(z, 4))) + 'px ' + (16 * Math.max(0.5, Math.min(z, 4))) + 'px';
        checkerEl.style.backgroundPosition = '0 0, ' + (8 * Math.max(0.5, Math.min(z, 4))) + 'px ' + (8 * Math.max(0.5, Math.min(z, 4))) + 'px';
        if (updateOverlay !== false) drawOverlaySoon();
        drawRulers();
        updateChromeStatus();
      }
      function viewportRect() { return canvasViewport.getBoundingClientRect(); }
      function screenToDoc(clientX, clientY) {
        var r = canvasViewport.getBoundingClientRect();
        return { x: (clientX - r.left - view.cx) / view.zoom, y: (clientY - r.top - view.cy) / view.zoom };
      }
      function docToScreen(dx, dy) {
        var r = canvasViewport.getBoundingClientRect();
        return { x: r.left + view.cx + dx * view.zoom, y: r.top + view.cy + dy * view.zoom };
      }
      function setZoom(z, anchorClientX, anchorClientY) {
        if (!doc) return;
        z = clamp(z, ZOOM_MIN, ZOOM_MAX);
        var vr = viewportRect();
        var ax = anchorClientX != null ? anchorClientX : vr.left + vr.width / 2;
        var ay = anchorClientY != null ? anchorClientY : vr.top + vr.height / 2;
        var p = screenToDoc(ax, ay);
        view.zoom = z;
        view.cx = (ax - vr.left) - p.x * z;
        view.cy = (ay - vr.top) - p.y * z;
        applyViewGeometry(true);
      }
      function panBy(dx, dy) {
        view.cx += dx; view.cy += dy;
        applyViewGeometry(false);
      }
      function fitZoom() {
        if (!doc) return;
        var vw = canvasViewport.clientWidth, vh = canvasViewport.clientHeight;
        if (!vw || !vh) return;
        var pad = 44;
        var z = Math.min((vw - pad) / doc.width, (vh - pad) / doc.height);
        if (!isFinite(z) || z <= 0) z = 1;
        // 小尺寸素材（Scratch 角色常只有几十像素）自动放大填充，上限 16 倍并取整齐倍率
        z = Math.min(z, 16);
        if (z >= 1) {
          var steps = [1, 1.25, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 16];
          for (var i = 0; i < steps.length; i++) { if (steps[i] <= z * 1.05) z = steps[i]; else break; }
        }
        z = clamp(z, ZOOM_MIN, ZOOM_MAX);
        view.zoom = z;
        view.cx = (vw - doc.width * z) / 2;
        view.cy = (vh - doc.height * z) / 2;
        applyViewGeometry(true);
      }
      function zoomNiceFactor(mult) {
        var cur = view.zoom;
        var steps = [0.05, 0.1, 0.15, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.5, 2, 3, 4, 5, 6, 8, 12, 16, 24, 32];
        if (mult > 1) { for (var i = 0; i < steps.length; i++) if (steps[i] > cur * 1.01) return Math.min(steps[i], ZOOM_MAX); return ZOOM_MAX; }
        for (var j = steps.length - 1; j >= 0; j--) if (steps[j] < cur * 0.99) return Math.max(steps[j], ZOOM_MIN);
        return ZOOM_MIN;
      }

      function drawRulers() {
        var showR = view.rulers && !!doc;
        var rulerWrap = $('ruler-wrap');
        if (rulerWrap) rulerWrap.style.display = showR ? '' : 'none';
        if (!showR || !canvasViewport) return;
        var W = canvasViewport.clientWidth, H = canvasViewport.clientHeight;
        var dpr = window.devicePixelRatio || 1;
        if (rulerH) {
          rulerH.width = Math.max(1, Math.round(W * dpr)); rulerH.height = Math.round(20 * dpr);
          rulerH.style.width = W + 'px'; rulerH.style.height = '20px';
          rulerH.style.position = 'absolute'; rulerH.style.left = '20px'; rulerH.style.top = '0';
        }
        if (rulerV) {
          rulerV.width = Math.round(20 * dpr); rulerV.height = Math.max(1, Math.round(H * dpr));
          rulerV.style.width = '20px'; rulerV.style.height = H + 'px';
        }
        var st = 100;
        var candidates = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
        for (var i = 0; i < candidates.length; i++) if (candidates[i] * view.zoom >= 56) { st = candidates[i]; break; }
        var panelBg = getVar('--panel'), lineCol = getVar('--border-strong'), txtCol = getVar('--text-dim');
        if (rhCtx && rulerH) {
          rhCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
          rhCtx.fillStyle = panelBg; rhCtx.fillRect(0, 0, W, 20);
          rhCtx.strokeStyle = lineCol; rhCtx.fillStyle = txtCol;
          rhCtx.font = '9px sans-serif'; rhCtx.textBaseline = 'top';
          var originX = view.cx - 20; // ruler-h 画布左边缘比 canvasViewport 靠右 20px
          var firstX = Math.floor((-originX / view.zoom) / st) * st;
          for (var dx = firstX; ; dx += st) {
            var sx = originX + dx * view.zoom;
            if (sx > W) break;
            if (sx >= -60) {
              rhCtx.beginPath(); rhCtx.moveTo(sx, 12); rhCtx.lineTo(sx, 20); rhCtx.stroke();
              rhCtx.fillText(String(dx), sx + 2, 2);
            }
            for (var m = 1; m < 5; m++) {
              var mx = originX + (dx + st * m / 5) * view.zoom;
              if (mx > W) break;
              if (mx < 0) continue;
              rhCtx.beginPath(); rhCtx.moveTo(mx, 16); rhCtx.lineTo(mx, 20); rhCtx.stroke();
            }
          }
        }
        if (rvCtx && rulerV) {
          if (rulerV.parentElement) { rulerV.parentElement.style.height = H + 'px'; rulerV.parentElement.style.top = (rulerWrap ? 20 : 0) + 'px'; }
          rvCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
          rvCtx.fillStyle = panelBg; rvCtx.fillRect(0, 0, 20, H);
          rvCtx.strokeStyle = lineCol; rvCtx.fillStyle = txtCol;
          rvCtx.font = '9px sans-serif';
          var firstY = Math.floor((-view.cy / view.zoom) / st) * st;
          for (var dy = firstY; ; dy += st) {
            var sy = view.cy + dy * view.zoom;
            if (sy > H) break;
            if (sy >= -60) {
              rvCtx.beginPath(); rvCtx.moveTo(12, sy); rvCtx.lineTo(20, sy); rvCtx.stroke();
              rvCtx.save(); rvCtx.translate(2, sy + 2); rvCtx.rotate(-Math.PI / 2);
              rvCtx.textBaseline = 'top'; rvCtx.fillText(String(dy), 0, 0); rvCtx.restore();
            }
          }
        }
      }

      /* ==========================================================================
       * 9. 叠加层绘制（选区 / 大触控手柄裁剪框 / 大触控手柄变换框 / 网格 / 实时预览）
       *    坐标统一用文档坐标，线宽与手柄尺寸按 1/view.zoom 换算 → 屏幕尺寸恒定！
       * ========================================================================== */
      var antsPhase = 0, antsRAF = null;
      var HANDLE_VIS = 15;          // 视觉手柄边长（屏幕 CSS px）
      var HANDLE_HIT_R = 24;        // 手柄触控半径（屏幕 CSS px，48px 触控直径）
      var ROT_OFFSET = 34;          // 旋转手柄距顶边距离（屏幕 CSS px）

      function startAntsLoop() {
        if (antsRAF || !sel || !sel.outline) return;
        antsRAF = requestAnimationFrame(function tick() {
          if (!doc || !sel || !sel.outline) { antsRAF = null; return; }
          antsRAF = requestAnimationFrame(tick);
          antsPhase = (antsPhase + 1) % 8;
          if (antsPhase % 2 === 0) drawOverlaySoon();
        });
      }
      function stopAntsLoop() { if (antsRAF) { cancelAnimationFrame(antsRAF); antsRAF = null; } }

      function getCropHandlePts(r) {
        return [
          { id: 'nw', x: r.x, y: r.y }, { id: 'n', x: r.x + r.w / 2, y: r.y }, { id: 'ne', x: r.x + r.w, y: r.y },
          { id: 'e', x: r.x + r.w, y: r.y + r.h / 2 }, { id: 'se', x: r.x + r.w, y: r.y + r.h }, { id: 's', x: r.x + r.w / 2, y: r.y + r.h },
          { id: 'sw', x: r.x, y: r.y + r.h }, { id: 'w', x: r.x, y: r.y + r.h / 2 }
        ];
      }
      function getXformHandleLocal(b) {
        var hw = b.w / 2, hh = b.h / 2;
        var pts = [
          { id: 'nw', x: -hw, y: -hh }, { id: 'n', x: 0, y: -hh }, { id: 'ne', x: hw, y: -hh },
          { id: 'e', x: hw, y: 0 }, { id: 'se', x: hw, y: hh }, { id: 's', x: 0, y: hh },
          { id: 'sw', x: -hw, y: hh }, { id: 'w', x: -hw, y: 0 }
        ];
        return pts;
      }
      function rotHandleLocal() { return { id: 'rotate', x: 0, y: -(xform ? xform.box.h / 2 : 0) - ROT_OFFSET / view.zoom }; }
      function localToDoc(b, lx, ly) {
        var ca = Math.cos(b.rot), sa = Math.sin(b.rot);
        return { x: b.cx + lx * ca - ly * sa, y: b.cy + lx * sa + ly * ca };
      }
      function docToLocal(b, px, py) {
        var dx = px - b.cx, dy = py - b.cy;
        var ca = Math.cos(-b.rot), sa = Math.sin(-b.rot);
        return { x: dx * ca - dy * sa, y: dx * sa + dy * ca };
      }

      function drawOverlay() {
        if (!overlay || !doc) { if (overlay) { octx.clearRect(0, 0, overlay.width, overlay.height); } return; }
        var z = view.zoom;
        // backing store 最长边限制在 2048，兼顾清晰度与显存
        var ratio = Math.min(window.devicePixelRatio || 1, 2) * z;
        ratio = clamp(ratio, 0.05, 2048 / Math.max(doc.width, doc.height, 1));
        var tw = Math.max(1, Math.round(doc.width * ratio)), th = Math.max(1, Math.round(doc.height * ratio));
        if (overlay.width !== tw || overlay.height !== th) { overlay.width = tw; overlay.height = th; }
        var px = 1 / z; // 屏幕 1px 对应的文档长度

        octx.setTransform(ratio, 0, 0, ratio, 0, 0);
        octx.clearRect(0, 0, doc.width, doc.height);
        octx.lineCap = 'round'; octx.lineJoin = 'round';

        if (view.grid) drawGridOverlay(px);
        if (view.pixelGrid && z >= 8) drawPixelGridOverlay(px);

        // 移动工具的图层边界提示
        if (tool === 'move' && !xform) {
          var al = activeLayer();
          if (al && al.type !== 'adjustment') drawDashedRect(al, px, 'rgba(74,158,255,0.55)');
        }

        if (sel) drawSelectionOverlay(px);
        else stopAntsLoop();

        // 工具拖拽中的实时预览（选框/套索/渐变/形状）
        if (session && session.kind === 'marquee' && session.cur) {
          var mr = computeRectFromDrag(session.start, session.cur, session.square || opt.marqueeSquare, session.fromCenter || opt.marqueeFromCenter);
          octx.save();
          octx.fillStyle = 'rgba(74,158,255,0.14)';
          octx.fillRect(mr.x, mr.y, mr.w, mr.h);
          octx.lineWidth = 2 * px; octx.strokeStyle = '#ffffff';
          octx.setLineDash([6 * px, 4 * px]); octx.strokeRect(mr.x, mr.y, mr.w, mr.h);
          octx.lineDashOffset = 3 * px; octx.strokeStyle = '#4a9eff'; octx.strokeRect(mr.x, mr.y, mr.w, mr.h);
          octx.restore();
        }
        if (session && session.kind === 'lasso' && session.points && session.points.length > 1) {
          var pts = session.points;
          octx.save();
          octx.lineWidth = 1.6 * px; octx.strokeStyle = '#ffffff';
          octx.beginPath(); octx.moveTo(pts[0].x, pts[0].y);
          for (var i = 1; i < pts.length; i++) octx.lineTo(pts[i].x, pts[i].y);
          octx.stroke();
          octx.lineWidth = 1 * px; octx.strokeStyle = '#4a9eff';
          octx.stroke();
          octx.restore();
        }
        if (session && session.kind === 'gradient' && session.cur) {
          var a = session.start, b = session.cur;
          octx.save();
          octx.strokeStyle = '#ffffff'; octx.lineWidth = 2 * px;
          octx.beginPath(); octx.moveTo(a.x, a.y); octx.lineTo(b.x, b.y); octx.stroke();
          octx.fillStyle = '#4a9eff'; octx.beginPath(); octx.arc(a.x, a.y, 5 * px, 0, Math.PI * 2); octx.fill();
          octx.fillStyle = '#ffffff'; octx.beginPath(); octx.arc(b.x, b.y, 5 * px, 0, Math.PI * 2); octx.fill();
          octx.restore();
        }
        if (session && session.kind === 'shape' && session.cur) {
          var sr = computeRectFromDrag(session.start, session.cur, session.square || opt.shapeSquare, session.fromCenter || opt.shapeFromCenter);
          var tempShape = { shape: opt.shapeId, box: { x: sr.x, y: sr.y, w: sr.w, h: sr.h, rot: 0 }, radius: opt.shapeRadius, strokeWidth: opt.shapeStrokeWidth, stroke: opt.shapeStroke, fill: opt.shapeCustomFill ? opt.shapeFill : fgColor };
          octx.save();
          octx.globalAlpha = 0.88;
          drawLayerContent(octx, tempShape, true);
          octx.restore();
        }

        if (tool === 'crop' && cropRect) drawCropOverlay(px);
        if (xform) drawXformOverlay(px);

        // 画笔/橡皮光标圈（触控绘制时也显示，帮助看清覆盖范围）
        if ((tool === 'brush' || tool === 'eraser') && lastPointer.inside && (!session || session.kind === 'paint')) {
          var size = tool === 'brush' ? opt.brushSize : opt.eraserSize;
          octx.save();
          octx.strokeStyle = 'rgba(255,255,255,0.92)'; octx.lineWidth = 1.5 * px;
          octx.beginPath(); octx.arc(lastPointer.x, lastPointer.y, Math.max(0.5, size / 2), 0, Math.PI * 2); octx.stroke();
          octx.strokeStyle = 'rgba(0,0,0,0.65)'; octx.lineWidth = 1 * px;
          octx.beginPath(); octx.arc(lastPointer.x, lastPointer.y, Math.max(0.5, size / 2 + 1), 0, Math.PI * 2); octx.stroke();
          octx.restore();
        }
      }

      function drawGridOverlay(px) {
        var st = 50;
        while (st * view.zoom < 40) st *= 2;
        octx.save();
        octx.strokeStyle = 'rgba(120,160,255,0.35)'; octx.lineWidth = px;
        octx.beginPath();
        for (var x = 0; x <= doc.width; x += st) { octx.moveTo(x, 0); octx.lineTo(x, doc.height); }
        for (var y = 0; y <= doc.height; y += st) { octx.moveTo(0, y); octx.lineTo(doc.width, y); }
        octx.stroke();
        octx.restore();
      }
      function drawPixelGridOverlay(px) {
        octx.save();
        octx.strokeStyle = 'rgba(128,160,220,0.22)'; octx.lineWidth = px * 0.8;
        octx.beginPath();
        for (var x = 0; x <= doc.width; x += 1) { octx.moveTo(x, 0); octx.lineTo(x, doc.height); }
        for (var y = 0; y <= doc.height; y += 1) { octx.moveTo(0, y); octx.lineTo(doc.width, y); }
        octx.stroke();
        octx.restore();
      }
      function drawDashedRect(layer, px, color) {
        var b = layerBounds(layer);
        if (!b) return;
        octx.save();
        octx.translate(b.cx, b.cy); octx.rotate(b.rot || 0); octx.translate(-b.cx, -b.cy);
        octx.strokeStyle = color; octx.lineWidth = 1.2 * px;
        octx.setLineDash([6 * px, 4 * px]);
        octx.strokeRect(b.x, b.y, b.w, b.h);
        octx.restore();
      }
      function drawSelectionOverlay(px) {
        if (sel.kind === 'mask' && sel.mask) {
          if (!sel._tint) {
            var tint = makeCanvas(sel.mask.width, sel.mask.height);
            var tc = tint.getContext('2d');
            tc.drawImage(sel.mask, 0, 0);
            tc.globalCompositeOperation = 'source-in';
            tc.fillStyle = '#4a9eff'; tc.fillRect(0, 0, tint.width, tint.height);
            sel._tint = tint;
          }
          octx.save();
          octx.globalAlpha = 0.24;
          octx.drawImage(sel._tint, 0, 0, doc.width, doc.height);
          octx.restore();
        }
        if (sel.outline) {
          octx.save();
          octx.lineWidth = 2.2 * px;
          octx.strokeStyle = 'rgba(20,30,50,0.85)';
          octx.setLineDash([]);
          octx.stroke(sel.outline);
          octx.setLineDash([6 * px, 5 * px]);
          octx.lineDashOffset = -antsPhase * px;
          octx.strokeStyle = '#ffffff';
          octx.stroke(sel.outline);
          octx.restore();
          startAntsLoop();
        } else {
          // 魔棒等 mask 选区：沿包围盒画提示虚框，方便手机上确认范围
          var b = sel.bounds;
          if (b) {
            octx.save();
            octx.strokeStyle = '#ffffff'; octx.lineWidth = 1.5 * px; octx.setLineDash([5 * px, 4 * px]);
            octx.strokeRect(b.x, b.y, b.w, b.h);
            octx.restore();
          }
        }
      }

      function drawHandleSquare(cx, cy, halfPx, px, radius) {
        var s = halfPx * px * 2;
        var x = cx - s / 2, y = cy - s / 2;
        octx.beginPath();
        if (octx.roundRect) octx.roundRect(x, y, s, s, (radius || 3) * px);
        else octx.rect(x, y, s, s);
        octx.fillStyle = '#ffffff'; octx.fill();
        octx.lineWidth = 1.6 * px; octx.strokeStyle = '#1677ff'; octx.stroke();
      }

      function drawCropOverlay(px) {
        var r = cropRect;
        octx.save();
        octx.fillStyle = 'rgba(0,0,0,0.58)';
        octx.beginPath();
        octx.rect(0, 0, doc.width, doc.height);
        octx.rect(r.x, r.y, r.w, r.h);
        octx.fill('evenodd');
        octx.strokeStyle = '#ffffff'; octx.lineWidth = 1.5 * px;
        octx.strokeRect(r.x, r.y, r.w, r.h);
        // 三分构图线
        octx.strokeStyle = 'rgba(255,255,255,0.32)'; octx.lineWidth = 1 * px;
        octx.beginPath();
        for (var i = 1; i <= 2; i++) {
          octx.moveTo(r.x + r.w * i / 3, r.y); octx.lineTo(r.x + r.w * i / 3, r.y + r.h);
          octx.moveTo(r.x, r.y + r.h * i / 3); octx.lineTo(r.x + r.w, r.y + r.h * i / 3);
        }
        octx.stroke();
        // 大号 L 形角标 + 边中短条（手机上比小方块好按得多，同时手柄命中区为 48px）
        octx.strokeStyle = '#ffffff'; octx.lineWidth = 3.2 * px;
        var L = Math.min(36 * px, Math.max(22 * px, Math.min(r.w, r.h) * 0.22));
        var pts = getCropHandlePts(r);
        octx.beginPath();
        // nw
        octx.moveTo(r.x, r.y + L); octx.lineTo(r.x, r.y); octx.lineTo(r.x + L, r.y);
        // ne
        octx.moveTo(r.x + r.w - L, r.y); octx.lineTo(r.x + r.w, r.y); octx.lineTo(r.x + r.w, r.y + L);
        // se
        octx.moveTo(r.x + r.w, r.y + r.h - L); octx.lineTo(r.x + r.w, r.y + r.h); octx.lineTo(r.x + r.w - L, r.y + r.h);
        // sw
        octx.moveTo(r.x, r.y + r.h - L); octx.lineTo(r.x, r.y + r.h); octx.lineTo(r.x + L, r.y + r.h);
        // 边中短粗条
        var bar = Math.min(r.w * 0.25, 26 * px);
        if (r.w > bar * 2) {
          octx.moveTo(r.x + r.w / 2 - bar / 2, r.y); octx.lineTo(r.x + r.w / 2 + bar / 2, r.y);
          octx.moveTo(r.x + r.w / 2 - bar / 2, r.y + r.h); octx.lineTo(r.x + r.w / 2 + bar / 2, r.y + r.h);
        }
        octx.stroke();
        if (r.h > bar * 2) {
          octx.beginPath();
          octx.moveTo(r.x, r.y + r.h / 2 - bar / 2); octx.lineTo(r.x, r.y + r.h / 2 + bar / 2);
          octx.moveTo(r.x + r.w, r.y + r.h / 2 - bar / 2); octx.lineTo(r.x + r.w, r.y + r.h / 2 + bar / 2);
          octx.stroke();
        }
        // 提示手柄圆点（增强可点性）
        for (var k = 0; k < pts.length; k++) {
          octx.beginPath(); octx.arc(pts[k].x, pts[k].y, 5 * px, 0, Math.PI * 2);
          octx.fillStyle = '#ffffff'; octx.fill();
          octx.lineWidth = 1.5 * px; octx.strokeStyle = '#1677ff'; octx.stroke();
        }
        octx.restore();
      }

      function drawXformOverlay(px) {
        var b = xform.box;
        var hw = b.w / 2, hh = b.h / 2;
        octx.save();
        octx.translate(b.cx, b.cy); octx.rotate(b.rot);
        octx.fillStyle = 'rgba(74,158,255,0.06)';
        octx.fillRect(-hw, -hh, b.w, b.h);
        octx.strokeStyle = '#4a9eff'; octx.lineWidth = 2 * px;
        octx.strokeRect(-hw, -hh, b.w, b.h);

        // 旋转手柄连线与圆钮
        var rot = rotHandleLocal();
        octx.beginPath(); octx.moveTo(0, -hh); octx.lineTo(rot.x, rot.y); octx.stroke();
        octx.beginPath(); octx.arc(rot.x, rot.y, 11 * px, 0, Math.PI * 2);
        octx.fillStyle = '#1677ff'; octx.fill();
        octx.lineWidth = 2 * px; octx.strokeStyle = '#ffffff'; octx.stroke();
        octx.beginPath(); octx.arc(rot.x, rot.y, 5 * px, 0, Math.PI * 1.5);
        octx.lineWidth = 1.5 * px; octx.strokeStyle = '#ffffff'; octx.stroke();

        var pts = getXformHandleLocal(b);
        for (var i = 0; i < pts.length; i++) drawHandleSquare(pts[i].x, pts[i].y, 8, px, 3);
        octx.restore();
      }

      /* ==========================================================================
       * 10. 文档与命令操作（全部遵循「替换 canvas 引用」保证 COW 历史不可变）
       * ========================================================================== */
      function newDocument(w, h, bg, bgHex) {
        w = clamp(Math.round(w), 1, 10000); h = clamp(Math.round(h), 1, 10000);
        doc = { width: w, height: h, layers: [], origCanvas: null };
        var base = createRasterLayer(T('背景', 'Background'), w, h);
        if (bg !== 'transparent') {
          var c = base.canvas.getContext('2d');
          c.fillStyle = bg === 'color' ? (bgHex || fgColor) : '#ffffff';
          c.fillRect(0, 0, w, h);
        }
        doc.layers.push(base);
        doc.origCanvas = cloneCanvas(base.canvas);
        activeId = base.id;
        sel = null; cropRect = null; xform = null; fxPreview = null;
        editHistory = []; histIndex = -1;
        documentTitle(T('新建画布', 'Untitled'));
        pushHistory(T('新建画布', 'New Document'));
        setTool('move', { skipPush: true });
        fitZoom();
        markSavedNow();
        syncAllUI();
      }

      function documentTitle(name) {
        docTitle = name || T('未命名', 'Untitled');
        var el = $('doc-title');
        if (el) el.textContent = docTitle;
      }

      var MAX_WORKING_SIDE = 3600;   // 超大型手机原图（如 12000px）自动缩放，保护手机内存与滤镜速度
      function loadImageAsDocument(img, name) {
        var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
        if (!iw || !ih) { toast(T('图片加载失败', 'Failed to load image')); return; }
        var w = iw, h = ih, scaled = false;
        if (Math.max(iw, ih) > MAX_WORKING_SIDE) {
          var sc = MAX_WORKING_SIDE / Math.max(iw, ih);
          w = Math.round(iw * sc); h = Math.round(ih * sc); scaled = true;
        }
        doc = { width: w, height: h, layers: [], origCanvas: null };
        var base = createRasterLayer(T('背景', 'Background'), w, h);
        base.canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        doc.layers.push(base);
        doc.origCanvas = cloneCanvas(base.canvas);
        activeId = base.id;
        sel = null; cropRect = null; xform = null; fxPreview = null;
        editHistory = []; histIndex = -1;
        documentTitle(name ? String(name).replace(/\.[^.]+$/, '') : T('图片', 'Image'));
        pushHistory(name ? T('打开 ', 'Opened ') + name : T('打开图片', 'Open Image'));
        setTool('move', { skipPush: true });
        fitZoom();
        markSavedNow();
        syncAllUI();
        if (scaled) toast(T('原图较大，已缩放至 ' + w + '×' + h + ' 以保证手机流畅编辑', 'Large image scaled to ' + w + '×' + h + ' for smooth mobile editing'));
        else if (name) toast(T('已打开 ' + name, 'Opened ' + name));
      }

      function importImageAsLayer(img, name) {
        if (!doc) { loadImageAsDocument(img, name); return; }
        var l = createRasterLayer(name || T('导入图片', 'Imported'), doc.width, doc.height);
        var c = l.canvas.getContext('2d');
        var sc = Math.min(1, doc.width / img.naturalWidth, doc.height / img.naturalHeight);
        var w = img.naturalWidth * sc, h = img.naturalHeight * sc;
        c.drawImage(img, (doc.width - w) / 2, (doc.height - h) / 2, w, h);
        doc.layers.push(l); activeId = l.id;
        pushHistory(T('打开为图层', 'Add Image Layer'));
        syncAllUI();
        toast(T('已添加为图层', 'Added as layer'));
      }

      function resizeImage(w, h) {
        if (!doc) return;
        w = clamp(Math.round(w), 1, 10000); h = clamp(Math.round(h), 1, 10000);
        var sx = w / doc.width, sy = h / doc.height;
        doc.layers = doc.layers.map(function (l) {
          var nl = cloneLayerShallow(l);
          if (l.type === 'raster') {
            var nc = makeCanvas(w, h);
            nc.getContext('2d').imageSmoothingQuality = 'high';
            nc.getContext('2d').drawImage(l.canvas, 0, 0, w, h);
            nl.canvas = nc;
          } else if (l.box) {
            nl.box = { x: l.box.x * sx, y: l.box.y * sy, w: l.box.w * sx, h: l.box.h * sy, rot: l.box.rot };
            if (l.type === 'text') { nl.size = Math.max(4, l.size * sy); }
          }
          return nl;
        });
        doc.width = w; doc.height = h;
        sel = null; pushHistory(T('图像大小', 'Image Size')); fitZoom(); syncAllUI();
      }

      function resizeCanvas(w, h, anchor) {
        if (!doc) return;
        w = clamp(Math.round(w), 1, 10000); h = clamp(Math.round(h), 1, 10000);
        // anchor: 'tl','tc','tr','cl','cc','cr','bl','bc','br'（行=上下中，列=左中右）
        var vy = anchor[0], hx = anchor[1];
        var dx = hx === 'l' ? 0 : (hx === 'c' ? (w - doc.width) / 2 : (w - doc.width));
        var dy = vy === 't' ? 0 : (vy === 'c' ? (h - doc.height) / 2 : (h - doc.height));
        dx = Math.round(dx); dy = Math.round(dy);
        doc.layers = doc.layers.map(function (l) {
          var nl = cloneLayerShallow(l);
          if (l.type === 'raster') {
            var nc = makeCanvas(w, h);
            nc.getContext('2d').drawImage(l.canvas, dx, dy);
            nl.canvas = nc;
          } else if (l.box) {
            nl.box = { x: l.box.x + dx, y: l.box.y + dy, w: l.box.w, h: l.box.h, rot: l.box.rot };
          }
          return nl;
        });
        doc.width = w; doc.height = h;
        sel = null; pushHistory(T('画布大小', 'Canvas Size')); fitZoom(); syncAllUI();
      }

      function rotateDoc(dir) {
        if (!doc) return;
        var ow = doc.width, oh = doc.height;
        var nw = dir === '180' ? ow : oh, nh = dir === '180' ? oh : ow;
        var angle = dir === 'cw' ? Math.PI / 2 : (dir === 'ccw' ? -Math.PI / 2 : Math.PI);
        doc.layers = doc.layers.map(function (l) {
          var nl = cloneLayerShallow(l);
          if (l.type === 'raster') {
            var nc = makeCanvas(nw, nh);
            var c = nc.getContext('2d');
            c.translate(nw / 2, nh / 2); c.rotate(angle);
            c.drawImage(l.canvas, -ow / 2, -oh / 2);
            nl.canvas = nc;
          } else if (l.box) {
            var b = l.box, cx = b.x + b.w / 2, cy = b.y + b.h / 2;
            var nx, ny;
            if (dir === 'cw') { nx = oh - cy; ny = cx; }
            else if (dir === 'ccw') { nx = cy; ny = ow - cx; }
            else { nx = ow - cx; ny = oh - cy; }
            nl.box = { x: nx - b.w / 2, y: ny - b.h / 2, w: b.w, h: b.h, rot: (b.rot || 0) + angle };
          }
          return nl;
        });
        doc.width = nw; doc.height = nh;
        sel = null; pushHistory(T('旋转画布', 'Rotate')); fitZoom(); syncAllUI();
      }

      function flipDoc(horizontal) {
        if (!doc) return;
        doc.layers = doc.layers.map(function (l) {
          var nl = cloneLayerShallow(l);
          if (l.type === 'raster') {
            var nc = makeCanvas(doc.width, doc.height);
            var c = nc.getContext('2d');
            c.translate(horizontal ? doc.width : 0, horizontal ? 0 : doc.height);
            c.scale(horizontal ? -1 : 1, horizontal ? 1 : -1);
            c.drawImage(l.canvas, 0, 0);
            nl.canvas = nc;
          } else if (l.box) {
            var b = l.box;
            nl.box = { x: horizontal ? (doc.width - b.x - b.w) : b.x, y: horizontal ? b.y : (doc.height - b.y - b.h), w: b.w, h: b.h, rot: b.rot };
          }
          return nl;
        });
        sel = null; pushHistory(T('翻转画布', 'Flip')); syncAllUI();
      }

      function applyCrop() {
        if (!cropRect || !doc) return;
        var r = { x: Math.round(cropRect.x), y: Math.round(cropRect.y), w: Math.round(cropRect.w), h: Math.round(cropRect.h) };
        r.x = clamp(r.x, 0, doc.width - 1); r.y = clamp(r.y, 0, doc.height - 1);
        r.w = clamp(r.w, 1, doc.width - r.x); r.h = clamp(r.h, 1, doc.height - r.y);
        doc.layers = doc.layers.map(function (l) {
          var nl = cloneLayerShallow(l);
          if (l.type === 'raster') {
            var nc = makeCanvas(r.w, r.h);
            nc.getContext('2d').drawImage(l.canvas, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
            nl.canvas = nc;
          } else if (l.box) {
            nl.box = { x: l.box.x - r.x, y: l.box.y - r.y, w: l.box.w, h: l.box.h, rot: l.box.rot };
          }
          return nl;
        });
        doc.width = r.w; doc.height = r.h;
        cropRect = null; sel = null; cropAspect = 0;
        pushHistory(T('裁剪', 'Crop'));
        setTool('move', { skipPush: true });
        fitZoom(); syncAllUI();
        toast(T('已裁剪为 ' + r.w + '×' + r.h, 'Cropped to ' + r.w + '×' + r.h));
      }

      function flattenImage() {
        if (!doc) return;
        var flat = makeCanvas(doc.width, doc.height);
        compositeOffscreen(flat.getContext('2d'), flat);
        doc.layers = [{
          id: layerSeq++, type: 'raster', name: T('背景', 'Background'), canvas: flat,
          visible: true, opacity: 100, blend: 'normal', locked: false, adj: defaultAdj()
        }];
        activeId = doc.layers[0].id;
        sel = null;
        pushHistory(T('拼合图像', 'Flatten Image')); syncAllUI();
        toast(T('已拼合图像', 'Image flattened'));
      }

      function cmdNewLayer() {
        if (!doc) return;
        var l = createRasterLayer(T('图层 ', 'Layer ') + layerSeq, doc.width, doc.height);
        var idx = layerIndex(activeId);
        doc.layers.splice(idx < 0 ? doc.layers.length : idx + 1, 0, l);
        activeId = l.id;
        pushHistory(T('新建图层', 'New Layer')); syncAllUI();
      }
      function cmdNewAdjustmentLayer(presetAdj) {
        if (!doc) return;
        var l = createAdjustmentLayer();
        if (presetAdj) l.adj = Object.assign(defaultAdj(), presetAdj);
        var idx = layerIndex(activeId);
        doc.layers.splice(idx < 0 ? doc.layers.length : idx + 1, 0, l);
        activeId = l.id;
        pushHistory(T('新建调整图层', 'New Adjustment Layer')); syncAllUI();
      }
      function cmdDuplicateLayer() {
        var l = activeLayer();
        if (!l || !doc) return;
        var copy = cloneLayerShallow(l);
        copy.canvas = l.canvas; // 共享只读，下次像素修改会替换引用
        copy.id = layerSeq++;
        copy.name = l.name + T(' 副本', ' copy');
        copy._thumbUrl = null;
        var idx = layerIndex(l.id);
        doc.layers.splice(idx + 1, 0, copy);
        activeId = copy.id;
        pushHistory(T('复制图层', 'Duplicate Layer')); syncAllUI();
      }
      function cmdDeleteLayer() {
        if (!doc || doc.layers.length <= 1) { toast(T('至少保留一个图层', 'Keep at least one layer')); return; }
        var l = activeLayer();
        if (!l) return;
        var idx = layerIndex(l.id);
        doc.layers.splice(idx, 1);
        activeId = doc.layers[Math.min(idx, doc.layers.length - 1)].id;
        sel = null;
        pushHistory(T('删除图层', 'Delete Layer')); syncAllUI();
      }
      function cmdRasterize() {
        var l = activeLayer();
        if (!l || !doc) return;
        if (l.type === 'raster') { toast(T('已经是栅格图层', 'Already a raster layer')); return; }
        if (l.type === 'adjustment') { toast(T('调整图层无需栅格化', 'Adjustment layer cannot be rasterized')); return; }
        var nc = makeCanvas(doc.width, doc.height);
        drawLayerContent(nc.getContext('2d'), Object.assign({}, l, { opacity: 100, blend: 'normal', adj: defaultAdj() }), true);
        var nl = {
          id: l.id, type: 'raster', name: l.name, canvas: nc,
          visible: l.visible, opacity: l.opacity, blend: l.blend, locked: l.locked, adj: l.adj
        };
        doc.layers[layerIndex(l.id)] = nl;
        pushHistory(T('栅格化图层', 'Rasterize Layer')); syncAllUI();
        toast(T('已栅格化，可用画笔编辑', 'Layer rasterized'));
      }
      function cmdMergeDown() {
        if (!doc || doc.layers.length < 2) { toast(T('没有可合并的下方图层', 'Nothing to merge')); return; }
        var l = activeLayer();
        var idx = layerIndex(l.id);
        if (idx <= 0) { toast(T('当前已是最底层', 'Already the bottom layer')); return; }
        var below = doc.layers[idx - 1];
        // 若 below 是调整图层则不允许直接像素合并，先提示
        if (below.type === 'adjustment') { toast(T('下方是调整图层，无法直接合并', 'Below layer is an adjustment layer')); return; }
        var merged = makeCanvas(doc.width, doc.height);
        var c = merged.getContext('2d');
        drawLayerContent(c, below);
        drawLayerContent(c, l);
        var newLayer = {
          id: layerSeq++, type: 'raster', name: below.name, canvas: merged,
          visible: true, opacity: 100, blend: 'normal', locked: false, adj: defaultAdj()
        };
        doc.layers.splice(idx - 1, 2, newLayer);
        activeId = newLayer.id;
        pushHistory(T('向下合并', 'Merge Down')); syncAllUI();
        toast(T('已合并图层', 'Layers merged'));
      }
      function moveLayer(delta) {
        var l = activeLayer();
        if (!l || !doc) return;
        var idx = layerIndex(l.id), target = idx + delta;
        if (target < 0 || target >= doc.layers.length) return;
        var arr = doc.layers.slice();
        arr.splice(idx, 1); arr.splice(target, 0, l);
        doc.layers = arr;
        pushHistory(T('调整图层顺序', 'Reorder Layers')); syncAllUI();
      }
      function moveLayerEdge(toTop) {
        var l = activeLayer();
        if (!l || !doc) return;
        var idx = layerIndex(l.id), target = toTop ? doc.layers.length - 1 : 0;
        if (idx === target) return;
        moveLayer(toTop ? (target - idx) : -idx);
      }

      /* ==========================================================================
       * 11. 选区操作
       * ========================================================================== */
      function selectAll() {
        if (!doc) return;
        var path = new Path2D(); path.rect(0, 0, doc.width, doc.height);
        var mask = makeCanvas(doc.width, doc.height);
        mask.getContext('2d').fillStyle = '#fff'; mask.getContext('2d').fill(path);
        sel = { kind: 'rect', mask: mask, bounds: { x: 0, y: 0, w: doc.width, h: doc.height }, outline: path };
        refreshSelUI();
      }
      function deselect(silent) {
        if (!sel) return;
        sel = null; refreshSelUI();
        if (!silent) toast(T('已取消选择', 'Deselected'));
      }
      function invertSelection() {
        if (!doc) return;
        if (!sel) { selectAll(); return; }
        var nc = makeCanvas(doc.width, doc.height);
        var c = nc.getContext('2d');
        c.fillStyle = '#fff'; c.fillRect(0, 0, doc.width, doc.height);
        c.globalCompositeOperation = 'destination-out';
        c.drawImage(sel.mask, 0, 0);
        sel = { kind: 'mask', mask: nc, bounds: { x: 0, y: 0, w: doc.width, h: doc.height }, outline: null };
        refreshSelUI();
      }
      function featherSelection(radius) {
        if (!sel || !doc) return;
        radius = parseFloat(radius) || 0;
        if (radius <= 0) return;
        var blurred = makeCanvas(doc.width, doc.height);
        var c = blurred.getContext('2d');
        c.filter = 'blur(' + radius + 'px)';
        c.drawImage(sel.mask, 0, 0);
        c.filter = 'none';
        sel = { kind: 'mask', mask: blurred, bounds: sel.bounds, outline: null, _tint: null };
        refreshSelUI();
        toast(T('已羽化选区 ' + radius + 'px', 'Selection feathered'));
      }
      function computeMaskBounds(maskCanvas) {
        var w = maskCanvas.width, h = maskCanvas.height;
        var d = maskCanvas.getContext('2d').getImageData(0, 0, w, h).data;
        var minX = w, minY = h, maxX = -1, maxY = -1;
        for (var y = 0; y < h; y++) {
          for (var x = 0; x < w; x++) {
            if (d[(y * w + x) * 4 + 3] > 8) {
              if (x < minX) minX = x; if (x > maxX) maxX = x;
              if (y < minY) minY = y; if (y > maxY) maxY = y;
            }
          }
        }
        if (maxX < minX) return null;
        return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
      }
      function setMaskSelection(maskCanvas, kind, boundsHint) {
        var b = boundsHint || computeMaskBounds(maskCanvas);
        if (!b) { sel = null; refreshSelUI(); return; }
        sel = { kind: kind || 'mask', mask: maskCanvas, bounds: b, outline: null, _tint: null };
        refreshSelUI();
      }
      function combineSel(baseMask, addMask, mode) {
        // mode: 'add' | 'sub' | 'intersect' —— 在新画布上合成，返回新 mask（不污染旧引用）
        var out = makeCanvas(doc.width, doc.height);
        var c = out.getContext('2d');
        c.drawImage(baseMask, 0, 0);
        if (mode === 'add') {
          c.globalCompositeOperation = 'source-over'; c.drawImage(addMask, 0, 0);
        } else if (mode === 'sub') {
          c.globalCompositeOperation = 'destination-out'; c.drawImage(addMask, 0, 0);
        } else if (mode === 'intersect') {
          c.globalCompositeOperation = 'destination-in'; c.drawImage(addMask, 0, 0);
        }
        c.globalCompositeOperation = 'source-over';
        setMaskSelection(out, 'mask');
      }
      function applyMarqueeMode(maskCanvas, bounds) {
        var mode = opt.selMode || 'new';
        if (mode === 'new' || !sel) {
          sel = { kind: 'rect', mask: maskCanvas, bounds: bounds, outline: null };
          if (mode === 'new') { var p = new Path2D(); p.rect(bounds.x, bounds.y, bounds.w, bounds.h); sel.outline = p; }
          else { sel.kind = 'mask'; }
          refreshSelUI();
        } else {
          combineSel(sel.mask, maskCanvas, mode === 'sub' ? 'sub' : (mode === 'intersect' ? 'intersect' : 'add'));
        }
      }

      function clearSelectionArea() {
        var layer = paintTarget();
        if (!layer) return;
        var nc = cloneCanvas(layer.canvas);
        var c = nc.getContext('2d');
        if (sel) { c.globalCompositeOperation = 'destination-out'; c.drawImage(sel.mask, 0, 0); c.globalCompositeOperation = 'source-over'; }
        else c.clearRect(0, 0, doc.width, doc.height);
        layer.canvas = nc;
        pushHistory(T('清除像素', 'Clear')); syncAllUI();
      }
      function fillSelection(color) {
        var layer = paintTarget();
        if (!layer) return;
        var nc = cloneCanvas(layer.canvas);
        var tc = makeCanvas(doc.width, doc.height).getContext('2d');
        tc.fillStyle = color; tc.fillRect(0, 0, doc.width, doc.height);
        if (sel) { tc.globalCompositeOperation = 'destination-in'; tc.drawImage(sel.mask, 0, 0); }
        nc.getContext('2d').drawImage(tc.canvas, 0, 0);
        layer.canvas = nc;
        rememberColor(color);
        pushHistory(T('填充颜色', 'Fill')); syncAllUI();
        toast(T('已填充', 'Filled'));
      }
      function copySelection(cut, toNewLayer) {
        var layer = activeLayer();
        if (!layer || layer.type !== 'raster') { toast(T('请在栅格图层上操作', 'Select a raster layer first')); return; }
        var b = sel ? { x: Math.max(0, Math.round(sel.bounds.x)), y: Math.max(0, Math.round(sel.bounds.y)), w: Math.max(1, Math.round(sel.bounds.w)), h: Math.max(1, Math.round(sel.bounds.h)) } : { x: 0, y: 0, w: doc.width, h: doc.height };
        b.w = Math.min(b.w, doc.width - b.x); b.h = Math.min(b.h, doc.height - b.y);
        var maskedFull = makeCanvas(doc.width, doc.height);
        maskedFull.getContext('2d').drawImage(layer.canvas, 0, 0);
        if (sel) {
          maskedFull.getContext('2d').globalCompositeOperation = 'destination-in';
          maskedFull.getContext('2d').drawImage(sel.mask, 0, 0);
        }
        var tmp = makeCanvas(b.w, b.h);
        tmp.getContext('2d').drawImage(maskedFull, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h);
        clipboard = { canvas: tmp, w: b.w, h: b.h };
        if (cut || toNewLayer) {
          var nc = cloneCanvas(layer.canvas);
          var c = nc.getContext('2d');
          if (sel) { c.globalCompositeOperation = 'destination-out'; c.drawImage(sel.mask, 0, 0); c.globalCompositeOperation = 'source-over'; }
          else c.clearRect(0, 0, doc.width, doc.height);
          layer.canvas = nc;
          if (toNewLayer) {
            var pl = createRasterLayer(T('拷贝图层', 'Layer via Copy'), doc.width, doc.height);
            pl.canvas.getContext('2d').drawImage(tmp, b.x, b.y);
            var idx = layerIndex(layer.id);
            doc.layers.splice(idx + 1, 0, pl);
            activeId = pl.id;
          }
          pushHistory(cut ? T('剪切', 'Cut') : T('通过拷贝新建图层', 'Layer via Copy'));
        }
        syncAllUI();
        toast(cut ? T('已剪切', 'Cut') : (toNewLayer ? T('已拷贝为新图层', 'Copied to new layer') : T('已复制', 'Copied')));
      }
      function pasteClipboard() {
        if (!clipboard) { toast(T('内部剪贴板为空（可先用选区复制/剪切）', 'Clipboard is empty (copy or cut a selection first)')); return; }
        if (!doc) newDocument(Math.max(clipboard.w, 480), Math.max(clipboard.h, 360), 'transparent');
        var layer = createRasterLayer(T('粘贴的图层', 'Pasted Layer'), doc.width, doc.height);
        layer.canvas.getContext('2d').drawImage(clipboard.canvas, Math.round((doc.width - clipboard.w) / 2), Math.round((doc.height - clipboard.h) / 2));
        doc.layers.push(layer);
        activeId = layer.id;
        pushHistory(T('粘贴', 'Paste')); syncAllUI();
        setTool('move');
        toast(T('已粘贴为新图层', 'Pasted as new layer'));
      }
      function cropToSelection() {
        if (!sel) { toast(T('请先建立选区', 'Create a selection first')); return; }
        cropRect = { x: Math.round(sel.bounds.x), y: Math.round(sel.bounds.y), w: Math.round(sel.bounds.w), h: Math.round(sel.bounds.h) };
        applyCrop();
      }
      function refreshSelUI() {
        sel && (sel._tint = null);
        requestRender(false);
        if (sel && sel.outline) startAntsLoop(); else stopAntsLoop();
        if (typeof onSelectionChanged === 'function') onSelectionChanged();
        updateChromeStatus();
      }
