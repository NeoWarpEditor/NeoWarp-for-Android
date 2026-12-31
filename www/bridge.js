/**
 * NeoWarp Android 桥接层（bridge.js）
 *
 * 在 Android WebView 中复刻 Electron preload（contextBridge）契约：
 * 页面代码零改动，window.EditorPreload / HomePreload / ... 由本文件提供，
 * 底层经 addJavascriptInterface 注入的 window.NeoWarpAndroid 与 Java 侧
 * BridgeHub 通信（同步 rpc / 异步 rpc / Java→JS 事件 / 大文件分块传输）。
 *
 * URL 映射（Java WebViewClient.shouldInterceptRequest 同样遵守）：
 *   /editor/**      <- tw-editor://
 *   /home/**        <- tw-home://
 *   /library/**     <- tw-library://（素材 md5 本地缓存）
 *   /extensions/**  <- tw-extensions://
 *   /expands/**     <- nw-expands://
 *   /__file/<id>    <- SAF 文件内容流（读）
 *   /__fetch/?u=    <- Java 代理网络请求（免 CORS，等价 Electron 主进程 fetch）
 */
(function () {
  'use strict';

  if (window.__NeoWarpBridgeLoaded) return;
  window.__NeoWarpBridgeLoaded = true;

  /* ============================================================
   * 0. 窗口类型判定
   * ============================================================ */
  var WIN_TYPE = (function () {
    // solo 助手窗口：/ai-assistant/ai-assistant.html?nwwin=solo（Electron 独立窗口入口）
    if (/[?&]nwwin=solo(&|$)/.test(location.search)) return 'solo';
    // 积木预览弹窗：/extension-editor/blocks-preview.html?nwwin=blocks-preview
    if (/[?&]nwwin=blocks-preview(&|$)/.test(location.search)) return 'blocks-preview';
    var p = location.pathname;
    if (p.indexOf('/editor/') === 0) return 'editor';
    var m = p.match(/^\/([a-z-]+)\//);
    if (m) return m[1];
    return 'editor';
  })();

  window.__NW_WINDOW_TYPE = WIN_TYPE;

  /* 保存原生弹窗引用：GUI bundle 加载时会执行
       window.confirm = message => PromptsPreload.confirm(message)
       window.alert   = message => PromptsPreload.alert(message)
     若 PromptsPreload.confirm 再调用 window.confirm，就会形成无限递归
     （Maximum call stack size exceeded），导致"新作品"点击后卡死不动。
     这里在 bundle 覆盖之前留存原生引用，供 PromptsPreload 使用。 */
  var NATIVE_ALERT = window.alert.bind(window);
  var NATIVE_CONFIRM = window.confirm.bind(window);
  var NATIVE_PROMPT = window.prompt.bind(window);

  /* 统一视口：显式声明 device-width。缺失时部分内核会用更宽的默认布局视口，
     导致 fixed 定位的元素（查找框/扩展/添加按钮等）相对错误的原点定位。 */
  (function () {
    try {
      if (!document.querySelector('meta[name="viewport"]')) {
        var mv = document.createElement('meta');
        mv.name = 'viewport';
        mv.content = 'width=device-width, initial-scale=1, viewport-fit=cover';
        (document.head || document.documentElement).appendChild(mv);
      }
    } catch (e) {}
  })();

  /* ============================================================
   * 1. 传输底层
   * ============================================================ */
  var java = window.NeoWarpAndroid || null;

  /* ============================================================
   * 1b. 编辑器内 iframe 浮窗代理模式
   * 目标页面（AI/项目分析/待办/协作）作为 iframe 嵌进编辑器时，
   * 它们加载的仍是这份 bridge.js，会把自己判定成独立窗口并直接调 Java；
   * 但 Java 的 reply 只会回投给独立 Activity 窗口，iframe 收不到回调。
   * 因此当 URL 带 __nwembed=1 且确实处于 iframe 中时，把 inv/hubRespond
   * 改走 postMessage：请求交给父窗口（编辑器）走真正的桥，结果再回投。
   * SOLO 是独立窗口、不带该参数，完全不受影响。
   * ============================================================ */
  var NW_EMBED = /[?&]__nwembed=1(&|$)/.test(location.search) && window.parent !== window;

  var callbacks = Object.create(null);
  var cbSeq = 1;
  var listeners = Object.create(null); // module -> event -> [fn]
  var editorRequests = Object.create(null); // editor 服务端请求回调
  // 协作关键事件在编辑器 GUI 尚未挂载时暂存，订阅时按序补投（避免启动期丢状态/丢首包工程）
  var collabStateBacklog = null;
  var collabUpdateBacklog = [];
  var collabReqBacklog = [];
  var collabSubNotified = false;
  function notifyCollabSubscribed() {
    if (collabSubNotified) return;
    collabSubNotified = true;
    try { inv('collabEditorSubscribed', {}); } catch (e) {}
  }

  function nextCbId() { return 'cb' + (cbSeq++); }

  function cb(id, json) {
    var entry = callbacks[id];
    if (!entry) return;
    delete callbacks[id];
    var value = parseEvtPayload(json);
    if (entry.rejectWhenError && value && typeof value === 'object' && value.__nwError) {
      entry.reject(new Error(value.message || 'bridge error'));
    } else {
      entry.resolve(value);
    }
  }

  // jqRaw 注入的载荷可能是裸对象字面量而非字符串（Java String.valueOf 直接
  // 拼进 evaluateJavascript）：JSON.parse("[object Object]") 会抛异常把
  // data/payload 变 null——舞台帧事件「0 到达」、AI 工具请求
  // 「Cannot read properties of null (reading 'requestId')」都是它。
  // 统一兼容：对象直接用，字符串才 parse。
  function parseEvtPayload(json) {
    if (json === null || json === undefined) return null;
    if (typeof json === 'object') return json;
    try { return JSON.parse(json); } catch (e) { return null; }
  }

  function evt(module, event, json) {
    var data = parseEvtPayload(json);
    var list = listeners[module] && listeners[module][event];
    if (!list || !list.length) {
      if (module === 'editor' && event === 'collaboration-state-changed') {
        collabStateBacklog = data;
        return;
      }
      if (module === 'editor' && event === 'collab-project-update') {
        if (collabUpdateBacklog.length < 16) collabUpdateBacklog.push(data);
        return;
      }
    }
    if (list) for (var i = 0; i < list.length; i++) {
      try { list[i](data); } catch (e) { console.error(e); }
    }
  }

  /** 异步调用 Java（Promise） */
  function inv(method, args) {
    // iframe 浮窗模式：请求经父窗口转发，父窗口回投 __nwEmbedCb 触发本地 cb
    if (NW_EMBED) {
      var eid = nextCbId();
      return new Promise(function (resolve, reject) {
        callbacks[eid] = { resolve: resolve, reject: reject, rejectWhenError: true };
        try {
          window.parent.postMessage({
            __nwEmbed: 'rpc', id: eid,
            method: method, args: args === undefined ? null : args
          }, '*');
        } catch (e) {
          delete callbacks[eid];
          reject(e);
        }
      });
    }
    if (!java) return Promise.resolve(null);
    var id = nextCbId();
    return new Promise(function (resolve, reject) {
      callbacks[id] = { resolve: resolve, reject: reject, rejectWhenError: true };
      try {
        java.rpcAsync(WIN_TYPE, method, args === undefined ? null : JSON.stringify(args), id);
      } catch (e) {
        delete callbacks[id];
        reject(e);
      }
    });
  }

  /** 同步调用 Java（仅用于轻量查询，与 Electron sendSync 语义对应） */
  function sync(method, args) {
    // iframe 浮窗模式：同步桥无法跨 postMessage，返回 null。
    // 编辑器宿主把所有需要同步的方法都提供了异步等价物，页面 preload 均走 inv。
    if (NW_EMBED) return null;
    if (!java) return null;
    try {
      var raw = java.rpcSync(WIN_TYPE, method, args === undefined ? null : JSON.stringify(args));
      return raw === null || raw === undefined ? null : JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  function on(module, event, fn) {
    if (!listeners[module]) listeners[module] = Object.create(null);
    if (!listeners[module][event]) listeners[module][event] = [];
    listeners[module][event].push(fn);
  }

  function off(module, event) {
    if (listeners[module]) listeners[module][event] = [];
  }

  window.__nw = {
    cb: cb,
    evt: evt,
    /** 通用异步 IPC（接续页/编辑器菜单等页面直接调用）——此前未暴露，
     *  window.__nw.inv 永远 undefined，导致接续整条链路静默失败 */
    inv: inv,
    /** 读取本窗口 openWindow 时携带的 payload */
    getWindowPayload: function () { return inv('getWindowPayload'); },
    /** 事件订阅（window.__nw.on('handoff','handoff-status',fn)） */
    on: on,
    off: off,
    /** 关闭当前窗口（Android WebView 中 window.close() 无效，统一走宿主） */
    closeSelf: function () {
      inv('closeWindow');
      try { window.close(); } catch (e) {}
    },
    /** 上报未保存状态（宿主据此在返回/手势退出时弹确认框） */
    setDirty: function (dirty) {
      inv('setChanged', { changed: !!dirty });
    },
    /** Java 发起的编辑器服务端请求（AI 工具/项目 JSON/主题/角色统计等） */
    editorRequest: function (type, json, requestId) {
      var fn = editorRequests[type];
      // json 兼容裸对象：jqRaw 对 JSONObject 注入的是对象字面量，不是字符串
      var payload = parseEvtPayload(json);
      if (!fn) {
        // 无监听：按 Electron 语义回复空/失败
        if (type === 'theme') window.__nw.hubRespond(requestId, { theme: 'light' });
        else if (type === 'sprite-stats' || type === 'sprite-library') {
          window.__nw.hubRespond(requestId, { requestId: requestId, sprites: [], totalThreads: 0, data: null });
        }
        return;
      }
      Promise.resolve().then(function () { return fn(payload, requestId); })
        .then(function (result) {
          window.__nw.hubRespond(requestId, result);
          // AI 工具调用完成后调度 SOLO 工程自动保存（scheduleSoloPersist：
          // debounce 1.2s 把 VM 当前工程回写原 sb3 文件）。失败的工具没改
          // 状态、只读工具也没改，多余调度由 debounce 合并，无害。
          try { if (type === 'ai-tool') scheduleSoloPersist(); } catch (e2) {}
        })
        .catch(function (e) { window.__nw.hubRespond(requestId, { error: String(e && e.message || e) }); });
    },
    /** 编辑器服务端响应回传 Java hub */
    hubRespond: function (requestId, data) {
      if (NW_EMBED) {
        try {
          window.parent.postMessage({
            __nwEmbed: 'hub', requestId: requestId,
            data: data === undefined ? null : data
          }, '*');
        } catch (e) {}
        return;
      }
      if (!java) return;
      try { java.hubRespond(WIN_TYPE, requestId, data === undefined ? null : JSON.stringify(data)); } catch (e) {}
    },
    /** packager 导入项目：Java 请求编辑器导出 */
    editorExport: function (requestId) {
      var fn = editorRequests['export-project'];
      if (!fn) { try { java.hubRespond(WIN_TYPE, requestId, JSON.stringify({ error: true })); } catch (e) {} return; }
      Promise.resolve().then(fn).then(function (r) {
        // r: {data: ArrayBuffer|Blob|Uint8Array, name}
        var p = r && r.data;
        var toBytes = (typeof Blob !== 'undefined' && p instanceof Blob) ? p.arrayBuffer()
          : Promise.resolve(p instanceof ArrayBuffer ? p : new Uint8Array(p).buffer);
        return toBytes.then(function (buf) {
          var bytes = new Uint8Array(buf);
          var CHUNK = 512 * 1024;
          var total = Math.max(1, Math.ceil(bytes.length / CHUNK));
          try { java.exportBegin(WIN_TYPE, requestId, String(r.name || 'project.sb3'), total); } catch (e) {}
          for (var i = 0; i < total; i++) {
            var slice = bytes.subarray(i * CHUNK, Math.min(bytes.length, (i + 1) * CHUNK));
            var bin = '';
            for (var j = 0; j < slice.length; j += 8192) {
              bin += String.fromCharCode.apply(null, slice.subarray(j, Math.min(slice.length, j + 8192)));
            }
            java.exportChunk(WIN_TYPE, requestId, btoa(bin));
          }
          java.exportEnd(WIN_TYPE, requestId);
        });
      }).catch(function (e) {
        try { java.hubRespond(WIN_TYPE, requestId, JSON.stringify({ error: true })); } catch (e2) {}
      });
    }
  };

  /* ============================================================
   * 2. 通用工具
   * ============================================================ */

  /** 分块上传大字节数据到 Java（返回 Promise） */
  function uploadBytes(method, meta, bytes) {
    var u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var CHUNK = 512 * 1024;
    var total = Math.max(1, Math.ceil(u8.length / CHUNK));
    return inv(method + 'Begin', Object.assign({}, meta, { total: total, size: u8.length }))
      .then(function () {
        var p = Promise.resolve();
        for (var i = 0; i < total; i++) {
          (function (i) {
            p = p.then(function () {
              var slice = u8.subarray(i * CHUNK, Math.min(u8.length, (i + 1) * CHUNK));
              var bin = '';
              for (var j = 0; j < slice.length; j += 8192) {
                bin += String.fromCharCode.apply(null, slice.subarray(j, Math.min(slice.length, j + 8192)));
              }
              return inv(method + 'Chunk', { b64: btoa(bin) });
            });
          })(i);
        }
        return p;
      })
      .then(function () { return inv(method + 'End', null); });
  }

  /** 通过 /__file/<id> 从 Java 流式读取 SAF 文件内容 */
  function readFileBytes(id) {
    return fetch('/__file/' + id).then(function (r) {
      if (!r.ok) throw new Error('read file failed: ' + r.status);
      return r.arrayBuffer();
    });
  }

  /* iframe 浮窗模式：接收编辑器宿主转发回来的桥响应与事件 */
  if (NW_EMBED) {
    window.addEventListener('message', function (e) {
      if (e.source !== window.parent || !e.data) return;
      var d = e.data;
      if (d.__nwEmbedCb === 1) {
        // rpc 回投：触发 inv 的 Promise
        try { cb(d.id, d.json); } catch (err) {}
      } else if (d.__nwEmbedEvt === 1) {
        // Java→页面事件：由编辑器宿主转发进来
        try { evt(d.module, d.event, d.json); } catch (err) {}
      }
    });
    // 内容区被点击/触摸时通知父窗口把所属浮窗置顶（标题栏/边框由父窗口自己处理）
    function notifyFocus() {
      try { window.parent.postMessage({__nwEmbed: 'focus'}, '*'); } catch (err) {}
    }
    document.addEventListener('mousedown', notifyFocus, true);
    document.addEventListener('touchstart', notifyFocus, true);
  }

  /* 保存写流协议：GUI 的 createWritable() 会 postMessage({ipcStartWriteStream:id}, origin, [port])
     由这里接管并转发到 Java（对应 Electron 主进程 'start-write-stream'）。 */
  window.addEventListener('message', function (e) {
    if (e.source !== window || !e.data || typeof e.data.ipcStartWriteStream !== 'string') return;
    var handleId = e.data.ipcStartWriteStream;
    var port = e.ports && e.ports[0];
    if (!port) return;
    port.onmessage = function (me) {
      var data = me.data;
      if (data.write) {
        var u8 = data.write instanceof Uint8Array ? data.write : new Uint8Array(data.write);
        var bin = '';
        for (var j = 0; j < u8.length; j += 8192) {
          bin += String.fromCharCode.apply(null, u8.subarray(j, Math.min(u8.length, j + 8192)));
        }
        java.writeChunk(handleId, btoa(bin));
        port.postMessage({ response: { id: data.id, result: null } });
      } else if (data.finish) {
        java.writeFinish(handleId);
        // NeoWarp: 保存完成 -> 抓取舞台画面作为最近项目缩略图（失败静默，
        // 不影响保存流程）。舞台是 WebGL 画布（未保留绘制缓冲），跨任务
        // drawImage 会得到空帧；改由编辑器侧的 __nwCaptureRecentThumb 走
        // renderer.requestSnapshot，在同一帧读回真实舞台画面。
        try {
          if (typeof window.__nwCaptureRecentThumb === 'function') {
            window.__nwCaptureRecentThumb(handleId, true);
          }
        } catch (nwErr) {}
        port.postMessage({ response: { id: data.id, result: null } });
      } else if (data.abort) {
        java.writeAbort(handleId);
        port.postMessage({ response: { id: data.id, result: null } });
      } else {
        port.postMessage({ error: { message: 'Unknown write stream message' } });
      }
    };
  }, { capture: true });

  /* ============================================================
   * 3. tw-ai-proxy:// 与 nw-expands:// 的 fetch 重写
   *    （WebView 不支持自定义 scheme 的 fetch，映射到 Java 代理）
   * ============================================================ */
  var _origFetch = window.fetch.bind(window);
  // 把 init.headers 规范成普通对象（Headers / Map / 数组 / 普通对象都支持）
  function _nwHeadersToObject(h) {
    var o = {};
    if (!h) return o;
    try {
      if (typeof h.forEach === 'function') {
        h.forEach(function (v, k) { o[k] = v; });
      } else if (Array.isArray(h)) {
        for (var i = 0; i < h.length; i++) o[h[i][0]] = h[i][1];
      } else {
        for (var k in h) if (Object.prototype.hasOwnProperty.call(h, k)) o[k] = h[k];
      }
    } catch (e) {}
    return o;
  }
  window.fetch = function (input, init) {
    try {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.indexOf('tw-ai-proxy://') === 0) {
        // 新版 buildAiProxyUrl: ?u=<endpoint>&k=<token>&h=<base64(headers)>
        // WebView 的 shouldInterceptRequest 拿不到 POST body 和 headers，
        // 因此把 method / headers / body 全部编码进 URL query，交给 Java 代理还原。
        function qp(name) {
          var m = url.match(new RegExp('[?&]' + name + '=([^&]*)'));
          return m ? m[1] : null;
        }
        var u = qp('u') || '';
        var method = (init && init.method) || 'GET';
        // headers 优先取 init.headers（含真实 Authorization），其次 URL 里的 h=
        var headers = _nwHeadersToObject(init && init.headers);
        if (!Object.keys(headers).length && qp('h')) {
          try { headers = JSON.parse(decodeURIComponent(escape(atob(qp('h'))))); }
          catch (e) { headers = {}; }
        }
        // body 可能是 string / ArrayBuffer / Uint8Array，统一转字符串（AI 请求都是 JSON 文本）
        var body = (init && init.body) || '';
        if (body && typeof body !== 'string') {
          try { body = new TextDecoder().decode(body instanceof ArrayBuffer ? body : new Uint8Array(body)); }
          catch (e) { body = String(body); }
        }
        var proxy = '/__fetch/?u=' + u + '&m=' + encodeURIComponent(method);
        if (Object.keys(headers).length) {
          proxy += '&h=' + encodeURIComponent(btoa(unescape(encodeURIComponent(JSON.stringify(headers)))));
        }
        if (body) {
          proxy += '&b=' + encodeURIComponent(btoa(unescape(encodeURIComponent(String(body)))));
        }
        // 保留 signal（AbortController），其余 init 选项透传
        var nextInit = {};
        if (init) {
          if (init.signal) nextInit.signal = init.signal;
          if (init.cache) nextInit.cache = init.cache;
          if (init.credentials) nextInit.credentials = init.credentials;
        }
        return _origFetch(proxy, nextInit);
      }
      if (url.indexOf('nw-expands://') === 0) {
        var rest = url.replace(/^nw-expands:\/\/[^/]+\//, '');
        return _origFetch('/expands/' + rest, init);
      }
    } catch (e) { /* fallthrough */ }
    return _origFetch(input, init);
  };

  /* ============================================================
   * 3.1 全面屏安全区适配（刘海/挖孔状态栏）
   *     Java 侧仅页面型窗口（home/desktop-settings）与横屏编辑器开启
   *     edge-to-edge，其余窗口 env(safe-area-inset-*) 恒为 0，天然无副作用。
   * ============================================================ */
  (function () {
    if (WIN_TYPE === 'editor' || WIN_TYPE === 'detached-stage' || WIN_TYPE === 'solo-stage') return;
    function apply() {
      // viewport-fit=cover：让 env(safe-area-inset-*) 在 WebView 中生效
      var mv = document.querySelector('meta[name="viewport"]');
      if (!mv) {
        mv = document.createElement('meta');
        mv.setAttribute('name', 'viewport');
        (document.head || document.documentElement).appendChild(mv);
      }
      var c = mv.getAttribute('content') || 'width=device-width, initial-scale=1';
      if (c.indexOf('viewport-fit') < 0) mv.setAttribute('content', c + ', viewport-fit=cover');
      // 内容避开状态栏/手势条（背景层 fixed inset:0 仍铺满全屏）
      var css = ':root{--nw-sat:env(safe-area-inset-top,0px);--nw-sab:env(safe-area-inset-bottom,0px)}';
      // 桌面设置是单页 100dvh 布局，body 外推 padding 会把整页顶出屏幕，
      // 改由内部滚动容器 / sticky 导航栏各自避让（见下方 desktop-settings 分支）
      if (WIN_TYPE !== 'desktop-settings') {
        css += 'body{padding-top:var(--nw-sat) !important;padding-bottom:var(--nw-sab) !important}';
      }
      if (WIN_TYPE === 'home') {
        // 右下角悬浮按钮与提示气泡避让手势条
        css += '#github-button,#settings-button{bottom:calc(26px + var(--nw-sab)) !important}'
          + '#toast{bottom:calc(48px + var(--nw-sab)) !important}';
        // 顶部状态栏适配：竖屏下主页内容(Logo+问候+按钮)高于可视区时，
        // 原本 justify-content:center 会把顶部 Logo 顶出屏幕外被裁切。
        // 改为顶部对齐，让内容从安全区下方开始，多余部分靠 container 自身滚动。
        css += '@media (max-width:900px){'
          + '.container{justify-content:flex-start !important}'
          + '}';
      }
      /* 图片编辑器已重写为原生触屏优先界面（内部自适应竖屏/横屏/平板），
         不再注入旧桌面版布局的 @media 覆盖规则，避免与页面自身的移动布局冲突。 */
      if (WIN_TYPE === 'desktop-settings') {
        // 全屏沉浸：页面内容延伸进状态栏（Java 侧 extendIntoStatusBar 已开启），
        // 背景铺满整屏；由.header / detail-nav / 列表各自用安全区避让系统栏文字。
        css += 'html,body{overflow-x:hidden !important;overscroll-behavior-x:none !important}'
          + '.sidebar,.content{overflow-x:hidden !important;overscroll-behavior-x:contain !important}'
          + '.layout{height:100dvh !important;overflow:hidden !important}'
          + '.sidebar{padding-top:var(--nw-sat) !important;padding-bottom:var(--nw-sab) !important}'
          + '.sidebar-header{padding-top:calc(20px + var(--nw-sat)) !important}'
          + 'body.nw-detail .detail-nav{top:0 !important;'
          + 'padding-top:var(--nw-sat) !important;height:calc(52px + var(--nw-sat)) !important}'
          + '.content{padding-bottom:calc(44px + var(--nw-sab)) !important}'
          + '.sidebar-footer{padding-bottom:calc(32px + var(--nw-sab)) !important}';
        // 二级页 iOS 风格滑入 / 首页回退滑入（首页 sidebar 与二级页 content 互斥显示）
        css += 'body.nw-detail .content{animation:nw-detail-in .32s var(--ease) both !important}'
          + 'body:not(.nw-detail) .sidebar{animation:nw-root-in .30s var(--ease) both !important}'
          + '@keyframes nw-detail-in{from{opacity:0;transform:translateX(26px)}to{opacity:1;transform:none}}'
          + '@keyframes nw-root-in{from{opacity:0;transform:translateX(-18px)}to{opacity:1;transform:none}}'
          + '@media (prefers-reduced-motion:reduce){'
          + 'body.nw-detail .content,body:not(.nw-detail) .sidebar{animation:none !important}}';
        // 竖屏适配：窄控件（开关/单按钮/数值）保持「左文字 / 右控件」单行；
        // 宽控件（分段选择器）改为「文字在上、控件独占下方一行」，
        // 否则描述文字被压到 ~140px 折成三行，视觉上像被控件遮挡。
        css += '@media (max-width:620px){'
          + '.setting-row{flex-wrap:nowrap !important;align-items:center !important;row-gap:0;padding:11px 14px}'
          + '.setting-row .setting-info{flex:1 1 auto;min-width:0}'
          + '.setting-row .setting-desc{font-size:12px;line-height:1.4;max-width:100%}'
          + '.setting-row .setting-control{flex:0 1 auto;min-width:0;max-width:58%;'
          + 'flex-wrap:wrap;justify-content:flex-end;gap:6px;margin-left:8px}'
          + '.setting-row .setting-control>*{flex:0 0 auto}'
          + '.home-text-input{width:120px !important;flex:0 1 auto !important;min-width:0}'
          + '.home-logo-preview,.home-logo-html-preview{margin-right:0;width:34px;height:34px}'
          + '.setting-row + .setting-row::before{left:14px}'
          + '.setting-label{word-break:keep-all;overflow-wrap:normal;font-size:14.5px}'
          + '.row-icon{margin-right:10px;width:30px;height:30px;border-radius:9px}'
          + '.row-icon svg{width:17px;height:17px}'
          + '.group-title{padding:16px 20px 7px 20px}'
          + '.content{padding:0 16px 40px}'
          + '}';
      }
      var st = document.createElement('style');
      st.textContent = css;
      (document.head || document.documentElement).appendChild(st);
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', apply);
    } else {
      apply();
    }
  })();

  /* ============================================================
   * 3.2 编辑器专项修正
   *   (1) 隐藏菜单栏 CPU/内存胶囊（该节点无条件渲染，只能用 CSS 隐藏）
   *   (2) 兜底移除右上角系统统计浮层
   *   (3) 旋转后强制重排，避免页面按旧尺寸放大
   * ============================================================ */
  if (WIN_TYPE === 'editor') {
    (function () {
      // 菜单栏胶囊 class 由 CSS Modules 生成，形如 menu-bar_system-stats_xxxxx
      var css = '[class*="menu-bar_system-stats_"]{display:none !important}'
        + '[class*="stat-label_"],[class*="stat-value_"],[class*="stat-divider_"]{display:none !important}';
      var st = document.createElement('style');
      st.textContent = css;
      (document.head || document.documentElement).appendChild(st);

      // 右上角浮层由 EditorPreload.getTopBarDeviceStats() 直接创建在 body 上，
      // 无类名可依赖，用观察器兜底移除（正常情况下 Java 侧已返回 false 不会创建）
      function purgeTopBarStats() {
        var all = document.body ? document.body.children : [];
        for (var i = all.length - 1; i >= 0; i--) {
          var el = all[i];
          if (el.tagName !== 'DIV') continue;
          if (el.style && el.style.zIndex === '99999' && /CPU:|RAM:/.test(el.textContent || '')) {
            el.parentNode && el.parentNode.removeChild(el);
          }
        }
      }
      if (window.MutationObserver) {
        new MutationObserver(purgeTopBarStats).observe(document.documentElement, { childList: true, subtree: true });
      }
      setInterval(purgeTopBarStats, 1000);
    })();

    /* ---- 舞台尺寸：确保不处于 full（全屏舞台）模式 ---- */
    (function () {
      var forced = false;
      function ensureNotFullStage() {
        if (forced) return;
        var store = window.ReduxStore;
        if (!store || typeof store.dispatch !== 'function' || !store.getState) return;
        try {
          var st = store.getState();
          var gui = st && st.scratchGui;
          if (!gui) return;
          var mode = gui.mode || {};
          var size = gui.stageSize || {};
          if (mode.isFullScreen || size.stageSize === 'full') {
            store.dispatch({ type: 'scratch-gui/mode/SET_FULL_SCREEN', isFullScreen: false });
            store.dispatch({ type: 'scratch-gui/StageSize/SET_STAGE_SIZE', stageSize: 'large' });
          }
          forced = true;
        } catch (e) { /* store 尚未就绪，下轮重试 */ }
      }
      var tries = 0;
      var timer = setInterval(function () {
        ensureNotFullStage();
        if (forced || ++tries > 40) clearInterval(timer);
      }, 250);
    })();

    /* ---- 退出确认点"保存"：触发 GUI 保存，成功后关闭窗口 ---- */
    // scratch-gui 的保存入口被 webpack 混淆，无稳定 action 可派发；
    // 菜单栏的 "Save Now" 链接仅在 projectChanged 为 true 时渲染，点击它即等价于保存。
    (function () {
      var closing = false;
      window.__nwOnExitSave = function () {
        if (closing) return;
        closing = true;
        var saveLink = document.querySelector('[class*="save-status_save-now_"]');
        if (!saveLink) {
          // 没有可点的保存入口（如刚打开空项目），直接退出避免卡住
          window.__nw.closeSelf();
          return;
        }
        var closed = false;
        var closeIfSaved = function () {
          if (closed) return;
          closed = true;
          window.__nw.closeSelf();
        };
        // 保存成功后 projectChanged 归零；兜底 8s 后无论如何不卡在后台
        var poll = setInterval(function () {
          try {
            var st = window.ReduxStore && window.ReduxStore.getState && window.ReduxStore.getState();
            if (st && st.scratchGui && st.scratchGui.projectChanged === false) {
              clearInterval(poll);
              closeIfSaved();
            }
          } catch (e) { /* ignore */ }
        }, 300);
        setTimeout(function () { clearInterval(poll); closeIfSaved(); }, 8000);
        saveLink.click();
      };
    })();

    /* ============================================================
     * 3.2.1 竖屏 Scratch 编辑器重排（仅竖屏生效；横屏移除 class 即完全恢复桌面原样式）
     *
     *   代码模式（自上而下）：Tab 条(代码/造型/声音 + 舞台) → 积木区(上) +
     *   代码区(下) → 角色/背景选择横条 → 底部仅图标工具栏。
     *   造型/声音模式：素材缩略图列表移到编辑器上方横条，工具在上、画布/波形在下。
     *
     *   积木区与代码区同属一个 Blockly injectionDiv（绝对定位 SVG），不能靠 CSS
     *   硬拆，否则拖积木落点会错位。这里不拆 DOM、不重写布局引擎，只在竖屏下：
     *     - CSS 把分类栏 / 积木抽屉限制在上部 33%
     *     - 覆盖主 workspace.getMetrics().absoluteTop = 积木区高度，让代码画布
     *       内容整体下移；Blockly 的 getOriginOffsetInPixels() 读的正是同一份
     *       translate（getInjectionDivXY_ 累加 DOM transform），因此从抽屉拖出
     *       积木的落点换算会自动抵消该偏移，与鼠标位置天然对齐。
     *     - 水平方向完全沿用桌面逻辑（分类列在左、积木抽屉在右），零改动。
     * ============================================================ */
    (function () {
      var CLS = 'nw-portrait';
      var LSCLS = 'nw-landscape';
      var LSFIT = 'nw-landscape-fit';
      var P = 'html.' + CLS + ' ';
      var P0 = 'html.' + CLS;
      /* 编辑器排列方式（仅竖屏生效，由桌面设置 editorLayout 驱动）：
         nw-layout-horizontal = 代码列表在左、画布在右（Scratch 原生竖排），
           按钮沿用原生位置：扩展按钮在左下角、放大/缩小/等号在右下角；
         nw-layout-vertical   = 代码列表压到上方 2/5、画布移到下方 3/5 横跨
           全宽，按钮沿用竖屏改造位置：扩展按钮在顶部、缩放控件在左下角。
         所有「把扩展按钮/缩放控件搬离原生位置」的规则都必须用 PV 限定，
         horizontal 下不生效即为原生位置。 */
      var PV = 'html.' + CLS + '.nw-layout-vertical ';
      /* 浮窗/共享组件（协作聊天、AI/待办/项目分析内嵌浮窗、浮窗标题栏）：
         竖屏与横屏都要生效——横屏恢复原版桌面 UI，但这些 NeoWarp 自有浮层
         不是原版组件，仍沿用同一套样式。 */
      var PX = 'html:is(.' + CLS + ',.' + LSCLS + ') ';

      /* ---------------- 横竖屏判定 + 横屏原版 UI 适配 ----------------
         竖屏：走下方 nw-portrait 重排 UI（原有行为不变）。
         横屏：不套用任何竖屏改造，完全恢复 Scratch 原版桌面 UI。
         横屏不再套用「虚拟桌面视口」缩放：旧方案把 1024×640 桌面布局整体
         缩小约 0.6 倍塞进手机，菜单/积木/分类文字全部小得难以辨认，界面
         比例也与状态栏等系统 UI 不协调。现在横屏按手机原生比例直接渲染：
         meta = device-width + viewport-fit=cover，配合下方 CSS 去掉桌面
         最小尺寸、放大菜单/标签字号，并用 env(safe-area-inset-*) 避让
         状态栏（顶部）与摄像头挖孔（左右短边）。
         方向判定用「物理尺寸」而非 innerHeight > innerWidth：套用虚拟视口后
         innerWidth/innerHeight 是虚拟值；软键盘弹出只改可视高度，也不应
         触发横竖屏切换或重新缩放。物理尺寸 = visualViewport 的 CSS 尺寸 ×
         scale（与当前 meta 是否缩放无关）。 */
      var physW = 0, physH = 0;
      /* 全屏舞台（mode.isFullScreen）专用：禁用横屏虚拟桌面视口，保持 1:1 视口与实时旋转支持 */
      var stageFullMode = false, onStageFullUiChange = null;
      var FS_META = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover';
      var fitMode = false, fitMetaContent = null, fitScale = 1;
      var NORMAL_META = 'width=device-width, initial-scale=1';
      function measurePhys() {
        try {
          var vv = window.visualViewport;
          if (vv && vv.scale > 0 && vv.width > 0 && vv.height > 0) {
            return {
              w: Math.max(1, Math.round(vv.width * vv.scale)),
              h: Math.max(1, Math.round(vv.height * vv.scale))
            };
          }
        } catch (e) {}
        return { w: Math.max(1, window.innerWidth), h: Math.max(1, window.innerHeight) };
      }
      /* 只在「宽度变化」时更新物理尺寸：旋转/窗口宽度变化 → 宽度必变；
         软键盘 adjustResize 只改高度、宽度不变 → 保持原虚拟视口不重排。 */
      function readPhys() {
        var p = measurePhys();
        if (!physW || p.w !== physW) { physW = p.w; physH = p.h; }
        return { w: physW, h: physH };
      }
      function portrait() {
        if (!physW || !physH) readPhys();
        return !(physW > physH);
      }
      function landscape() { return !portrait(); }
      function setMetaContent(content) {
        try {
          var metas = document.querySelectorAll('meta[name="viewport"]');
          if (!metas.length) {
            var m = document.createElement('meta');
            m.name = 'viewport';
            m.setAttribute('content', content);
            (document.head || document.documentElement).appendChild(m);
            return;
          }
          for (var i = 0; i < metas.length; i++) {
            if (metas[i].getAttribute('content') !== content) metas[i].setAttribute('content', content);
          }
        } catch (e) {}
      }
      function applyViewport() {
        var p = readPhys();
        var land = p.w > p.h;
        if (stageFullMode) {
          /* 全屏舞台（含舞台内临时切到横屏）不套虚拟桌面缩放：舞台与顶栏按真实 CSS 视口
             尺寸计算和定位，避免 4:3 舞台被缩成虚拟桌面坐标 */
          fitMode = false; fitScale = 1; fitMetaContent = null;
          var fsRoot = document.documentElement;
          if (fsRoot.classList.contains(LSCLS) !== land) fsRoot.classList.toggle(LSCLS, land);
          if (fsRoot.classList.contains(LSFIT)) fsRoot.classList.remove(LSFIT);
          setMetaContent(FS_META);
          applySafeInsets();
          return land;
        }
        /* 横屏沿用「虚拟桌面视口」缩放：布局/事件坐标/Blockly 拖拽落点与
           桌面完全同一套坐标系（久经验证）。缩小带来的字号问题由三层补偿
           解决：CSS 放大高频 UI 文字（nw-landscape-fit 规则）、JS 用
           Blockly zoomCenter 放大积木区、直设 flyout workspace scale 放大
           调色板（见 fitBlockly）；状态栏/挖孔/手势条由 Java 下发的
           --nw-saf-* 页面像素避让（applySafeInsets）。 */
        var scale = 1, wantFit = false, content = null;
        if (land) {
          scale = Math.min(1, p.w / 1024, p.h / 640);
          if (scale < 0.999) {
            wantFit = true;
            var sf = Math.round(scale * 1000000) / 1000000;
            var vw = Math.round(p.w / scale), vh = Math.round(p.h / scale);
            content = 'width=' + vw + ', height=' + vh
              + ', initial-scale=' + sf + ', minimum-scale=' + sf + ', maximum-scale=' + sf
              + ', user-scalable=no, viewport-fit=cover';
          }
        }
        if (!content) content = NORMAL_META;
        fitMode = wantFit;
        fitScale = wantFit ? scale : 1;
        fitMetaContent = wantFit ? content : null;
        var root = document.documentElement;
        if (root.classList.contains(LSCLS) !== land) root.classList.toggle(LSCLS, land);
        if (root.classList.contains(LSFIT) !== wantFit) root.classList.toggle(LSFIT, wantFit);
        setMetaContent(content);
        applySafeInsets();
        fitBlockly();
        return land;
      }

      function active() { return document.documentElement.classList.contains(CLS); }
      /* 触屏可用的「移动 UI 辅助」开关：竖屏重排 UI 与横屏原版 UI 共用
         同一批不改变视觉的触屏补丁（二级菜单点开、书包拖放悬停、角色列表
         长按拖动等）。 */
      function touchUiOn() { return active() || document.documentElement.classList.contains(LSCLS); }

      /* ---- 横屏虚拟视口补偿：安全区变量 + 积木/调色板字号 ----
         Java getSafeInsets 返回状态栏/挖孔/手势条在窗口内的内缩量（物理 px）
         与屏幕密度；除以密度得可视 CSS px，再除以当前虚拟视口缩放比得页面
         px，写入 --nw-saf-* 供 #app 四周避让。竖屏（窗口未 edge-to-edge）
         Java 恒回 0，变量恒 0，规则无副作用。 */
      function applySafeInsets() {
        var raw = null;
        try { raw = sync('getSafeInsets'); } catch (e) { raw = null; }
        if (raw && typeof raw === 'string') { try { raw = JSON.parse(raw); } catch (e) { raw = null; } }
        var dv;
        try { dv = document.documentElement.style; } catch (e) { return; }
        var keys = ['top', 'right', 'bottom', 'left'];
        if (!raw || !raw.density) {
          keys.forEach(function (k) { dv.setProperty('--nw-saf-' + k, '0px'); });
          return;
        }
        var sf = fitScale || 1;
        keys.forEach(function (k) {
          var v = Math.round(((raw[k] || 0) / raw.density / sf) * 100) / 100;
          dv.setProperty('--nw-saf-' + k, v + 'px');
        });
      }
      /* 积木字号补偿：虚拟视口把整页缩小 ~s 倍，默认工作区 scale=0.675 下
         积木文字落到屏幕只有 ~7.5px。主工作区用 Blockly zoomCenter（每步
         ×~1.3）放大约 1/s；调色板（flyout 是独立 workspace，zoom 不联动，
         且其 workspace 没有 scaleSpeed 不能 zoomCenter）直接设 workspace
         scale 并等比放大 DEFAULT_WIDTH / toolbox.width 后重渲染。文字落到
         屏幕 ≈12-13px。退出横屏或用户手动缩放过则不改动。 */
      var fitApplied = null;
      function fitBlockly() {
        var SB = window.ScratchBlocks;
        var ws = null;
        try { ws = SB && SB.getMainWorkspace ? SB.getMainWorkspace() : null; } catch (e) { ws = null; }
        if (!ws || !ws.getFlyout) return;
        var inFit = document.documentElement.classList.contains(LSFIT) && (fitScale || 1) < 0.98;
        var fly = null, fw = null, tb = null;
        try { fly = ws.getFlyout(); } catch (e) {}
        try { fw = fly && fly.getWorkspace ? fly.getWorkspace() : null; } catch (e) {}
        try { tb = ws.getToolbox ? ws.getToolbox() : ws.toolbox_; } catch (e) {}
        var baseW = (fly && fly.constructor && fly.constructor.prototype &&
          typeof fly.constructor.prototype.DEFAULT_WIDTH === 'number') ?
          fly.constructor.prototype.DEFAULT_WIDTH : 250;
        if (!inFit) {
          /* 退出虚拟视口：撤销补偿（工作区被重建或用户手动缩放过则跳过） */
          if (fitApplied) {
            if (Math.abs((ws.scale || 0) - fitApplied.mainScale) < 0.12) {
              try { ws.zoomCenter(-fitApplied.amt); } catch (e) {}
            }
            if (fw && Math.abs((fw.scale || 0) - fitApplied.flyScale) < 0.06) {
              try {
                if (typeof fly.DEFAULT_WIDTH === 'number') fly.DEFAULT_WIDTH = baseW;
                if (tb && typeof tb.width === 'number' && fitApplied.origTbW) tb.width = fitApplied.origTbW;
                fw.scale = 0.675;
                if (fw.render) fw.render();
                if (fly.position) fly.position();
              } catch (e) {}
            }
            fitApplied = null;
          }
          return;
        }
        /* 虚拟视口内：工作区刚被 React/主题重建（scale 回到默认）→ 重新补偿 */
        if (fitApplied && Math.abs((ws.scale || 0) - 0.675) < 0.03) fitApplied = null;
        if (fitApplied) return;
        if (!fw || !(Math.abs((ws.scale || 0) - 0.675) < 0.03)) return;
        /* zoomCenter(amount) 缩放系数与 amount 近似线性（amount≈(1/缩放比-1)/0.2），
           正负对称可精确还原；实际结果以 ws.scale 实测为准 */
        var amt = ((1 / fitScale) - 1) / 0.2;
        try { ws.zoomCenter(amt); } catch (e) {}
        var mainScale = ws.scale || 0.675;
        var k = mainScale / 0.675;
        var catW = 0;
        try {
          var menuEl = document.querySelector('.blocklyToolboxDiv .scratchCategoryMenu');
          catW = menuEl ? Math.round(menuEl.getBoundingClientRect().width) : Math.max(0, (tb.width || 310) - baseW);
        } catch (e) { catW = Math.max(0, (tb.width || 310) - baseW); }
        var origTbW = (tb && typeof tb.width === 'number') ? tb.width : null;
        try {
          if (fw) {
            fw.scale = mainScale;
            if (typeof fly.DEFAULT_WIDTH === 'number') fly.DEFAULT_WIDTH = Math.round(baseW * k);
            if (tb && typeof tb.width === 'number') tb.width = catW + Math.round(baseW * k);
            if (fw.render) fw.render();
            if (fly.position) fly.position();
          }
        } catch (e) {}
        fitApplied = { amt: amt, mainScale: mainScale, flyScale: fw ? fw.scale : 0, origTbW: origTbW };
      }

      /* ---------------- 竖屏 CSS ---------------- */
      var css = [
        P0 + '{--nw-tab-h:40px;--nw-target-h:132px;--nw-menu-h:44px;--nw-zoom-y:400px;'
          + '--nw-top-right:172px}',
        /* (1) 去掉桌面端 1024×640 最小尺寸——这是竖屏页面被整体缩放的根因 */
        P0 + ', ' + P0 + ' body{width:100% !important;height:100% !important;'
          + 'min-width:0 !important;min-height:0 !important;overflow:hidden !important}',
        P + '#app, ' + P + '[class*="gui_page-wrapper_"]{min-width:0 !important;min-height:0 !important;'
          + 'width:100% !important;height:100% !important}',

        /* (2) 顶部工具栏移到底部、仅显示图标、横向可滑动。
           z-index 必须 ≥ 扩展按钮（fixed 60 / 原生 42）：menu-bar 下拉菜单
           挂在 menu-bar 子树内，menu-bar 层级低于扩展按钮时菜单整体被压到
           扩展按键下面（用户反馈「下拉菜单跑到扩展按键下面」）。 */
        P + '[class*="gui_body-wrapper_"]{order:1;flex:1 1 auto !important;min-height:0 !important;height:auto !important}',
        P + '[class*="gui_menu-bar-position_"]{order:2;position:relative !important;'
          + 'flex:0 0 auto !important;z-index:100}',
        P + '[class*="menu-bar_menu-bar_"]{height:var(--nw-menu-h) !important;'
          + 'min-height:var(--nw-menu-h) !important;box-sizing:border-box;font-size:0 !important;'
          + 'overflow-x:hidden !important;overflow-y:hidden !important;flex-wrap:nowrap !important;'
          + 'border-radius:0 !important;margin:0 !important;width:100% !important;'
          + 'justify-content:flex-start !important;padding:0 46px 0 6px !important}',
        /* #11 工具栏平均分配：主菜单 flex:1 铺满整行 + space-between，
           9 个按钮（7 图标 + 2 添加）均匀分布；左侧 6px / 右侧 46px（右端
           留出问号按钮区且不与其贴脸）。内容超宽时 nw-add-fixed 兜底不变 */
        P + '[class*="menu-bar_main-menu_"] > *{padding:0 !important;min-width:0 !important;margin:0 !important}',
        /* 孙级 item（file-group 里的按钮）压掉原生 8px×2 padding */
        P + '[class*="menu-bar_main-menu_"] [class*="menu-bar_menu-bar-item_"]{padding:2px !important;min-width:0 !important;margin:0 !important}',
        /* 图标 16→22px：真机上 16px 太小，触控目标不足 */
        P + '[class*="menu-bar_main-menu_"] img, '
          + P + '[class*="menu-bar_main-menu_"] svg{width:22px !important;height:22px !important;margin:0 !important}',
        /* NeoWarp 定制的 CPU/RAM 监视器在 file-group 里占 ~120px 文字宽，
           手机竖屏无意义——隐藏（隐藏后剩 ~2px 宽的空壳，由 JS tidyMenuBar 清理） */
        P + '[class*="menu-bar_system-stats_"]{display:none !important}',
        /* file-group 不再自身成组：display:contents 把组内 7 个按钮上提进
           主菜单的 flex 序列参与均分——否则 space-between 只会在「组与添加
           按钮之间」拉开，组内 7 个按钮仍然 gap 2px 挤成一坨 */
        P + '[class*="menu-bar_file-group_"]{display:contents !important}',
        /* 下拉箭头：原生是 8×5 的裸 img（无任何类名，CSS 按属性/类选不中），
           会被上面的 22px 规则放大成 22×22 占位——由 JS tidyMenuBar 按
           naturalWidth=8 && naturalHeight=5 特征隐藏。本条兜底带类名变体 */
        P + '[class*="menu-bar_dropdown-caret-icon_"]{display:none !important;margin:0 !important}',
        /* 子菜单项右侧的白色展开小三角（settings-menu_expand-caret，8×5 SVG
           被上面的 main-menu img→22px 规则放成大三角）：又丑又会在展开状态
           切换时旋转/重渲染闪烁。竖屏下直接隐藏，子菜单仍可点开（见
           bindSubmenuToggle），用户靠文字即可识别可展开项。 */
        P + '[class*="settings-menu_expand-caret_"]{display:none !important}',
        P + '[class*="menu-bar_main-menu_"]{margin:0 !important;flex:1 1 auto !important;'
          + 'justify-content:space-between !important}',
        /* menu-bar 末尾还有个直属菜单项（问号），它参与 flex 分配会把
           均分行整体推偏；改为脱离流贴右 */
        P + '[class*="menu-bar_menu-bar_"] > [class*="menu-bar_menu-bar-item_"]{'
          + 'position:absolute !important;right:2px !important;top:1px !important;'
          + 'z-index:2 !important;max-height:36px !important}',
        /* 按钮触控目标 26×34：图标 22px + padding 2px×2 */
        P + '[class*="menu-bar_menu-bar-item_"], ' + P + '[class*="menu-bar_menu-bar-button_"]{'
          + 'min-width:26px;min-height:34px;max-height:40px !important;margin:0 !important;padding:2px !important}',
        /* 下拉菜单：外层 wrapper 是 static 改了无效，必须钉住内层 ul.menu_。
           工具栏在屏幕底部，菜单原生向下弹出会整体落到屏幕外（表现为点不开），
           这里统一固定到工具栏上方。 */
        /* 一级菜单水平位置不再写死左下角：由 alignMenus() 按触发它的
           工具栏按钮 x 坐标写入 --nw-menu-x，clamp 到屏幕内；默认 8px */
        P + '[class*="menu-bar_menu-bar-menu_"] > [class*="menu_menu_"]{'
          + 'position:fixed !important;left:var(--nw-menu-x, 8px) !important;right:auto !important;'
          + 'top:auto !important;bottom:calc(var(--nw-menu-h) + 4px) !important;'
          + 'max-height:52vh !important;overflow-y:auto !important;z-index:130 !important;margin:0 !important;'
          /* 原生只有下方 8px 圆角（菜单挂在工具栏下沿）；改到工具栏上方后需四角圆角 */
          + 'border-radius:12px !important}',
        P + '[class*="menu-bar_menu-bar-menu_"], ' + P + '[class*="menu-bar_menu-bar-menu_"] *{font-size:13px !important}',
        /* 设置菜单的二级菜单（Language / 积木颜色 / 主题色）：原生是
           position:absolute;left:100% 且只靠 :hover 展开 —— 手机没有 hover，
           而且一级菜单自身 overflow:auto 会把向右展开的子菜单整块裁掉
           （实测：属性已展开但完全看不见，表现为「点不开」）。竖屏改为
           position:fixed 独立浮层脱离裁剪，left/top/width/max-height 由
           placeSubmenu() 按触发项实时计算并 clamp 进屏幕：贴触发项右侧，
           底边与触发项对齐，放不下时自动左移收进屏幕。 */
        P + '[class*="menu_submenu_"]{'
          + 'position:fixed !important;left:0 !important;right:auto !important;'
          + 'top:0 !important;bottom:auto !important;'
          + 'width:min(200px, 48vw) !important;min-width:0 !important;max-width:none !important;'
          + 'max-height:min(56vh, 460px) !important;overflow-y:auto !important;'
          + 'overflow-x:hidden !important;margin:0 !important;z-index:150 !important;'
          + 'border:1px solid rgba(128,128,128,.28) !important;border-radius:12px !important;'
          + 'box-shadow:0 10px 30px rgba(0,0,0,.38) !important;'
          + '-webkit-overflow-scrolling:touch}',
        /* 触发项保留 relative（其它菜单项的定位仍依赖它） */
        P + '[class*="menu_menu-item_"]{position:relative !important}',
        P + '[class*="menu_submenu_"] > [class*="menu_menu_"]{'
          + 'position:static !important;width:100% !important;max-width:100% !important;'
          + 'min-width:0 !important;max-height:none !important;overflow:visible !important}',
        P + '[class*="menu_submenu_"] [class*="menu_menu-item_"]{'
          + 'width:100% !important;min-width:0 !important;max-width:100% !important;'
          + 'box-sizing:border-box !important}',
        /* 完全由 data-nw-expanded 控制，禁掉触屏残留的 :hover 展开：
           否则「再点一次收起」会被 hover 抵消，表现为菜单忽隐忽现 */
        P + '[class*="menu_menu-item_"]:not([data-nw-expanded="1"]) > [class*="menu_submenu_"]{'
          + 'display:none !important}',
        P + '[data-nw-expanded="1"] > [class*="menu_submenu_"]{display:block !important}',
        P + '[data-nw-expanded="1"]{background:rgba(128,128,128,.18) !important}',
        P + '[class*="menu-bar_collapsible-label_"],'
          + P + '[class*="menu-bar_tutorials-label_"],'
          + P + '[class*="menu-bar_divider_"],'
          + P + '[class*="menu-bar_account-info-group_"],'
          + P + '[class*="menu-bar_feedback-button_"],'
          + P + '[class*="menu-bar_mystuff_"],'
          + P + '[class*="menu-bar_remix-button_"],'
          + P + '[class*="menu-bar_author-info_"],'
          + P + '[class*="menu-bar_coming-soon_"],'
          + P + '[class*="menu-bar_title-field-growable__"]{display:none !important}',

        /* (3) 桌面横向布局改为竖向堆叠 */
        P + '[class*="gui_flex-wrapper_"]{flex-direction:column !important;height:100% !important;min-height:0 !important}',
        P + '[class*="gui_editor-wrapper_"]{flex:1 1 auto !important;flex-basis:auto !important;'
          + 'min-height:0 !important;width:100% !important}',
        P + '[class*="gui_tabs"]{flex:1 1 auto;min-height:0;display:flex;flex-direction:column}',

        /* (4) 顶部 Tab 条：三个 Tab 均分左侧区域；右侧固定放查找/扩展/舞台，
           四段互不重叠（旧版查找框 x137-265 直接压在「造型/声音」两个 Tab 上，
           就是用户说的「太挤」的根因）。舞台按钮也改 fixed，不再参与 tab 流挤压。 */
        P + '[class*="gui_tab-list_"]{width:100% !important;height:var(--nw-tab-h) !important;'
          + 'flex:0 0 var(--nw-tab-h) !important;display:flex !important;align-items:center !important;'
          + 'position:relative !important;z-index:50 !important;'
          + 'margin:0 !important;padding:0 4px !important;padding-right:var(--nw-top-right) !important;'
          + 'gap:2px !important;border:0 !important;box-sizing:border-box;overflow:hidden !important}',
        P + '.react-tabs__tab, ' + P + '[class*="gui_tab_"]{flex:1 1 0 !important;min-width:0 !important;'
          + 'height:var(--nw-tab-h) !important;line-height:var(--nw-tab-h) !important;'
          + 'padding:0 2px !important;font-size:12px !important;text-align:center !important;'
          + 'white-space:nowrap !important;overflow:hidden !important}',
        /* 舞台：纯文字、无黄色底；fixed 钉在最右，避免和 Tab / 查找互相挤压 */
        P + '.nw-stage-btn{position:fixed !important;top:4px !important;'
          + 'left:calc(var(--nw-vw,360px) - 40px) !important;right:auto !important;bottom:auto !important;'
          + 'z-index:60 !important;width:36px !important;height:32px !important;margin:0 !important;'
          + 'padding:0 !important;border:0 !important;border-radius:0 !important;'
          + 'background:transparent !important;color:#ff8c1a !important;font-size:13px !important;'
          + 'font-weight:600 !important;line-height:32px !important;text-align:center !important;cursor:pointer}',
        /* 选中面板沿用 GUI 自带 flex-grow:1 + display:flex，只需补 min-height:0 让 flex 链可收缩 */
        P + '[class*="gui_tab-panel_"], ' + P + '[class*="react-tabs__tab-panel--selected"]{'
          + 'min-height:0 !important;flex:1 1 auto !important}',

        /* (5) Blocks 容器填满编辑区；分类栏只占上部积木区 */
        P + '[class*="gui_blocks-wrapper_"]{flex:1 1 auto !important;min-height:0 !important;position:relative !important}',
        /* 直接子元素撑满积木区；但扩展库的右键/长按菜单也渲染在 blocks-wrapper
           内部（position:fixed），height:100% 会把它拉成整屏高的空条，
           这里显式排除带 context-menu 的浮层 */
        P + '[class*="gui_blocks-wrapper_"] > *:not([class*="context-menu"]){height:100% !important;min-height:0 !important}',
        P + '.injectionDiv{height:100% !important;position:relative !important}',
        /* 竖版：分类列在左（原生位置），紧凑排版；纵向可滚（分类多时），
           touch-action:pan-y 交给 Blockly 自己处理触摸（浏览器不抢手势） */
        P + '.blocklyToolboxDiv{overflow-x:hidden !important;overflow-y:auto !important;'
          + 'touch-action:pan-y !important;z-index:40 !important;box-sizing:border-box !important}',
        P + '.scratchCategoryMenuItem{padding:3px 1px !important;font-size:11px !important}',
        P + '.scratchCategoryMenuItem .scratchCategoryItemIcon, '
          + P + '.scratchCategoryMenuItem .scratchCategoryItemBubble{width:14px !important;height:14px !important}',

        /* (6) 舞台平时收起；角色/背景选择变成可左右滑动的横条 */
        P + '[class*="gui_stage-and-target-wrapper_"]{flex:0 0 auto !important;'
          + 'height:var(--nw-target-h) !important;flex-direction:column !important;'
          + 'padding:3px 6px var(--nw-sab,0px) !important;min-height:0 !important;box-sizing:border-box}',
        P + '[class*="gui_stage-and-target-wrapper_"] > [class*="stage-wrapper_"]:not([class*="stage-wrapper_full-screen"]){'
          + 'height:0 !important;min-height:0 !important;flex:0 0 0 !important;overflow:hidden !important}',
        P + '[class*="gui_target-wrapper_"]{flex:1 1 auto !important;min-height:0 !important;padding:0 !important}',
        /* 角色区重排（用户要求）：
           ① 最左侧「背景」做成与角色卡片同款 72×72 正方形（上方黑底舞台画面 +
              下方红底「背景」名字条），放到角色列表同一行的最左边；
           ② 背景方块固定不滑动，与滚动列表同处 "list" 格且 z-index 更高，
              左右滑动时角色卡片从背景「下面」穿过（实测 stageOnTop:true）；
           ③ 角色属性（角色名/x/y/显示隐藏/大小/方向）由两行合并为一行、横向铺满；
           ④ 「属性行不要那么拥挤」：横向只有 348px，不能靠加大间距变美观——
              先压小 label/数值框腾出宽度，再用 space-between 把剩余宽度均分成
              组间距（实测 gaps 3~4px、overflow 0），5 个输入框统一 9px 圆角矩形、
              标签淡色降权、显示隐藏组做成圆角分段控件；
           ⑤ 卡片行上下留白由 24px 收到 12px，整块 --nw-target-h 156→132，
              省下的 24px 自动回到代码编写区（injectionDiv 523→547）。 */
        P + '[class*="target-pane_target-pane_"]{display:grid !important;'
          + 'position:relative !important;'
          + 'grid-template-columns:minmax(0,1fr) !important;'
          + 'grid-template-rows:34px minmax(0,1fr) !important;'
          + 'grid-template-areas:"info" "list" !important;'
          + 'width:100% !important;min-width:0 !important;overflow:hidden !important}',
        /* 背景方块：与列表同格、靠左垂直居中，保证和角色卡片同一水平线。
           毛玻璃：wrapper 整块 backdrop-blur，横向滑动的角色卡片从它下方
           经过时透出模糊影像（wrapper z5 > 列表 z1）。 */
        P + '[class*="target-pane_stage-selector-wrapper_"]{'
          + 'grid-area:list !important;position:relative !important;'
          + 'align-self:center !important;justify-self:start !important;'
          + 'width:72px !important;height:72px !important;min-height:0 !important;'
          + 'margin-left:2px !important;z-index:5 !important;overflow:visible !important;'
          + '-webkit-backdrop-filter:blur(14px) saturate(1.5) !important;'
          + 'backdrop-filter:blur(14px) saturate(1.5) !important;'
          + 'border-radius:12px !important}',
        P + '[class*="stage-selector_stage-selector_"]{'
          + 'width:72px !important;height:72px !important;min-height:0 !important;'
          + 'flex:none !important;display:flex !important;flex-direction:column !important;'
          + 'box-sizing:border-box !important;border:4px solid rgba(255,255,255,.16) !important;'
          + 'border-radius:12px !important;background:rgba(28,28,30,.55) !important;'
          + 'overflow:hidden !important;padding:0 !important;margin:0 !important}',
        P + '[class*="stage-selector_stage-selector_"]' +
          '[class*="stage-selector_is-selected_"]{'
          + 'border-color:#0a84ff !important;background:rgba(10,60,120,.45) !important;'
          + 'box-shadow:none !important}',
        P + '[class*="stage-selector_header_"],'
          + P + '[class*="stage-selector_count_"],'
          + P + '[class*="stage-selector_add-button_"]{display:none !important}',
        P + '[class*="stage-selector_costume-canvas_"]{'
          + 'flex:1 1 auto !important;width:100% !important;min-height:0 !important;'
          + 'height:auto !important;max-width:none !important;max-height:none !important;'
          + 'object-fit:contain !important;margin:0 !important;border:0 !important;'
          + 'border-radius:8px 8px 0 0 !important;box-shadow:none !important;'
          + 'background:rgba(0,0,0,.35) !important}',
        P + '[class*="stage-selector_label_"]{'
          + 'display:block !important;flex:0 0 24px !important;height:24px !important;'
          + 'min-height:24px !important;width:100% !important;margin:0 !important;'
          + 'padding:0 2px !important;box-sizing:border-box !important;'
          + 'background:rgba(255,255,255,.10) !important;color:rgba(255,255,255,.92) !important;'
          + 'font-size:13px !important;font-weight:500 !important;'
          + 'line-height:24px !important;text-align:center !important;'
          + 'border-radius:0 0 8px 8px !important;overflow:hidden !important;'
          + 'white-space:nowrap !important}',
        /* 属性：两行合并一行、横向铺满（display:contents 让两组控件进同一 flex 序列） */
        /* 属性行：一行铺满、组间均匀留白、控件统一圆角矩形、标签淡色降权。
           space-between 在内容不溢出时才生效，所以先把 label 压到 9px、数值框
           28px、名字框 46px，腾出的宽度换成 5 组之间约 3~4px 的均匀间距。
           中文界面实测 scrollW==clientW（overflow 0）；英文等长 label 语言由
           overflow-x:auto 横滑兜底，不会挤成两行。 */
        P + '[class*="sprite-info_sprite-info_"]{grid-area:info !important;'
          + 'display:flex !important;flex-direction:row !important;flex-wrap:nowrap !important;'
          + 'align-items:center !important;justify-content:space-between !important;'
          + 'height:34px !important;min-height:0 !important;'
          + 'overflow-x:auto !important;overflow-y:hidden !important;touch-action:pan-x !important;'
          + 'box-sizing:border-box !important;padding:0 6px !important;gap:0 !important;'
          + 'border-bottom:1px solid rgba(128,128,128,.18) !important}',
        P + '[class*="sprite-info_row_"]{display:contents !important}',
        P + '[class*="sprite-info_sprite-info_"] > [class*="sprite-info_row_"] > *{'
          + 'flex:0 0 auto !important;min-width:0 !important;margin:0 !important}',
        P + '[class*="sprite-info_sprite-info_"] [class*="label_input-group_"]{'
          + 'display:inline-flex !important;align-items:center !important;gap:2px !important;'
          + 'min-width:0 !important;width:auto !important}',
        P + '[class*="sprite-info_sprite-info_"] [class*="label_"] span{'
          + 'font-size:9px !important;flex:0 0 auto !important;'
          + 'color:rgba(255,255,255,.55) !important;font-weight:500 !important}',
        P + '[class*="sprite-info_sprite-info_"] input{'
          + 'width:28px !important;min-width:0 !important;flex:0 0 28px !important;'
          + 'height:26px !important;min-height:26px !important;'
          + 'font-size:10px !important;text-align:center !important;'
          + 'padding:0 2px !important;box-sizing:border-box !important;'
          + 'border-radius:9px !important;'
          + 'background:rgba(255,255,255,.07) !important;'
          + 'border:1px solid rgba(255,255,255,.14) !important;'
          + 'color:#fff !important}',
        P + '[class*="sprite-info_row-primary_"] > *:first-child input{'
          + 'width:46px !important;flex:0 0 46px !important}',
        P + '[class*="sprite-info_sprite-info_"] [class*="toggle-buttons_row_"]{'
          + 'flex:0 0 auto !important}',
        P + '[class*="sprite-info_sprite-info_"] [class*="toggle-buttons_"] button{'
          + 'width:24px !important;height:24px !important;min-width:0 !important;min-height:0 !important}',
        /* 显示/隐藏组做成圆角分段控件，与 5 个输入框的圆角语言统一 */
        P + '[class*="sprite-info_sprite-info_"] [class*="toggle-buttons_"]{'
          + 'border-radius:9px !important;overflow:hidden !important}',
        P + '[class*="sprite-selector_sprite-selector_"]{display:contents !important}',
        P + '[class*="sprite-selector_scroll-wrapper_"]{grid-area:list !important;'
          + 'width:100% !important;min-width:0 !important;'
          + 'box-sizing:border-box !important;padding-left:80px !important;'
          + 'height:auto !important;min-height:0 !important;display:flex !important;'
          + 'align-items:center !important;overflow-x:auto !important;overflow-y:hidden !important;'
          + 'touch-action:pan-x !important;position:relative !important;z-index:1 !important}',
        P + '[class*="sprite-selector_items-wrapper_"]{flex:0 0 auto !important;'
          + 'flex-wrap:nowrap !important;height:auto !important;min-width:0 !important;'
          + 'align-items:center !important;padding:2px 10px !important;'
          + 'overflow:visible !important}',
        /* 列表项禁止被 flex 压缩：被压缩时无溢出、滑不动，手指一滑就变成拖动角色块 */
        P + '[class*="sprite-selector_items-wrapper_"] > *{flex-shrink:0 !important}',

        /* ★ 角色卡片「显示不全/文字与缩略图重叠」的真正根因（前几轮一直没修这里）：
           原生 .sprite-wrapper 只给 min-height:4rem、没有 height，于是
           .sprite{height:100%} 解析为 auto → sprite-image-outer{height:100%}
           再解析为 0（flex item 无内容高）→ 缩略图区整块消失，卡片只剩
           sprite-info 的 19px，被压成图一那种「红条 + 浮出缩略图」。
           修法：不依赖百分比高度链，给卡片各层显式尺寸 + flex 分区，
           还原图二的「上方黑底缩略图 + 下方红底大字 + 右上圆形删除」。
           图2 反馈「卡片方块太大不好看」：整块 168→156、卡片 96×96→72×72，
           名字区 32→24、缩略图 46→36、删除 32→26、字号 16→13，等比收紧。 */
        P + '[class*="sprite-selector_sprite-wrapper_"]{'
          + 'width:72px !important;min-width:72px !important;max-width:72px !important;'
          + 'height:72px !important;min-height:72px !important;'
          + 'margin:2px 5px !important;box-sizing:border-box !important;'
          + 'transition:filter .12s ease !important}',
        P + '[class*="sprite-selector-item_sprite-selector-item_"]{'
          + 'height:100% !important;min-height:100% !important;'
          + 'display:flex !important;flex-direction:column !important;'
          + 'box-sizing:border-box !important;border:4px solid rgba(255,255,255,.16) !important;'
          + 'border-radius:12px !important;overflow:visible !important;'
          + 'background:#1c1c1e !important}',
        /* 选中态：iOS 蓝（#0a84ff）描边 + 名字条同色，未选中为中性灰。
           原生 is-selected 还有 4px 的 var(--looks-transparent) glow，
           TurboWarp 主题下会渲染成粉红圈，这里清零只留蓝色描边 */
        P + '[class*="sprite-selector-item_is-selected_"]{'
          + 'border-color:#0a84ff !important;box-shadow:none !important}',
        /* 缩略图区：flex 吃掉上方全部剩余高度（不再用塌陷的 height:100%） */
        P + '[class*="sprite-selector-item_sprite-image-outer_"]{'
          + 'flex:1 1 auto !important;height:auto !important;min-height:0 !important;'
          + 'width:100% !important;position:relative !important;'
          + 'background:#101012 !important;border-radius:8px 8px 0 0 !important;'
          + 'overflow:hidden !important}',
        P + '[class*="sprite-selector-item_sprite-image-inner_"]{'
          + 'position:absolute !important;top:0 !important;left:0 !important;'
          + 'width:100% !important;height:100% !important;'
          + 'display:flex !important;align-items:center !important;justify-content:center !important}',
        P + '[class*="sprite-selector-item_sprite-image_"]{'
          + 'max-width:36px !important;max-height:36px !important;'
          + 'width:auto !important;height:auto !important}',
        /* 名字区：下方固定 24px 名字条。未选中半透明中性灰，选中随卡片变 iOS 蓝 */
        P + '[class*="sprite-selector-item_sprite-info_"]{'
          + 'flex:0 0 24px !important;height:24px !important;min-height:24px !important;'
          + 'box-sizing:border-box !important;'
          + 'display:flex !important;align-items:center !important;justify-content:center !important;'
          + 'background:rgba(255,255,255,.10) !important;color:rgba(255,255,255,.92) !important;'
          + 'border-radius:0 0 8px 8px !important;padding:0 3px !important}',
        P + '[class*="sprite-selector-item_is-selected_"] > [class*="sprite-selector-item_sprite-info_"]{'
          + 'background:#0a84ff !important;color:#fff !important}',
        P + '[class*="sprite-selector-item_sprite-name_"]{'
          + 'font-size:13px !important;line-height:1 !important;color:#fff !important;'
          + 'text-align:center !important;max-width:100% !important;'
          + 'overflow:hidden !important;text-overflow:ellipsis !important;white-space:nowrap !important}',
        /* 图3：造型/声音卡片复用了 sprite-selector-item 组件，上面 13px 的名字规则
           会误伤——造型卡片只有 64px 宽，名字区被挤到「造...」只显示一个字。
           用 selector_list-item_ 精确限定造型/声音卡片，把名字压回 10px 并允许两行。 */
        P + '[class*="selector_list-item_"] [class*="sprite-selector-item_sprite-name_"]{'
          + 'font-size:10px !important;line-height:1.15 !important;'
          + 'white-space:normal !important;max-height:24px !important;overflow:hidden !important;'
          + 'text-overflow:clip !important;word-break:break-all !important}',
        P + '[class*="selector_list-item_"] [class*="sprite-selector-item_sprite-info_"]{'
          + 'flex:0 0 26px !important;height:26px !important;min-height:26px !important;'
          + 'padding:0 2px !important}',
        /* 右上圆形删除按钮：放大并压在边框上，不与名字区重叠 */
        P + '[class*="delete-button_delete-button_"]{'
          + 'top:-7px !important;right:-7px !important;'
          + 'width:26px !important;height:26px !important;z-index:3 !important}',
        P + '[class*="delete-button_delete-button-visible_"]{'
          + 'width:26px !important;height:26px !important;'
          + 'border-radius:50% !important;background:#ff453a !important;'
          + 'display:flex !important;align-items:center !important;justify-content:center !important;'
          + 'box-shadow:0 2px 5px rgba(0,0,0,.35) !important}',
        P + '[class*="delete-button_delete-icon_"]{width:15px !important;height:15px !important}',
        /* 长按到点：卡片轻微提亮，提示「现在可以拖动换位」 */
        P + '[class*="sprite-selector_sprite-wrapper_"].nw-lp-armed{filter:brightness(1.3) !important}',

        /* (7) 造型/声音：素材缩略图列表移到编辑器上方横条 */
        P + '[class*="asset-panel_wrapper_"]{flex-direction:column !important;min-height:0 !important;min-width:0 !important}',
        P + '[class*="asset-panel_wrapper_"] > [class*="selector_wrapper_"]{width:100% !important;height:70px !important;'
          + 'flex:0 0 70px !important;flex-direction:row !important;min-width:0 !important}',
        P + '[class*="selector_list-area_"]{flex-direction:row !important;overflow-x:auto !important;'
          + 'overflow-y:hidden !important;height:100% !important}',
        P + '[class*="selector_items-wrapper_"]{flex-wrap:nowrap !important}',
        /* #1 底部显示不全的根因：detail-area 被设成 overflow:hidden，且
           canvas-controls 内缩放按钮组从 x160 伸到 x380，右侧几个按钮被切掉。 */
        P + '[class*="asset-panel_detail-area_"]{flex:1 1 auto !important;min-height:0 !important;'
          + 'min-width:0 !important;overflow:visible !important}',
        P + '[class*="paint-editor_canvas-controls_"]{overflow-x:auto !important;'
          + 'overflow-y:hidden !important;flex-wrap:nowrap !important;min-width:0 !important;'
          + 'max-width:100% !important;padding-bottom:2px !important;touch-action:pan-x !important}',
        /* #3 底部工具行在 360px 内仍超到 378px：压缩每个按钮内边距与图标尺寸，
           让「转换为位图 / 撤销 / 缩放」一整行完整显示 */
        P + '[class*="paint-editor_canvas-controls_"] button{min-width:0 !important;padding:1px 2px !important}',
        P + '[class*="paint-editor_canvas-controls_"] img, '
          + P + '[class*="paint-editor_canvas-controls_"] svg{width:16px !important;height:16px !important}',
        P + '[class*="paint-editor_canvas-controls_"] > *{flex:0 0 auto !important}',
        P + '.sa-paintEditorZoomControls-wrapper{flex:0 0 auto !important;min-width:0 !important}',
        P + '[class*="sound-editor_"] [class*="row"], '
          + P + '[class*="sound-editor_button-group_"]{overflow-x:auto !important;touch-action:pan-x !important}',
        P + '[class*="asset-panel_wrapper_"]{padding-bottom:2px !important}',
        /* 添加造型/添加声音：原生 .new-buttons 是 absolute + width:100% +
           align-items:center，按钮落在列表正中间还盖住缩略图。改成靠右收进
           素材横条内（64px 大圆压成 44px，不再向上顶进 Tab 条区域挡住查找/舞台） */
        P + '[class*="selector_new-buttons_"]{width:auto !important;left:auto !important;'
          + 'right:6px !important;top:auto !important;bottom:2px !important;'
          + 'align-items:flex-end !important;justify-content:flex-end !important;'
          + 'pointer-events:none !important;z-index:6 !important}',
        P + '[class*="selector_new-buttons_"] > *{pointer-events:auto !important}',
        P + '[class*="selector_new-buttons_"] button{width:44px !important;min-width:44px !important;'
          + 'height:44px !important;min-height:44px !important;max-height:44px !important;box-sizing:border-box}',
        P + '[class*="selector_new-buttons_"] button img{max-width:26px !important;max-height:26px !important}',
        P + '[class*="selector_new-buttons_"]::before{display:none !important}',
        /* 图3：添加造型/声音的「更多方式」列改为向下展开。
           原生 .more-buttons-outer 用 bottom:2.75rem + 负 margin 从主按钮往上长，
           而竖屏下主按钮已在 y≈53，展开的一列会顶到 y<0 冲出屏幕、盖住 Tab/查找框
           （表现为右上角那条从屏顶垂下的红色竖条）。这里翻成 top:44px 从主按钮
           下沿往下排，清掉向上衔接用的负 margin/padding，圆角也从顶部挪到底部。
           ★ 必须保留 overflow-y:hidden：原生靠 .more-buttons{max-height:0} +
           外层裁切实现「默认收起、hover/点击才展开」。若图省事改成 visible，
           max-height:0 的内容会直接溢出 → 不点就整列展开，圆角也因不裁切而失效。
           容器宽度对齐按钮的 44px，避免按钮横向溢出把圆角裁坏或引出滚动条。
           同时放开 new-buttons / selector_wrapper / menu-container 的 overflow 并抬高
           z-index，保证展开的这一列能盖在下方造型编辑器之上、不被父级裁切。
           声音页复用同一个 action-menu 组件，一条规则同时修好。 */
        P + '[class*="action-menu_more-buttons-outer_"]{'
          + 'top:44px !important;bottom:auto !important;'
          + 'margin:0 !important;padding:0 !important;'
          + 'width:44px !important;'
          + 'border-top-left-radius:0 !important;border-top-right-radius:0 !important;'
          + 'border-bottom-left-radius:18px !important;border-bottom-right-radius:18px !important;'
          + 'overflow-y:hidden !important;z-index:80 !important}',
        P + '[class*="action-menu_more-buttons_"]{'
          + 'border-bottom-left-radius:18px !important;border-bottom-right-radius:18px !important}',
        P + '[class*="action-menu_menu-container_"]{overflow:visible !important}',
        P + '[class*="selector_new-buttons_"]{overflow:visible !important;z-index:80 !important}',
        P + '[class*="selector_wrapper_"]{overflow:visible !important;z-index:80 !important}',
        P + '[class*="asset-panel_wrapper_"]{overflow:visible !important}',
        /* 造型顶部工具行（撤销/组合/前后/复制/删除…）在窄屏被裁，允许横向滑动 */
        P + '[class*="paint-editor_editor-container-top_"]{overflow-x:auto !important;'
          + 'overflow-y:hidden !important;flex-wrap:nowrap !important;min-width:0 !important;'
          + 'touch-action:pan-x !important}',
        P + '[class*="paint-editor_editor-container-top_"] > *{flex:0 0 auto !important}',

        /* (8) 造型编辑器：矩形/圆形/线等工具在上，画布在下 */
        P + '[class*="paint-editor_editor-container_"]{min-width:0 !important;padding:6px !important;'
          + 'height:100% !important;box-sizing:border-box}',
        P + '[class*="paint-editor_editor-container-top_"]{flex:0 0 auto !important}',
        P + '[class*="paint-editor_top-align-row_"]{flex-direction:column !important;min-width:0 !important;'
          + 'height:auto !important;flex:1 1 auto !important;padding-top:4px !important}',
        P + '[class*="paint-editor_mode-selector_"]{max-width:none !important;width:100% !important;'
          + 'flex-direction:row !important;flex-wrap:wrap !important;flex:0 0 auto !important}',
        P + '[class*="paint-editor_controls-container_"]{min-width:0 !important;width:100% !important;flex:1 1 auto !important}',
        P + '[class*="paint-editor_canvas-container_"]{min-width:0 !important}',

        /* (9) 声音编辑器：工具/效果在上，波形在下 */
        P + '[class*="sound-editor_editor-container_"]{min-width:0 !important;padding:6px !important;'
          + 'min-height:0 !important;flex:1 1 auto !important;box-sizing:border-box}',
        P + '[class*="sound-editor_row_"]{min-width:0 !important;flex-wrap:wrap !important}',
        P + '[class*="sound-editor_waveform-container_"]{min-width:0 !important;flex:1 1 auto !important}',
        P + '[class*="sound-editor_effects_"]{flex-wrap:wrap !important;justify-content:center !important}',

        /* (10) 查找框与扩展按钮移到顶部 Tab 条内、舞台按钮左侧。
           关键修复一：fixed 元素若只写 bottom（top 留 auto），会与静态位置叠加
           被拉伸成 253×780 的全屏透明层，把分类栏/积木/编程区的触摸全部挡掉
           （真机上表现为「点不动、拖不出」）。必须同时显式 top 与 height。
           关键修复二：fixed 的 right/bottom 相对「布局视口」解析，个别内核下
           该视口与可视区不一致会造成元素飞出屏幕，因此用 JS 写入的
           --nw-vw/--nw-vh（= innerWidth/innerHeight）计算 left/top。 */
        /* 查找框：fixed 定位框架在此，left/width 由 layoutFindBar() 按真实 DOM
           测量写入（下方 fallback 仅在 JS 未跑时兜底）。旧版固定偏移在真机
           字体下会盖住「声音」Tab */
        /* overflow 必须为 visible：搜索结果下拉挂在 .sa-find-bar 内部（DOM 祖先），
           hidden 会把整块下拉裁掉——真机表现为「输入后没反应、搜索没用」。
           胶囊自身内容靠固定 height + input width:100% 约束，不会溢出。 */
        P + '.sa-find-bar{position:fixed !important;top:2px !important;bottom:auto !important;'
          + 'right:auto !important;left:calc(var(--nw-vw,360px) - 168px) !important;'
          + 'width:76px !important;min-width:0 !important;height:36px !important;'
          + 'max-height:36px !important;overflow:visible !important;'
          + 'z-index:60 !important;font-size:12px !important}',
        P + '.sa-find-bar input{min-width:0 !important;width:100% !important;font-size:12px !important}',
        /* 扩展按钮：去掉红色方块图标，改纯文字「扩展」，钉到顶部。
           仅纵向排列生效；横向排列下这些规则不加载，扩展按钮保持原生
           左下角位置（用户明确要求「横向排列左下角换回原来的扩展按钮」）。 */
        /* #2 红框来自「容器」的 1px solid #ff4c4c（button 自身早已 border:0） */
        PV + '[class*="gui_extension-button-container_"]{position:fixed !important;top:2px !important;'
          + 'right:auto !important;left:calc(var(--nw-vw,360px) - 76px) !important;'
          + 'bottom:auto !important;width:32px !important;min-width:0 !important;'
          + 'z-index:60 !important;height:36px !important;background:transparent !important;'
          + 'border:0 !important;outline:0 !important;box-shadow:none !important;padding:0 !important}',
        PV + 'button[class*="gui_extension-button_"]{width:32px !important;height:36px !important;'
          + 'min-width:0 !important;padding:0 !important;margin:0 !important;border:0 !important;'
          + 'border-radius:0 !important;background:transparent !important;box-shadow:none !important;'
          + 'font-size:0 !important;display:flex !important;align-items:center !important;'
          + 'justify-content:center !important}',
        PV + '[class*="gui_extension-button-icon_"]{display:none !important}',
        PV + 'button[class*="gui_extension-button_"]::after{content:"扩展";font-size:12px !important;'
          + 'font-weight:600 !important;color:#ff8c1a !important;white-space:nowrap;line-height:1}',
        /* 书包保留原生位置（代码区底部），功能不丢 */
        /* #3 两个红色圆按钮不再显示；改由工具栏内两个「带下拉菜单」的文字按钮接管，
           下拉项复用原生 action-menu 的按钮（程序化 click，功能零损失） */
        P + '[class*="sprite-selector_add-button_"], '
          + P + '[class*="stage-selector_add-button_"]{display:none !important}',
        P + '.nw-add-btn{display:inline-flex !important;align-items:center !important;'
          + 'justify-content:center !important;height:32px !important;'
          + 'padding:0 2px !important;margin:0 1px !important;flex:0 0 auto !important;'
          + 'border:0 !important;outline:0 !important;background:transparent !important;'
          + 'color:#fff !important;font-size:10px !important;font-weight:600 !important;'
          + 'white-space:nowrap !important;line-height:1 !important;cursor:pointer;'
          + 'border-radius:6px !important}',
        P + '.nw-add-menu{position:fixed !important;z-index:140 !important;'
          + 'bottom:calc(var(--nw-menu-h) + 4px) !important;display:flex !important;'
          + 'flex-direction:column !important;min-width:120px !important;max-height:52vh !important;'
          + 'overflow-y:auto !important;padding:4px !important;margin:0 !important;'
          + 'background:#2f2f2f !important;border:1px solid rgba(255,255,255,.18) !important;'
          + 'border-radius:12px !important;box-shadow:0 4px 18px rgba(0,0,0,.45) !important}',
        P + '.nw-add-menu button{display:block !important;width:100% !important;'
          + 'text-align:left !important;padding:9px 12px !important;margin:0 !important;'
          + 'border:0 !important;background:transparent !important;color:#fff !important;'
          + 'font-size:13px !important;white-space:nowrap !important;cursor:pointer;'
          + 'border-radius:8px !important}',
        /* 纵向排列：Blockly 缩放控件（放大/缩小/等号）移到编程区左下角
           （y 由 JS 按实际布局写入 --nw-zoom-y）。横向排列不套用此规则，
           缩放控件保持原生右下角位置。 */
        PV + '.blocklyZoom{transform:translate(6px,var(--nw-zoom-y)) !important}',
        /* 纵向排列坐标分区：分类列与抽屉压到上方 2/5（高度 --nw-top-h 由 JS
           按 injectionDiv 实际高度写入），代码画布移到下方 3/5 横跨全宽。
           抽屉宽度铺满由 JS 覆盖 flyout.getWidth() 实现。
           图三改版：toolbox 高度不再锁在 flyout 区（内容自适应 + 扩展按钮
           跟随卡片正下方），高度/max-height 移交给下方图三规则；这里只留滚动。 */
        PV + '.blocklyToolboxDiv{overflow-y:auto !important}',
        PV + '.blocklyFlyout{overflow:hidden !important}',
        /* 颜色全部沿用 TurboWarp 主题原生色：深色主题下 toolbox / flyout / 画布
           同为 #111111，浅色主题下同为白系，天然协调。之前硬编码 #f1f2f6 浅灰
           会在深色主题里把上方 2/5 刷成一块刺眼的白膏药（用户反馈「颜色有点问题」）。
           这里只补一条中性半透明分界线区分 2/5 与 3/5，深浅主题都不突兀；
           pointer-events:none 保证不拦拖拽。 */
        PV + '.injectionDiv::after{content:"" !important;position:absolute !important;'
          + 'left:0 !important;right:0 !important;top:var(--nw-top-h,184px) !important;'
          + 'height:1px !important;background:rgba(128,128,128,.5) !important;'
          + 'pointer-events:none !important;z-index:9 !important}',
        /* 触摸命中保障：Blockly 各层明确禁用浏览器手势接管（否则触摸拖动会被
           pointercancel 吃掉，表现为积木拖不出、画布拖不动）。抽屉例外：
           竖排抽屉靠纵向滑动浏览积木（pan-y），向右拖 = 拖出积木 */
        P + '.blocklySvg, ' + P + '.injectionDiv, '
          + P + '.blocklyFlyout, '
          + P + '.blocklyBlockDragSurface, ' + P + '.blocklyMainWorkspaceScrollbar{touch-action:none !important}',
        /* 注意：抽屉不能设 pan-y——那样浏览器会接管纵向手势并发 pointercancel，
           Blockly 的 FlyoutDragger（拖抽屉滚动）就收不到 move 事件；
           滚动完全由 Blockly 内部处理，touch-action 必须是 none */
        /* 防御：竖屏下隐藏「浏览器不受支持」的全屏透明遮罩——它一旦出现会拦下
           整个编辑器的点击（分类点不动、积木拖不出）。桌面/横屏不受影响 */
        P + '[class*="browser-modal_modal-overlay_"]{display:none !important}',

        /* (11) 扩展库：分类横向滑动、搜索框固定；卡片由单列大图改为一行两列。
           根因：.featured-item 是 flex-basis:300px（360px 屏只放得下 1 个），
           .tag-wrapper 是 flex-wrap:wrap + overflow:hidden（分类换行后被裁）。 */
        P + '[class*="library_filter-bar_"]{flex-wrap:nowrap !important;'
          + 'overflow:hidden !important;padding:0 8px !important;height:56px !important;'
          + 'min-height:0 !important;width:var(--nw-vw,360px) !important;'
          + 'max-width:var(--nw-vw,360px) !important;box-sizing:border-box !important}',
        P + '[class*="library_filter_"]{flex:0 0 108px !important;width:108px !important;'
          + 'min-width:0 !important;margin-right:6px !important}',
        P + '[class*="library_filter-input_"]{width:100% !important;min-width:0 !important;'
          + 'font-size:12px !important}',
        P + '[class*="library_divider_"]{flex:0 0 1px !important;margin-right:6px !important}',
        P + '[class*="library_tag-wrapper_"]{flex:1 1 auto !important;min-width:0 !important;'
          + 'width:auto !important;max-width:calc(var(--nw-vw,360px) - 140px) !important;'
          + 'flex-wrap:nowrap !important;overflow-x:auto !important;overflow-y:hidden !important;'
          + 'height:auto !important;align-items:center !important;touch-action:pan-x !important}',
        P + '[class*="tag-button_tag-button_"]{flex:0 0 auto !important;'
          + 'white-space:nowrap !important;margin-right:6px !important}',
        P + '[class*="library_library-scroll-grid_"]{padding:6px !important;'
          + 'justify-content:flex-start !important;align-content:flex-start !important;'
          + 'width:var(--nw-vw,360px) !important;max-width:var(--nw-vw,360px) !important;'
          + 'box-sizing:border-box !important}',
        /* 两个卡片 + 各自 5px 外边距 + 容器 6px padding 需 <= 360，故取 50%-16px */
        P + '[class*="library-item_featured-item_"]{flex-basis:calc(50% - 16px) !important;'
          + 'max-width:none !important;min-width:0 !important;margin:5px !important;'
          + 'height:auto !important;min-height:0 !important;border-radius:14px !important;'
          + 'align-self:flex-start !important}',
        P + '[class*="library-item_featured-image_"]{aspect-ratio:1.5 !important;'
          + 'height:auto !important}',
        P + '[class*="library-item_featured-text_"]{width:100% !important;'
          + 'padding:6px 4px !important;text-align:center !important;box-sizing:border-box}',
        P + '[class*="library-item_featured-extension-text_"]{text-align:center !important;'
          + 'padding:6px 4px !important;width:100% !important;box-sizing:border-box}',
        P + '[class*="library-item_library-item-name_"]{width:100% !important;font-size:12px !important}',
        P + '[class*="library-item_featured-description_"]{font-size:11px !important;'
          + 'padding:0 2px !important;overflow:hidden !important;display:-webkit-box !important;'
          + '-webkit-line-clamp:2 !important;-webkit-box-orient:vertical !important}',

        /* (11b) 素材库（选择一个角色 / 背景 / 造型 / 声音）：一行三个。
           原生 .library-item 是 flex-basis:160px + margin:8px + height:160px，
           360px 屏只能塞 2 个；这里改为三列并等比缩小卡片内部元素。
           注意排除扩展库的 featured-item / library-item-extension（保持两列不动）。 */
        P + '[class*="library_library-scroll-grid_"]{padding:4px !important;'
          + 'flex-direction:row !important;flex-wrap:wrap !important;'
          + 'justify-content:flex-start !important;align-content:flex-start !important}',
        P + '[class*="library-item_library-item_"]:not([class*="featured-item_"])'
          + ':not([class*="library-item-extension_"]){'
          + 'flex:0 0 calc(33.333% - 16px) !important;'
          + 'max-width:none !important;min-width:0 !important;'
          + 'height:auto !important;min-height:0 !important;'
          + 'margin:4px !important;padding:6px 4px !important;'
          + 'border-radius:12px !important;box-sizing:border-box !important;'
          + 'overflow:hidden !important;align-self:flex-start !important}',
        P + '[class*="library-item_library-item-image-container-wrapper_"]{'
          + 'width:100% !important;height:72px !important;min-height:0 !important;'
          + 'display:flex !important;align-items:center !important;justify-content:center !important}',
        P + '[class*="library-item_library-item-image-container_"]{'
          + 'position:relative !important;width:100% !important;height:72px !important;'
          + 'display:flex !important;align-items:center !important;justify-content:center !important}',
        P + '[class*="library-item_library-item-image_"]{'
          + 'max-width:100% !important;max-height:70px !important;'
          + 'width:auto !important;height:auto !important;'
          + 'border-radius:0 !important;box-shadow:none !important;'
          + 'object-fit:contain !important}',
        P + '[class*="library-item_library-item-name_"]{'
          + 'width:100% !important;font-size:10px !important;line-height:14px !important;'
          + 'margin:3px 0 0 !important;overflow:hidden !important;'
          + 'text-overflow:ellipsis !important;white-space:nowrap !important}',
        P + '[class*="library-item_favorite-container_"]{'
          + 'top:2px !important;left:2px !important;width:18px !important;height:18px !important}',
        P + '[class*="library-item_favorite-icon_"]{width:16px !important;height:16px !important}',
        P + '[class*="play-button_play-button_"]{width:28px !important;height:28px !important;'
          + 'min-width:0 !important;min-height:0 !important;flex:0 0 28px !important}',
        P + '[class*="play-button_play-button_"] img, '
          + P + '[class*="play-button_play-button_"] svg{width:16px !important;height:16px !important}',

        /* 兜底：某些皮肤/语言下主菜单过宽会把两个添加按钮挤出屏幕，此时钉到
           工具栏右端保证始终可点；背景保持透明（用户不要彩色底） */
        'html.' + CLS + '.nw-add-fixed .nw-add-btn{position:fixed !important;'
          + 'top:calc(var(--nw-vh,780px) - 39px) !important;z-index:82 !important;'
          + 'background:transparent !important;padding:0 6px !important}',
        'html.' + CLS + '.nw-add-fixed .nw-add-1{left:calc(var(--nw-vw,360px) - 100px) !important}',
        'html.' + CLS + '.nw-add-fixed .nw-add-2{left:calc(var(--nw-vw,360px) - 52px) !important}',
        'html.' + CLS + '.nw-add-fixed [class*="menu-bar_main-menu_"]{padding-right:104px !important}',

        /* #6 造型/声音页不显示扩展按钮（仅代码页显示），空出的宽度让查找框变长
           （查找框实际 left/width 由 layoutFindBar() 测量写入，自动利用该空间） */
        'html.' + CLS + '.nw-no-ext [class*="gui_extension-button-container_"]{display:none !important}',

        /* 横屏：新增的舞台按钮 / 工具栏添加按钮必须消失（其余规则已由 html.nw-portrait 限定） */
        'html:not(.' + CLS + ') .nw-stage-btn{display:none !important}',
        'html:not(.' + CLS + ') .nw-add-btn, html:not(.' + CLS + ') .nw-add-menu{display:none !important}',
        /* 竖屏专属浮层（智能舞台预览 / 属性滑动轴）在横屏原版 UI 下不得露出 */
        'html:not(.' + CLS + ') .nw-smart-stage, html:not(.' + CLS + ') .nw-jog-pop{display:none !important}',

        /* ---- 横屏虚拟视口：触屏/安全区/字号补偿 ----
           虚拟视口把 1024×640 桌面布局整体缩小 ~0.6 倍塞进手机：
           - 高频 UI 文字与触控高度按 1/缩放比例放大，落到屏幕 ≈12-14px；
           - 安全区由 Java 下发的 --nw-saf-*（已换算为页面 px）避让状态栏
             （顶部）、摄像头挖孔（左右短边）与手势条（底部）；
           - 积木区/调色板字号由 JS fitBlockly 补偿。
           平板等 scale=1 的横屏（无 nw-landscape-fit）与竖屏不受影响。 ---- */
        'html.' + LSCLS + '{overscroll-behavior:none !important;'
          + '-webkit-text-size-adjust:100% !important;text-size-adjust:100% !important}',
        'html.' + LSCLS + ' #app{box-sizing:border-box !important;'
          + 'padding:var(--nw-saf-top,0px) var(--nw-saf-right,0px) var(--nw-saf-bottom,0px) var(--nw-saf-left,0px) !important}',
        'html.' + LSFIT + ' [class*="menu-bar_menu-bar_"]{height:60px !important}',
        'html.' + LSFIT + ' [class*="menu-bar_menu-bar-item_"]{font-size:20px !important;height:44px !important}',
        'html.' + LSFIT + ' [class*="gui_tab_"]{font-size:20px !important;height:56px !important}',
        'html.' + LSFIT + ' .blocklyToolboxDiv{width:84px !important}',
        'html.' + LSFIT + ' .scratchCategoryMenu{width:84px !important}',
        'html.' + LSFIT + ' .scratchCategoryMenuItem{width:100% !important}',
        'html.' + LSFIT + ' .scratchCategoryMenuItemLabel{font-size:17px !important}',
        'html.' + LSFIT + ' [class*="sprite-info_sprite-info_"]{font-size:17px !important}',
        /* Blockly 右键菜单（widget div）同样补偿 */
        'html.' + LSFIT + ' .blocklyWidgetDiv .blocklyMenu{font-size:20px !important}',
        'html.' + LSFIT + ' .blocklyWidgetDiv .goog-menuitem{font-size:20px !important}',
        /* 横屏触屏：设置菜单二级菜单原生只靠 :hover 展开，触屏点不开。
           首次触摸后 html 带 nw-touch，JS 打上 data-nw-expanded 即按原生
           位置（触发项右侧）显示；鼠标/触控板设备不命中，保留 hover 原样 */
        'html.' + LSCLS + '.nw-touch [class*="menu_menu-item_"]:not([data-nw-expanded="1"]) > [class*="menu_submenu_"]{'
          + 'display:none !important}',
        'html.' + LSCLS + '.nw-touch [data-nw-expanded="1"] > [class*="menu_submenu_"]{display:block !important}',
        'html.' + LSCLS + '.nw-touch [data-nw-expanded="1"]{background:rgba(128,128,128,.18) !important}',
        /* 横屏触屏角色列表：长按进入拖动换位时的高亮（与竖屏同款） */
        'html.' + LSCLS + ' [class*="sprite-selector_sprite-wrapper_"].nw-lp-armed{filter:brightness(1.3) !important}',

        /* ================================================================
           (12) 图一重设计覆盖层（用户手绘设计稿）——只改视觉，不动布局引擎
             · 页面纯黑底，积木面板 / 代码区为悬浮圆角卡片（间隙由 flyout JS
               patch 提供，圆角由 clip-path 裁出）
             · 顶部：胶囊分段 Tab（无图标无下划线）+ 🔍搜索胶囊 + 舞台胶囊
             · 分类列：大圆点 + 小字、透明背景
             · 书包并入卡片语言；属性栏重排（显示/隐藏移到最后）
             · 底部工具栏圆角灰条；扩展按钮改蓝色圆形、钉在积木卡片左下
           ================================================================ */
        /* 主题变量：深色 = 图一配色；浅色 = Apple 灰白对应
           --nw-pill：tab 组底 / 搜索框 / 舞台按钮共享的中灰（图三）
           --nw-pill-active：选中 tab 的内缩深灰胶囊（图三，高度小于组底）
           定义在 html 上（不限竖屏）：横屏原版 UI 下 NeoWarp 自有浮窗
           （AI/待办/项目分析/协作聊天）仍用同一套配色变量 */
        'html{--nw-bg:#000;--nw-card:#232326;--nw-card2:#2e2e33;--nw-pill:#3a3a40;'
          + '--nw-pill-active:#2b2b31;--nw-text:#fff;--nw-dim:rgba(255,255,255,.62);'
          + '--nw-line:rgba(255,255,255,.09);--nw-zoom:#3a3a40}',
        'html[data-nw-ui="light"]{--nw-bg:#f2f2f7;--nw-card:#fff;--nw-card2:#fff;'
          + '--nw-pill:#e7e7ec;--nw-pill-active:#ffffff;--nw-text:#111;'
          + '--nw-dim:rgba(60,60,67,.55);--nw-line:rgba(0,0,0,.09);--nw-zoom:#d5d5dc}',

        /* 页面底色 + 各容器透明化（卡片自带底色） */
        P + '[class*="gui_page-wrapper_"], ' + P + '[class*="gui_body-wrapper_"], '
          + P + '[class*="gui_editor-wrapper_"], ' + P + '[class*="gui_flex-wrapper_"], '
          + P + '[class*="gui_tab-panel_"], ' + P + '[class*="gui_stage-and-target-wrapper_"], '
          + P + '[class*="gui_target-wrapper_"], ' + P + '[class*="target-pane_target-pane_"], '
          + P + '[class*="gui_blocks-wrapper_"], ' + P + '[class*="blocks_blocks_"], '
          + P + '[class*="injectionDiv"], ' + P + '.blocklySvg, '
          /* 注释气泡的 foreignObject 内也是一个 <body>（.scratchCommentBody），
             必须排除：否则被强制成 nw-bg 深色盖住淡黄底，注释变纯黑看不见 */
          + P + 'body:not(.scratchCommentBody){'
          + 'background:var(--nw-bg) !important}',

        /* ---- 顶部 Tab 条：胶囊分段控件（图三）----
           三个 tab 共享一块中灰胶囊底（::before）；选中的 tab 是内缩的
           深灰胶囊——高度 28px 小于组底 34px（上下各缩 3px），文字白色；
           tab 区左右各留 16px，组底左右各留 6px，视觉与图三一致。
           搜索框/舞台按钮是 tab-list 的 fixed 子元素，不能给 ul 整体上背景 */
        P + '[class*="gui_tab-list_"]{background:transparent !important;'
          + 'padding:0 calc(var(--nw-vw,360px) * 0.46 + 16px) 0 16px !important;gap:6px !important}',
        P + '[class*="gui_tab-list_"]::before{content:"" !important;'
          + 'position:absolute !important;left:6px !important;top:4px !important;'
          + 'height:34px !important;width:calc(100% - var(--nw-vw,360px) * 0.46 - 12px) !important;'
          + 'border-radius:17px !important;background:var(--nw-pill) !important;z-index:0 !important}',
        /* 选中胶囊 = 独立滑动指示器（::after）：切换选项时深色圆角矩形
           以非线性缓动滑到目标 tab，而不是各自生灭（图三效果 + 过渡动画）。
           位置由 JS 写 --nw-ind-x / --nw-ind-w（MutationObserver 盯 class）；
           tab 自身只改文字色。::after 绘制在组底（::before）之上、文字之下 */
        P + '[class*="gui_tab-list_"]::after{content:"" !important;'
          + 'position:absolute !important;left:var(--nw-ind-x, 16px) !important;'
          + 'top:7px !important;width:var(--nw-ind-w, 72px) !important;height:28px !important;'
          + 'border-radius:14px !important;background:var(--nw-pill-active) !important;'
          + 'z-index:0 !important;'
          + 'transition:left .28s cubic-bezier(.3,.7,.25,1), width .28s cubic-bezier(.3,.7,.25,1) !important}',
        /* tab 图标（Scratch logo / 画笔 / 喇叭）按图一移除，纯文字 */
        P + '[class*="gui_tab_"] img{display:none !important}',
        P + '.react-tabs__tab, ' + P + '[class*="gui_tab_"]{'
          + 'flex:1 1 0 !important;height:28px !important;line-height:28px !important;'
          + 'margin:0 !important;padding:0 4px !important;'
          + 'position:relative !important;z-index:1 !important;'
          + 'background:transparent !important;color:var(--nw-text) !important;'
          + 'font-size:13px !important;font-weight:600 !important;text-align:center !important;'
          + 'border-radius:14px !important;border:0 !important;border-bottom:0 !important;}',
        /* 选中态：文字保持白色，底色交给滑动指示器 */
        P + '.react-tabs__tab--selected, ' + P + '[class*="gui_is-selected_gYgGm"]{'
          + 'background:transparent !important;color:var(--nw-text) !important;'
          + 'border-bottom:0 !important}',
        P + '.react-tabs__tab--selected:hover{background:transparent !important}',
        P + '.react-tabs__tab:hover{background:transparent !important;color:var(--nw-text) !important}',

        /* 舞台按钮：与 tab 组等高（34px）的中灰胶囊 */
        P + '.nw-stage-btn{left:auto !important;right:6px !important;top:4px !important;'
          + 'width:44px !important;height:34px !important;line-height:34px !important;'
          + 'border-radius:17px !important;background:var(--nw-pill) !important;'
          + 'color:var(--nw-text) !important;font-size:13px !important;font-weight:600 !important}',

        /* 查找框：🔍 搜索胶囊（位置由 layoutFindBar 动态测量写入）
           图三：深灰底白字（与 tab 胶囊组同色），浅色主题自动切浅灰黑字 */
        P + '.sa-find-bar{background:var(--nw-pill) !important;'
          + 'border-radius:16px !important;border:0 !important;box-shadow:none !important;'
          + 'margin:0 !important;align-items:center !important;'
          + 'padding:0 10px 0 30px !important;'
          + 'background-image:url("data:image/svg+xml;utf8,<svg xmlns=\'http://www.w3.org/2000/svg\' width=\'14\' height=\'14\' viewBox=\'0 0 24 24\' fill=\'none\' stroke=\'%23ffffff\' stroke-width=\'2.4\' stroke-linecap=\'round\'><circle cx=\'10.5\' cy=\'10.5\' r=\'6.5\'/><line x1=\'15.5\' y1=\'15.5\' x2=\'20\' y2=\'20\'/></svg>") !important;'
          + 'background-repeat:no-repeat !important;background-position:9px center !important}',
        P0 + '[data-nw-ui="light"] .sa-find-bar{'
          + 'background-image:url("data:image/svg+xml;utf8,<svg xmlns=\'http://www.w3.org/2000/svg\' width=\'14\' height=\'14\' viewBox=\'0 0 24 24\' fill=\'none\' stroke=\'%23111111\' stroke-width=\'2.4\' stroke-linecap=\'round\'><circle cx=\'10.5\' cy=\'10.5\' r=\'6.5\'/><line x1=\'15.5\' y1=\'15.5\' x2=\'20\' y2=\'20\'/></svg>") !important}',
        /* 「搜索」垂直居中根因：SA 原生把 label 相对 wrapper 上移（负偏移），
           36px 的 input 顶出胶囊。整条链 flex + 等高对齐后文字必然居中；
           input line-height 与高度一致，杜绝字体 fallback 基线漂移 */
        P + '.sa-find-wrapper{display:flex !important;flex:1 1 auto !important;'
          + 'width:auto !important;height:34px !important;min-height:34px !important;'
          + 'align-items:center !important;margin:0 !important;padding:0 !important}',
        P + '.sa-find-bar [class*="sa-find-dropdown-out"]{display:flex !important;'
          + 'flex:1 1 auto !important;width:auto !important;height:34px !important;'
          + 'min-height:34px !important;align-items:center !important;'
          + 'position:relative !important;top:0 !important;'
          + 'background:transparent !important;'
          + 'border:0 !important;outline:0 !important;'
          + 'border-radius:16px !important;box-shadow:none !important;'
          + 'padding:0 !important;margin:0 !important}',
        /* 聚焦时 SA 原生给 label 画 1px outline——搜索框内那圈椭圆边框的来源 */
        P + '.sa-find-bar [class*="sa-find-dropdown-out"]:focus-within{outline:0 !important;border:0 !important}',
        P + '.sa-find-bar input{background:transparent !important;border:0 !important;'
          + 'border-radius:16px !important;box-shadow:none !important;outline:0 !important;'
          + 'flex:1 1 auto !important;width:100% !important;min-width:0 !important;'
          + 'height:34px !important;line-height:34px !important;padding:0 !important;'
          + 'margin:0 !important;'
          + 'color:var(--nw-text) !important;font-size:12px !important}',
        /* focus 直角修复：TW input-form 聚焦时 4px 圆角 + 紫边框 + 外发光，
           在 16px 胶囊里形成「圆角套直角」；聚焦态保持纯胶囊 */
        P + '.sa-find-bar input:focus{border:0 !important;box-shadow:none !important;'
          + 'outline:0 !important;background:transparent !important;border-radius:16px !important}',
        P + '.sa-find-bar input::placeholder{color:var(--nw-dim) !important;font-weight:600}',
        /* 内部 wrapper / 下拉容器也统一胶囊化，杜绝任何直角层露出；
           label 的原生 4px padding 会把 input 顶出胶囊底部（文字偏下的根因） */
        P + '.sa-find-bar [class*="sa-find-dropdown-out"]{background:transparent !important;'
          + 'border:0 !important;border-radius:16px !important;box-shadow:none !important;'
          + 'padding:0 !important;margin:0 !important}',
        /* 查找下拉面板：胶囊外挂圆角卡片（:not 排除内部的 -out wrapper，
           避免 [class*=] 前缀匹配把 wrapper 又铺上卡片底色） */
        P + '.sa-find-bar [class*="sa-find-dropdown"]:not([class*="-out"]){'
          + 'border-radius:14px !important;overflow:hidden !important;'
          + 'background:var(--nw-card) !important;border:1px solid var(--nw-line) !important;'
          + 'box-shadow:0 10px 30px rgba(0,0,0,.4) !important}',
        /* 下拉面板挂在胶囊正下方（label 已 flex 化，ul 须绝对定位防挤占）。
           搜索框在顶部靠右，left:0 向右展开 min220px 会溢出窄屏；改 right:0
           让它向左展开、右缘对齐胶囊，窄屏也完整可见可点。 */
        P + '.sa-find-bar ul[class*="sa-find-dropdown"]{position:absolute !important;'
          + 'left:auto !important;right:0 !important;top:calc(100% + 4px) !important;'
          + 'min-width:200px !important;max-width:calc(var(--nw-vw,360px) - 24px) !important;'
          + 'z-index:80 !important}',
        /* 查找下拉面板配色 */
        P + '.sa-find-bar [class*="find-bar_find-button_"]{background:transparent !important}',

        /* ---- 积木分类列：圆角背景卡片 + 紧凑纵向排列（图二/图三）----
           卡片与扩展按钮整体收进积木面板（flyout）高度内（--nw-tb-avail
           由 layoutToolbox 按 flyout 底缘计算），分类多时卡片内部上下滚动；
           Blockly 只用 toolbox 的 DOM 做视觉/点击，坐标计算走我们 patch 的
           getMetrics（toolboxWidth/toolboxHeight 均为固定值），改高安全 */
        P + '.blocklyToolboxDiv{background:var(--nw-card) !important;'
          + 'border-right:0 !important;box-shadow:none !important;'
          + 'border-radius:18px !important;height:auto !important;'
          + 'max-height:var(--nw-tb-avail, 244px) !important;top:8px !important;'
          + 'left:7px !important;width:52px !important;'
          + 'padding:4px 0 6px !important;box-sizing:border-box !important;'
          + 'overflow-y:auto !important;overflow-x:hidden !important;'
          + '-webkit-overflow-scrolling:touch !important;scrollbar-width:none !important}',
        P + '.blocklyToolboxDiv::-webkit-scrollbar{display:none !important}',
        P + '.scratchCategoryMenu, .scratchCategoryMenuRow{background:transparent !important;'
          + 'width:100% !important;box-sizing:border-box !important}',
        /* TW 原生把 menu/row/item 写死 60px 宽，卡片只有 52px——内容整体
           偏右 4px 且右缘被裁（真机上看起来「歪」）。强制跟随卡片宽度 */
        P + '.scratchCategoryMenuItem{background:transparent !important;'
          + 'width:100% !important;box-sizing:border-box !important;'
          + 'padding:1px 0 2px !important;font-size:10px !important;line-height:13px !important;'
          + 'color:var(--nw-text) !important;font-weight:600 !important;gap:2px !important}',
        P + '.scratchCategoryMenuItem .scratchCategoryItemIcon, '
          + P + '.scratchCategoryMenuItem .scratchCategoryItemBubble{'
          + 'width:18px !important;height:18px !important}',
        P + '.scratchCategoryMenuItem.categorySelected{background:transparent !important}',
        P + '.scratchCategoryMenuItem.categorySelected .scratchCategoryMenuItemLabel{'
          + 'color:var(--nw-text) !important;font-weight:700 !important}',
        /* 图二：所有分类名白色（选中的加重），不再灰显 */
        P + '.scratchCategoryMenuItemLabel{color:var(--nw-text) !important;font-weight:600 !important}',

        /* ---- 积木面板 / 代码区：圆角卡片 ----
           mainBackground rect 是 100%×100% 盖满 injectionDiv（含分类列背后）：
           纵向排列下用 clip-path 裁掉上半（--nw-top-h），只留代码区卡片；
           横向排列（左右分区）保持整块底色不裁，避免左上角露黑。
           flyout 位置与间隙由 JS patch（x=68,y=8,h=topH-16），SVG path 裁圆角用 clip-path。 */
        P + '.blocklyFlyoutBackground{fill:var(--nw-card) !important;stroke:none !important}',
        PV + '.blocklyFlyoutBackground{clip-path:inset(0 round 16px) !important}',
        P + '.blocklyMainBackground{fill:var(--nw-card) !important;stroke:none !important}',
        /* 代码区卡片左右各留 12px 黑色边距（图一精致感）；只裁视觉，
           拖拽交互区域不变，边缘 12px 内放积木时压在黑底上，影响极小 */
        PV + '.blocklyMainBackground{clip-path:inset(var(--nw-top-h,184px) 12px 0 12px round 16px) !important}',
        /* 积木面板滚动条淡化 */
        P + '.blocklyFlyoutScrollbar{display:none !important}',
        /* workspace 滚动条圆角淡灰 */
        P + '.blocklyMainWorkspaceScrollbar .blocklyScrollbarHandle{'
          + 'fill:rgba(128,128,128,.28) !important;stroke:none !important;rx:4px !important}',
        /* 原 2/5 分界线退役：卡片间隙已区分上下区域 */
        PV + '.injectionDiv::after{display:none !important}',
        PV + '.blocklyToolboxDiv{padding-bottom:6px !important}',

        /* ---- 书包：header 独立胶囊 + 展开列表独立卡片 ----
           图一反馈「圆角套圆角不好看」的根因：container 与 header 各有一层
           17px 圆角背景，两层胶囊不完全重合时露出双层边缘。
           现在 container 透明，收起时只有 header 自己的 34px 胶囊；
           TW 展开机制仍是「往容器里追加 backpackList div」——容器保持
           height:auto 放行，列表以独立圆角卡片出现在下方并播放展开动画
           （max-height 0→150 撑开 + 淡入下移，handleToggle 同步 resize 画布）。 */
        P + '[class*="backpack_backpack-container_"]{'
          + 'margin:6px 10px 2px !important;height:auto !important;min-height:34px !important;'
          + 'background:transparent !important;border-radius:17px !important;'
          + 'box-sizing:border-box !important}',
        P + '[class*="backpack_backpack-header_"]{background:var(--nw-card) !important;'
          + 'height:34px !important;min-height:34px !important;box-sizing:border-box !important;'
          + 'padding:0 !important;border-radius:17px !important}',
        P + '[class*="backpack_backpack-header_"] span{'
          + 'color:var(--nw-text) !important;font-size:13px !important;font-weight:600 !important;'
          + 'line-height:34px !important}',
        /* 展开的横向列表：独立圆角卡片 + 展开过渡动画 */
        P + '[class*="backpack_backpack-list_"]{'
          + 'background:var(--nw-card) !important;border:0 !important;'
          + 'min-height:80px !important;max-height:150px !important;'
          + 'border-radius:14px !important;margin-top:4px !important;'
          + 'overflow:hidden !important;'
          + 'animation:nwBpOpen .3s cubic-bezier(.25,.8,.3,1) !important}',
        '@keyframes nwBpOpen{from{max-height:0;opacity:0;transform:translateY(-6px)}'
          + '60%{opacity:1}to{max-height:150px;opacity:1;transform:none}}',
        P + '[class*="backpack_status-message_"], ' + P + '[class*="backpack_error-message_"]{'
          + 'color:var(--nw-dim) !important;font-size:12px !important}',
        /* 「更多」按钮：--nw-pill 已提亮为 tab 组底色，这里用卡片灰保持对比 */
        P + '[class*="backpack_more_"]{background:var(--nw-card2) !important;'
          + 'color:var(--nw-text) !important;border-radius:12px !important}',

        /* ---- 智能显示舞台：覆盖代码区的实时舞台预览浮层 ----
           fixed 定位由 JS 按 injectionDiv 矩形写入；平时 display:none，
           点 x/y/大小/方向 输入框时加 .nw-smart-stage-show 显示。 */
        /* z-index 必须高于分类栏(80)/扩展按钮(60)/属性栏，低于添加菜单(140)、
           下拉(150)——否则这些元素会错误地浮在舞台预览上面。 */
        P + '.nw-smart-stage{display:none !important;position:fixed !important;'
          + 'z-index:100 !important;flex-direction:column !important;'
          + 'border-radius:16px !important;overflow:hidden !important;'
          + 'background:var(--nw-card) !important;'
          + 'box-shadow:0 8px 30px rgba(0,0,0,.5) !important;'
          + 'border:1px solid var(--nw-line) !important}',
        P + '.nw-smart-stage.nw-smart-stage-show{display:flex !important}',
        PX + '.nw-smart-stage-bar{flex:0 0 auto !important;display:flex !important;'
          + 'align-items:center !important;justify-content:space-between !important;'
          + 'height:34px !important;padding:0 10px !important;box-sizing:border-box !important;'
          + 'background:var(--nw-card2) !important}',
        PX + '.nw-smart-stage-bar span{color:var(--nw-dim) !important;'
          + 'font-size:12px !important;font-weight:600 !important}',
        PX + '.nw-smart-stage-close{position:static !important;'
          + 'border:0 !important;outline:0 !important;'
          + 'background:var(--nw-pill) !important;color:var(--nw-text) !important;'
          + 'font-size:11px !important;font-weight:600 !important;'
          + 'height:24px !important;padding:0 10px !important;'
          + 'border-radius:12px !important;cursor:pointer !important;'
          + 'white-space:nowrap !important}',
        P + '.nw-smart-stage-canvas{flex:1 1 auto !important;min-height:0 !important;'
          + 'display:flex !important;align-items:center !important;justify-content:center !important;'
          + 'background:var(--nw-bg) !important}',
        P + '.nw-smart-stage-canvas img{display:block !important;'
          + 'max-width:100% !important;max-height:100% !important;'
          + 'object-fit:contain !important}',

        /* ---- 协作聊天浮层：完整复刻协作窗口的聊天视图 ----
           标题栏复用智能舞台样式（可拖动），房间栏含成员/结束按钮，
           消息区+成员侧栏，输入区含字数统计，右下角缩放手柄。 */
        PX + '.nw-collab-pop{display:none !important;position:fixed !important;'
          + 'z-index:110 !important;flex-direction:column !important;'
          + 'border-radius:16px !important;overflow:hidden !important;'
          + 'background:var(--nw-card) !important;'
          + 'box-shadow:0 8px 30px rgba(0,0,0,.55) !important;'
          + 'border:1px solid var(--nw-line) !important}',
        PX + '.nw-collab-pop.nw-collab-pop-show{display:flex !important}',
        /* 标题栏：复用智能舞台 bar 样式 + 可拖动光标 */
        PX + '.nw-collab-pop .nw-smart-stage-bar{cursor:move !important;'
          + 'user-select:none !important;touch-action:none !important}',
        /* 房间信息栏 */
        PX + '.nw-collab-room{flex:0 0 auto !important;display:flex !important;'
          + 'align-items:center !important;gap:8px !important;padding:8px 10px !important;'
          + 'box-sizing:border-box !important;background:var(--nw-card) !important;'
          + 'border-bottom:1px solid var(--nw-line) !important}',
        PX + '.nw-collab-avatar{flex:0 0 auto !important;width:34px !important;height:34px !important;'
          + 'border-radius:50% !important;background:var(--nw-pill) !important;'
          + 'display:flex !important;align-items:center !important;justify-content:center !important;'
          + 'font-size:19px !important;line-height:1 !important}',
        PX + '.nw-collab-room-main{flex:1 1 auto !important;min-width:0 !important}',
        PX + '.nw-collab-title{color:var(--nw-text) !important;font-size:13px !important;'
          + 'font-weight:700 !important;overflow:hidden !important;'
          + 'text-overflow:ellipsis !important;white-space:nowrap !important}',
        PX + '.nw-collab-status{display:flex !important;align-items:center !important;gap:5px !important;'
          + 'margin-top:2px !important;font-size:10px !important;color:var(--nw-dim) !important}',
        PX + '.nw-collab-dot{flex:0 0 auto !important;width:6px !important;height:6px !important;'
          + 'border-radius:50% !important;background:#34C759 !important}',
        PX + '.nw-collab-dot.nw-collab-offline{background:var(--nw-dim) !important}',
        PX + '.nw-collab-role{flex:0 0 auto !important;padding:1px 6px !important;'
          + 'border-radius:8px !important;background:rgba(0,122,255,.18) !important;'
          + 'color:#0A84FF !important;font-size:9px !important;font-weight:700 !important}',
        /* 房间栏图标按钮 */
        PX + '.nw-collab-iconbtn{flex:0 0 auto !important;width:30px !important;height:30px !important;'
          + 'display:flex !important;align-items:center !important;justify-content:center !important;'
          + 'border:0 !important;border-radius:9px !important;background:var(--nw-pill) !important;'
          + 'color:var(--nw-text) !important;cursor:pointer !important;position:relative !important}',
        PX + '.nw-collab-iconbtn svg{width:17px !important;height:17px !important;'
          + 'fill:none !important;stroke:currentColor !important;stroke-width:2 !important;'
          + 'stroke-linecap:round !important;stroke-linejoin:round !important}',
        PX + '.nw-collab-iconbtn.nw-collab-leave{color:#FF453A !important}',
        PX + '.nw-collab-iconbtn:disabled{opacity:.4 !important}',
        /* 成员未读红点 */
        PX + '.nw-collab-badge{position:absolute !important;top:-3px !important;right:-3px !important;'
          + 'min-width:14px !important;height:14px !important;padding:0 3px !important;'
          + 'box-sizing:border-box !important;border-radius:7px !important;background:#FF3B30 !important;'
          + 'color:#fff !important;font-size:9px !important;font-weight:700 !important;'
          + 'line-height:14px !important;text-align:center !important}',
        /* 主体：消息 + 成员侧栏 */
        PX + '.nw-collab-main{flex:1 1 auto !important;min-height:0 !important;'
          + 'display:flex !important;position:relative !important;overflow:hidden !important}',
        PX + '.nw-collab-msgs{flex:1 1 auto !important;min-width:0 !important;min-height:0 !important;'
          + 'overflow-y:auto !important;padding:8px 10px !important;'
          + 'background:var(--nw-bg) !important;box-sizing:border-box !important}',
        PX + '.nw-collab-row{display:flex !important;flex-direction:column !important;'
          + 'max-width:86% !important;margin:0 0 9px !important}',
        PX + '.nw-collab-row.nw-collab-self{align-items:flex-end !important;margin-left:auto !important}',
        PX + '.nw-collab-from{color:var(--nw-dim) !important;font-size:10px !important;'
          + 'margin:0 4px 3px !important;max-width:100% !important;'
          + 'overflow:hidden !important;text-overflow:ellipsis !important;white-space:nowrap !important}',
        PX + '.nw-collab-from b{font-weight:600 !important;margin-right:4px !important}',
        PX + '.nw-collab-bubble{max-width:100% !important;padding:7px 10px !important;'
          + 'border-radius:12px !important;background:var(--nw-card2) !important;'
          + 'color:var(--nw-text) !important;font-size:12px !important;line-height:1.45 !important;'
          + 'word-break:break-word !important;white-space:pre-wrap !important}',
        PX + '.nw-collab-row.nw-collab-self .nw-collab-bubble{'
          + 'background:#0A84FF !important;color:#fff !important}',
        PX + '.nw-collab-time{color:var(--nw-dim) !important;font-size:9px !important;'
          + 'margin:3px 4px 0 !important}',
        PX + '.nw-collab-row.nw-collab-self .nw-collab-time{text-align:right !important}',
        PX + '.nw-collab-sys{color:var(--nw-dim) !important;font-size:11px !important;'
          + 'text-align:center !important;margin:2px 0 10px !important}',
        /* 成员侧栏（右侧滑入） */
        PX + '.nw-collab-members{position:absolute !important;top:0 !important;right:0 !important;'
          + 'bottom:0 !important;width:172px !important;max-width:78% !important;'
          + 'display:flex !important;flex-direction:column !important;'
          + 'background:var(--nw-card) !important;border-left:1px solid var(--nw-line) !important;'
          + 'box-shadow:-6px 0 18px rgba(0,0,0,.25) !important;'
          + 'transform:translateX(100%) !important;transition:transform .2s ease !important;'
          + 'z-index:2 !important}',
        PX + '.nw-collab-members.nw-collab-members-open{transform:translateX(0) !important}',
        PX + '.nw-collab-members-head{flex:0 0 auto !important;display:flex !important;'
          + 'align-items:center !important;justify-content:space-between !important;'
          + 'padding:8px 10px !important;border-bottom:1px solid var(--nw-line) !important;'
          + 'color:var(--nw-text) !important;font-size:12px !important;font-weight:700 !important}',
        PX + '.nw-collab-members-head button{border:0 !important;background:transparent !important;'
          + 'color:var(--nw-dim) !important;font-size:16px !important;cursor:pointer !important;'
          + 'line-height:1 !important;padding:0 2px !important}',
        PX + '.nw-collab-members-list{flex:1 1 auto !important;min-height:0 !important;'
          + 'overflow-y:auto !important;padding:6px !important}',
        PX + '.nw-collab-member{display:flex !important;align-items:center !important;gap:7px !important;'
          + 'padding:6px 4px !important;border-radius:8px !important}',
        PX + '.nw-collab-member-avatar{flex:0 0 auto !important;width:26px !important;height:26px !important;'
          + 'border-radius:50% !important;background:var(--nw-pill) !important;'
          + 'display:flex !important;align-items:center !important;justify-content:center !important;'
          + 'font-size:15px !important;line-height:1 !important}',
        PX + '.nw-collab-member-name{flex:1 1 auto !important;min-width:0 !important;'
          + 'color:var(--nw-text) !important;font-size:11px !important;'
          + 'overflow:hidden !important;text-overflow:ellipsis !important;white-space:nowrap !important}',
        PX + '.nw-collab-member-role{flex:0 0 auto !important;color:var(--nw-dim) !important;font-size:9px !important}',
        /* 输入区 */
        PX + '.nw-collab-input-row{flex:0 0 auto !important;display:flex !important;'
          + 'align-items:center !important;gap:6px !important;padding:8px !important;'
          + 'box-sizing:border-box !important;background:var(--nw-card2) !important;'
          + 'border-top:1px solid var(--nw-line) !important;position:relative !important}',
        PX + '.nw-collab-input{flex:1 1 auto !important;min-width:0 !important;'
          + 'height:32px !important;padding:0 12px !important;box-sizing:border-box !important;'
          + 'border:1px solid var(--nw-line) !important;border-radius:16px !important;'
          + 'background:var(--nw-bg) !important;color:var(--nw-text) !important;'
          + 'font-size:12px !important;outline:0 !important}',
        PX + '.nw-collab-count{position:absolute !important;right:60px !important;top:-2px !important;'
          + 'font-size:9px !important;color:#FF9F0A !important;display:none !important}',
        PX + '.nw-collab-count.nw-collab-count-show{display:block !important}',
        PX + '.nw-collab-send{flex:0 0 auto !important;height:32px !important;'
          + 'padding:0 14px !important;border:0 !important;border-radius:16px !important;'
          + 'background:#007AFF !important;color:#fff !important;font-size:12px !important;'
          + 'font-weight:600 !important;cursor:pointer !important;white-space:nowrap !important}',
        PX + '.nw-collab-send:disabled{background:var(--nw-pill) !important;'
          + 'color:var(--nw-dim) !important;cursor:default !important}',
        /* 右下角缩放手柄 */
        PX + '.nw-collab-resize{position:absolute !important;right:0 !important;bottom:0 !important;'
          + 'width:18px !important;height:18px !important;cursor:nwse-resize !important;'
          + 'touch-action:none !important;z-index:5 !important;'
          + 'background:linear-gradient(135deg,transparent 50%,var(--nw-dim) 50%) !important;'
          + 'opacity:.55 !important;border-radius:0 0 16px 0 !important}',
        /* 结束协作确认弹窗 */
        PX + '.nw-collab-modal{display:none !important;position:absolute !important;inset:0 !important;'
          + 'z-index:10 !important;align-items:center !important;justify-content:center !important;'
          + 'padding:16px !important;box-sizing:border-box !important;'
          + 'background:rgba(0,0,0,.45) !important}',
        PX + '.nw-collab-modal.nw-collab-modal-show{display:flex !important}',
        PX + '.nw-collab-modal-card{width:100% !important;max-width:260px !important;'
          + 'background:var(--nw-card) !important;border:1px solid var(--nw-line) !important;'
          + 'border-radius:16px !important;overflow:hidden !important;'
          + 'box-shadow:0 12px 40px rgba(0,0,0,.5) !important}',
        PX + '.nw-collab-modal-body{padding:16px !important}',
        PX + '.nw-collab-modal-body h3{margin:0 0 6px !important;color:var(--nw-text) !important;'
          + 'font-size:14px !important;font-weight:700 !important}',
        PX + '.nw-collab-modal-body p{margin:0 !important;color:var(--nw-dim) !important;'
          + 'font-size:11px !important;line-height:1.5 !important}',
        PX + '.nw-collab-modal-actions{display:flex !important;border-top:1px solid var(--nw-line) !important}',
        PX + '.nw-collab-modal-actions button{flex:1 1 0 !important;height:40px !important;'
          + 'border:0 !important;background:transparent !important;color:#0A84FF !important;'
          + 'font-size:13px !important;font-weight:600 !important;cursor:pointer !important}',
        PX + '.nw-collab-modal-actions button+button{border-left:1px solid var(--nw-line) !important}',
        PX + '.nw-collab-modal-actions .nw-collab-confirm{color:#FF3B30 !important}',

        /* ---- 属性栏：按图一重排（角色名→X→Y→大小→方向→显示/隐藏）----
           两个 row 已 display:contents 进同一 flex 序列，用 order 重排：
           row-primary 的 3 组 = 名/x/y（order 1-3），第二行 大小/方向 提到
           order 4/5，显示/隐藏 toggle 组殿后 order 6。 */
        P + '[class*="sprite-info_sprite-info_"]{background:transparent !important;'
          + 'border-bottom:1px solid var(--nw-line) !important;height:36px !important}',
        P + '[class*="sprite-info_row_"]:not([class*="row-primary_"]) > :nth-child(1){order:6 !important}',
        P + '[class*="sprite-info_row_"]:not([class*="row-primary_"]) > :nth-child(2){order:4 !important}',
        P + '[class*="sprite-info_row_"]:not([class*="row-primary_"]) > :nth-child(3){order:5 !important}',
        P + '[class*="sprite-info_row-primary_"] > :nth-child(1){order:1 !important}',
        P + '[class*="sprite-info_row-primary_"] > :nth-child(2){order:2 !important}',
        P + '[class*="sprite-info_row-primary_"] > :nth-child(3){order:3 !important}',
        /* 输入框：深灰胶囊 */
        P + '[class*="sprite-info_sprite-info_"] input{'
          + 'height:28px !important;min-height:28px !important;flex:0 0 40px !important;width:40px !important;'
          + 'border-radius:14px !important;background:var(--nw-card2) !important;'
          + 'border:1px solid var(--nw-line) !important;color:var(--nw-text) !important;'
          + 'font-size:11px !important}',
        P + '[class*="sprite-info_row-primary_"] > *:first-child input{'
          + 'width:64px !important;flex:0 0 64px !important}',
        P + '[class*="sprite-info_sprite-info_"] [class*="label_"] span{'
          + 'color:var(--nw-text) !important;font-size:10px !important;font-weight:600 !important}',
        /* 显示/隐藏：深灰胶囊分段控件（位于最后） */
        P + '[class*="sprite-info_sprite-info_"] [class*="toggle-buttons_"]{'
          + 'background:var(--nw-card2) !important;border-radius:15px !important;padding:1px !important}',
        P + '[class*="sprite-info_sprite-info_"] [class*="toggle-buttons_"] button{'
          + 'background:transparent !important;border-radius:13px !important;'
          + 'width:26px !important;height:26px !important}',
        P + '[class*="sprite-info_sprite-info_"] [class*="toggle-buttons_"] button img{'
          + 'filter:brightness(0) invert(1) !important}',
        /* 浅色主题：白底上图标改黑色（深色分支才是白图标） */
        P0 + '[data-nw-ui="light"] [class*="sprite-info_sprite-info_"] [class*="toggle-buttons_"] button img{'
          + 'filter:brightness(0) !important}',
        /* 显示/隐藏分段控件：清掉原生描边，改由选中态底色区分 */
        P + '[class*="sprite-info_sprite-info_"] [class*="toggle-buttons_"] button{'
          + 'border:0 !important;box-shadow:none !important}',
        /* 当前选中的「显示」或「隐藏」按钮高亮为 iOS 蓝（与角色卡片等
           其他选中态同色），未选中按钮保持透明底，状态一眼可辨 */
        P + '[class*="sprite-info_sprite-info_"] [class*="toggle-buttons_"] button[aria-pressed="true"]{'
          + 'background:#0A84FF !important;color:#fff !important}',
        /* 浅色主题下选中态蓝底仍用白色图标，避免被上面的黑色图标规则压暗 */
        P0 + '[data-nw-ui="light"] [class*="sprite-info_sprite-info_"] [class*="toggle-buttons_"] button[aria-pressed="true"] img{'
          + 'filter:brightness(0) invert(1) !important}',
        /* label 与输入间距 */
        P + '[class*="sprite-info_sprite-info_"] [class*="label_input-group_"]{gap:4px !important}',

        /* ---- X / Y / 大小 弹出式滑动轴（参考方向拨盘的弹出方式）----
           点输入框 → 输入框上方弹出横向滑条浮层；浮层挂在 body 上，
           z-index 高于智能舞台(100)与菜单(140/150)。圆点直径大于轨道
           高度（Apple 滑块风格，上下溢出 4px），故轨道 overflow:visible。 */
        P + '.nw-jog-pop{position:fixed !important;z-index:200 !important;'
          + 'width:300px !important;max-width:calc(100vw - 24px) !important;'
          + 'padding:8px 12px 10px !important;box-sizing:border-box !important;'
          + 'background:var(--nw-card2) !important;border:1px solid var(--nw-line) !important;'
          + 'border-radius:18px !important;box-shadow:0 10px 34px rgba(0,0,0,.45) !important;'
          + 'display:none !important;transform-origin:50% 100% !important;'
          + 'touch-action:none !important;pointer-events:auto !important;'
          + '-webkit-user-select:none !important;user-select:none !important;'
          + '-webkit-touch-callout:none !important}',
        P + '.nw-jog-pop.nw-jog-show{display:block !important;'
          + 'animation:nwjogIn .14s ease-out !important}',
        '@keyframes nwjogIn{from{opacity:0;transform:scale(.86)}'
          + 'to{opacity:1;transform:scale(1)}}',
        P + '.nw-jog-pop-label{color:var(--nw-dim) !important;font-size:11px !important;'
          + 'font-weight:700 !important;margin:0 0 5px 2px !important}',
        P + '.nw-jog-pop-track{position:relative !important;height:30px !important;'
          + 'border-radius:15px !important;background:var(--nw-pill) !important;'
          + 'border:1px solid var(--nw-line) !important;box-sizing:border-box !important;'
          + 'touch-action:none !important;overflow:visible !important;cursor:ew-resize !important}',
        /* 轨道中心刻度：提示圆点回中位 */
        P + '.nw-jog-pop-track::after{content:"" !important;position:absolute !important;'
          + 'left:50% !important;top:50% !important;width:1px !important;height:10px !important;'
          + 'transform:translate(-50%,-50%) !important;background:var(--nw-line) !important}',
        P + '.nw-jog-pop-knob{position:absolute !important;top:50% !important;left:50% !important;'
          + 'width:38px !important;height:38px !important;margin:-19px 0 0 -19px !important;'
          + 'border-radius:50% !important;background:var(--nw-text) !important;'
          + 'box-shadow:0 2px 10px rgba(0,0,0,.45) !important;'
          + 'pointer-events:none !important}',
        /* 松手后非线性弹回中间（回弹曲线），拖动中由 JS 去掉 transition */
        P + '.nw-jog-pop-track.nw-jog-ret .nw-jog-pop-knob{'
          + 'transition:transform .45s cubic-bezier(.34,1.56,.64,1) !important}',

        /* ---- 底部工具栏：圆角灰条（高度压缩为 44px，用户要求） ----
           注意 gui_menu-bar-position_ 与 menu-bar_menu-bar_ 是同一个节点
           （MenuBar 把它们一起挂在 className 上）：宽度/外边距只在这里写，
           高度/内边距/背景写在下方 menu-bar 规则里，避免相互覆盖；
           flex 必须保持 0 0 auto，否则会被竖向 flex 布局拉高成巨型色块。
           高级设置 / 插件按钮已移入「更多」下拉，底栏左右各留 20px 并居中，
           底部留 12px，避开屏幕 R 角。 */
        P0 + '{--nw-menu-h:44px}',
        P + '[class*="gui_menu-bar-position_"]{margin:0 auto calc(12px + env(safe-area-inset-bottom,0px)) !important;'
          + 'width:calc(100% - 40px) !important;max-width:560px !important;'
          + 'box-sizing:border-box !important;flex:0 0 auto !important}',
        /* 页面禁止滚动：工具栏 margin + 100% 宽曾把 scrollWidth 撑到 494>486，
           真机上表现为整页可左右滑动；WebView 对 overflow:hidden 的根节点
           仍会橡皮筋上下拉，overscroll-behavior:none 一并掐掉 */
        'html.' + CLS + '{overscroll-behavior:none !important;overflow:hidden !important}',
        P + 'body{overscroll-behavior:none !important;overflow:hidden !important}',
        P + '[class*="menu-bar_menu-bar_"]{background:var(--nw-card) !important;'
          + 'border-radius:20px !important;height:var(--nw-menu-h) !important;'
          + 'min-height:var(--nw-menu-h) !important;padding:0 46px 0 12px !important;'
          + 'position:relative !important;box-sizing:border-box !important}',
        /* 高级设置 / 插件按钮由 JS 打标后隐藏（仅竖屏；横屏保留原生底栏） */
        P + '.nw-moved-item{display:none !important}',
        /* 胶囊按内容收缩后移除原生 8px gap，改用子项左右 margin 控制间距
           （旧版 WebView 不支持 flex gap，统一 margin 才能在两端表现一致） */
        P + '[class*="menu-bar_main-menu_"]{gap:0 !important;padding:0 !important}',
        P + '[class*="menu-bar_main-menu_"] > [class*="menu-bar_menu-bar-item_"]{'
          + 'margin:0 4px !important}',
        /* 菜单栏图标统一转白（dark）：TW 原生 svg 有白有黑（AI 魔法棒是黑色），
           这里按「menu-bar-item 直系图标」命中，下拉菜单里的彩色旗帜等
           非直系图标不受影响；浅色主题已有对应的转黑规则 */
        P + '[class*="menu-bar_main-menu_"] [class*="menu-bar_menu-bar-item_"] > img, '
          + P + '[class*="menu-bar_main-menu_"] [class*="menu-bar_menu-bar-item_"] > svg, '
          + P + '[class*="menu-bar_menu-bar_"] > [class*="menu-bar_menu-bar-item_"] img{'
          + 'filter:brightness(0) invert(1) !important}',
        /* 浅色主题：工具栏图标是白色 svg，白底卡片上需转黑（只碰工具栏按钮
           的直属图标，菜单里的彩色旗帜不受影响） */
        P0 + '[data-nw-ui="light"] [class*="menu-bar_main-menu_"] [class*="menu-bar_menu-bar-item_"] > img, '
          + P0 + '[data-nw-ui="light"] [class*="menu-bar_main-menu_"] [class*="menu-bar_menu-bar-item_"] > svg, '
          + P0 + '[data-nw-ui="light"] [class*="menu-bar_menu-bar_"] > [class*="menu-bar_menu-bar-item_"] img{'
          + 'filter:brightness(0) !important}',
        P + '.nw-add-btn{color:var(--nw-text) !important;margin:0 4px !important}',
        /* 工具栏问号按钮贴右 */
        P + '[class*="menu-bar_menu-bar_"] > [class*="menu-bar_menu-bar-item_"]{top:4px !important;right:4px !important}',

        /* ---- 扩展按钮：蓝色圆形，钉在积木卡片左下（图一） ----
           必须用 PV 前缀（与原顶部规则同 specificity，后写者胜）：
           P 前缀压不过原有的 PV 隐藏/透明规则。 */
        P + '[class*="gui_extension-button-container_"]{background:transparent !important;border:0 !important;box-shadow:none !important}',
        /* 图二/图三：扩展按钮跟在分类卡片正下方（卡片底缘由 JS 写 --nw-tb-bottom），
           分类卡片限高后按钮底缘 ≈ 积木面板底缘，不再超出积木列表区域 */
        PV + '[class*="gui_extension-button-container_"]{'
          + 'background:transparent !important;border:0 !important;box-shadow:none !important;'
          + 'position:fixed !important;left:14px !important;'
          + 'top:calc(var(--nw-tb-bottom, 292px) + 6px) !important;'
          + 'bottom:auto !important;width:40px !important;height:40px !important;z-index:60 !important}',
        PV + 'button[class*="gui_extension-button_"]{'
          + 'width:40px !important;height:40px !important;border-radius:50% !important;'
          + 'background:#4c97ff !important;box-shadow:0 3px 10px rgba(0,0,0,.35) !important;'
          + 'border:0 !important;display:flex !important;align-items:center !important;'
          + 'justify-content:center !important;font-size:0 !important}',
        P + 'button[class*="gui_extension-button_"]{'
          + 'width:40px !important;height:40px !important;border-radius:50% !important;'
          + 'background:#4c97ff !important;box-shadow:0 3px 10px rgba(0,0,0,.35) !important;'
          + 'border:0 !important;display:flex !important;align-items:center !important;'
          + 'justify-content:center !important}',
        PV + '[class*="gui_extension-button-icon_"]{display:block !important;'
          + 'width:22px !important;height:22px !important;margin:0 !important;'
          + 'filter:brightness(0) invert(1) !important}',
        P + '[class*="gui_extension-button-icon_"]{'
          + 'width:22px !important;height:22px !important;margin:0 !important;'
          + 'filter:brightness(0) invert(1) !important}',
        PV + 'button[class*="gui_extension-button_"]::after{content:none !important}',
        P + 'button[class*="gui_extension-button_"]::after{content:none !important}',

        /* ---- Blockly 缩放控件（保留：代码区左下三枚圆钮） ---- */
        P + '.blocklyZoom img{filter:none !important}',
        P + '.blocklyZoom > *, .blocklyZoom{opacity:.92 !important}',

        /* ---- 编辑器内嵌页浮窗（AI / 项目分析 / 待办 / 协作）----
           标题栏复用智能舞台样式（可拖动），内容为 iframe，右下角缩放手柄。 */
        PX + '.nw-embed-pop{display:none !important;position:fixed !important;'
          + 'z-index:120 !important;flex-direction:column !important;'
          + 'border-radius:16px !important;overflow:hidden !important;'
          + 'background:var(--nw-card) !important;'
          + 'box-shadow:0 10px 36px rgba(0,0,0,.6) !important;'
          + 'border:1px solid var(--nw-line) !important}',
        PX + '.nw-embed-pop.nw-embed-pop-show{display:flex !important}',
        PX + '.nw-embed-pop .nw-smart-stage-bar{cursor:move !important;'
          + 'user-select:none !important;touch-action:none !important}',
        PX + '.nw-embed-pop .nw-embed-frame{flex:1 1 auto !important;min-height:0 !important;'
          + 'width:100% !important;border:0 !important;background:var(--nw-bg) !important}',
        PX + '.nw-embed-pop .nw-collab-resize{border-radius:0 0 16px 0 !important}'
      ].join('\n');

      function injectCss() {
        if (document.getElementById('nw-portrait-css')) return;
        var st = document.createElement('style');
        st.id = 'nw-portrait-css';
        st.textContent = css;
        (document.head || document.documentElement).appendChild(st);
      }

      /* 图一重设计的双主题分支：TW 把主题变量以 inline style 挂在 <html> 上
         （--ui-white：深色 #111 / 浅色 hsla(0,100%,100%,1)）。检测变量亮度写
         data-nw-ui，覆盖层的卡片/胶囊配色按此切换；切主题时 TW 重写 html
         style，MutationObserver 即时同步。 */
      function syncUiTheme() {
        try {
          var cs = getComputedStyle(document.documentElement);
          var uw = (cs.getPropertyValue('--ui-white') || '').trim().toLowerCase();
          var dark = true;
          if (uw === '#fff' || uw === '#ffffff' || uw.indexOf('white') !== -1) {
            dark = false;
          } else {
            var m = uw.match(/^hsla?\(\s*[\d.]+(?:deg)?\s*,\s*[\d.]+%\s*,\s*([\d.]+)%/);
            if (m) dark = parseFloat(m[1]) < 90;          // 亮度 ≥90% 视为浅色
            else dark = uw.indexOf('255') === -1;          // rgb(255,…) 视为浅色
          }
          document.documentElement.setAttribute('data-nw-ui', dark ? 'dark' : 'light');
        } catch (e) {}
      }
      try {
        new MutationObserver(syncUiTheme).observe(document.documentElement, {
          attributes: true, attributeFilter: ['style', 'class']
        });
      } catch (e) {}

      /* 手机没有 hover，设置菜单的二级菜单靠 :hover 展开 → 触屏点不开。
         在捕获阶段拦截「自身带子菜单」的菜单项点击，切换自定义
         data-nw-expanded（React 不管理这个属性，重渲染不会清掉）。

         ★ 关键：手机 tap 的事件顺序是 touchend → 浏览器合成 click。一旦在
           touchend / click 捕获阶段把浮层设成 display:none，随后合成 click
           的命中测试就会落到浮层下方的元素（实测落到积木区的 <rect>），
           React 的 onClick 收不到 —— 表现为「语言 / 积木颜色 / 主题色点了
           没反应」。所以捕获阶段只负责展开，收起统一放到 click 冒泡阶段
           （晚于 React 的 onClick），期间绝不隐藏浮层。 */
      function bindSubmenuToggle() {
        if (bindSubmenuToggle.done) return;
        bindSubmenuToggle.done = true;
        var startX = 0, startY = 0, tracking = false, lastItem = null, lastTime = 0;
        var pendingClear = 0;
        function clearAllExpanded() {
          if (pendingClear) { clearTimeout(pendingClear); pendingClear = 0; }
          var all = document.querySelectorAll('[data-nw-expanded="1"]');
          for (var k = 0; k < all.length; k++) all[k].removeAttribute('data-nw-expanded');
        }
        function hasSubmenu(item) {
          for (var i = 0; i < item.children.length; i++) {
            if (String(item.children[i].className || '').indexOf('menu_submenu_') >= 0) return true;
          }
          return false;
        }
        /* 子菜单是 position:fixed 独立浮层（脱离一级菜单 overflow:auto 的裁剪），
           坐标必须自己算：贴触发项右侧、底边与触发项对齐，放不下就左移/上移
           收进屏幕，且不压到底部工具栏。 */
        function placeSubmenu(item) {
          var sub = null;
          for (var i = 0; i < item.children.length; i++) {
            if (String(item.children[i].className || '').indexOf('menu_submenu_') >= 0) { sub = item.children[i]; break; }
          }
          if (!sub) return;
          var vw = window.innerWidth, vh = window.innerHeight;
          var ir = item.getBoundingClientRect();
          var w = Math.min(200, Math.round(vw * 0.48));
          var maxH = Math.min(460, Math.round(vh * 0.56));
          sub.style.setProperty('width', w + 'px', 'important');
          sub.style.setProperty('max-height', maxH + 'px', 'important');
          sub.style.setProperty('left', '-9999px', 'important');
          sub.style.setProperty('top', '0px', 'important');
          var h = sub.offsetHeight || maxH;
          // 底部安全线：工具栏顶边（没有工具栏就用视口底）
          var bottomLimit = vh - 8;
          var bar = item.closest('[class*="gui_menu-bar-position_"]');
          if (bar) {
            var br = bar.getBoundingClientRect();
            if (br.top > 0 && br.top < vh) bottomLimit = Math.min(bottomLimit, br.top - 6);
          }
          var top = ir.bottom - h;               // 底边与触发项底边对齐
          if (top < 8) top = 8;
          if (top + h > bottomLimit) top = Math.max(8, bottomLimit - h);
          var left = ir.right + 4;               // 贴触发项右侧
          if (left + w > vw - 8) left = Math.max(8, vw - 8 - w);   // 放不下就左移收进屏幕
          // 若某个祖先带 transform/filter/will-change 等（会成为 fixed 的包含块），
          // 视口坐标要换算成该祖先的局部坐标，否则浮层会整体偏移
          var ox = 0, oy = 0, p = sub.parentElement;
          while (p && p !== document.documentElement) {
            var ps = getComputedStyle(p);
            var bdf = ps.backdropFilter || ps.webkitBackdropFilter || 'none';
            if (ps.transform !== 'none' || ps.filter !== 'none' || ps.perspective !== 'none'
              || bdf !== 'none' || (ps.willChange && ps.willChange !== 'auto')
              || (ps.contain && /paint|layout|strict|content/.test(ps.contain))) {
              var pr = p.getBoundingClientRect();
              ox = pr.left; oy = pr.top;
              break;
            }
            p = p.parentElement;
          }
          sub.style.setProperty('left', Math.round(left - ox) + 'px', 'important');
          sub.style.setProperty('top', Math.round(top - oy) + 'px', 'important');
        }
        function itemOf(target) {
          if (!target || !target.closest) return null;
          var inMenu = target.closest('[class*="menu_menu_"]');
          return inMenu ? target.closest('[class*="menu_menu-item_"]') : null;
        }
        function toggleFrom(target) {
          if (!touchUiOn() || !target || !target.closest) return;
          var item = itemOf(target);
          // 具体选项 / 点菜单外：捕获阶段一律不动浮层，交给冒泡阶段收起
          if (!item || !hasSubmenu(item)) return;
          var now = Date.now();
          // touchend 后浏览器还会补发一次 click，同一项 350ms 内只算一次，
          // 否则「展开」会被紧接着的 click 又收回去
          if (item === lastItem && now - lastTime < 350) return;
          lastItem = item; lastTime = now;
          var menu = item.closest('[class*="menu_menu_"]');
          if (menu) {
            var opened = menu.querySelectorAll('[data-nw-expanded="1"]');
            for (var j = 0; j < opened.length; j++) {
              if (opened[j] !== item) opened[j].removeAttribute('data-nw-expanded');
            }
          }
          if (item.getAttribute('data-nw-expanded') === '1') item.removeAttribute('data-nw-expanded');
          else {
            item.setAttribute('data-nw-expanded', '1');
            // 竖屏二级菜单是脱离裁剪的 fixed 浮层，需要 JS 定位；
            // 横屏原版 UI 保留原生 absolute 位置（触发项右侧），无需重排
            if (active()) placeSubmenu(item);
          }
        }
        // 冒泡阶段：React 的 onClick 已经跑完，此时收起浮层才安全
        document.addEventListener('click', function (e) {
          if (!touchUiOn()) return;
          var item = e.target && e.target.closest ? e.target.closest('[class*="menu_menu-item_"]') : null;
          if (item && hasSubmenu(item)) {
            // 刚展开的浮层不能收；同时取消 touchend 的兜底定时器
            if (pendingClear) { clearTimeout(pendingClear); pendingClear = 0; }
            return;
          }
          clearAllExpanded();
        }, false);
        // Android WebView 的 tap 不一定合成 click，touchend 也要走一遍；
        // 滑动超过 12px 视为滚动不展开
        document.addEventListener('touchstart', function (e) {
          if (!e.touches || !e.touches.length) return;
          startX = e.touches[0].clientX; startY = e.touches[0].clientY; tracking = true;
        }, true);
        document.addEventListener('touchend', function (e) {
          if (!tracking) return;
          tracking = false;
          var t = e.changedTouches && e.changedTouches[0];
          if (t && (Math.abs(t.clientX - startX) > 12 || Math.abs(t.clientY - startY) > 12)) return;
          var item = itemOf(e.target);
          toggleFrom(e.target);
          // 兜底：个别 WebView 不合成 click，点具体项或菜单外时延后收起，
          // 避免浮层一直卡在屏幕上；展开浮层时不设兜底，让用户有时间选
          if (!item || !hasSubmenu(item)) {
            if (pendingClear) clearTimeout(pendingClear);
            pendingClear = setTimeout(function () { pendingClear = 0; clearAllExpanded(); }, 500);
          }
        }, true);
        document.addEventListener('click', function (e) { toggleFrom(e.target); }, true);
        // 屏幕尺寸变化（旋转/键盘弹出）时重新摆放已展开的浮层
        window.addEventListener('resize', function () {
          if (!active()) return;
          var all = document.querySelectorAll('[data-nw-expanded="1"]');
          for (var i = 0; i < all.length; i++) { try { placeSubmenu(all[i]); } catch (e) {} }
        });
      }

      /* 触屏设备标记：首次触摸后给 <html> 加 nw-touch。横屏原版 UI 下
         二级菜单的「点开」规则只对 nw-touch 生效，避免破坏鼠标 hover。 */
      (function () {
        function mark() {
          if (mark.done) return;
          mark.done = true;
          try { document.documentElement.classList.add('nw-touch'); } catch (e) {}
        }
        try {
          document.addEventListener('touchstart', mark, { capture: true, passive: true, once: true });
        } catch (e) {
          document.addEventListener('touchstart', mark, true);
        }
      })();

      /* ---------------- 图一：一级菜单按触发按钮水平对齐 ----------------
         底部工具栏 7 个图标从左到右排列，但所有下拉菜单在桌面 DOM 里都
         position:absolute 挂在各自 menu-bar-item 下；竖屏为让菜单浮到工具
         栏上方改成 position:fixed，fixed 脱离了按钮这个定位父级，全部堆到
         left:8px 左下角。这里在菜单展开后，读出真正触发它的按钮（即该菜单
         wrapper 的父级 menu-bar-menu_ 所在的那个可见 menu-bar-item）的
         x 坐标，写入 --nw-menu-x，让菜单贴着按钮弹出；同时 clamp 到屏幕内，
         保证最右侧「更多」按钮的菜单不会跑出右边。
         触发时机：菜单是 React 条件渲染，用 MutationObserver 盯着工具栏，
         一旦有菜单 wrapper/ul 出现就重排。 */
      function alignMenus() {
        if (!active()) return;
        ensureMoreMenuExtras();
        var wrappers = document.querySelectorAll('[class*="menu-bar_menu-bar-menu_"]');
        for (var i = 0; i < wrappers.length; i++) {
          var w = wrappers[i];
          var ul = w.querySelector('[class*="menu_menu_"]');
          if (!ul) continue;
          var r = ul.getBoundingClientRect();
          // 只处理当前可见（已展开）的菜单
          if (r.width < 2 || r.height < 2) continue;
          // 找宿主按钮：wrapper 的父级 menu-bar-item，取其中可见的 button/img 左缘
          var item = w.closest('[class*="menu-bar_menu-bar-item_"]');
          var btn = item ? (item.querySelector('[class*="menu-bar_menu-bar-button_"]') || item) : null;
          var br = btn ? btn.getBoundingClientRect() : null;
          if (!br || br.width < 2) continue;
          var x = br.left;
          var max = window.innerWidth - r.width - 8;
          if (x > max) x = max;
          if (x < 8) x = 8;
          x = Math.round(x);
          // 值没变就不写：否则下面 observer 观察 style 会自触发死循环
          if (ul.getAttribute('data-nw-menu-x') === String(x)) continue;
          ul.setAttribute('data-nw-menu-x', String(x));
          ul.style.setProperty('--nw-menu-x', x + 'px', 'important');
        }
      }
      function bindMenuAlign() {
        // 监听必须无条件挂一次：main-menu 是 React 异步渲染的，本函数首次
        // 执行时它往往还没进 DOM，若在此之前 return 会导致监听器永远缺失。
        if (!bindMenuAlign.attached) {
          bindMenuAlign.attached = true;
          // 菜单展开/收起都改 DOM，捕获阶段点击后多帧各排一次
          document.addEventListener('click', function () {
            setTimeout(alignMenus, 0);
            setTimeout(alignMenus, 60);
            setTimeout(alignMenus, 200);
          }, true);
          document.addEventListener('touchstart', function () { setTimeout(alignMenus, 80); }, true);
          window.addEventListener('resize', alignMenus);
          // 保活：菜单也可能由 hover / 异步渲染打开，定时器兜底；alignMenus
          // 内部有「值相同就不写」保护，空闲时几乎零开销。
          bindMenuAlign.timer = setInterval(alignMenus, 400);
        }
        var mm = document.querySelector('[class*="menu-bar_main-menu_"]');
        if (!mm) return;
        if (!bindMenuAlign.obs && window.MutationObserver) {
          bindMenuAlign.obs = new MutationObserver(function () { alignMenus(); });
        }
        if (bindMenuAlign.obs && bindMenuAlign.observedEl !== mm) {
          try {
            bindMenuAlign.obs.observe(mm, { childList: true, subtree: true, attributes: true,
              attributeFilter: ['class'] });
            bindMenuAlign.observedEl = mm;
          } catch (e) { /* ignore */ }
        }
        alignMenus();
      }

            /* ================ 全屏舞台：居中 + 横屏切换 + 退出回竖屏 ================
         - Redux mode.isFullScreen 为唯一状态源（顶部「舞台」按钮与 GUI 原生全屏
           按钮都走 SET_FULL_SCREEN）。
         - 竖屏全屏时舞台在顶栏下方剩余区域内垂直居中（原生 wrapper 只有
           align-items:center，没有 justify-content:center，导致舞台顶在 44px
           顶栏下方，下半屏全黑）。
         - 顶栏右侧提供「横屏 / 竖屏」胶囊按钮：切换 Activity requestedOrientation
           （覆盖 Manifest portrait；configChanges 保证 WebView 不重建）。
         - 只要退出全屏时处于横屏，立即切回竖屏（编辑器非全屏只支持竖屏）。
         - 系统返回键/手势在全屏舞台内优先退出全屏而非关闭编辑器。 */
      (function () {
        var FS_CLS = 'nw-stage-full';
        var fsActive = false;
        var fsBtn = null;
        var fsCssInjected = false;
        var subStore = null;
        var prevUiBack = null;
        var timers = [];

        function clearTimers() {
          for (var i = 0; i < timers.length; i++) clearTimeout(timers[i]);
          timers = [];
        }
        function later(fn, ms) { timers.push(setTimeout(fn, ms)); }

        function store() {
          return window.ReduxStore && typeof window.ReduxStore.dispatch === 'function'
            ? window.ReduxStore : null;
        }
        function readIsFullStage() {
          var st = store();
          if (!st || !st.getState) return fsActive;
          try {
            var s = st.getState();
            return !!(s && s.scratchGui && s.scratchGui.mode && s.scratchGui.mode.isFullScreen);
          } catch (e) { return fsActive; }
        }
        function isLandNow() {
          if (window.innerWidth !== window.innerHeight) return window.innerWidth > window.innerHeight;
          try { return sync('getScreenOrientation') === 'landscape'; } catch (e) { return false; }
        }
        function setOri(mode) {
          try { sync('setScreenOrientation', { orientation: mode }); } catch (e) {}
        }
        function nudgeStageResize() {
          var st = store();
          if (!st) return;
          try {
            st.dispatch({ type: 'tw/SET_DIMENSIONS',
              dimensions: [window.innerWidth, window.innerHeight] });
          } catch (e) {}
        }

        function injectFsCss() {
          if (fsCssInjected || document.getElementById('nw-stage-full-css')) { fsCssInjected = true; return; }
          var st = document.createElement('style');
          st.id = 'nw-stage-full-css';
          st.textContent = [
            /* 去掉桌面 page-wrapper 内联 min-width:1024 在全屏横屏下的撑宽影响 */
            'html.' + FS_CLS + ' [class*="gui_page-wrapper_"]{min-width:0 !important;min-height:0 !important;}',
            /* 顶栏浮在状态栏安全区之下，透明底与全屏底色融为一体 */
            'html.' + FS_CLS + ' [class*="stage-header_stage-header-wrapper-overlay_"]{',
            'position:fixed !important;top:0 !important;left:0 !important;right:0 !important;',
            'z-index:501 !important;background:var(--fullscreen-background) !important;',
            'padding-top:var(--nw-fssat,0px) !important;box-sizing:border-box !important}',
            'html.' + FS_CLS + ' [class*="stage-header_stage-menu-wrapper_"]{',
            'width:100% !important;max-width:100% !important;margin:0 !important;',
            'height:48px !important;min-height:48px !important;box-sizing:border-box !important;',
            'padding-left:calc(12px + var(--nw-fssal,0px)) !important;',
            'padding-right:calc(12px + var(--nw-fssar,0px)) !important;',
            'display:flex !important;align-items:center !important;justify-content:space-between !important}',
            /* 全屏容器：从顶栏下缘（48px + 状态栏重叠）延伸到屏幕底部上方 10px，
               flex 垂直+水平双居中；容器高度与 getStageDimensions 预留高度严格一致 */
            'html.' + FS_CLS + ' [class*="stage-wrapper_stage-wrapper_"][class*="stage-wrapper_full-screen_"]{',
            'position:fixed !important;top:0 !important;',
            'left:0 !important;right:0 !important;bottom:0 !important;',
            'width:auto !important;height:auto !important;',
            'display:flex !important;flex-direction:column !important;',
            'justify-content:center !important;align-items:center !important;',
            'padding:calc(var(--nw-fssat,0px) + 48px) 0 12px 0 !important;',
            'margin:0 !important;box-sizing:border-box !important;',
            'background-color:var(--fullscreen-background) !important;',
            'overflow:hidden !important}',
            'html.' + FS_CLS + ' [class*="stage-wrapper_stage-canvas-wrapper_"]{',
            'flex:0 0 auto !important;line-height:0 !important}',
            /* 退出全屏按钮保持原有外观尺寸，避免被顶栏 48px 行高拉伸 */
            'html.' + FS_CLS + ' [class*="stage-header_fullscreen-buttons-row_"]{',
            'display:flex !important;align-items:center !important;gap:8px !important}',
            /* 横屏切换胶囊：fixed 挂在 body 上（不插入 React 管理的按钮行 DOM，零 reconcile 冲突），
               通过 CSS 变量精确落在退出全屏按钮左侧 10px 处，与其 34px 高度对齐 */
            '.nw-fs-rotate-btn{display:none;align-items:center;justify-content:center;gap:6px;',
            'height:34px;padding:0 12px;border-radius:10px;border:1px solid rgba(255,255,255,0.20);',
            'background:rgba(32,32,36,0.78);color:#fff !important;font-size:13px;font-weight:600;',
            'line-height:1;letter-spacing:0;white-space:nowrap;cursor:pointer;',
            '-webkit-tap-highlight-color:transparent;user-select:none;',
            'backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);',
            'box-shadow:0 2px 10px rgba(0,0,0,0.28)}',
            '.nw-fs-rotate-btn svg{width:16px;height:16px;display:block;fill:none;stroke:#fff;',
            'stroke-width:2;stroke-linecap:round;stroke-linejoin:round;flex:0 0 auto}',
            '.nw-fs-rotate-btn:active{transform:scale(0.96);background:rgba(60,60,68,0.9)}',
            'html.' + FS_CLS + ' .nw-fs-rotate-btn{display:inline-flex !important;',
            'position:fixed !important;',
            'top:calc(var(--nw-fssat,0px) + 7px) !important;',
            'right:calc(12px + var(--nw-fssar,0px) + 44px) !important;',
            'z-index:502 !important;margin:0 !important}',
            /* 全屏时隐藏竖屏属性预览浮层等编辑器辅助浮层 */
            'html.' + FS_CLS + ' .nw-smart-stage,html.' + FS_CLS + ' .nw-jog-pop{display:none !important}'
          ].join('');
          (document.head || document.documentElement).appendChild(st);
          fsCssInjected = true;
        }

        /* 计算顶栏安全区与左右挖孔避让（均为 CSS px，全屏下 fitScale 恒为 1） */
        function updateInsets() {
          var topCss = 0, lCss = 0, rCss = 0;
          try {
            var ov = sync('getLibraryBarInsets');
            if (ov && typeof ov.top === 'number' && ov.top > 0) {
              var ratio = (ov.wvWidth && window.innerWidth)
                ? (window.innerWidth / ov.wvWidth)
                : (1 / (window.devicePixelRatio || 1));
              topCss = Math.max(0, Math.round(ov.top * ratio * 100) / 100);
            }
          } catch (e) {}
          try {
            var saf = sync('getSafeInsets');
            if (saf && saf.density) {
              /* 左右挖孔只在横屏 edge-to-edge 下需要避让；top 已用上面的实际重叠量 */
              lCss = Math.max(0, Math.round((saf.left || 0) / saf.density * 100) / 100);
              rCss = Math.max(0, Math.round((saf.right || 0) / saf.density * 100) / 100);
            }
          } catch (e) {}
          var dv = document.documentElement.style;
          dv.setProperty('--nw-fssat', topCss + 'px');
          dv.setProperty('--nw-fssal', lCss + 'px');
          dv.setProperty('--nw-fssar', rCss + 'px');
          /* 顶栏行高 48px，舞台可用高度 = innerHeight - (topCss + 48) - 10（底部留白） */
          window.__nwFsChrome = fsActive
            ? { menuH: Math.round(topCss + 48), spacing: 12 } : null;
        }

        function ensureFsBtn() {
          if (!fsBtn) {
            fsBtn = document.createElement('button');
            fsBtn.type = 'button';
            fsBtn.className = 'nw-fs-rotate-btn';
            fsBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 0 1 15-6.7"/><polyline points="18 2 18 6 14 6"/>'
              + '<path d="M21 12a9 9 0 0 1-15 6.7"/><polyline points="6 22 6 18 10 18"/></svg><span></span>';
            fsBtn.addEventListener('click', function (e) {
              e.preventDefault();
              e.stopPropagation();
              if (isLandNow()) {
                setOri('portrait');
              } else {
                setOri('landscape');
              }
              later(syncFsUi, 120);
              later(syncFsUi, 360);
              later(syncFsUi, 700);
            }, true);
          }
          if (fsBtn.parentNode !== document.body && document.body) {
            document.body.appendChild(fsBtn);
          }
          var sp = fsBtn.querySelector('span');
          if (sp) sp.textContent = isLandNow() ? '竖屏' : '横屏';
          fsBtn.setAttribute('aria-label', isLandNow() ? '切换为竖屏' : '切换为横屏');
          fsBtn.title = isLandNow() ? '切换为竖屏' : '切换为横屏';
        }

        function syncFsUi() {
          if (!fsActive) return;
          injectFsCss();
          ensureFsBtn();
          updateInsets();
          nudgeStageResize();
        }
        onStageFullUiChange = syncFsUi;

        function setStageFull(on) {
          if (fsActive === on) return;
          fsActive = on;
          stageFullMode = on;
          clearTimers();
          var root = document.documentElement;
          if (on) {
            injectFsCss();
            root.classList.add(FS_CLS);
            /* 通知 Java 拦截系统返回键/手势：全屏内按返回优先退出全屏 */
            prevUiBack = (typeof window.__nwUiBack === 'function') ? window.__nwUiBack : null;
            window.__nwUiBack = function () {
              exitStageFullToPortrait();
            };
            try { sync('setUiBackIntercept', { enabled: true }); } catch (e) {}
            applyViewport();
            syncFsUi();
            later(syncFsUi, 100);
            later(syncFsUi, 300);
            later(syncFsUi, 600);
          } else {
            root.classList.remove(FS_CLS);
            window.__nwFsChrome = null;
            if (fsBtn && fsBtn.parentNode) fsBtn.parentNode.removeChild(fsBtn);
            window.__nwUiBack = prevUiBack || function () {};
            prevUiBack = null;
            try { sync('setUiBackIntercept', { enabled: false }); } catch (e) {}
            applyViewport();
            /* 需求核心：在横屏下退出全屏时切回竖屏（非横屏时保持竖屏无操作） */
            if (isLandNow()) setOri('portrait');
            later(function () {
              applyViewport();
              try { refresh(); } catch (e) {}
              nudgeStageResize();
            }, 150);
            later(function () {
              applyViewport();
              try { refresh(); } catch (e) {}
            }, 450);
            later(function () {
              /* 兜底：若因 WebView 时序仍停留在横屏且已退出全屏，再校正一次 */
              if (!fsActive && isLandNow()) setOri('portrait');
              applyViewport();
            }, 900);
          }
        }

        function exitStageFullToPortrait() {
          var st = store();
          if (st) {
            try {
              st.dispatch({ type: 'scratch-gui/mode/SET_FULL_SCREEN', isFullScreen: false });
            } catch (e) {}
          }
          /* 若 Redux 未同步（极端时序）也直接执行退出清理 */
          later(function () { if (fsActive) setStageFull(false); }, 0);
        }

        /* Redux 订阅为主、轻量轮询兜底（覆盖 GUI 内任何全屏入口与 store 重建） */
        setInterval(function () {
          var st = store();
          if (st && st.subscribe && subStore !== st) {
            try { st.subscribe(function () { setStageFull(readIsFullStage()); }); subStore = st; } catch (e) {}
          }
          setStageFull(readIsFullStage());
          if (fsActive) {
            /* 按钮文案跟随当前方向（如用户手动横竖切换或按钮触发后视口刚变） */
            ensureFsBtn();
          }
        }, 400);
        window.addEventListener('resize', function () {
          if (!fsActive) return;
          later(syncFsUi, 60);
          later(syncFsUi, 240);
        });
        window.addEventListener('orientationchange', function () {
          if (!fsActive) return;
          later(syncFsUi, 120);
          later(syncFsUi, 400);
        });
      })();

      /* ---------------- 舞台按钮（切换全屏舞台，复用 GUI 原生 action） ---------------- */
      var stageBtn = null;
      function toggleFullStage() {
        var store = window.ReduxStore;
        if (!store || !store.dispatch || !store.getState) return;
        try {
          var st = store.getState();
          var isFull = !!(st && st.scratchGui && st.scratchGui.mode && st.scratchGui.mode.isFullScreen);
          store.dispatch({ type: 'scratch-gui/mode/SET_FULL_SCREEN', isFullScreen: !isFull });
          if (!isFull) store.dispatch({ type: 'scratch-gui/StageSize/SET_STAGE_SIZE', stageSize: 'large' });
        } catch (e) { /* store 尚未就绪 */ }
      }
      function exitFullStage() {
        var store = window.ReduxStore;
        if (!store || !store.dispatch || !store.getState) return;
        try {
          var st = store.getState();
          if (st && st.scratchGui && st.scratchGui.mode && st.scratchGui.mode.isFullScreen) {
            store.dispatch({ type: 'scratch-gui/mode/SET_FULL_SCREEN', isFullScreen: false });
          }
        } catch (e) {}
      }
      function ensureStageButton() {
        var list = document.querySelector('ul[class*="gui_tab-list_"]');
        if (!list) return;
        if (!stageBtn) {
          stageBtn = document.createElement('button');
          stageBtn.type = 'button';
          stageBtn.className = 'nw-stage-btn';
          stageBtn.textContent = '舞台';
          stageBtn.addEventListener('click', function (e) {
            e.preventDefault(); e.stopPropagation();
            toggleFullStage();
          });
        }
        if (stageBtn.parentNode !== list) list.appendChild(stageBtn);
      }

      /* ================= X / Y / 大小 弹出式滑动轴（竖屏） =================
         参考「方向」拨盘的弹出方式：点击输入框 → 输入框上方弹出大号横向
         滑条浮层（圆角矩形轨道 + 居中圆点）。按住圆点左右拖：离中心越远，
         数值变化越快（速度 ∝ 偏移³）；松手后圆点非线性弹回中间，数值保持。
         数值写回走 input 的 React onSubmit，与键盘输入完全等价；大小最小 1。

         浮层挂在 body 上、整个轨道都是拖拽面，且所有触摸事件 preventDefault：
         ① 拖动中 onSubmit 触发 React 重渲染也不影响浮层自身（旧版把滑条塞进
            target-pane，会被 React 摘挂导致触摸链断裂、拖不动）；
         ② preventDefault 不产生合成点击 → 输入框不失焦 → 智能舞台预览
            与本浮层都不会中途消失。 */
      (function () {
        var pop = null, labelEl = null, track = null, knob = null;
        var cur = null; // 当前轴 {ax, inp}
        var drag = {on: false, value: 0, offset: 0, timer: 0, last: 0};

        // 三根轴：输入框定位沿用 DOM 顺序（nth-child 与 CSS order 重排无关）
        function axisDefs() {
          return [
            {key: 'X', sel: '[class*="row-primary_"] > :nth-child(2) input[type=number]', min: -1e9, max: 1e9, rate: 360},
            {key: 'Y', sel: '[class*="row-primary_"] > :nth-child(3) input[type=number]', min: -1e9, max: 1e9, rate: 360},
            {key: '大小', sel: '[class*="row_"]:not([class*="row-primary_"]) > :nth-child(2) input[type=number]', min: 1, max: 1e9, rate: 180}
          ];
        }

        // 从 DOM 元素拿 React props（键带 hash 后缀，用前缀匹配）
        function reactProps(el, prefix) {
          if (!el) return null;
          for (var k in el) {
            if (k.indexOf(prefix) === 0) return el[k];
          }
          return null;
        }
        function findInput(ax) {
          var info = document.querySelector('[class*="sprite-info_sprite-info_"]');
          return info ? info.querySelector(ax.sel) : null;
        }
        function axisOfInput(inp) {
          if (!inp || inp.tagName !== 'INPUT' || inp.type !== 'number') return null;
          if (!inp.closest('[class*="sprite-info_sprite-info_"]')) return null;
          var defs = axisDefs();
          for (var i = 0; i < defs.length; i++) {
            if (findInput(defs[i]) === inp) return defs[i];
          }
          return null; // 方向等其它输入框不弹（方向有自己的拨盘）
        }
        function submitValue(input, value) {
          var p = reactProps(input, '__reactEventHandlers');
          if (p && typeof p.onSubmit === 'function') p.onSubmit(value);
          else input.value = String(value); // 兜底：无 React 时直接写
        }

        function build() {
          if (pop) return;
          pop = document.createElement('div');
          pop.className = 'nw-jog-pop';
          labelEl = document.createElement('div');
          labelEl.className = 'nw-jog-pop-label';
          track = document.createElement('div');
          track.className = 'nw-jog-pop-track';
          knob = document.createElement('div');
          knob.className = 'nw-jog-pop-knob';
          track.appendChild(knob);
          pop.appendChild(labelEl);
          pop.appendChild(track);
          document.body.appendChild(pop);
          window.addEventListener('resize', function () { if (cur) place(); });
        }

        // 锚定输入框、水平居中弹出（方向拨盘同款位置逻辑：优先上方，放不下放下方）
        function place() {
          if (!pop || !cur) return;
          var inp = cur.inp;
          if (!inp || !document.contains(inp)) { // React 重渲染换了节点 → 重新找
            var fresh = findInput(cur.ax);
            if (!fresh) { hide(); return; }
            cur.inp = inp = fresh;
          }
          var r = inp.getBoundingClientRect();
          var vw = window.innerWidth;
          var w = pop.offsetWidth, h = pop.offsetHeight;
          var left = r.left + r.width / 2 - w / 2;
          left = Math.max(12, Math.min(vw - w - 12, left));
          var top = r.top - h - 10;
          if (top < 8) top = r.bottom + 10;
          pop.style.left = Math.round(left) + 'px';
          pop.style.top = Math.round(top) + 'px';
        }

        function show(inp, ax) {
          build();
          cur = {ax: ax, inp: inp};
          labelEl.textContent = ax.key;
          knob.style.setProperty('transform', 'translateX(0px)', 'important');
          track.classList.remove('nw-jog-ret');
          pop.classList.add('nw-jog-show');
          place();
        }
        function hide() {
          dragEnd();
          if (pop) pop.classList.remove('nw-jog-show');
          cur = null;
        }

        /* 拖拽实现 v3：
           ① 监听在脚本加载时就注册到 document 捕获阶段（不等浮层创建），
              早于页面任何脚本——没有任何后注册的全局 handler 能掐掉我们；
           ② 命中判断用坐标（按点落在轨道/浮层区域 ±12px 内），不依赖
              e.target——事件目标即使被别的层劫持也能接管拖动；
           ③ Pointer 为主、touch / mouse 双兜底，标志互斥防重复计值。 */
        var usingPointer = false, touchActive = false, mouseActive = false;
        var lastMoveAt = 0; // 最近一次跟手移动时间（真机 pointerup 会丢，靠它断流收杆）

        function hitTrack(x, y) {
          if (!track) return false;
          var r = track.getBoundingClientRect();
          return x >= r.left - 12 && x <= r.right + 12 &&
                 y >= r.top - 12 && y <= r.bottom + 12;
        }
        function hitPop(x, y) {
          if (!pop) return false;
          var r = pop.getBoundingClientRect();
          return x >= r.left - 8 && x <= r.right + 8 &&
                 y >= r.top - 8 && y <= r.bottom + 8;
        }
        function inPopEl(el) { return !!(pop && el && (el === pop || pop.contains(el))); }
        function takeDown(x, y, target) {
          if (!cur) return false;
          if (!hitTrack(x, y) && !inPopEl(target) && !hitPop(x, y)) return false;
          return dragBegin(x);
        }

        function installDragListeners() {
          // 主路径：Pointer Events（触屏/鼠标/笔统一），捕获阶段第一站
          document.addEventListener('pointerdown', function (e) {
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            var was = drag.on;
            if (takeDown(e.clientX, e.clientY, e.target)) {
              usingPointer = true;
              if (e.cancelable) e.preventDefault(); // 无合成 mousedown → 不失焦
              if (!was) { // 只对第一根手指 capture，多指不抢
                try { track.setPointerCapture(e.pointerId); } catch (err) {}
              }
            }
          }, {capture: true, passive: false});
          document.addEventListener('pointermove', function (e) {
            if (!usingPointer || mouseActive) return;
            // 断流收杆后手指仍按着继续拖 → 自动重新接管
            if (!drag.on) {
              if (hitTrack(e.clientX, e.clientY) || hitPop(e.clientX, e.clientY) || inPopEl(e.target)) {
                dragBegin(e.clientX);
              }
              return;
            }
            if (e.cancelable) e.preventDefault();
            updateOffset(e.clientX);
          }, {capture: true, passive: false});
          document.addEventListener('pointerup', function () {
            usingPointer = false; // 抬手即复位，万一 pointer 流死亡 touch 可接管
            if (drag.on && !mouseActive) dragEnd();
          }, {capture: true, passive: false});
          document.addEventListener('pointercancel', function () {
            if (drag.on && !mouseActive) dragEnd();
          }, {capture: true, passive: false});
          // 兜底①：touch（pointer 因故未接管时也能拖）；浮层区域触摸一律吞默认行为
          document.addEventListener('touchstart', function (e) {
            var t = e.touches ? e.touches[0] : null;
            if (t) {
              var onPop = cur && (inPopEl(e.target) || hitTrack(t.clientX, t.clientY) || hitPop(t.clientX, t.clientY));
              if (onPop && e.cancelable) e.preventDefault();
              if (onPop && !usingPointer && !touchActive && dragBegin(t.clientX)) {
                touchActive = true;
              }
            }
          }, {capture: true, passive: false});
          document.addEventListener('touchmove', function (e) {
            if (usingPointer || mouseActive) return;
            // 断流收杆后手指仍按着继续拖 → 自动重新接管
            var t = e.touches ? e.touches[0] : null;
            if (!t) return;
            if (!touchActive) return;
            if (!drag.on) {
              if (hitTrack(t.clientX, t.clientY) || hitPop(t.clientX, t.clientY) || inPopEl(e.target)) {
                dragBegin(t.clientX);
              }
              return;
            }
            if (e.cancelable) e.preventDefault();
            updateOffset(t.clientX);
          }, {capture: true, passive: false});
          // touchend/touchcancel 不被互斥标志锁死——真机 pointerup 会丢失，touchend 是可靠收杆信号
          document.addEventListener('touchend', function () {
            touchActive = false;
            if (drag.on && !mouseActive) dragEnd();
          }, {capture: true, passive: false});
          document.addEventListener('touchcancel', function () {
            touchActive = false;
            if (drag.on && !mouseActive) dragEnd();
          }, {capture: true, passive: false});
          // 兜底②：mouse（极旧 WebView 无 PointerEvent 时）
          document.addEventListener('mousedown', function (e) {
            if (!cur || usingPointer || touchActive || !takeDown(e.clientX, e.clientY, e.target)) return;
            mouseActive = true;
            if (e.cancelable) e.preventDefault();
          }, {capture: true, passive: false});
          window.addEventListener('mousemove', function (e) {
            if (!mouseActive || !drag.on) return;
            updateOffset(e.clientX);
          }, {capture: true, passive: false});
          window.addEventListener('mouseup', function () {
            if (mouseActive) {
              mouseActive = false;
              if (drag.on) dragEnd();
            }
          }, {capture: true, passive: false});
        }

        function dragBegin(x) {
          if (!cur || !track) return false;
          if (drag.on) return true; // 已在拖动（如第二根手指按下），不重置
          drag.on = true;
          drag.value = parseFloat(cur.inp.value);
          if (isNaN(drag.value)) drag.value = 0;
          drag.last = performance.now();
          lastMoveAt = drag.last;
          track.classList.remove('nw-jog-ret');
          updateOffset(x);
          if (drag.timer) clearInterval(drag.timer);
          drag.timer = setInterval(tick, 16);
          return true;
        }
        function updateOffset(x) {
          var r = track.getBoundingClientRect();
          var h = half();
          var t = Math.max(-1, Math.min(1, (x - (r.left + r.width / 2)) / h));
          drag.offset = t;
          lastMoveAt = performance.now();
          knob.style.setProperty('transform', 'translateX(' + (t * h) + 'px)', 'important');
          if (labelEl && cur) labelEl.textContent = cur.ax.key + ' ' + Math.round(drag.value);
        }
        function half() {
          var hw = (track.clientWidth - knob.offsetWidth) / 2;
          return hw > 8 ? hw : 8;
        }
        function tick() {
          if (!drag.on || !cur) return;
          // 终极保险：移动流断供 200ms 自动收杆（真机实测 up/cancel 可能全丢，
          // 症状为圆点卡死、数值狂飙不回中）。手指按住不动 200ms 视同松手，
          // 之后继续移动会由 move 事件自动重新接管，交互无感。
          if (lastMoveAt && performance.now() - lastMoveAt > 200) {
            dragEnd();
            return;
          }
          var now = performance.now();
          var dt = Math.min(64, now - drag.last) / 1000;
          drag.last = now;
          // 非线性：越靠两侧速度越快（三次方）
          var speed = Math.sign(drag.offset) * Math.pow(Math.abs(drag.offset), 3) * cur.ax.rate;
          var nv = Math.round(drag.value + speed * dt);
          if (nv < cur.ax.min) nv = cur.ax.min;
          if (nv > cur.ax.max) nv = cur.ax.max;
          if (nv !== Math.round(drag.value)) {
            drag.value = nv;
            submitValue(cur.inp, nv);
            if (labelEl) labelEl.textContent = cur.ax.key + ' ' + nv;
          }
        }
        function dragEnd() {
          if (drag.timer) { clearInterval(drag.timer); drag.timer = 0; }
          if (!drag.on) return;
          drag.on = false;
          drag.offset = 0;
          if (track) {
            track.classList.add('nw-jog-ret');
            knob.style.setProperty('transform', 'translateX(0px)', 'important');
          }
          if (labelEl && cur) labelEl.textContent = cur.ax.key;
        }

        // 拖拽监听立即注册（脚本加载时，早于页面一切脚本的任何全局处理）
        installDragListeners();
        // 页面切后台/失焦时兜底收杆
        document.addEventListener('visibilitychange', function () {
          if (document.hidden && drag.on) dragEnd();
        });

        // 点 X / Y / 大小 输入框弹出；点方向等其它输入框不弹
        // 横屏原版 UI 下不使用该竖屏浮层（走原生输入框 + 软键盘）
        document.addEventListener('focusin', function (e) {
          if (!active() || !portrait()) return;
          var ax = axisOfInput(e.target);
          if (!ax) return;
          show(e.target, ax);
        }, true);
        // 失焦（取消输入 / 点到别处）后延迟收起；x→y 切换时 focusin 会重新锚定
        document.addEventListener('focusout', function (e) {
          if (!axisOfInput(e.target)) return;
          setTimeout(function () {
            if (!cur) return;
            var act = document.activeElement;
            if (act && axisOfInput(act)) return;
            hide();
          }, 80);
        }, true);
      })();

      /* ================= 智能显示舞台（竖屏） =================
         用户点属性栏的 x / y / 大小 / 方向 输入框时，在代码区（积木工作区）浮出
         一块舞台实时预览，边改数值边看角色在舞台上的变化；预览右下角有
         「关闭智能显示舞台」按钮。行为由设置项 smartStage 控制（默认开启），
         本次会话内点关闭即隐藏并停用，直到设置里重新打开或进入新工程。

         舞台画面不另起渲染器：直接复用 VM 的 requestSnapshot + draw 抓当前帧
         （与 SOLO 舞台帧泵同源），画到浮层 <img> 上，零额外渲染开销。 */
      (function () {
        var enabled = null; // null=未读取；true/false=会话内状态（关闭按钮可改写）
        var layer = null, img = null, closeBtn = null;
        var pumpTimer = null, pumping = false;

        function readSetting() {
          if (enabled !== null) return enabled;
          var v = true;
          try {
            if (window.EditorPreload && window.EditorPreload.getSmartStage) {
              v = window.EditorPreload.getSmartStage();
            }
          } catch (e) {}
          enabled = v !== false; // 默认开启
          return enabled;
        }

        function buildLayer() {
          if (layer) return;
          layer = document.createElement('div');
          layer.className = 'nw-smart-stage';
          layer.innerHTML =
            '<div class="nw-smart-stage-bar">' +
              '<span>舞台预览</span>' +
              '<button type="button" class="nw-smart-stage-close">关闭智能显示舞台</button>' +
            '</div>' +
            '<div class="nw-smart-stage-canvas"><img alt="舞台预览"></div>';
          (document.body || document.documentElement).appendChild(layer);
          img = layer.querySelector('img');
          closeBtn = layer.querySelector('.nw-smart-stage-close');
          closeBtn.addEventListener('touchstart', function (e) { e.stopPropagation(); }, {passive: true});
          closeBtn.addEventListener('click', function (e) {
            e.preventDefault(); e.stopPropagation();
            enabled = false;
            hide();
          });
        }

        // 舞台宽高比：优先用 VM 里项目的实际舞台尺寸（自定义舞台会由
        // setStageSize 更新 runtime.stageWidth/Height），其次 renderer 画布像素，
        // 最后兜底 Scratch 默认 4:3。这样自定义比例舞台也能按真实比例显示。
        function stageRatio() {
          try {
            var vm = window.vm;
            if (vm && vm.runtime) {
              var w = vm.runtime.stageWidth, h = vm.runtime.stageHeight;
              if (w > 0 && h > 0) return w / h;
              if (vm.runtime.renderer) {
                var rw = vm.runtime.renderer._width, rh = vm.runtime.renderer._height;
                if (rw > 0 && rh > 0) return rw / rh;
              }
            }
          } catch (e) {}
          return 4 / 3;
        }

        // 把浮层定位到代码区，但高度按舞台比例算（不是占满代码区高度），
        // 否则舞台图用 object-fit:contain 居中后会留下大片黑边。
        // 宽度取代码区宽度，画面高度 = 宽 / 比例；整窗在代码区内居中。
        function place() {
          if (!layer) return;
          var inj = document.querySelector('.injectionDiv');
          if (!inj) return;
          var r = inj.getBoundingClientRect();
          var pad = 8;
          var barH = 34; // 与 .nw-smart-stage-bar 高度一致
          var ratio = stageRatio();
          var availW = Math.max(120, r.width - pad * 2);
          var availH = Math.max(60, r.height - pad * 2);
          var w = availW;
          var h = Math.round(w / ratio) + barH; // 画面按舞台比例 + 标题栏
          if (h > availH) { // 代码区太矮时缩到刚好放下
            h = availH;
            w = Math.max(120, Math.round((h - barH) * ratio));
          }
          layer.style.width = w + 'px';
          layer.style.height = h + 'px';
          layer.style.left = (r.left + (r.width - w) / 2) + 'px';
          layer.style.top = (r.top + pad + Math.max(0, (availH - h) / 2)) + 'px';
        }

        function pumpOnce() {
          if (!pumping) return;
          try {
            var vm = window.vm;
            if (vm && vm.runtime && vm.renderer && vm.renderer.draw && vm.renderer.requestSnapshot) {
              var r = vm.renderer;
              if (r._snapshotCallbacks && r._snapshotCallbacks.length > 1) r._snapshotCallbacks.length = 1;
              r.requestSnapshot(function (dataURL) {
                if (img && dataURL) img.src = dataURL;
              });
              r.draw();
            }
          } catch (e) {}
        }
        function startPump() {
          if (pumpTimer) return;
          pumping = true;
          pumpOnce();
          pumpTimer = setInterval(pumpOnce, 100);
        }
        function stopPump() {
          pumping = false;
          if (pumpTimer) { clearInterval(pumpTimer); pumpTimer = null; }
        }

        function show() {
          if (!readSetting()) return;
          if (!active() || !portrait()) return;
          buildLayer();
          place();
          layer.classList.add('nw-smart-stage-show');
          startPump();
        }
        function hide() {
          stopPump();
          if (layer) layer.classList.remove('nw-smart-stage-show');
        }

        // 属性栏输入框（x / y / 大小 / 方向）聚焦时显示；用 focusin 冒泡捕获
        function isSmartInput(el) {
          return !!(el && el.tagName === 'INPUT' &&
            el.closest('[class*="sprite-info_sprite-info_"]'));
        }
        // 显示/隐藏（眼睛）按钮：按住时也显示舞台
        function isVisBtn(el) {
          return !!(el && el.closest &&
            el.closest('[class*="sprite-info_sprite-info_"] [class*="toggle-buttons_button_"]'));
        }
        var visBtnHeld = false; // 眼睛按钮是否被按住（防止与输入框失焦隐藏冲突）

        document.addEventListener('focusin', function (e) {
          if (!isSmartInput(e.target)) return;
          visBtnHeld = false;
          show();
        }, true);
        // 取消输入（输入框失焦 / 收起键盘 / 点到别处）后隐藏舞台。
        // 延迟 80ms 再判断 activeElement，避免 x→y 等输入框之间切换时误隐藏。
        document.addEventListener('focusout', function (e) {
          if (!isSmartInput(e.target)) return;
          setTimeout(function () {
            if (!visBtnHeld && !isSmartInput(document.activeElement)) hide();
          }, 80);
        }, true);

        // 按住显示/隐藏按钮 → 显示舞台；松开后延迟隐藏，让用户看到切换效果。
        // 不 preventDefault，保证按钮自身的 click 仍能切换角色可见性。
        function pressVisBtn() { visBtnHeld = true; show(); }
        function releaseVisBtn() {
          if (!visBtnHeld) return;
          visBtnHeld = false;
          setTimeout(function () {
            if (!visBtnHeld && !isSmartInput(document.activeElement)) hide();
          }, 700);
        }
        document.addEventListener('touchstart', function (e) {
          if (isVisBtn(e.target)) pressVisBtn();
        }, {capture: true, passive: true});
        document.addEventListener('touchend', function (e) {
          if (isVisBtn(e.target)) releaseVisBtn();
        }, {capture: true, passive: true});
        document.addEventListener('touchcancel', function (e) {
          if (isVisBtn(e.target)) releaseVisBtn();
        }, {capture: true, passive: true});
        document.addEventListener('mousedown', function (e) {
          if (isVisBtn(e.target)) pressVisBtn();
        }, true);
        document.addEventListener('mouseup', function (e) {
          if (isVisBtn(e.target)) releaseVisBtn();
        }, true);
        // 视口/键盘变化重排浮层
        window.addEventListener('resize', function () {
          if (layer && layer.classList.contains('nw-smart-stage-show')) place();
        });
        // 设置项变化（设置页改了 smartStage）
        function bindChange() {
          try {
            if (window.EditorPreload && window.EditorPreload.onSmartStageChanged) {
              window.EditorPreload.onSmartStageChanged(function (v) {
                enabled = v !== false;
                if (!enabled) hide();
              });
            }
          } catch (e) {}
        }
        // EditorPreload 在本 IIFE 之后才赋值，延后绑定
        setTimeout(bindChange, 0);
      })();

      /* ---------------- #2b 协作聊天浮层（编辑器内，完整复刻协作窗聊天视图） ----------------
         点工具栏「协作中」→ 编辑器内浮窗，功能对齐独立协作窗：
         房间信息栏（头像/房间名/在线人数/角色）、成员列表侧栏、结束/退出协作确认、
         消息气泡+合并+时间、输入字数统计。标题栏可拖动，右下角可缩放。
         数据与事件用编辑器上下文的桥直连：collabGetSession 快照 + collab-* 事件。 */
      (function () {
        if (WIN_TYPE !== 'editor') return;
        var layer = null, msgsEl = null, inputEl = null, countEl = null;
        var membersEl = null, membersListEl = null, membersBadge = null;
        var modalEl = null, modalTitle = null, modalText = null, modalConfirm = null;
        var roomAvatar = null, roomTitle = null, roomOnline = null, roomRole = null, roomDot = null;
        var leaveBtn = null, membersBtn = null, sendBtn = null;
        var cache = [];            // 消息缓存
        var roster = [];           // 成员列表 [{name,avatar,role}]
        var onlineCount = 1;
        var role = null, selfName = '';
        var lastMsg = null;        // 合并分组用
        var GROUP_MS = 3 * 60 * 1000;
        var snapped = false;       // 是否已从会话快照恢复房间信息

        var SVG_MEMBERS = '<svg viewBox="0 0 24 24"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>';
        var SVG_LEAVE = '<svg viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>';

        function build() {
          if (layer) return;
          layer = document.createElement('div');
          layer.className = 'nw-collab-pop';
          layer.innerHTML =
            '<div class="nw-smart-stage-bar">' +
              '<span>协作聊天</span>' +
              '<button type="button" class="nw-smart-stage-close">关闭</button>' +
            '</div>' +
            '<div class="nw-collab-room">' +
              '<div class="nw-collab-avatar">🏠</div>' +
              '<div class="nw-collab-room-main">' +
                '<div class="nw-collab-title">协作房间</div>' +
                '<div class="nw-collab-status"><span class="nw-collab-dot"></span>' +
                  '<span class="nw-collab-online">1 人在线</span>' +
                  '<span class="nw-collab-role">管理员</span></div>' +
              '</div>' +
              '<button type="button" class="nw-collab-iconbtn nw-collab-members-btn">' + SVG_MEMBERS +
                '<span class="nw-collab-badge" hidden></span></button>' +
              '<button type="button" class="nw-collab-iconbtn nw-collab-leave">' + SVG_LEAVE + '</button>' +
            '</div>' +
            '<div class="nw-collab-main">' +
              '<div class="nw-collab-msgs"></div>' +
              '<aside class="nw-collab-members">' +
                '<div class="nw-collab-members-head"><span>成员</span>' +
                  '<button type="button" class="nw-collab-members-close">×</button></div>' +
                '<div class="nw-collab-members-list"></div>' +
              '</aside>' +
            '</div>' +
            '<div class="nw-collab-input-row">' +
              '<input class="nw-collab-input" type="text" placeholder="发送消息…" maxlength="500">' +
              '<span class="nw-collab-count">0/500</span>' +
              '<button type="button" class="nw-collab-send" disabled>发送</button>' +
            '</div>' +
            '<div class="nw-collab-resize"></div>' +
            '<div class="nw-collab-modal">' +
              '<div class="nw-collab-modal-card">' +
                '<div class="nw-collab-modal-body"><h3>结束协作</h3><p>结束后所有协作者都会断开连接。</p></div>' +
                '<div class="nw-collab-modal-actions">' +
                  '<button type="button" class="nw-collab-modal-cancel">取消</button>' +
                  '<button type="button" class="nw-collab-confirm">结束</button>' +
                '</div>' +
              '</div>' +
            '</div>';
          (document.body || document.documentElement).appendChild(layer);

          msgsEl = layer.querySelector('.nw-collab-msgs');
          inputEl = layer.querySelector('.nw-collab-input');
          countEl = layer.querySelector('.nw-collab-count');
          sendBtn = layer.querySelector('.nw-collab-send');
          membersEl = layer.querySelector('.nw-collab-members');
          membersListEl = layer.querySelector('.nw-collab-members-list');
          membersBadge = layer.querySelector('.nw-collab-badge');
          modalEl = layer.querySelector('.nw-collab-modal');
          modalTitle = layer.querySelector('.nw-collab-modal-body h3');
          modalText = layer.querySelector('.nw-collab-modal-body p');
          modalConfirm = layer.querySelector('.nw-collab-confirm');
          roomAvatar = layer.querySelector('.nw-collab-avatar');
          roomTitle = layer.querySelector('.nw-collab-title');
          roomOnline = layer.querySelector('.nw-collab-online');
          roomRole = layer.querySelector('.nw-collab-role');
          roomDot = layer.querySelector('.nw-collab-dot');
          leaveBtn = layer.querySelector('.nw-collab-leave');
          membersBtn = layer.querySelector('.nw-collab-members-btn');

          layer.querySelector('.nw-smart-stage-close').addEventListener('click', function (e) {
            e.preventDefault(); e.stopPropagation(); hide();
          });
          sendBtn.addEventListener('click', doSend);
          inputEl.addEventListener('input', refreshComposer);
          inputEl.addEventListener('keydown', function (e) {
            if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
            e.preventDefault(); doSend();
          });
          membersBtn.addEventListener('click', function (e) { e.stopPropagation(); toggleMembers(); });
          layer.querySelector('.nw-collab-members-close').addEventListener('click', function (e) {
            e.stopPropagation(); toggleMembers(false);
          });
          leaveBtn.addEventListener('click', function (e) { e.stopPropagation(); confirmLeave(); });
          layer.querySelector('.nw-collab-modal-cancel').addEventListener('click', function (e) {
            e.stopPropagation(); closeModal();
          });
          modalConfirm.addEventListener('click', function (e) { e.stopPropagation(); doLeave(); });
          modalEl.addEventListener('click', function (e) { if (e.target === modalEl) closeModal(); });

          // 浮层内触摸/按下不冒泡到编辑器画布
          layer.addEventListener('touchstart', function (e) { e.stopPropagation(); }, {passive: true});
          layer.addEventListener('mousedown', function (e) { e.stopPropagation(); }, {passive: true});

          bindDrag();
          bindResize();
        }

        /* 标题栏拖动 */
        function bindDrag() {
          var bar = layer.querySelector('.nw-smart-stage-bar');
          var dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
          function pt(e) { return e.touches ? e.touches[0] : (e.changedTouches ? e.changedTouches[0] : e); }
          function down(e) {
            if (e.target.tagName === 'BUTTON') return;
            var p = pt(e); if (!p) return;
            dragging = true; sx = p.clientX; sy = p.clientY;
            var r = layer.getBoundingClientRect(); ox = r.left; oy = r.top;
            if (e.cancelable) e.preventDefault();
          }
          function move(e) {
            if (!dragging) return;
            var p = pt(e); if (!p) return;
            if (e.cancelable) e.preventDefault();
            var nx = ox + p.clientX - sx, ny = oy + p.clientY - sy;
            var vw = window.innerWidth, vh = window.innerHeight, r = layer.getBoundingClientRect();
            nx = Math.max(0, Math.min(nx, vw - r.width));
            ny = Math.max(0, Math.min(ny, vh - r.height));
            layer.style.left = Math.round(nx) + 'px';
            layer.style.top = Math.round(ny) + 'px';
          }
          function up() { dragging = false; }
          bar.addEventListener('touchstart', down, {passive: false});
          bar.addEventListener('mousedown', down);
          document.addEventListener('touchmove', move, {passive: false});
          document.addEventListener('mousemove', move);
          document.addEventListener('touchend', up);
          document.addEventListener('mouseup', up);
        }

        /* 右下角缩放 */
        function bindResize() {
          var handle = layer.querySelector('.nw-collab-resize');
          var resizing = false, sx = 0, sy = 0, ow = 0, oh = 0;
          var MIN_W = 240, MIN_H = 260;
          function pt(e) { return e.touches ? e.touches[0] : (e.changedTouches ? e.changedTouches[0] : e); }
          function down(e) {
            var p = pt(e); if (!p) return;
            e.stopPropagation();
            resizing = true; sx = p.clientX; sy = p.clientY;
            var r = layer.getBoundingClientRect(); ow = r.width; oh = r.height;
            if (e.cancelable) e.preventDefault();
          }
          function move(e) {
            if (!resizing) return;
            var p = pt(e); if (!p) return;
            if (e.cancelable) e.preventDefault();
            var vw = window.innerWidth, vh = window.innerHeight, r = layer.getBoundingClientRect();
            var w = Math.max(MIN_W, Math.min(ow + p.clientX - sx, vw - r.left));
            var h = Math.max(MIN_H, Math.min(oh + p.clientY - sy, vh - r.top));
            layer.style.width = Math.round(w) + 'px';
            layer.style.height = Math.round(h) + 'px';
          }
          function up() { resizing = false; }
          handle.addEventListener('touchstart', down, {passive: false});
          handle.addEventListener('mousedown', down);
          document.addEventListener('touchmove', move, {passive: false});
          document.addEventListener('mousemove', move);
          document.addEventListener('touchend', up);
          document.addEventListener('mouseup', up);
        }

        function place() {
          if (!layer) return;
          var inj = document.querySelector('.injectionDiv');
          var r = inj ? inj.getBoundingClientRect() : {left: 0, top: 0, width: window.innerWidth, height: window.innerHeight};
          var w = Math.min(340, Math.max(240, r.width - 16));
          var h = Math.min(460, Math.max(260, r.height - 16));
          layer.style.width = w + 'px';
          layer.style.height = h + 'px';
          layer.style.left = Math.round(r.left + (r.width - w) / 2) + 'px';
          layer.style.top = Math.round(r.top + (r.height - h) / 2) + 'px';
        }

        /* 会话快照：进入聊天时补齐房间信息/成员/人数 */
        function snapshot() {
          if (snapped) return;
          snapped = true;
          inv('collabGetSession').then(function (s) {
            if (!s || !s.role) return;
            role = s.role;
            selfName = s.selfName || s.username || '';
            var hostName = s.hostName || '主机';
            roomTitle.textContent = hostName + ' 的协作';
            roomAvatar.textContent = s.hostAvatar || s.selfAvatar || '🏠';
            roomRole.textContent = role === 'host' ? '管理员' : '协作者';
            leaveBtn.title = role === 'host' ? '结束协作' : '退出协作';
            onlineCount = s.onlineCount || 1;
            setOnline(onlineCount);
            setRoster(s.members);
            roomDot.classList.remove('nw-collab-offline');
          }).catch(function () {});
        }

        function setOnline(n) {
          onlineCount = n;
          roomOnline.textContent = n + ' 人在线';
        }
        function setRoster(members) {
          roster = Array.isArray(members) ? members : [];
          if (!membersListEl) return;
          membersListEl.innerHTML = '';
          roster.forEach(function (m) {
            var row = document.createElement('div');
            row.className = 'nw-collab-member';
            var av = document.createElement('div');
            av.className = 'nw-collab-member-avatar'; av.textContent = m.avatar || '👤';
            var nm = document.createElement('div');
            nm.className = 'nw-collab-member-name'; nm.textContent = m.name || '';
            var rl = document.createElement('div');
            rl.className = 'nw-collab-member-role';
            rl.textContent = m.role === 'host' ? '管理员' : '协作者';
            row.appendChild(av); row.appendChild(nm); row.appendChild(rl);
            membersListEl.appendChild(row);
          });
          var head = membersEl.querySelector('.nw-collab-members-head span');
          if (head) head.textContent = '成员 ' + roster.length;
        }
        function toggleMembers(force) {
          var open = typeof force === 'boolean' ? force : !membersEl.classList.contains('nw-collab-members-open');
          membersEl.classList.toggle('nw-collab-members-open', open);
          if (open) membersBadge.hidden = true;
        }

        function fmtTime(ts) {
          var d = new Date(ts || Date.now());
          var p = function (n) { return n < 10 ? '0' + n : '' + n; };
          return p(d.getHours()) + ':' + p(d.getMinutes());
        }
        function render() {
          if (!msgsEl) return;
          msgsEl.innerHTML = '';
          lastMsg = null;
          cache.forEach(function (m) {
            var row = document.createElement('div');
            if (m.sys) {
              row.className = 'nw-collab-sys'; row.textContent = m.text;
              msgsEl.appendChild(row); lastMsg = null; return;
            }
            var ts = m.ts || Date.now();
            var grouped = lastMsg && lastMsg.self === m.self && lastMsg.from === m.from && (ts - lastMsg.ts) < GROUP_MS;
            row.className = 'nw-collab-row' + (m.self ? ' nw-collab-self' : '') + (grouped ? ' nw-collab-grouped' : '');
            if (!m.self && !grouped && m.from) {
              var f = document.createElement('div');
              f.className = 'nw-collab-from';
              f.innerHTML = '';
              var av = document.createElement('b'); av.textContent = m.avatar || '👤';
              f.appendChild(av);
              f.appendChild(document.createTextNode(m.from));
              row.appendChild(f);
            }
            var b = document.createElement('div');
            b.className = 'nw-collab-bubble'; b.textContent = m.text;
            row.appendChild(b);
            var t = document.createElement('div');
            t.className = 'nw-collab-time'; t.textContent = fmtTime(ts);
            row.appendChild(t);
            if (grouped && lastMsg.timeEl && lastMsg.timeEl.parentNode) {
              lastMsg.timeEl.parentNode.removeChild(lastMsg.timeEl);
            }
            msgsEl.appendChild(row);
            lastMsg = {self: m.self, from: m.from, ts: ts, timeEl: t};
          });
          msgsEl.scrollTop = msgsEl.scrollHeight;
        }
        function append(m) {
          cache.push(m);
          if (cache.length > 300) cache.shift();
          if (!m.self && !m.sys && !membersEl.classList.contains('nw-collab-members-open')) {
            membersBadge.hidden = false;
            membersBadge.textContent = '1';
          }
          if (layer && layer.classList.contains('nw-collab-pop-show')) render();
        }

        function refreshComposer() {
          if (!inputEl) return;
          var len = inputEl.value.length;
          sendBtn.disabled = inputEl.value.trim().length === 0;
          countEl.classList.toggle('nw-collab-count-show', len >= 400);
          countEl.textContent = len + '/500';
        }
        function doSend() {
          var text = inputEl.value.trim();
          if (!text) return;
          inv('collabChat', {text: text});
          inputEl.value = '';
          refreshComposer();
          inputEl.focus();
        }

        function confirmLeave() {
          var isHost = role === 'host';
          modalTitle.textContent = isHost ? '结束协作' : '退出协作';
          modalText.textContent = isHost
            ? '结束后房间会关闭，所有协作者都将断开连接。'
            : '退出后将不再接收房间里的项目更新。';
          modalConfirm.textContent = isHost ? '结束协作' : '退出';
          modalEl.classList.add('nw-collab-modal-show');
        }
        function closeModal() { modalEl.classList.remove('nw-collab-modal-show'); }
        function doLeave() {
          closeModal();
          leaveBtn.disabled = true;
          inv('collabEnd').then(function () { hide(); });
        }

        function open() {
          var first = !layer;
          build();
          if (first) place(); // 仅首次打开定位；之后保留用户拖动/缩放的位置尺寸
          layer.classList.add('nw-collab-pop-show');
          snapshot();
          render();
          setTimeout(function () { try { inputEl.focus(); } catch (e) {} }, 40);
        }
        function hide() {
          if (layer) layer.classList.remove('nw-collab-pop-show');
        }

        window.__nwCollabChat = {open: open, hide: hide};

        /* 事件：Java collabUIEvent 投递到 editor（module=editor, collab-*） */
        on('editor', 'collab-chat-message', function (d) {
          if (!d) return;
          if (d.isSystem || d.type === 'system') {
            append({sys: true, text: d.text || ''});
          } else {
            append({self: !!d.isSelf, from: d.from || '', text: d.text || '', avatar: d.avatar, ts: d.timestamp});
          }
        });
        // 成员加入/离开：补齐在线人数与列表
        function onMemberChange(d) {
          if (!d) return;
          if (typeof d.onlineCount === 'number') setOnline(d.onlineCount);
          if (Array.isArray(d.members)) setRoster(d.members);
        }
        on('editor', 'collab-client-join', function (d) {
          onMemberChange(d);
          append({sys: true, text: (d && d.username || '成员') + ' 加入了协作'});
        });
        on('editor', 'collab-client-leave', function (d) {
          onMemberChange(d);
          append({sys: true, text: (d && d.username || '成员') + ' 离开了协作'});
        });
        on('editor', 'collab-member-joined', function (d) {
          onMemberChange(d);
          append({sys: true, text: (d && d.username || '成员') + ' 加入了协作'});
        });
        on('editor', 'collab-member-left', function (d) {
          onMemberChange(d);
          append({sys: true, text: (d && d.username || '成员') + ' 离开了协作'});
        });
        on('editor', 'collab-permission-denied', function (d) {
          append({sys: true, text: (d && d.message) || '项目更新被主机拒绝'});
        });
        on('editor', 'collab-collaboration-ended', function (d) {
          var reasons = {'host-ended': '主机已结束本次协作', 'connection-lost': '与主机的连接已断开'};
          var reason = reasons[d && d.reason] || '协作已结束';
          roomDot.classList.add('nw-collab-offline');
          append({sys: true, text: reason});
          toggleMembers(false);
          closeModal();
          if (inputEl) { inputEl.disabled = true; sendBtn.disabled = true; }
          role = null;
        });
        // 视口变化时只把浮层夹回可见范围，不重置用户自定义的大小/位置
        window.addEventListener('resize', function () {
          if (!layer || !layer.classList.contains('nw-collab-pop-show')) return;
          var r = layer.getBoundingClientRect();
          var nx = Math.min(Math.max(0, r.left), window.innerWidth - r.width);
          var ny = Math.min(Math.max(0, r.top), window.innerHeight - r.height);
          layer.style.left = Math.round(nx) + 'px';
          layer.style.top = Math.round(ny) + 'px';
        });
      })();

      /* ---------------- #2b 编辑器内嵌页浮窗（AI / 项目分析 / 待办 / 协作）----------------
         菜单点击后不再弹独立 Activity，而是在编辑器上盖一个可拖动/缩放的 iframe。
         iframe 内的 bridge.js 以 __nwembed=1 进入代理模式，把 inv/hub 经 postMessage
         交给这里的 message 处理器，用编辑器的桥（WIN_TYPE='editor'）真正执行并回投。 */
      (function () {
        var rows = Object.create(null); // key -> {layer, frame, opts}
        var order = [];                 // key 顺序，事件转发遍历用
        var zTop = 120;                 // 当前最高层级，点击浮窗时递增置顶

        function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }

        // CSS 里 .nw-embed-pop 的 z-index:120 !important，普通内联样式压不过，
        // 必须用 setProperty 的 important 形式覆盖，才能把点中的浮窗提到最前。
        function bringToFront(layer) {
          zTop += 1;
          layer.style.setProperty('z-index', String(zTop), 'important');
        }

        function bindDrag(handle, layer, getStart, apply) {
          var active = false, sx = 0, sy = 0, bx = 0, by = 0;
          function down(e) {
            // 点按钮（关闭等）不启动拖动，也不 preventDefault，否则会吞掉按钮的 click
            if (e.target && e.target.tagName === 'BUTTON') return;
            if (e.button !== undefined && e.button !== 0) return;
            active = true;
            var p = point(e);
            sx = p.x; sy = p.y;
            var s = getStart(); bx = s.x; by = s.y;
            if (e.cancelable) e.preventDefault();
          }
          function move(e) {
            if (!active) return;
            var p = point(e);
            apply(bx + (p.x - sx), by + (p.y - sy));
            if (e.cancelable) e.preventDefault();
          }
          function up() { active = false; }
          function point(e) {
            if (e.touches && e.touches[0]) return {x: e.touches[0].clientX, y: e.touches[0].clientY};
            if (e.changedTouches && e.changedTouches[0]) return {x: e.changedTouches[0].clientX, y: e.changedTouches[0].clientY};
            return {x: e.clientX, y: e.clientY};
          }
          handle.addEventListener('touchstart', down, {passive: false});
          handle.addEventListener('mousedown', down);
          document.addEventListener('touchmove', move, {passive: false});
          document.addEventListener('mousemove', move);
          document.addEventListener('touchend', up);
          document.addEventListener('mouseup', up);
        }

        function build(key, opts) {
          if (rows[key]) return rows[key];
          var layer = document.createElement('div');
          layer.className = 'nw-embed-pop';
          var w = Math.min(opts.width || 420, window.innerWidth - 24);
          var h = Math.min(opts.height || 560, window.innerHeight - 24);
          layer.style.width = w + 'px';
          layer.style.height = h + 'px';
          layer.style.left = Math.round((window.innerWidth - w) / 2) + 'px';
          layer.style.top = Math.round((window.innerHeight - h) / 2) + 'px';
          layer.innerHTML =
            '<div class="nw-smart-stage-bar">' +
              '<span>' + (opts.title || '') + '</span>' +
              '<button type="button" class="nw-smart-stage-close">关闭</button>' +
            '</div>';
          var frame = document.createElement('iframe');
          frame.className = 'nw-embed-frame';
          frame.setAttribute('title', opts.title || '');
          frame.setAttribute('allow', 'clipboard-read; clipboard-write');
          layer.appendChild(frame);
          var resize = document.createElement('div');
          resize.className = 'nw-collab-resize';
          layer.appendChild(resize);
          (document.body || document.documentElement).appendChild(layer);

          rows[key] = {layer: layer, frame: frame, opts: opts};
          order.push(key);

          // 点击浮窗任意位置（标题栏/边框）就置顶，解决多窗口叠放时无法切换前后
          layer.addEventListener('mousedown', function () { bringToFront(layer); });
          layer.addEventListener('touchstart', function () { bringToFront(layer); }, {passive: true});

          layer.querySelector('.nw-smart-stage-close').addEventListener('click', function (e) {
            e.preventDefault(); e.stopPropagation();
            hide(key);
          });
          bindDrag(layer.querySelector('.nw-smart-stage-bar'), layer, function () {
            var r = layer.getBoundingClientRect();
            return {x: r.left, y: r.top};
          }, function (x, y) {
            layer.style.left = Math.round(clamp(x, 0, Math.max(0, window.innerWidth - layer.offsetWidth))) + 'px';
            layer.style.top = Math.round(clamp(y, 0, Math.max(0, window.innerHeight - layer.offsetHeight))) + 'px';
          });
          bindDrag(resize, layer, function () {
            return {x: layer.offsetWidth, y: layer.offsetHeight};
          }, function (x, y) {
            layer.style.width = Math.round(clamp(x, 280, window.innerWidth)) + 'px';
            layer.style.height = Math.round(clamp(y, 260, window.innerHeight)) + 'px';
          });
          window.addEventListener('resize', function () {
            if (!layer.classList.contains('nw-embed-pop-show')) return;
            var r = layer.getBoundingClientRect();
            layer.style.left = Math.round(clamp(r.left, 0, Math.max(0, window.innerWidth - r.width))) + 'px';
            layer.style.top = Math.round(clamp(r.top, 0, Math.max(0, window.innerHeight - r.height))) + 'px';
          });
          return rows[key];
        }

        function hide(key) {
          var row = rows[key];
          if (row) row.layer.classList.remove('nw-embed-pop-show');
        }

        function open(opts) {
          var row = build(opts.key, opts);
          row.opts = opts;
          var src = opts.url + (opts.url.indexOf('?') >= 0 ? '&' : '?') + '__nwembed=1';
          if (row.frame.getAttribute('src') !== src) row.frame.setAttribute('src', src);
          row.layer.classList.add('nw-embed-pop-show');
          bringToFront(row.layer);
        }

        /* iframe → 编辑器：rpc / hub 转发。以编辑器 WIN_TYPE 走真正桥，回投后 postMessage 回 iframe。 */
        window.addEventListener('message', function (e) {
          var d = e.data;
          if (!d || !d.__nwEmbed) return;
          var rec = null;
          for (var i = 0; i < order.length; i++) {
            var r = rows[order[i]];
            if (r && r.frame.contentWindow === e.source) { rec = r; break; }
          }
          if (!rec) return;
          // iframe 内部（用户点网页内容区）也会通知父窗口把所属浮窗置顶
          if (d.__nwEmbed === 'focus') {
            bringToFront(rec.layer);
            return;
          }
          if (d.__nwEmbed === 'rpc') {
            var promise;
            // collab 模式 iframe 读不到窗口 payload，由打开时的 opts.mode 补回
            if (d.method === 'collabGetMode' && rec.opts.mode) {
              promise = Promise.resolve(rec.opts.mode);
            } else {
              promise = inv(d.method, d.args);
            }
            Promise.resolve(promise).then(function (result) {
              // 必须 stringify：inv() 的 result 已是解析后的 JS 值（如 'zh'/'dark' 字符串），
              // 直接把字符串塞进 json 会让 iframe 侧 parseEvtPayload 再 JSON.parse('zh') 抛错→null，
              // 导致 AI 变英文、主题恒为 light。统一 stringify 后标量/对象都能正确还原。
              try { e.source.postMessage({__nwEmbedCb: 1, id: d.id, json: JSON.stringify(result === undefined ? null : result)}, '*'); } catch (err) {}
            }).catch(function (err) {
              try { e.source.postMessage({__nwEmbedCb: 1, id: d.id, json: JSON.stringify({__nwError: true, message: String(err && err.message || err)})}, '*'); } catch (err2) {}
            });
          } else if (d.__nwEmbed === 'hub') {
            try { window.__nw.hubRespond(d.requestId, d.data); } catch (err) {}
          }
        });

        /* 编辑器 → iframe：Java 推给编辑器的事件转发给声明订阅的浮窗。
           协作在编辑器是 module='editor'/event='collab-*'；协作页订阅 module='collab'/原名。 */
        var origEvt = window.__nw.evt;
        window.__nw.evt = function (module, event, json) {
          try { origEvt(module, event, json); } catch (e) {}
          var fm = module, fe = event;
          if (module === 'editor' && typeof event === 'string' && event.indexOf('collab-') === 0) {
            fm = 'collab'; fe = event.slice(7);
          }
          // 主题/语言：Java 把这些变更推给编辑器窗口（module='editor'），独立窗口时
          // 各页面靠自己的 onThemeChanged/onLocaleChanged 收；iframe 没有独立窗口，
          // 这里按浮窗 uiModule 映射并转发，否则浮窗永远停在浅色/英文。
          var isTheme = module === 'editor' && (event === 'theme-changed' || event === 'global-ui-theme-changed');
          var isLocale = module === 'editor' && event === 'locale-changed';
          for (var i = 0; i < order.length; i++) {
            var r = rows[order[i]];
            if (!r || !r.layer.classList.contains('nw-embed-pop-show')) continue;
            if (isTheme || isLocale) {
              var um = r.opts.uiModule;
              if (!um) continue;
              if (isTheme) {
                // json 可能是裸主题字符串 '"dark"' 或 {theme:'dark'}，统一成 {theme} 对象
                var tv = parseEvtPayload(json);
                var theme = typeof tv === 'string' ? tv : (tv && tv.theme);
                // bootstrapTheme/broadcastTheme 有时用裸字符串注入，parseEvtPayload 会返回 null，
                // 这里直接从原始值兜底提取
                if (!theme && typeof json === 'string') theme = json.replace(/^"+|"+$/g, '');
                try { r.frame.contentWindow.postMessage({__nwEmbedEvt: 1, module: um, event: 'theme-changed', json: {theme: theme}}, '*'); } catch (e3) {}
              } else {
                try { r.frame.contentWindow.postMessage({__nwEmbedEvt: 1, module: um, event: 'locale-changed', json: json}, '*'); } catch (e4) {}
              }
              continue;
            }
            var sub = r.opts.eventModule;
            if (!sub) continue;
            if (fm === 'collab' && sub !== 'collab') continue;
            if (fm !== 'collab' && sub === 'collab') continue;
            try { r.frame.contentWindow.postMessage({__nwEmbedEvt: 1, module: fm, event: fe, json: json}, '*'); } catch (e2) {}
          }
        };

        window.__nwEmbedPop = {open: open, hide: hide};
      })();

      /* ---------------- #3 工具栏「添加角色/添加背景」下拉按钮 ----------------
         两个红色圆按钮由 CSS 隐藏（DOM 保留），这里在工具栏内建两个文字按钮，
         下拉项直接取自原生 action-menu 的按钮并程序化 click，功能零损失。 */
      var addBtns = [];
      var addMenu = null;
      var ADD_LABELS = {
        'Choose a Sprite': '选择角色', 'Upload Sprite': '上传角色',
        'Surprise': '随机角色', 'Paint': '绘制角色',
        'Choose a Backdrop': '选择背景', 'Upload Backdrop': '上传背景',
        'Surprise Backdrop': '随机背景', 'Paint a Backdrop': '绘制背景'
      };
      function closeAddMenu() {
        if (!addMenu) return;
        try { if (addMenu.parentNode) addMenu.parentNode.removeChild(addMenu); } catch (e) {}
        addMenu = null;
      }
      function openAddMenu(btn, addSel) {
        closeAddMenu();
        var root = document.querySelector(addSel);
        if (!root) return;
        var items = [], seen = {};
        var nodes = root.querySelectorAll('button');
        for (var i = 0; i < nodes.length; i++) {
          var el = nodes[i];
          var aria = el.getAttribute('aria-label') || el.title || '';
          if (!aria || seen[aria]) continue;
          seen[aria] = 1;
          items.push({ label: ADD_LABELS[aria] || aria, el: el });
        }
        if (!items.length) return;
        var m = document.createElement('div');
        m.className = 'nw-add-menu';
        m.setAttribute('data-nw-for', addSel);
        for (var j = 0; j < items.length; j++) {
          (function (it) {
            var b = document.createElement('button');
            b.type = 'button';
            b.textContent = it.label;
            b.addEventListener('click', function (e) {
              e.preventDefault(); e.stopPropagation();
              closeAddMenu();
              try { it.el.click(); } catch (err) {}
            });
            m.appendChild(b);
          })(items[j]);
        }
        document.body.appendChild(m);
        var r = btn.getBoundingClientRect();
        var left = Math.max(8, Math.min(r.left, window.innerWidth - m.offsetWidth - 8));
        m.style.left = Math.round(left) + 'px';
        addMenu = m;
      }
      function makeAddBtn(label, addSel, extra) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'nw-add-btn' + (extra ? ' ' + extra : '');
        b.textContent = label;
        b.addEventListener('click', function (e) {
          e.preventDefault(); e.stopPropagation();
          if (addMenu && addMenu.getAttribute('data-nw-for') === addSel) { closeAddMenu(); return; }
          openAddMenu(b, addSel);
        });
        return b;
      }
      function ensureAddButtons() {
        if (!active()) return;
        var mm = document.querySelector('[class*="menu-bar_main-menu_"]');
        if (!mm) return;
        if (!addBtns.length) {
          addBtns = [
            makeAddBtn('＋角色', '[class*="sprite-selector_add-button_"]', 'nw-add-1'),
            makeAddBtn('＋背景', '[class*="stage-selector_add-button_"]', 'nw-add-2')
          ];
        }
        for (var i = 0; i < addBtns.length; i++) {
          if (addBtns[i].parentNode !== mm) mm.appendChild(addBtns[i]);
        }
        /* 先按「流内布局」测量：若沿用 fixed 状态测量，按钮回到屏内会造成
           over=false -> 移除 class -> 按钮回流又超宽 -> 加回 class 的闪烁震荡 */
        var root = document.documentElement;
        if (root.classList.contains('nw-add-fixed')) root.classList.remove('nw-add-fixed');
        var over = false;
        for (var k = 0; k < addBtns.length; k++) {
          if (addBtns[k].getBoundingClientRect().right > window.innerWidth - 2) { over = true; break; }
        }
        root.classList.toggle('nw-add-fixed', over);
      }
      /* ---------------- #11 工具栏细节清理（React 重渲染后需重跑） ----------------
         1) 下拉箭头：原生 8×5 裸 img 无类名，CSS 选不中；唯一可靠特征是
            naturalWidth=8 && naturalHeight=5（data-uri svg 加载完成后生效）
         2) 空壳项：监视器/标题字段隐藏后剩 ~2px 宽的壳，参与 space-between
            均分会凭空多出两个间隙，一并隐藏 */
      /* 图标是否带有真实内容：旋转/软键盘等瞬间页面尚未重排，
         所有 getBoundingClientRect() 都返回 0，旧逻辑据此把含设置
         齿轮的整组按钮（file-group）误判成空壳隐藏，且竖屏内没有
         任何恢复路径（只有进横屏才还原）——表现为“设置按钮莫名
         其妙消失”。naturalWidth 是加载结果、与布局无关，已加载的
         图标恒视为可见；svg 节点同理保守视为可见。 */
      function iconLoaded(el) {
        try {
          if (el.tagName === 'SVG') return true;
          if (el.tagName === 'IMG' && el.naturalWidth > 0) return true;
        } catch (e) {}
        return false;
      }
      function tidyMenuBar() {
        if (!active()) return;
        var mm = document.querySelector('[class*="menu-bar_main-menu_"]');
        if (!mm) return;
        markMovedMenuItems();
        var imgs = mm.querySelectorAll('img');
        for (var i = 0; i < imgs.length; i++) {
          var im = imgs[i];
          if (im.naturalWidth === 8 && im.naturalHeight === 5 && im.style.display !== 'none') {
            im.style.display = 'none';
          }
        }
        var kids = mm.children;
        for (var j = 0; j < kids.length; j++) {
          var k = kids[j];
          if (k.classList.contains('nw-add-btn') || k.classList.contains('nw-moved-item')) continue;
          var gs = k.querySelectorAll('img,svg');
          /* 有图标的组一律视为内容组：img 挂在 display:none 子树里时浏览器
             根本不加载/解码，naturalWidth 恒为 0——曾经用「已解码才可见」
             判定，React 重建主菜单的瞬间（切语言/主题/保存项目等）图标尚未
             解码，恰好被保活轮询把含设置齿轮的整组（file-group）误判成空壳
             隐藏；隐藏后图标永远不再解码，自愈也永远命不中，表现为底栏最左
             侧的「设置」按钮莫名其妙消失。现在只要组内存在图标节点就不隐藏，
             已被误隐藏的组也一律恢复。真正的空壳（divider、CPU 监视器隐藏
             后的残壳等，组内无任何 img/svg）才按宽度清理。 */
          var hasAnyIcon = gs.length > 0;
          var hasVis = false;
          for (var m = 0; m < gs.length; m++) {
            if (gs[m].getBoundingClientRect().width > 2 || iconLoaded(gs[m])) { hasVis = true; break; }
          }
          if (k.style.display === 'none') {
            /* 自愈：历史版本可能在图标未解码的瞬间把含设置齿轮的整组按钮
               误标成空壳隐藏；组内只要还挂着图标节点就立即恢复 */
            if (hasVis || hasAnyIcon) k.style.removeProperty('display');
            continue;
          }
          if (!hasVis && !hasAnyIcon && k.getBoundingClientRect().width < 6) k.style.display = 'none';
        }
      }

      /* ---------------- 进入横屏：还原被竖屏改造动过的原生 DOM ----------------
         竖屏 JS 会用内联样式 / DOM 改动改造原版元素（查找框定位、二级菜单
         坐标、下拉箭头隐藏等）。旋转到横屏后 CSS 规则（全部带 html.nw-portrait
         前缀）已失效，但内联样式仍压在原版 UI 上——表现为查找框悬空错位、
         设置二级菜单跑到屏幕外、下拉菜单缺展开箭头。这里统一还原。
         只清「我们写入过的」内联样式（!important 或与写入条件完全一致的
         display:none），不碰 React / 原生插件自己设置的内联值。 */
      function restoreNativeUi() {
        try {
          // (1) 查找框：layoutFindBar 写入的 fixed 定位内联样式全部撤掉
          var fb = document.querySelector('.sa-find-bar');
          if (fb && fb.style) {
            var fbProps = ['position', 'top', 'height', 'left', 'width', 'right', 'bottom'];
            for (var i = 0; i < fbProps.length; i++) {
              if (fb.style.getPropertyPriority(fbProps[i]) === 'important') {
                fb.style.removeProperty(fbProps[i]);
              }
            }
          }
          // (2) 设置二级菜单：收起并清掉 placeSubmenu 写入的内联坐标
          //    （竖屏展开后旋转的存量残留；横屏回到原生 absolute 定位，
          //    触屏下由 html.nw-landscape.nw-touch 规则按需重新展开）
          var opened = document.querySelectorAll('[data-nw-expanded="1"]');
          for (var j = 0; j < opened.length; j++) {
            opened[j].removeAttribute('data-nw-expanded');
            for (var m = 0; m < opened[j].children.length; m++) {
              var sub = opened[j].children[m];
              if (String(sub.className || '').indexOf('menu_submenu_') < 0) continue;
              var subProps = ['left', 'top', 'width', 'max-height'];
              for (var n = 0; n < subProps.length; n++) {
                if (sub.style.getPropertyPriority(subProps[n]) === 'important') {
                  sub.style.removeProperty(subProps[n]);
                }
              }
            }
          }
          // (3) 工具栏：恢复被 tidyMenuBar 隐藏的下拉箭头与空壳项
          //    （横屏原版 UI 需要原生箭头；高级设置/插件按钮恢复原生位置）
          var mm = document.querySelector('[class*="menu-bar_main-menu_"]');
          if (mm) {
            var imgs = mm.querySelectorAll('img');
            for (var p = 0; p < imgs.length; p++) {
              var im = imgs[p];
              if (im.naturalWidth === 8 && im.naturalHeight === 5 && im.style.display === 'none') {
                im.style.removeProperty('display');
              }
            }
            var kids = mm.children;
            for (var q = 0; q < kids.length; q++) {
              var k = kids[q];
              if (k.classList.contains('nw-add-btn') || k.classList.contains('nw-moved-item')) continue;
              if (k.style.display === 'none') k.style.removeProperty('display');
            }
          }
        } catch (e) { /* 还原失败不影响横屏原版 UI 主体 */ }
      }

      /* ---------------- 底栏精简：高级设置 / 插件移入「更多」下拉 ----------------
         两个按钮的图标资源哈希由打包产物固定：Advanced（tw-advanced 的 T 图标）
         与 Addons（拼图图标）。竖屏下隐藏原按钮（React 节点仍保留，display:none
         也能 click() 触发原回调），并在「更多」菜单展开时追加两个菜单项，
         复用现有菜单项的 class 保持样式一致；整条工具栏随之缩短并居中，
         圆角避开屏幕 R 角。 */
      var MOVED_MENU_ITEMS = [
        { hash: 'e04d8c93cf14ec09031b47d619c04f74', cls: 'nw-moved-advanced', label: '高级设置' },
        { hash: '9e180d3ed4f47959725a73a95a6a01e5', cls: 'nw-moved-addons', label: '插件' }
      ];
      function markMovedMenuItems() {
        if (!active()) return;
        var mm = document.querySelector('[class*="menu-bar_main-menu_"]');
        if (!mm) return;
        var fg = mm.querySelector('[class*="menu-bar_file-group_"]');
        if (!fg) return;
        /* 找被搬移按钮时只认 file-group 直属按钮内的图标，且排除任何菜单
           容器：点击「设置」后 React 会把设置下拉渲染进设置按钮内部，
           下拉里的「高级设置」选项与被搬移的高级设置按钮共用同一图标
           hash（e04d8c93…）。旧实现 mm.querySelector 全局找 + closest()
           会先命中下拉里的那份 img、沿父链爬到设置按钮本身，把它标成
           nw-moved-item（CSS display:none !important）——底栏最左侧的
           「设置」按钮一点就消失，关掉下拉后标记仍残留。 */
        var keep = [];
        for (var i = 0; i < MOVED_MENU_ITEMS.length; i++) {
          var mk = MOVED_MENU_ITEMS[i];
          var item = null;
          /* 遍历全部同名图标取第一个不在菜单容器里的：设置下拉展开时
             querySelector 会先返回下拉里的那份（下拉渲染在设置按钮内部、
             DOM 顺序靠前），直接排除会漏掉真正的按钮图标 */
          var imgs = fg.querySelectorAll(':scope > [class*="menu-bar_menu-bar-item_"] img[src*="' + mk.hash + '"]');
          for (var q = 0; q < imgs.length; q++) {
            if (imgs[q].closest('[class*="menu-bar_menu-bar-menu_"], [class*="menu_menu_"], [class*="settings-menu_"]')) continue;
            var cand = imgs[q].closest('[class*="menu-bar_menu-bar-item_"]');
            if (cand && cand.parentElement === fg) { item = cand; break; }
          }
          if (item) { item.classList.add('nw-moved-item', mk.cls); keep.push(item); }
        }
        /* 自愈：清掉 file-group 直属按钮上不属于命中集合的搬移标记
           （修复历史误标残留，含设置下拉展开瞬间被标上的情况） */
        var direct = fg.querySelectorAll(':scope > [class*="menu-bar_menu-bar-item_"]');
        for (var d = 0; d < direct.length; d++) {
          if (keep.indexOf(direct[d]) >= 0) continue;
          for (var j = 0; j < MOVED_MENU_ITEMS.length; j++) {
            direct[d].classList.remove('nw-moved-item', MOVED_MENU_ITEMS[j].cls);
          }
        }
      }
      function ensureMoreMenuExtras() {
        if (!active()) return;
        markMovedMenuItems();
        var mm = document.querySelector('[class*="menu-bar_main-menu_"]');
        if (!mm) return;
        /* 更多按钮 = file-group 内最后一个 textContent 含「更多」的直属
           按钮。菜单展开时 React 把菜单 wrapper 渲染进按钮内部，按钮
           textContent 变成「更多+全部菜单项文案」，精确匹配会失配；从后
           往前扫可在展开/收起两种状态下都命中。不能按主菜单顶层组匹配
           ——更多按钮在 file-group 内部，历史实现在顶层组里找（file-group
           整组被跳过）永远找不到，「高级设置/插件移入更多菜单」因此从未
           生效过。 */
        var fgx = mm.querySelector('[class*="menu-bar_file-group_"]');
        var moreItem = null;
        if (fgx) {
          var directs = fgx.querySelectorAll(':scope > [class*="menu-bar_menu-bar-item_"]');
          for (var i = directs.length - 1; i >= 0; i--) {
            if ((directs[i].textContent || '').indexOf('更多') >= 0) { moreItem = directs[i]; break; }
          }
        }
        if (!moreItem) return;
        var ul = moreItem.querySelector('[class*="menu-bar_menu-bar-menu_"] > ul[class*="menu_menu_"]');
        if (!ul) return; // 菜单未展开
        if (ul.querySelector('.nw-more-extra')) return;
        var proto = ul.querySelector('li[class*="menu_menu-item_"]');
        if (!proto) return;
        for (var j = 0; j < MOVED_MENU_ITEMS.length; j++) {
          (function (mk) {
            var fge = mm.querySelector('[class*="menu-bar_file-group_"]');
            var origin = fge ? fge.querySelector('.' + mk.cls) : null;
            if (!origin) return;
            var li = proto.cloneNode(false);
            li.className = (proto.className || '') + ' nw-more-extra nw-more-extra-' + mk.cls;
            li.textContent = mk.label;
            li.setAttribute('role', 'menuitem');
            li.addEventListener('click', function () {
              setTimeout(function () {
                // 先触发原按钮（React onClick 仍在），再点「更多」收起菜单
                try { origin.click(); } catch (err) {}
                try { moreItem.click(); } catch (err) {}
              }, 0);
            });
            ul.appendChild(li);
          })(MOVED_MENU_ITEMS[j]);
        }
      }

      document.addEventListener('click', function (e) {
        if (!addMenu) return;
        if (addMenu.contains(e.target)) return;
        if (e.target && e.target.closest && e.target.closest('.nw-add-btn')) return;
        closeAddMenu();
      }, true);

      /* ---------------- #6 按选中 Tab 决定查找框长度 ---------------- */
      function syncTabClass() {
        if (!active()) return;
        var tabs = document.querySelectorAll('ul[class*="gui_tab-list_"] > li, ul[class*="gui_tab-list_"] > [role="tab"]');
        if (!tabs.length) return;
        var f = tabs[0];
        var sel = f.getAttribute('aria-selected') === 'true' ||
                  (f.className && String(f.className).indexOf('selected') >= 0);
        document.documentElement.classList.toggle('nw-no-ext', !sel);
      }
      document.addEventListener('click', function (e) {
        if (e.target && e.target.closest && e.target.closest('ul[class*="gui_tab-list_"]')) {
          setTimeout(syncTabClass, 60);
          setTimeout(syncTabClass, 300);
        }
      }, true);

      /* ---------------- Blockly 竖屏接管 ---------------- */
      var patchedWs = null;
      /* 竖屏保持 Scratch 原生竖向排列（左侧分类列 + 竖排积木抽屉 + 右侧画布），
         只把抽屉从原生 250px 收窄到 140px：原生 310px 总宽会让 360px 屏的
         代码画布只剩 ~50px（积木拖出来没地方放）。
         收窄必须同时改两个「原型字段」——getMetrics().absoluteLeft 读的是
         toolbox.width（原型写死 310，不读 DOM），抽屉显示宽度读的是
         flyout.DEFAULT_WIDTH（原型 250）；只改一个，画布与抽屉位置就会错位 */
      function applyFlyoutWidth(ws, narrow) {
        if (!ws) return;
        try {
          var flyout = null, tb = null;
          try { flyout = ws.getFlyout ? ws.getFlyout() : ws.flyout_; } catch (e) {}
          try { tb = ws.getToolbox ? ws.getToolbox() : ws.toolbox_; } catch (e) {}
          if (narrow) {
            if (flyout && typeof flyout.DEFAULT_WIDTH === 'number') flyout.DEFAULT_WIDTH = 140;
            if (tb && typeof tb.width === 'number') tb.width = 200;   // 60 分类 + 140 抽屉
          } else {
            if (flyout && flyout.constructor && flyout.constructor.prototype &&
                typeof flyout.constructor.prototype.DEFAULT_WIDTH === 'number') {
              flyout.DEFAULT_WIDTH = flyout.constructor.prototype.DEFAULT_WIDTH;
            }
            if (tb && tb.constructor && tb.constructor.prototype &&
                typeof tb.constructor.prototype.width === 'number') {
              tb.width = tb.constructor.prototype.width;
            }
          }
          if (flyout && flyout.position) flyout.position();
        } catch (e) { /* 保底：极旧内核下不收窄，布局仍是原生竖排 */ }
      }
      function reflowBlockly() {
        if (!patchedWs) return;
        var SB = window.ScratchBlocks;
        // fixed 定位基准：写入可视区尺寸，避免布局视口与可视区不一致时元素飞出屏幕
        try {
          var dv = document.documentElement.style;
          dv.setProperty('--nw-vw', window.innerWidth + 'px');
          dv.setProperty('--nw-vh', window.innerHeight + 'px');
        } catch (e) {}
        // 用静态 setTopLevelWorkspaceMetrics_ 直接触发 translate，最可靠
        try {
          if (SB && SB.WorkspaceSvg && SB.WorkspaceSvg.setTopLevelWorkspaceMetrics_) {
            SB.WorkspaceSvg.setTopLevelWorkspaceMetrics_.call(patchedWs, {});
          }
        } catch (e) {}
        try { if (typeof patchedWs.setMetrics === 'function') patchedWs.setMetrics({}); } catch (e) {}
        try { patchedWs.resize(); } catch (e) {}
        try { if (SB && SB.svgResize) SB.svgResize(patchedWs); } catch (e) {}
        // 把缩放控件钉到编程区左下角：y = 编辑区底 - 控件高(约132)
        try {
          var inj = document.querySelector('.injectionDiv');
          if (inj && inj.clientHeight > 0) {
            var zy = Math.max(120, inj.clientHeight - 132);
            document.documentElement.style.setProperty('--nw-zoom-y', zy + 'px');
          }
        } catch (e) {}
      }
      /* ---------------- 编辑器排列方式（horizontal / vertical） ----------------
         仅竖屏生效。horizontal 为 Scratch 原生竖排（左分类列 + 竖抽屉在左、
         画布在右），按钮沿用原生位置；vertical 把代码列表（分类列 + 抽屉）
         压到上方 2/5、画布移到下方 3/5 横跨全宽。

         做法不是拆 DOM，而是可逆地覆盖 Blockly 的
           ws.getMetrics() / flyout.position() / flyout.getWidth() /
           flyout.isDragTowardWorkspace()
         让 absoluteTop 下移 topH、view 缩到下方，抽屉改从 (60,0) 起铺满
         (W-60, topH)。Blockly 的落点换算读同一份 metrics/translate，
         因此拖出的积木落点与手指位置天然对齐；垂直排列下「向下拖」才
         算拖向画布，故 isDragTowardWorkspace 改判 90° ± range。
         切回 horizontal / 横屏时把方法逐个还原，零残留。 */
      function readLayout() {
        // 本次会话内以 sessionStorage 为准：页面 reload 后同步桥可能尚未就绪
        // 或读到默认横向，会表现为「设置是纵向、画面却是横向」。Java 只在
        // 会话首次提供初值；桌面设置切换时由 editor-layout-changed 事件改写。
        var v = null;
        try { v = sessionStorage.getItem('nwEditorLayout'); } catch (e) {}
        if (v !== 'vertical' && v !== 'horizontal') {
          try { v = sync('getEditorLayout'); } catch (e) {}
          if (v === 'vertical' || v === 'horizontal') {
            try { sessionStorage.setItem('nwEditorLayout', v); } catch (e) {}
          }
        }
        return v === 'vertical' ? 'vertical' : 'horizontal';
      }
      var curLayout = readLayout();
      var layoutFromEvent = false;   // 用户已在本次会话切换过则以事件值为准
      var layOrig = null;   // 纵向 patch 前的原生方法/属性快照（按 ws 缓存）
      function verticalEnabled() { return active() && curLayout === 'vertical'; }
      function syncLayoutClass() {
        var root = document.documentElement;
        root.classList.toggle('nw-layout-vertical', verticalEnabled());
        root.classList.toggle('nw-layout-horizontal', active() && curLayout === 'horizontal');
      }
      function saveLayoutOrig(ws, flyout, tb) {
        if (layOrig && layOrig.ws === ws) return layOrig;
        layOrig = {
          ws: ws, flyout: flyout, tb: tb,
          getMetrics: ws.getMetrics,
          position: flyout.position,
          getWidth: flyout.getWidth,
          isDragTowardWorkspace: flyout.isDragTowardWorkspace,
          DEFAULT_WIDTH: flyout.DEFAULT_WIDTH,
          tbWidth: tb ? tb.width : null
        };
        return layOrig;
      }
      function applyEditorLayout() {
        var SB = window.ScratchBlocks;
        var ws = patchedWs;
        syncLayoutClass();
        if (!SB || !ws) return;
        var flyout = null, tb = null;
        try { flyout = ws.getFlyout ? ws.getFlyout() : ws.flyout_; } catch (e) {}
        try { tb = ws.getToolbox ? ws.getToolbox() : ws.toolbox_; } catch (e) {}
        if (!flyout) return;
        var o = saveLayoutOrig(ws, flyout, tb);
        var inj = document.querySelector('.injectionDiv');
        var W = inj && inj.clientWidth ? inj.clientWidth : window.innerWidth;
        var H = inj && inj.clientHeight ? inj.clientHeight : window.innerHeight;
        var topH = Math.round(H * 0.4);   // 代码列表 2/5，代码放置区 3/5
        if (verticalEnabled()) {
          document.documentElement.style.setProperty('--nw-top-h', topH + 'px');
          /* 图一重设计：积木面板变成悬浮圆角卡片——四周留 8px 间隙，
             分类列宽 60 不变，卡片从 x=68 起铺到 vw-8。宽度同步减 16。 */
          flyout.getWidth = function () { return W - 76; };
          flyout.DEFAULT_WIDTH = W - 76;
          ws.getMetrics = function () {
            var m = o.getMetrics.call(this);
            m.absoluteLeft = 0;
            m.absoluteTop = topH;
            m.viewWidth = W;
            m.viewHeight = H - topH;
            m.toolboxWidth = 60;
            m.toolboxHeight = topH;
            return m;
          };
          // 标记补丁存活：React 重建 workspace / 切语言触发 Blockly 重置时，
          // 这个标记会消失，保活定时器据此重新 installBlockly()
          ws.getMetrics.__nwVertical = true;
          flyout.position = function () {
            if (!this.isVisible()) return;
            this.width_ = this.getWidth();
            var x = 68, y = 8;
            this.height_ = topH - 16;
            this.setBackgroundPath_(this.width_, this.height_);
            this.svgGroup_.setAttribute('width', this.width_);
            this.svgGroup_.setAttribute('height', this.height_);
            SB.utils.setCssTransform(this.svgGroup_, 'translate(' + x + 'px,' + y + 'px)');
            if (this.scrollbar_) { this.scrollbar_.setOrigin(x, y); this.scrollbar_.resize(); }
            this.svgGroup_.style.opacity = 1;
          };
          flyout.isDragTowardWorkspace = function (delta) {
            var dir = Math.atan2(delta.y, delta.x) / Math.PI * 180;
            var range = this.dragAngleRange_ || 70;
            return dir > (90 - range) && dir < (90 + range);
          };
          try { ws.scrollX = 0; ws.scrollY = 0; } catch (e) {}
        } else {
          // 还原原生方法，再按横/竖屏恢复抽屉宽度（横屏走原生 250px）
          ws.getMetrics = o.getMetrics;
          flyout.position = o.position;
          flyout.getWidth = o.getWidth;
          flyout.isDragTowardWorkspace = o.isDragTowardWorkspace;
          flyout.DEFAULT_WIDTH = o.DEFAULT_WIDTH;
          if (tb && typeof o.tbWidth === 'number') tb.width = o.tbWidth;
          applyFlyoutWidth(ws, active());
        }
        try { flyout.position(); } catch (e) {}
        reflowBlockly();
      }
      // 桌面设置切换：Java 持久化后广播 editor-layout-changed，这里即时生效
      on('editor', 'editor-layout-changed', function (v) {
        layoutFromEvent = true;
        curLayout = v === 'vertical' ? 'vertical' : 'horizontal';
        try { sessionStorage.setItem('nwEditorLayout', curLayout); } catch (e) {}
        applyEditorLayout();
        if (active()) { tidyMenuBar(); ensureStageButton(); ensureAddButtons(); syncTabClass(); layoutFindBar(); }
      });

      /* 查找框测量式定位：读最后一个 Tab 的真实右缘、扩展/舞台按钮的真实左缘，
         写入 left/width。不用 calc(var(--nw-vw)-Xpx) 猜固定偏移——真机字体与
         内核差异曾让固定值盖住「声音」Tab。important 内联保证压过任何样式表 */
      function layoutFindBar() {
        try {
          var fb = document.querySelector('.sa-find-bar');
          if (!fb || !active()) return;
          var tabs = document.querySelector('ul[class*="gui_tab-list_"]');
          var st = document.querySelector('.nw-stage-btn');
          if (!tabs || !st) return;
          var kids = tabs.querySelectorAll('.react-tabs__tab, [class*="gui_tab_"]');
          var last = kids.length ? kids[kids.length - 1] : null;
          var right = last ? last.getBoundingClientRect().right : 184;
          var sr = st.getBoundingClientRect();
          var noExt = document.documentElement.classList.contains('nw-no-ext');
          var ext = document.querySelector('[class*="gui_extension-button-container_"]');
          var er = (!noExt && ext) ? ext.getBoundingClientRect() : null;
          /* 横向排列下扩展按钮在左下角（top 很大），不属于顶部行；此时顶部
             空出的宽度应让给查找框，右边界退到舞台按钮左缘（与 nw-no-ext
             的造型/声音页一致），避免查找框被挤回固定窄宽度盖住 Tab。 */
          var extOnTop = er && er.top < 60 && er.left > 0;
          var extL = extOnTop ? er.left : (sr && sr.left > 0 ? sr.left : window.innerWidth - 84);
          if (extL <= 0) extL = window.innerWidth - 84;
          /* 与 tab 组底（::before：left 6px，宽 100%-46vw-12px）保持 8px 间隙：
             tab 区右缘在组底右缘内侧 10px，只按 tab 算会压到组底上（粘连） */
          var segRight = window.innerWidth - window.innerWidth * 0.46 - 6;
          var left = Math.max(Math.round(right) + 6, Math.round(segRight) + 8, 8);
          /* 右侧留 12px 间隙：6px 会与舞台胶囊贴脸（真机实测重叠） */
          var w = Math.round(extL) - 12 - left;
          if (w >= 56) {
            var s = fb.style;
            s.setProperty('position', 'fixed', 'important');
            s.setProperty('top', '4px', 'important');
            s.setProperty('height', '34px', 'important');
            s.setProperty('left', left + 'px', 'important');
            s.setProperty('width', w + 'px', 'important');
            s.setProperty('right', 'auto', 'important');
            s.setProperty('bottom', 'auto', 'important');
            // 图一重设计：查找框显示为「🔍 搜索」胶囊
            try {
              var finp = fb.querySelector('input');
              if (finp) finp.placeholder = '搜索';
            } catch (e) {}
          }
        } catch (e) {}
      }
      function installBlockly() {
        var SB = window.ScratchBlocks;
        if (!SB) return false;
        var ws = null;
        try { ws = SB.getMainWorkspace ? SB.getMainWorkspace() : SB.mainWorkspace; } catch (e) {}
        if (!ws) return false;
        // 切语言/主题可能让 Blockly 重置甚至删掉实例上的 getMetrics；
        // 用首次缓存的原生实现补回，否则下方守卫会把重挂补丁直接挡掉
        if (typeof ws.getMetrics !== 'function' && layOrig && typeof layOrig.getMetrics === 'function') {
          try { ws.getMetrics = layOrig.getMetrics; } catch (e) {}
        }
        if (typeof ws.getMetrics !== 'function') return false;
        if (patchedWs !== ws) {
          patchedWs = ws;
          // Blockly 就绪时再取一次：兜底 bridge.js 顶层 sync 过早读不到 Java 注入对象，
          // 保证「上次保存的纵向排列」在冷启动后能恢复
          if (!layoutFromEvent) curLayout = readLayout();
          applyFlyoutWidth(ws, portrait());
        }
        applyEditorLayout();   // 按当前排列方式应用/还原坐标分区（内含 reflow）
        return true;
      }
      /* 纵向排列的坐标分区补丁是否仍挂在「当前」workspace 上。
         切语言 / 切主题会让 React 重建 Blocks 或让 Blockly 重置 getMetrics，
         补丁一旦丢失画面就会退回横向排布，但 <html> 上的 class 仍在，
         所以必须单独检测（只读标记，无副作用）。 */
      function patchAlive() {
        var SB = window.ScratchBlocks;
        if (!SB) return false;
        var ws = null;
        try { ws = SB.getMainWorkspace ? SB.getMainWorkspace() : SB.mainWorkspace; } catch (e) {}
        return !!(ws && ws === patchedWs && ws.getMetrics && ws.getMetrics.__nwVertical === true);
      }

      /* ---------------- 状态机 ---------------- */
      function refresh() {
        // 先按物理尺寸切换视口 meta / 方向 class，再按最新方向套用或撤掉竖屏 UI
        var prevFit = fitMode;
        applyViewport();
        var fitChanged = prevFit !== fitMode;
        var on = portrait();
        var root = document.documentElement;
        syncUiTheme();
        if (stageFullMode) {
          /* 全屏舞台中切换到横屏：保留全屏（不调用下方横屏分支的 exitFullStage），
             仅同步方向 class 与全屏居中布局 */
          if (root.classList.contains(CLS) !== on) {
            if (on) root.classList.add(CLS); else root.classList.remove(CLS);
          }
          if (onStageFullUiChange) onStageFullUiChange();
          return;
        }
        var changed = root.classList.contains(CLS) !== on;
        if (on) root.classList.add(CLS); else root.classList.remove(CLS);
        if (on) {
          // 横屏冷启动 / 长时间横屏后首次转竖屏：boot 轮询可能已过期，
          // 这里兜底装挂（对已装挂场景是 no-op），保证抽屉收窄等竖屏改造生效
          if (!patchedWs) installBlockly();
          ensureStageButton();
          ensureAddButtons();
          syncTabClass();
          updateTabInd();
          layoutFindBar();
          layoutToolbox();
          if (changed) applyFlyoutWidth(patchedWs, true);
          /* 编辑弹层打开时也必须重排：键盘收起在多数 WebView 只变
             visualViewport 不触发 window resize，若此处跳过，布局和
             Blockly 滚动条会停留在键盘弹出时的小视口不再恢复（用户实测：
             关闭输入法后编程区滚动轴停在中间）。弹层跟随由 MutationObserver
             盯 blocklyBlockCanvas transform 兜底（误差 <2px），不依赖跳过。 */
          applyEditorLayout();   // 竖屏：按排列方式应用/还原坐标分区（内含 reflow）
          layoutToolbox();       // 分区重算 --nw-top-h 后必须再量一次，
                                 // 否则键盘等视口变化后 toolbox 超出积木面板
        } else if (changed || fitChanged) {
          root.classList.remove('nw-no-ext');
          root.classList.remove('nw-add-fixed');
          closeAddMenu();
          restoreNativeUi();       // 清掉竖屏 JS 写在内联上的定位/隐藏，原版 UI 不残留
          syncLayoutClass();       // 横屏：移除两个排列 class，让所有布局规则失效
          applyEditorLayout();     // 还原原生 Blockly 方法与原生抽屉宽度
          reflowBlockly();
          exitFullStage();
        }
      }

      /* ---------------- 图二/图三：分类卡片限高 + 扩展按钮跟随 ----------------
         分类卡片与扩展按钮（40px + 6px 间隙 = 46px）整体必须收进积木面板
         （flyout，高 --nw-top-h-8）内：layoutToolbox 量出 flyout 底缘，
         把「flyout 底缘 - 卡片顶部 - 46」写进 --nw-tb-avail 作 max-height
         与滚动上限（分类多时卡片内部上下滑动）；卡片实际底缘写进
         --nw-tb-bottom，fixed 定位的扩展按钮随之贴在正下方，底缘恰好
         ≈ flyout 底缘。ResizeObserver 盯 toolbox（分类增减/语言切换）
         即时更新 */
      function layoutToolbox() {
        var tb = document.querySelector('.blocklyToolboxDiv');
        if (!tb) return;
        var r = tb.getBoundingClientRect();
        if (!r.height) return;
        document.documentElement.style.setProperty('--nw-tb-bottom', Math.round(r.bottom) + 'px');
        var avail = 244;
        var inj = document.querySelector('.injectionDiv');
        if (inj) {
          var ir = inj.getBoundingClientRect();
          var topH = parseFloat(getComputedStyle(document.documentElement)
            .getPropertyValue('--nw-top-h')) || 0;
          if (topH > 0) {
            avail = Math.max(120, Math.round(ir.top + topH - 8 - r.top - 46));
          } else {
            avail = Math.max(120, Math.round(ir.bottom - r.top - 8));
          }
        }
        document.documentElement.style.setProperty('--nw-tb-avail', avail + 'px');
      }
      (function () {
        var watched = null;
        setInterval(function () {
          var tb = document.querySelector('.blocklyToolboxDiv');
          if (tb && tb !== watched && window.ResizeObserver) {
            watched = tb;
            try { new ResizeObserver(function () { layoutToolbox(); }).observe(tb); } catch (e) {}
          }
        }, 800);
      })();

      /* ---------------- tab 选中胶囊滑动指示器 ----------------
         选中底色画在 tab-list 的 ::after 上，位置/宽度走 CSS 变量；
         MutationObserver 盯选中 class 变化，量出新 tab 的矩形写入变量，
         ::after 的 transition 完成非线性滑动 */
      function updateTabInd() {
        if (!active() || !portrait()) return;
        var tl = document.querySelector('ul[class*="gui_tab-list_"]');
        if (!tl) return;
        var sel = tl.querySelector('.react-tabs__tab--selected, [class*="gui_is-selected_gYgGm"]');
        if (!sel) return;
        var lr = tl.getBoundingClientRect(), sr = sel.getBoundingClientRect();
        if (!sr.width) return;
        var root = document.documentElement;
        root.style.setProperty('--nw-ind-x', Math.round(sr.left - lr.left) + 'px');
        root.style.setProperty('--nw-ind-w', Math.round(sr.width) + 'px');
      }
      (function () {
        var watched = null, mo = null;
        setInterval(function () {
          var tl = document.querySelector('ul[class*="gui_tab-list_"]');
          if (tl && tl !== watched) {
            watched = tl;
            if (mo) mo.disconnect();
            try {
              mo = new MutationObserver(function () { updateTabInd(); });
              mo.observe(tl, {attributes: true, subtree: true, attributeFilter: ['class']});
            } catch (e) {}
          }
        }, 800);
      })();

      /* ---------------- 编辑弹层打开时跳过分区重排 ----------------
         点击积木的输入框/下拉弹出后若键盘顶起视口，重排分区会让积木
         移到新位置，而 Blockly 的 WidgetDiv/DropDownDiv 不监听 resize——
         输入框留在旧坐标（图二：错位的第二个输入框）。
         检测到弹层打开时不做 applyEditorLayout（分区/积木屏幕位置不动，
         只刷新 toolbox 等轻量项），输入框始终贴住积木；弹层关闭后
         （键盘收起或点击别处触发的 resize）再正常重排恢复布局。 */
      function popupOpen() {
        try {
          var els = document.querySelectorAll('.blocklyWidgetDiv, .blocklyDropDownDiv');
          for (var i = 0; i < els.length; i++) {
            var s = getComputedStyle(els[i]);
            if (s.display !== 'none' && s.visibility !== 'hidden') return true;
          }
        } catch (e) {}
        return false;
      }
      /* 弹层跟随积木（屏幕级）：WidgetDiv/DropDownDiv 只在弹出瞬间定位一次，
         之后任何原因让积木移动——键盘重排（topH/分区变化不经过 canvas
         transform）、reflow、TW 自身 resize、画布滚动——弹层都停在旧坐标
         （图二：错位的输入框）。弹层打开期间用 rAF 每帧量主画布的屏幕
         矩形：矩形移动量＝积木屏幕移动量（缩放不变时），把差补给弹层；
         弹层关闭循环自停，零开销。 */
      function nudgePopups(dx, dy) {
        if (!dx && !dy) return;
        try {
          [].slice.call(document.querySelectorAll('.blocklyWidgetDiv, .blocklyDropDownDiv'))
            .forEach(function (p) {
              var s = getComputedStyle(p);
              if (s.display === 'none' || s.visibility === 'hidden') return;
              var l = parseFloat(p.style.left) || 0, t = parseFloat(p.style.top) || 0;
              p.style.setProperty('left', (l + dx) + 'px', 'important');
              p.style.setProperty('top', (t + dy) + 'px', 'important');
            });
        } catch (e) {}
      }
      (function () {
        var rafId = 0, lastRect = null;
        function mainCanvas() {
          var cs = document.querySelectorAll('.blocklyBlockCanvas');
          for (var i = 0; i < cs.length; i++) {
            if (!cs[i].closest('.blocklyFlyout')) return cs[i];
          }
          return null;
        }
        function loop() {
          rafId = 0;
          if (!popupOpen()) { lastRect = null; return; }
          var bc = mainCanvas();
          if (bc) {
            var r = bc.getBoundingClientRect();
            if (lastRect && (r.left !== lastRect.left || r.top !== lastRect.top)) {
              nudgePopups(Math.round(r.left - lastRect.left), Math.round(r.top - lastRect.top));
            }
            lastRect = r;
          }
          rafId = requestAnimationFrame(loop);
        }
        setInterval(function () {
          if (popupOpen() && !rafId) { lastRect = null; rafId = requestAnimationFrame(loop); }
        }, 400);
      })();
      /* 弹层（输入框/下拉）关闭后主动校正布局：键盘收起在部分 WebView
         连 visualViewport 事件都不发，布局一直停在键盘弹出时的小视口；
         用户点掉输入框（唯一弹层关闭信号）后同样没有 resize 来救——
         轻量轮询检测「弹层从打开变关闭」的瞬间，补一次 refresh 重排。 */
      var wasPopup = false;
      setInterval(function () {
        var now = popupOpen();
        if (wasPopup && !now && active() && portrait()) {
          setTimeout(refresh, 80);
        }
        wasPopup = now;
      }, 250);

      /* ---------------- 分类列表：滑动后不再误选分类 ----------------
         分类卡片改成内部滚动后，手指上下滑动松手时 Blockly 会把落在分类上
         的收尾触摸当成「选择该分类」，flyout 直接跳到松手位置的分类。
         捕获阶段做位移门控：touchstart 记录起点，touchmove 累计纵向位移
         超过 8px 判定为滚动；此后本次触摸的 pointerup / mouseup / click
         一律拦下（只拦分类区域内的事件），touchend 稍后清标志。
         纯点击（位移 0）完全不受影响，分类切换、积木拖拽照常。 */
      (function () {
        var startY = 0, tracking = false, scrolled = false;
        function inToolbox(e) {
          var t = e.target;
          if (t && t.nodeType === 3) t = t.parentElement;
          return !!(t && t.closest && t.closest('.blocklyToolboxDiv'));
        }
        document.addEventListener('touchstart', function (e) {
          if (!active() || !portrait() || !inToolbox(e)) { tracking = false; return; }
          tracking = true; scrolled = false;
          startY = e.touches[0].clientY;
        }, {capture: true, passive: true});
        document.addEventListener('touchmove', function (e) {
          if (!tracking) return;
          if (Math.abs(e.touches[0].clientY - startY) > 8) scrolled = true;
        }, {capture: true, passive: true});
        function swallow(e) {
          if (!tracking || !scrolled || !inToolbox(e)) return;
          e.stopPropagation();
          if (e.cancelable) e.preventDefault();
        }
        document.addEventListener('pointerup', swallow, {capture: true});
        document.addEventListener('mouseup', swallow, {capture: true});
        document.addEventListener('click', function (e) {
          swallow(e);
          if (inToolbox(e)) { tracking = false; scrolled = false; }
        }, {capture: true});
        document.addEventListener('touchend', function () {
          setTimeout(function () { tracking = false; scrolled = false; }, 350);
        }, {capture: true, passive: true});
        document.addEventListener('touchcancel', function () {
          tracking = false; scrolled = false;
        }, {capture: true, passive: true});
      })();

      /* ---------------- 角色列表：长按才允许拖动换位 ----------------
         GUI 把 sprite-selector-item 的 onTouchStart 直接接到 onMouseDown，
         即 DragRecognizer.start()；它在 touchmove 里把横向移动（与水平夹角
         ≤70°）判成 DRAG 并 preventDefault()，于是「直接左右滑」既滑不动列表、
         又误触发「更换角色排列顺序」。这里在 document 捕获阶段做时间门控：
         按下后 380ms 内的 touchmove 一律 stopPropagation（绝不 preventDefault），
         DragRecognizer 绑在 window 冒泡阶段因此收不到移动，浏览器按
         touch-action:pan-x 正常横滑；按住超过阈值才放行 touchmove 开始拖换位。
         只作用于竖屏角色列表；鼠标拖拽、点击选中、其他区域触摸完全不受影响。 */
      (function () {
        var LONG_PRESS_MS = 380;
        var LIST_SEL = '[class*="sprite-selector_items-wrapper_"]';
        var CARD_SEL = '[class*="sprite-selector_sprite-wrapper_"]';
        var tracking = false, armed = false, timer = null, card = null;
        function nodeOf(e) {
          var t = e.target;
          if (t && t.nodeType === 3) t = t.parentElement;
          return t && t.closest ? t : null;
        }
        function cleanup() {
          if (timer) { clearTimeout(timer); timer = null; }
          if (card) { card.classList.remove('nw-lp-armed'); card = null; }
          tracking = false; armed = false;
        }
        document.addEventListener('touchstart', function (e) {
          cleanup();
          if (!touchUiOn() || (e.touches && e.touches.length > 1)) return;
          var t = nodeOf(e);
          if (!t || !t.closest(LIST_SEL)) return;
          tracking = true;
          card = t.closest(CARD_SEL);
          timer = setTimeout(function () {
            armed = true;
            if (card) card.classList.add('nw-lp-armed');
          }, LONG_PRESS_MS);
        }, {capture: true, passive: true});
        document.addEventListener('touchmove', function (e) {
          if (!tracking || armed || !touchUiOn()) return;
          // 只掐断 JS 传播链，不 preventDefault：浏览器仍按 pan-x 正常横滑
          e.stopPropagation();
        }, {capture: true, passive: true});
        document.addEventListener('touchend', cleanup, {capture: true, passive: true});
        document.addEventListener('touchcancel', cleanup, {capture: true, passive: true});
      })();

      /* ---------------- 书包拖放：触屏补发悬停事件（拖进/取出都靠它） ----------------
         书包（backpack）的放置判定完全依赖 React 的 onMouseEnter/onMouseLeave：
           · 角色/造型/声音拖进书包：DropAreaHOC 的 dragOver 由 book list 的
             onMouseEnter/onMouseLeave 置位，dragging 从 true→false 时若 dragOver
             为真才调用 onDrop 保存；
           · 积木拖进书包：BackpackContainer.handleMouseEnter 置 blockDragOverBackpack，
             BLOCK_DRAG_END 时据此保存。
         Android WebView 的触摸拖拽不产生任何悬停（mouseover/mouseenter）事件——
         只有 touchend 后浏览器才可能补一个 click，但那时 dragging 已结束、判定
         早已错过。上游只给「被拖的 sprite-selector-item」加了 handleTouchEnd
         补丁（用于自身 hover 高亮），并没有给「作为放置目标的书包 list」补，
         所以真机上书包既拖不进、也（拖出后放不回）不成。

         修复：拖拽进行中（DOM 里有 .drag-layer_drag-layer_ 幽灵层，或 Blockly
         正在拖积木）在 document 捕获阶段跟踪触摸点，向手指下方的目标元素补发
         mouseover / mouseout（bubbles），让 React 的合成事件系统触发对应的
         onMouseEnter/onMouseLeave。离开书包时补 mouseout，进入时补 mouseover。
         仅竖屏编辑器、仅拖拽中生效；鼠标桌面操作完全不碰。 */
      (function () {
        var DRAG_LAYER = '[class*="drag-layer_drag-layer_"]';
        var BP_LIST = '[class*="backpack_backpack-list_"]';
        var lastBp = null; // 上一次手指所在的书包 list（用于离开时发 mouseout）

        function dragging() {
          if (!touchUiOn()) return false;
          // 素材拖拽：drag-layer 幽灵层存在即代表 dragging=true
          if (document.querySelector(DRAG_LAYER)) return true;
          // 积木拖拽：Blockly 会给正在拖的 SVG 加 blocklyDragging 标记
          if (document.querySelector('.blocklyDragging')) return true;
          return false;
        }
        function nodeAt(x, y) {
          var el = document.elementFromPoint(x, y);
          return el && el.nodeType === 3 ? el.parentElement : el;
        }
        function bpOf(el) {
          return el && el.closest ? el.closest(BP_LIST) : null;
        }
        function fireMouse(el, type, x, y) {
          if (!el) return;
          try {
            var ev = new MouseEvent(type, {
              bubbles: true, cancelable: false, view: window,
              clientX: x, clientY: y, buttons: 1
            });
            el.dispatchEvent(ev);
          } catch (e) {
            try {
              var ev2 = document.createEvent('MouseEvents');
              ev2.initMouseEvent(type, true, false, window, 1, x, y, x, y,
                false, false, false, false, 0, null);
              el.dispatchEvent(ev2);
            } catch (e2) {}
          }
        }
        function track(e) {
          if (!dragging()) { clear(); return; }
          var t = e.touches && e.touches[0];
          if (!t) return;
          var bp = bpOf(nodeAt(t.clientX, t.clientY));
          if (bp && bp !== lastBp) {
            // 进入书包：先让上一个目标离开，再进入新目标
            if (lastBp && lastBp !== bp) fireMouse(lastBp, 'mouseout', t.clientX, t.clientY);
            lastBp = bp;
            fireMouse(bp, 'mouseover', t.clientX, t.clientY);
          } else if (!bp && lastBp) {
            // 离开书包
            fireMouse(lastBp, 'mouseout', t.clientX, t.clientY);
            lastBp = null;
          }
        }
        function clear() {
          // ★ 不派发 mouseout：积木入包由 VM 的 BLOCK_DRAG_END → handleBlockDragEnd()
          //   读取 blockDragOverBackpack 决定，它内部会自行把 state 清干净。
          //   若这里抢先发 mouseout 触发 handleMouseLeave()，状态被清成 false，
          //   就变成「拖到书包变色了、松手却没添加」。只置空引用即可。
          lastBp = null;
        }
        document.addEventListener('touchmove', track, {capture: true, passive: true});
        document.addEventListener('touchend', clear, {capture: true, passive: true});
        document.addEventListener('touchcancel', clear, {capture: true, passive: true});
      })();

      /* ---------------- 书包项「取出」：纵向拖拽放行 ----------------
         书包项拖出用的是 SpriteSelectorItem 的 DragRecognizer，它默认只把
         「与水平夹角 ≤70°」的手势判为拖拽，垂直方向一律判成滚动。书包位于
         角色列表上方、代码区在上方——从书包往上/往下拖都是纵向，于是被判成
         滚动、onDrag 永不触发，表现为「取不出来」。
         这里对「起点在书包 item 内」的触摸拖拽做专门桥接：
           · touchmove 在捕获阶段拦下，不让 DragRecognizer 的 touchmove 监听
             （window 冒泡阶段）把它判成 SCROLL；
           · 转派一个 mousemove 到 window——DragRecognizer 对 mouse 移动不做
             角度判定、一律视为 DRAG，于是 onDrag 正常触发、currentOffset 更新，
             DropAreaHOC 的坐标法即可把积木/角色放进代码区或舞台。
         touchend 仍原样到达 DragRecognizer 的 _handleEnd，正常收尾。 */
      (function () {
        var BP_ITEM = '[class*="backpack_backpack-item_"]';
        var fromBp = false;
        function inBp(e) {
          var t = e.target;
          if (t && t.nodeType === 3) t = t.parentElement;
          return !!(t && t.closest && t.closest(BP_ITEM));
        }
        document.addEventListener('touchstart', function (e) {
          fromBp = touchUiOn() && inBp(e);
        }, {capture: true, passive: true});
        document.addEventListener('touchmove', function (e) {
          if (!fromBp || !touchUiOn()) return;
          var t = e.touches && e.touches[0];
          if (!t) return;
          e.stopPropagation(); // 掐断给 DragRecognizer 的 touchmove（避免判 SCROLL）
          try {
            window.dispatchEvent(new MouseEvent('mousemove', {
              bubbles: true, cancelable: true, view: window,
              clientX: t.clientX, clientY: t.clientY, buttons: 1
            }));
          } catch (err) {}
        }, {capture: true, passive: true});
        document.addEventListener('touchend', function () { fromBp = false; }, {capture: true, passive: true});
        document.addEventListener('touchcancel', function () { fromBp = false; }, {capture: true, passive: true});
      })();

      injectCss();
      bindSubmenuToggle();
      bindMenuAlign();
      refresh();

      /* ---------------- 布局状态自愈 ----------------
         切语言 / 切主题 / React 重挂载 / 页面 reload 之后，<html> 上的
         nw-portrait、nw-layout-vertical 或注入的 #nw-portrait-css 可能被
         清掉，表现为「设置里仍是纵向排列，画面却退回横向」。这里用
         MutationObserver 即时补回，配合保活定时器与 storage / pageshow
         事件兜底；只在状态确实缺失时才重排，避免死循环与无谓 reflow。 */
      function guardLayout() {
        var root = document.documentElement;
        var wantOn = portrait();
        var needFix = false;
        if (root.classList.contains(CLS) !== wantOn) {
          if (wantOn) root.classList.add(CLS); else root.classList.remove(CLS);
          needFix = true;
        }
        /* 横竖屏视口状态自愈：旋转瞬间 viewport meta / nw-landscape 可能
           滞留在旧方向（表现：竖屏页面仍按横屏虚拟桌面缩小渲染，积木
           分类按钮小得像横屏）。与 applyViewport 的判定不符时整体重算。 */
        var oriStale = root.classList.contains(LSCLS) === wantOn;
        if (oriStale) needFix = true;
        if (wantOn) {
          var wantV = curLayout === 'vertical';
          var hasV = root.classList.contains('nw-layout-vertical');
          var hasH = root.classList.contains('nw-layout-horizontal');
          if (hasV !== wantV || hasH === wantV) needFix = true;
        }
        if (!document.getElementById('nw-portrait-css')) { injectCss(); needFix = true; }
        if (!needFix) return;
        if (oriStale) {
          /* 方向残留：重算 viewport meta + 横屏 class，再走一次 refresh
             完整套用当前方向的 UI（竖屏重排或横屏原版还原） */
          applyViewport();
          refresh();
          return;
        }
        syncLayoutClass();
        if (active()) {
          installBlockly();   // 重新取当前 workspace 并重挂坐标分区补丁
          tidyMenuBar(); ensureStageButton(); ensureAddButtons();
          syncTabClass(); layoutFindBar();
        }
      }
      if (window.MutationObserver) {
        try {
          new MutationObserver(function () { guardLayout(); })
            .observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
          new MutationObserver(function () {
            if (!document.getElementById('nw-portrait-css')) guardLayout();
          }).observe(document.head || document.documentElement, { childList: true });
        } catch (e) {}
      }
      // 桌面设置窗口改语言/主题写在 SharedPreferences + localStorage，
      // 编辑器窗口会收到 storage；切回前台也重新校验一次
      window.addEventListener('storage', function () { guardLayout(); });
      window.addEventListener('pageshow', function () { guardLayout(); refresh(); });
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden) { guardLayout(); refresh(); }
      });

      // GUI 异步挂载：轮询等待 tab-list 与 Blockly workspace 就绪
      var booted = false;
      var bootTries = 0;
      var bootTimer = setInterval(function () {
        // 横屏启动时不累计次数：轮询窗口从「首次进入竖屏」起算，
        // 否则横屏冷启动 30 秒后轮询过期，之后再转竖屏就没有装挂时机
        if (!active()) return;
        tidyMenuBar();
        ensureStageButton();
        ensureAddButtons();
        syncTabClass();
        // workspace 被重建 / 补丁被重置时重新挂上纵向排列分区
        if (!booted || (curLayout === 'vertical' && !patchAlive())) booted = installBlockly();
        if (++bootTries > 100) clearInterval(bootTimer);
      }, 300);
      // 长期保活：React 重建 tab-list / main-menu 后补回自定义按钮（轻量）；
      // 同时兜底校验布局 class / 样式表，以及 reload 后同步桥的返回值
      setInterval(function () {
        if (active()) { tidyMenuBar(); ensureStageButton(); ensureAddButtons(); syncTabClass(); layoutFindBar(); }
        if (!layoutFromEvent) {
          var v = readLayout();
          if (v !== curLayout) { curLayout = v; guardLayout(); }
        }
        guardLayout();
        /* 横屏虚拟视口：安全区变量与积木/调色板字号补偿（含重建后重挂） */
        applySafeInsets();
        fitBlockly();
        // 切语言/主题后 Blockly 可能重置 getMetrics，导致纵向分区失效；
        // 只读标记检测，失效时才重挂（不会每轮 reflow）
        if (active() && curLayout === 'vertical' && !patchAlive()) installBlockly();
      }, 1500);

      /* 横屏虚拟桌面 + 软键盘：layout 视口固定（如 1421×640）不重排，但可视
         高度被键盘压到约一半，正在编辑的输入框可能落在键盘后面。此时把窗口
         滚动到能看见焦点控件的位置（Blockly 输入弹层 / 角色属性输入框）；
         键盘收起后滚回顶部。仅横屏虚拟桌面模式生效，竖屏仍走原有逻辑。 */
      function landscapeKeyboardFix() {
        if (!fitMode || portrait()) return;
        var root = document.documentElement;
        var layoutH = root.clientHeight || window.innerHeight;
        var vv = window.visualViewport;
        var visH = vv ? vv.height : window.innerHeight;
        if (visH < layoutH - 40) {
          var el = document.activeElement;
          if (!el || el === document.body || el === root) return;
          try {
            if (el.tagName === 'IFRAME') {
              // 焦点在编辑器内嵌浮窗（AI/协作聊天）里：滚到底露出浮窗下半部输入区
              window.scrollTo(0, Math.max(0, layoutH - visH));
            } else {
              el.scrollIntoView({ block: 'center', inline: 'nearest' });
            }
          } catch (e) {
            try { el.scrollIntoView(); } catch (e2) {}
          }
        } else if (window.scrollY || root.scrollTop || (document.body && document.body.scrollTop)) {
          try { window.scrollTo(0, 0); } catch (e3) {}
        }
      }
      document.addEventListener('focusin', function () {
        if (!fitMode) return;
        setTimeout(landscapeKeyboardFix, 280);
      }, true);

      var rzTimer;
      function onResize() {
        // 立即按新物理尺寸切换虚拟桌面视口/方向 class（旋转时不让原版 UI
        // 先以未缩放状态被裁一刀）；布局重排与 Blockly 重算放到下一拍统一做
        applyViewport();
        clearTimeout(rzTimer);
        rzTimer = setTimeout(function () {
          applyViewport();
          refresh();
          if (active()) { tidyMenuBar(); ensureStageButton(); ensureAddButtons(); syncTabClass(); layoutFindBar(); reflowBlockly(); }
          landscapeKeyboardFix();
        }, 80);
      }
      window.addEventListener('resize', onResize);
      window.addEventListener('orientationchange', onResize);
      /* 键盘弹出/收起兜底：部分 WebView（adjustPan）不触发 window resize，
         只变 visualViewport——监听它补一次 refresh，否则点击带输入框的
         积木弹出键盘后，积木面板/分类卡片仍按全屏高度布局而错位。
         横屏虚拟桌面下 layout 不重排，只把焦点控件滚进可视区。 */
      if (window.visualViewport) {
        var vvTimer2;
        window.visualViewport.addEventListener('resize', function () {
          clearTimeout(vvTimer2);
          vvTimer2 = setTimeout(function () {
            if (portrait()) { refresh(); layoutFindBar(); }
            else { landscapeKeyboardFix(); }
          }, 160);
        });
      }
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () { applyViewport(); onResize(); });
      }
      window.addEventListener('load', function () { applyViewport(); });
      window.addEventListener('pageshow', function () { applyViewport(); applySafeInsets(); fitBlockly(); });

      /* 页面自身（gui.html）的 viewport meta 在本脚本之后才解析，后续也可能
         被页面改写；任何 viewport meta 的增删改都立即校正回当前模式
         （竖屏 = 普通视口；小屏横屏 = 虚拟桌面视口）。 */
      (function () {
        if (!window.MutationObserver) return;
        function metaTouched(muts) {
          for (var i = 0; i < muts.length; i++) {
            var m = muts[i];
            if (m.type === 'attributes' && m.target && m.target.tagName === 'META'
                && (m.target.getAttribute('name') || '').toLowerCase() === 'viewport') return true;
            if (m.type === 'childList') {
              var nodes = m.addedNodes || [];
              for (var j = 0; j < nodes.length; j++) {
                var n = nodes[j];
                if (n.nodeType === 1 && n.tagName === 'META'
                    && (n.getAttribute('name') || '').toLowerCase() === 'viewport') return true;
              }
            }
          }
          return false;
        }
        function enforce() {
          if (stageFullMode) { setMetaContent(FS_META); return; }
          setMetaContent(fitMode && fitMetaContent ? fitMetaContent : NORMAL_META);
        }
        try {
          new MutationObserver(function (muts) {
            if (metaTouched(muts)) enforce();
          }).observe(document.head || document.documentElement, {
            childList: true, subtree: true, attributes: true, attributeFilter: ['content', 'name']
          });
        } catch (e) {}
      })();
    })();
  }

  /* ============================================================
   * 3.2.2 全屏库弹窗（添加扩展 / 角色·造型·声音素材库）
   *   - 状态栏/导航栏适配：原生侧读取 WebView 伸入导航栏的实际高度，
   *     网格底部内边距自动避让；弹窗打开时把系统栏底色染成与弹窗一致，
   *     关闭后恢复主题染色（无色差断层）。
   *   - 标题行（返回 / 选择一个扩展）：列表上滑隐藏、下滑露出，带方向
   *     累积迟滞（12px）防抖；fling 惯性滚动与程序滚动不改变状态。
   *   - 搜索 + 筛选行：始终吸顶（不随卡片滚动），位于标题行正下方；
   *     标题行收起时紧贴弹窗顶（即状态栏下方）。
   * ============================================================ */
  if (WIN_TYPE === 'editor') {
    (function () {
      var MODAL_SEL = '[class*="modal-content_"][class*="full-screen"]';
      var HEADER_SEL = '[class*="modal_header_"]';
      var FILTER_SEL = '[class*="library_filter-bar_"]';
      var GRID_SEL = '[class*="library_library-scroll-grid_"]';
      var HIDE_CLASS = 'nw-lib-title-off';
      var THRESH = 12;      // 迟滞阈值（CSS px）
      var IDLE_RESET = 300; // 手指停顿超过该时长后重新计累积位移

      var P = 'html.nw-portrait ' + MODAL_SEL;
      var css = [
        /* 弹窗外层与内部 Box 固定不滚动，仅卡片网格内部滚动 */
        P + '{position:relative !important;margin:0 !important;overflow:hidden !important;' +
          'width:100% !important;height:100% !important;}',
        P + ' > div:first-child{display:flex !important;flex-direction:column !important;' +
          'flex:1 1 auto !important;width:100% !important;height:100% !important;' +
          'min-width:0 !important;min-height:0 !important;overflow:hidden !important;}',
        /* 停用旧的全局 sheet 毛玻璃层与网格负 margin 上移，避免与吸顶布局叠加错位 */
        P + '::before{content:none !important;display:none !important;}',

        /* 标题行：固定 48px（收起过渡为 0），纵向居中、裁剪溢出 */
        P + ' ' + HEADER_SEL + '{position:relative !important;top:auto !important;z-index:5 !important;' +
          'flex:0 0 auto !important;height:48px !important;min-height:0 !important;max-height:none !important;' +
          'padding:0 10px !important;box-sizing:border-box !important;overflow:hidden !important;' +
          'align-items:center !important;pointer-events:auto !important;' +
          'background:var(--ui-modal-background,var(--ui-secondary,#111111)) !important;' +
          'border-bottom:none !important;backdrop-filter:none !important;-webkit-backdrop-filter:none !important;' +
          'transition:height .2s cubic-bezier(0.2,0.8,0.2,1) !important;}',
        P + '.' + HIDE_CLASS + ' ' + HEADER_SEL + '{height:0px !important;pointer-events:none !important;}',

        /* 搜索 + 筛选行：始终在标题行下方吸顶，实底背景、宽度铺满弹窗 */
        P + ' ' + FILTER_SEL + '{position:relative !important;top:auto !important;z-index:4 !important;' +
          'flex:0 0 auto !important;height:54px !important;min-height:0 !important;max-height:none !important;' +
          'width:100% !important;max-width:100% !important;box-sizing:border-box !important;' +
          'margin:0 !important;padding:0 8px !important;' +
          'background:var(--ui-modal-background,var(--ui-secondary,#111111)) !important;}',

        /* 卡片网格：吃掉剩余全部高度（消除底部死黑条），底部避让导航栏 */
        P + ' ' + GRID_SEL + '{flex:1 1 auto !important;height:auto !important;min-height:0 !important;' +
          'max-height:none !important;width:100% !important;max-width:100% !important;' +
          'box-sizing:border-box !important;margin:0 !important;' +
          'padding:4px 4px calc(16px + max(var(--nw-lib-native-b,0px),env(safe-area-inset-bottom,0px))) 4px !important;}'
      ].join('\n');
      var st = document.createElement('style');
      st.id = 'nw-library-chrome-css';
      st.textContent = css;
      (document.head || document.documentElement).appendChild(st);

      var chromeKey = null;

      function colorInfo(modal) {
        var bg = '';
        try { bg = window.getComputedStyle(modal).backgroundColor || ''; } catch (e) {}
        var m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(bg);
        if (!m) {
          var darkFallback = document.documentElement.getAttribute('data-gui-theme') !== 'light';
          return { hex: darkFallback ? '#111111' : '#ffffff', dark: darkFallback };
        }
        var r = +m[1], g = +m[2], b = +m[3];
        function h2(v) { var s = v.toString(16); return s.length < 2 ? '0' + s : s; }
        return { hex: '#' + h2(r) + h2(g) + h2(b), dark: (0.299 * r + 0.587 * g + 0.114 * b) < 128 };
      }

      function syncBottomInset() {
        var bottomCss = 0;
        try {
          var info = sync('getLibraryBarInsets');
          if (info && typeof info === 'object') {
            var w = info.wvWidth || 0;
            var ratio = (w > 0 && window.innerWidth > 0) ? (window.innerWidth / w)
              : (1 / (window.devicePixelRatio || 1));
            bottomCss = (info.bottom || 0) * ratio;
          }
        } catch (e) {}
        try {
          document.documentElement.style.setProperty('--nw-lib-native-b', Math.max(0, Math.round(bottomCss)) + 'px');
        } catch (e) {}
      }

      function updateChrome(modals, forceColor, forceInsets) {
        if (!modals.length) {
          if (chromeKey !== null) {
            chromeKey = null;
            try { sync('setLibraryModalChrome', { open: false }); } catch (e) {}
          }
          return;
        }
        if (forceInsets) syncBottomInset();
        var c = colorInfo(modals[0]);
        var key = c.hex + '|' + c.dark;
        if (forceColor || key !== chromeKey) {
          chromeKey = key;
          try { sync('setLibraryModalChrome', { open: true, color: c.hex, dark: c.dark }); } catch (e) {}
        }
      }

      function bindGrid(modal, grid) {
        var state = {
          touching: false, lastY: grid.scrollTop, accum: 0, dir: 0, lastT: 0, hidden: false
        };
        grid.__nwLibBar = state;
        grid.__nwLibModal = modal;

        function setHidden(h) {
          if (state.hidden === h) return;
          state.hidden = h;
          if (h) modal.classList.add(HIDE_CLASS);
          else modal.classList.remove(HIDE_CLASS);
          state.accum = 0;
          state.dir = 0;
        }

        function accumulate(dy, top) {
          if (!dy) return;
          // 接近顶部时下拉始终露出标题行
          if (top <= 2 && dy < 0) { setHidden(false); return; }
          var now = Date.now();
          if (now - state.lastT > IDLE_RESET) { state.accum = 0; state.dir = 0; }
          state.lastT = now;
          var d = dy > 0 ? 1 : -1;
          if (state.dir !== d) { state.dir = d; state.accum = dy; }
          else state.accum += dy;
          if (state.dir === 1 && !state.hidden && state.accum >= THRESH) {
            if (top > 2) setHidden(true);
          } else if (state.dir === -1 && state.hidden && state.accum <= -THRESH) {
            setHidden(false);
          }
        }

        grid.addEventListener('scroll', function () {
          var top = grid.scrollTop;
          if (!state.touching) {
            // fling 惯性滚动 / 程序 scrollToTop：只同步基准位置，不改变标题显隐
            state.lastY = top;
            state.accum = 0;
            state.dir = 0;
            return;
          }
          var dy = top - state.lastY;
          state.lastY = top;
          accumulate(dy, top);
        }, { passive: true });

        grid.addEventListener('touchstart', function () {
          state.touching = true;
          state.lastY = grid.scrollTop;
          state.accum = 0;
          state.dir = 0;
          state.lastT = Date.now();
        }, { capture: true, passive: true });

        window.addEventListener('touchend', function () {
          if (!state.touching) return;
          state.touching = false;
          state.lastY = grid.scrollTop;
          state.accum = 0;
          state.dir = 0;
        }, { capture: true, passive: true });
        window.addEventListener('touchcancel', function () {
          if (!state.touching) return;
          state.touching = false;
          state.lastY = grid.scrollTop;
          state.accum = 0;
          state.dir = 0;
        }, { capture: true, passive: true });

        // 桌面 / 触控板滚轮兼容（手机触屏走上面的 touch+scroll）
        grid.addEventListener('wheel', function (e) {
          if (state.touching) return;
          accumulate(e.deltaY, grid.scrollTop);
        }, { passive: true });

        // 切换分类标签后库会回到顶部，顺手把标题行露出
        var bar = modal.querySelector(FILTER_SEL);
        if (bar) {
          bar.addEventListener('click', function (e) {
            var t = e.target;
            if (t && t.closest && t.closest('[class*="tag-button_"]')) setHidden(false);
          }, false);
        }
      }

      var lastOpen = false;
      function scan() {
        var modals = [];
        try { modals = Array.prototype.slice.call(document.querySelectorAll(MODAL_SEL)); } catch (e) {}
        for (var i = 0; i < modals.length; i++) {
          var m = modals[i];
          var grid = m.querySelector(GRID_SEL);
          if (grid && !grid.__nwLibBar) bindGrid(m, grid);
        }
        var openNow = modals.length > 0;
        var justOpened = openNow && !lastOpen;
        lastOpen = openNow;
        updateChrome(modals, justOpened, justOpened);
      }

      // 页面 reload / 重新进入编辑器时清掉可能残留的系统栏覆盖
      try { sync('setLibraryModalChrome', { open: false }); } catch (e) {}
      syncBottomInset();

      var pending = false;
      function scheduledScan() {
        if (pending) return;
        pending = true;
        setTimeout(function () {
          pending = false;
          scan();
        }, 16);
      }
      function openModalsNow() {
        try { return Array.prototype.slice.call(document.querySelectorAll(MODAL_SEL)); } catch (e) { return []; }
      }

      try {
        new MutationObserver(scheduledScan).observe(document.documentElement, { childList: true, subtree: true });
      } catch (e) {}
      setInterval(function () { scan(); }, 700);

      var rzT = null;
      window.addEventListener('resize', function () {
        clearTimeout(rzT);
        rzT = setTimeout(function () {
          if (openModalsNow().length) updateChrome(openModalsNow(), false, true);
        }, 120);
      });
      window.addEventListener('orientationchange', function () {
        setTimeout(function () {
          var open = openModalsNow();
          if (open.length) updateChrome(open, false, true);
        }, 250);
      });
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) return;
        var open = openModalsNow();
        if (open.length) updateChrome(open, true, false);
      });
    })();
  }

  /* ============================================================
   * 3.3 旋转自适应：竖屏 -> 横屏后按新视口重新布局
   * ============================================================ */
  (function () {
    var lastW = window.innerWidth, lastH = window.innerHeight;
    function relayout() {
      // 等待 WebView 完成新尺寸测量后再修正
      requestAnimationFrame(function () {
        var w = window.innerWidth, h = window.innerHeight;
        if (w === lastW && h === lastH) return;
        lastW = w; lastH = h;
        document.documentElement.style.width = '100%';
        document.documentElement.style.height = '100%';
        if (document.body) {
          document.body.style.width = '100%';
          document.body.style.height = '100%';
        }
        window.dispatchEvent(new Event('resize'));
        window.dispatchEvent(new Event('orientationchange'));
        // scratch-gui 的 GUI 包一层 root，强制触发一次重排
        var root = document.getElementById('app');
        if (root) { root.style.width = '100%'; root.style.height = '100%'; }
      });
    }
    window.addEventListener('orientationchange', function () { setTimeout(relayout, 60); });
    window.addEventListener('resize', function () { setTimeout(relayout, 60); });
  })();

  /* ============================================================
   * 4. PromptsPreload（编辑器/打包器共用）
   * ============================================================ */
  window.PromptsPreload = {
    // 必须用 bundle 覆盖前保存的原生引用，不能调用 window.alert/window.confirm
    // ——bundle 会把它们重定向回这里，形成无限递归导致新作品点击卡死。
    alert: function (message) { NATIVE_ALERT(message); },
    confirm: function (message) { return NATIVE_CONFIRM(message); },
    prompt: function (message, defaultValue) { return NATIVE_PROMPT(message, defaultValue); }
  };

  /* ============================================================
   * 5. EditorPreload（编辑器窗口，最完整契约）
   * ============================================================ */
  var editorListeners = {
    stageDetached: null, stageReattached: null, detachedStageInput: null
  };

  /* 语言全局同步：桌面设置里切换语言后，Java 会广播 locale-changed。
     非编辑器窗口刷新页面重新读取 effectiveLocale() 即可；桌面设置窗口
     自己会 reload，不在这里处理；编辑器窗口单独处理（见下方）。 */
  if (WIN_TYPE !== 'editor' && WIN_TYPE !== 'desktop-settings') {
    on(WIN_TYPE, 'locale-changed', function () {
      try { location.reload(); } catch (e) {}
    });
  }

  if (WIN_TYPE === 'editor') {
    /* 桌面设置 → 编辑器：GUI 的语言由 localStorage['tw:language'] 与
       redux locales 共同决定，直接改这两处就能即时生效，绝不能 reload
       （reload 会丢失用户正在编辑的项目）。 */
    function applyGuiLocale(loc) {
      if (!loc) return;
      try { localStorage.setItem('tw:language', loc); } catch (e) {}
      try {
        var store = window.ReduxStore;
        if (store && store.dispatch) {
          store.dispatch({ type: 'scratch-gui/locales/SELECT_LOCALE', locale: loc });
        }
      } catch (e) {}
    }
    on('editor', 'locale-changed', function (data) {
      applyGuiLocale(data && data.locale);
    });
    /* 启动校准：切语言时编辑器窗口可能没打开，宿主已记住语言。等
       ReduxStore 就绪后把 GUI 校准到宿主记录的原始语言代码。 */
    (function calibrateLocale() {
      var tries = 0;
      (function wait() {
        if (window.ReduxStore && window.ReduxStore.dispatch) {
          var raw = sync('getGuiLocale');
          var cur = null;
          try { cur = localStorage.getItem('tw:language'); } catch (e) {}
          if (raw && raw !== cur) applyGuiLocale(raw);
          return;
        }
        if (tries++ < 60) setTimeout(wait, 200);
      })();
    })();
    /* 编辑器 → Java：在设置菜单里选语言时 GUI 自己会写 tw:language，
       这里把它回写给宿主，让首页 / 桌面设置等窗口也用同一份语言。 */
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest || !t.closest('[class*="settings-menu_language-menu-item_"]')) return;
      setTimeout(function () {
        var v = null;
        try { v = localStorage.getItem('tw:language'); } catch (err) {}
        if (v) sync('setLocale', { locale: v });
      }, 0);
    }, false);

    // 编辑器作为服务端：响应 hub 转发来的请求
    // GUI 的 AI 工具监听（deliverQueue['ai-tool-call']）在 initial project
    // 加载完成后才注册（GUI 调 sendAIListenersReady）。宿主刚拉起时到达的
    // ai-tool 请求若直接 fire 会落进空队列永久丢失——表现为 SOLO 的工具
    // 调用全部静默返回 null（AI 眼里「无法调用任何 tool」）。先暂存，
    // sendAIListenersReady 时再 flush。
    /* ── SOLO 工程自动保存 ──
       AI 的每次工具调用（加角色/改积木…）都直接修改宿主 VM 的工程状态，
       此前这些修改只存在于内存：应用被杀或宿主窗口重建后全部丢失。现在
       每次 ai-tool 完成后 debounce 1.2s，把 vm.saveProject() 序列化的 sb3
       回写到原 handle 文件（Documents/NeoWarp/xxx.sb3）——重进后加载的
       永远是最新版本。仅在宿主通过 solo-load-project 装载过工程
       （soloLoadedHandle 非空）时生效：普通编辑器窗口 / 编辑器浮窗 AI
       完全不受影响。 */
    var soloLoadedHandle = null;
    var soloPersistTimer = 0;
    var scheduleSoloPersist = function () {
      if (!soloLoadedHandle) return;
      clearTimeout(soloPersistTimer);
      soloPersistTimer = setTimeout(persistSoloProject, 1200);
    };
    var persistSoloProject = function () {
      var vm = window.vm;
      if (!vm || !vm.saveProject || !soloLoadedHandle) return;
      vm.saveProject().then(function (buf) {
        var bytes = new Uint8Array(buf);
        var bin = '';
        for (var i = 0; i < bytes.length; i += 8192) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + 8192)));
        }
        return inv('soloWriteHandle', { handleId: soloLoadedHandle.handleId, data: btoa(bin) });
      }).catch(function (e) {
        try { window.__nwSoloStats.err = 'save:' + e; } catch (e2) {}
      });
    };

    var aiListenersUp = false;
    var deferredAITools = [];
    editorRequests['ai-tool'] = function (payload) {
      // 载荷缺失（序列化失败等）时明确报错回传，绝不抛 TypeError——异常会被
      // editorRequest 的 catch 转成 {error: "Cannot read..."}，AI 眼里就是
      // 所有工具集体失败
      if (!payload || !payload.requestId) {
        return Promise.resolve({ requestId: payload && payload.requestId, success: false, error: 'Malformed ai-tool request payload' });
      }
      // Android SOLO：createProject 由本页（工程宿主编辑器）本地实现——GUI bundle
      // 没有 createProject 工具（上游由 Electron 主进程处理），原样转发只会返回
      // "Unknown tool"，SOLO 的工程 chip 永远停在「选择工程」。这里构造空白工程
      // 加载进 VM，成功后启动舞台画面流，并把工程信息回给 SOLO 更新 chip。
      if (payload.toolName === 'createProject') {
        return soloCreateProject(payload);
      }
      return new Promise(function (resolve) {
        if (aiListenersUp) {
          pendingAI[payload.requestId] = resolve;
          fire('ai-tool-call', payload);
        } else {
          deferredAITools.push({ payload: payload, resolve: resolve });
        }
      });
    };
    // 项目分析/AI 取码依赖 editor GUI 先注册 onRequestProjectJSON。若请求早于
    // 监听注册到达（例如从主页打开项目分析浮窗时 editor 仍在加载工程），fire
    // 会落进空的 deliverQueue 而永久丢失 → 30s 超时返回 null → 页面显示
    // 「无法获取项目数据」错误。这里把未派发的请求暂存，注册监听时再 flush。
    var deferredProjectJSON = [];
    editorRequests['project-json'] = function (payload) {
      return new Promise(function (resolve) {
        pendingProjectJSONReply[payload && payload.requestId] = resolve;
        var list = deliverQueue['request-project-json'];
        if (list && list.length) {
          fire('request-project-json', payload);
        } else {
          deferredProjectJSON.push(payload);
        }
      });
    };
    editorRequests['sprite-library'] = function (payload) {
      return new Promise(function (resolve) {
        pendingSpriteLibrary[payload && payload.requestId] = resolve;
        fire('request-sprite-library', payload);
      });
    };
    editorRequests['sprite-stats'] = function (payload) {
      return new Promise(function (resolve) {
        pendingSpriteStats[payload && payload.requestId] = resolve;
        fire('request-sprite-stats', payload);
      });
    };
    editorRequests['theme'] = function (payload) {
      return new Promise(function (resolve) {
        pendingTheme[payload && payload.requestId] = resolve;
        fire('request-theme', payload);
      });
    };
    editorRequests['solo-export-project'] = function (payload) {
      return new Promise(function (resolve) {
        pendingSoloExport[payload && payload.requestId] = resolve;
        fire('solo-export-project', payload);
      });
    };
    editorRequests['export-project'] = function () {
      return exportForPackager();
    };
    // 协作：主机请求编辑器把当前工程发给指定成员（或全部）。GUI 的
    // onCollabRequestProjectJSON 回调会主动调 sendCollabProjectJSON → inv('collabSend')，
    // 不依赖本 handler 的返回值，因此这里仅触发 deliverQueue 后立即 resolve。
    editorRequests['collab-request-project-json'] = function (payload) {
      fire('collab-request-project-json', payload);
      return Promise.resolve({ ok: true });
    };
  }

  var pendingAI = Object.create(null);
  var pendingProjectJSONReply = Object.create(null);
  var pendingSpriteLibrary = Object.create(null);
  var pendingSpriteStats = Object.create(null);
  var pendingTheme = Object.create(null);
  var pendingSoloExport = Object.create(null);
  var exportForPackager = function () { return Promise.reject(new Error('exportForPackager missing')); };

  // 等待宿主编辑器的 VM 就绪：SOLO 打开时才拉起宿主 editor 窗口，GUI bundle
  // 挂载（window.vm 赋值）晚于首个工具请求。轮询最多 8s，超时放弃。
  function waitHostVM(timeoutMs) {
    var deadline = Date.now() + (timeoutMs || 15000);
    return new Promise(function (resolve) {
      (function poll() {
        if (window.vm && window.vm.runtime && window.vm.loadProject) return resolve(window.vm);
        if (Date.now() >= deadline) return resolve(null);
        setTimeout(poll, 200);
      })();
    });
  }

  // SOLO create_project 的本地实现：构造空白工程（无 costume，scratch-vm 会自动
  // 建空背景，已实测可加载）装进宿主编辑器的 VM，然后启动舞台画面流。返回结构与
  // GUI 的 ai-tool 响应一致（{requestId, result:{success, data:{project}}})，
  // SOLO 页面据此把工程 chip 从「选择工程」切到新工程名。
  function soloCreateProject(payload) {
    return new Promise(function (resolve) {
      var finish = function (result) {
        resolve({ requestId: payload && payload.requestId, result: result });
      };
      var name = (payload && payload.params &&
        (payload.params.name || payload.params.projectName || payload.params.title)) || 'Untitled';
      // 宿主刚拉起时 GUI bundle 加载较慢（真机可达 10-20s），默认 15s 会不够
      waitHostVM(30000).then(function (vm) {
      if (!vm) {
        finish({ success: false, error: 'Editor VM is not ready' });
        return;
      }
      var emptyProject = {
        targets: [{
          isStage: true, name: 'Stage',
          variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {},
          currentCostume: 0, costumes: [], sounds: [], volume: 100, layerOrder: 0,
          tempo: 60, videoTransparency: 50, videoState: 'on', textToSpeechLanguage: null
        }],
        monitors: [], extensions: [],
        meta: { semver: '3.0.0', vm: '0.2.0', agent: '' }
      };
      vm.loadProject(JSON.stringify(emptyProject)).then(function () {
        // 等价上游主进程的 solo-stage-stream {active:true}：宿主开始向 SOLO
        // 推送舞台帧，侧边栏缩略图和舞台窗口才有画面。fire 是本地同步分发，
        // GUI 组件挂载后才注册监听——加一次延迟重试兜底（startSoloStream
        // 有 soloStreamActive 幂等保护，重复触发无害）
        try { fire('solo-stage-stream', { active: true }); } catch (e) {}
        setTimeout(function () { try { fire('solo-stage-stream', { active: true }); } catch (e) {} }, 1200);
        finish({ success: true, data: { project: { name: String(name), type: 'sb3' } } });
      }).catch(function (e) {
        finish({ success: false, error: String((e && e.message) || e) });
      });
      });
    });
  }

  // 页面侧注册的编辑器回调（onRequestProjectJSON / onAIToolCall / ...）
  var deliverQueue = Object.create(null);
  function deliver(event, payload) {
    var list = deliverQueue[event];
    if (list) for (var i = 0; i < list.length; i++) {
      try { list[i](payload); } catch (e) { console.error(e); }
    }
  }

  function fire(name, payload) {
    if (name === 'collab-request-project-json') {
      var list = deliverQueue[name];
      if (!list || !list.length) {
        if (collabReqBacklog.length < 16) collabReqBacklog.push(payload);
        return;
      }
    }
    deliver(name, payload);
  }

  window.EditorPreload = {
    isInitiallyFullscreen: function () { return sync('isInitiallyFullscreen') || false; },
    getInitialFile: function () {
      // GUI 契约（对齐桌面版/网页版）：返回「直接的文件 id 字符串」，随后
      // getFile(id) 用它取文件。Java 侧历史返回的是 {id:"h..."} 对象，直接
      // 透传会让 GUI 把整个对象当 id 传给 getFileInfo，导致 handle 找不到 →
      // "File not found"（从主页/最近项目打开 sb3 必现）。这里统一解包成 id。
      return inv('getInitialFile').then(function (r) {
        if (r && typeof r === 'object' && !Array.isArray(r)) {
          if (r.id !== undefined && r.id !== null) return r.id;
          return null;
        }
        return r;
      });
    },
    getFile: function (id) {
      return inv('getFileInfo', { id: id }).then(function (info) {
        if (!info) throw new Error('File not found');
        if (info.error) return info;
        // 记录本次打开的「纯文件名」（去扩展名），供全屏加载页显示标题。
        // 必须在 loadProject 之前就绪，所以放在这里而非 projectTitle reducer。
        try {
          var nm = String(info.name || '');
          var m = nm.match(/^(.*)\.(?:sb[23]?|np1|npnp|viewsb3)$/i);
          window.__nwLoadingFileName = (m ? m[1] : nm).substring(0, 100);
        } catch (e) {}
        // .viewsb3 已在 Java 侧解密并缓存为一次性 token，必须读 token 才是明文；
        // .npnp 由 GUI 收到 isEncrypted 后弹密码并走 decryptNpnpFile。
        var readId = (info.isViewOnly && info.token) ? info.token : info.id;
        return readFileBytes(readId).then(function (buf) {
          return {
            name: info.name,
            type: info.type,
            data: new Uint8Array(buf),
            isViewOnly: !!info.isViewOnly,
            isEncrypted: !!info.isEncrypted
          };
        });
      });
    },
    openedFile: function (id) { return inv('openedFile', { id: id }); },
    closedFile: function () { return inv('closedFile'); },
    showSaveFilePicker: function (suggestedName) {
      return inv('showSaveFilePicker', { suggestedName: suggestedName == null ? null : String(suggestedName) });
    },
    showOpenFilePicker: function () { return inv('showOpenFilePicker'); },
    setLocale: function (locale) {
      sync('setLocale', { locale: locale });
      // GUI 依赖返回 { strings } 更新 this.messages；此前返回空对象导致
      // 加密保存弹窗按钮/占位符、in-app-about 等全部 undefined 或英文 fallback。
      var strs = sync('getGuiStrings');
      return { strings: strs || {} };
    },
    setChanged: function (changed) { return inv('setChanged', { changed: !!changed }); },
    // ---- 2.3.0 编辑器新增契约 ----
    getToolbarHeight: function () { return sync('getToolbarHeight') || 'normal'; },
    onToolbarHeightChanged: function (cb) { on('editor', 'toolbar-height-changed', cb); },
    getEditorLayout: function () { return sync('getEditorLayout') || 'vertical'; },
    onEditorLayoutChanged: function (cb) { on('editor', 'editor-layout-changed', cb); },
    getShowSourceCodeButton: function () { var v = sync('getShowSourceCodeButton'); return v === null ? true : !!v; },
    onShowSourceCodeButtonChanged: function (cb) { on('editor', 'show-source-code-button-changed', cb); },
    getContextMenuGlass: function () { var v = sync('getContextMenuGlass'); return v === null ? false : !!v; },
    onContextMenuGlassChanged: function (cb) { on('editor', 'context-menu-glass-changed', cb); },
    // 智能显示舞台：竖屏下编辑 x/y/大小/方向时浮层预览舞台（默认开启）
    getSmartStage: function () { var v = sync('getSmartStage'); return v === null ? true : !!v; },
    onSmartStageChanged: function (cb) { on('editor', 'smart-stage-changed', cb); },
    onTopBarDeviceStatsChanged: function (cb) { on('editor', 'top-bar-device-stats-changed', cb); },
    getWindowControlsOverlayState: function () { return sync('getWindowControlsOverlayState') || { hasOverlay: false, compact: false }; },
    onCompactWindowStyleChanged: function (cb) { on('editor', 'compact-window-style-changed', cb); },
    sendTitleBarOverlayColor: function () { /* Android 无原生窗口覆盖层，忽略 */ },
    onOSFullscreenChanged: function (cb) { on('editor', 'os-fullscreen-changed', cb); },
    sendAIListenersReady: function () {
      // GUI 的 AI 监听已全部注册：flush 暂存的 ai-tool 请求（见 editorRequests['ai-tool']）
      aiListenersUp = true;
      var d = deferredAITools; deferredAITools = [];
      for (var i = 0; i < d.length; i++) {
        if (!d[i].payload || !d[i].payload.requestId) { d[i].resolve({ success: false, error: 'Malformed ai-tool request payload' }); continue; }
        pendingAI[d[i].payload.requestId] = d[i].resolve;
        try { fire('ai-tool-call', d[i].payload); } catch (e) {}
      }
      return inv('aiListenersReady');
    },
    onImportCostume: function (cb) { on('editor', 'import-costume', cb); },
    sendImportCostumeResult: function (data) { return inv('importCostumeResult', data || {}); },
    /* 「新窗口」= 在当前页面新建项目：走 scratch-gui 的 new-project action，
       与当前编辑器实例共用同一页面，绝不另开 Android Activity。
       START_FETCHING_NEW 等价于菜单 File→New（不需要先保存的场景），reducer
       把 loadingState 置为 FETCHING_NEW_DEFAULT、projectId 置为默认 '0'，
       fetcher 随即从本地内置存储拉取空白项目。 */
    newProject: function () {
      function dispatchNew() {
        var store = window.ReduxStore;
        if (!store || typeof store.dispatch !== 'function') return false;
        try {
          // 不要手动改 projectId，否则会覆盖 reducer 刚设好的默认 id。
          store.dispatch({ type: 'scratch-gui/project-state/START_FETCHING_NEW' });
          return true;
        } catch (e) { return false; }
      }
      if (dispatchNew()) return true;
      // store 尚未就绪或 dispatch 异常：延迟重试若干次，覆盖启动初期的竞态。
      // 关键：无论成功与否都绝不再调用 Java openNewWindow 去开新 Activity。
      var tries = 0;
      var timer = setInterval(function () {
        tries += 1;
        if (dispatchNew() || tries >= 10) clearInterval(timer);
      }, 120);
      return true;
    },
    openNewWindow: function () {
      // 新窗口 = 新建独立的 Android Activity（与当前项目相互独立）。
      // Java 侧 BridgeHub 收到后调用 WindowActivity.showNew() 起新窗口。
      return inv('openNewWindow', { type: 'editor' });
    },
    openAddonSettings: function (search) { return inv('openWindow', { type: 'addons', search: search || '' }); },
    openPackager: function () { return inv('openWindow', { type: 'packager' }); },
    showEncryptedSaveFilePicker: function (suggestedName) {
      return inv('showSaveFilePicker', { suggestedName: suggestedName == null ? null : String(suggestedName), encrypted: true });
    },
    encryptAndSave: function (fileId, data, password) {
      var bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      return uploadBytes('encryptSave', { fileId: fileId, password: password == null ? '' : String(password) }, bytes);
    },
    decryptNpnpFile: function (fileId, password) {
      return inv('decryptFile', { fileId: fileId, password: password == null ? '' : String(password), kind: 'npnp' })
        .then(function (res) {
          if (!res || !res.token || res.error) throw new Error((res && res.error) || 'decrypt failed');
          return readFileBytes(res.token).then(function (buf) {
            // GUI 直接将该字节数组传给 vm.loadProject / new File(...)
            return new Uint8Array(buf);
          });
        });
    },
    showViewsb3SaveFilePicker: function (suggestedName) {
      return inv('showSaveFilePicker', { suggestedName: suggestedName == null ? null : String(suggestedName), viewsb3: true });
    },
    encryptAndSaveViewsb3: function (fileId, data) {
      var bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      return uploadBytes('encryptSaveViewsb3', { fileId: fileId }, bytes);
    },
    openDesktopSettings: function (section) {
      return inv('openWindow', { type: 'desktop-settings', payload: section ? { section: section } : null });
    },
    openPrivacy: function () { return inv('openWindow', { type: 'privacy' }); },
    openAbout: function () { return inv('openWindow', { type: 'about' }); },
    openContact: function () { return inv('openWindow', { type: 'contact' }); },
    getPreferredMediaDevices: function () { return inv('getPreferredMediaDevices'); },
    getAdvancedCustomizations: function () { return inv('getAdvancedCustomizations'); },
    setExportForPackager: function (callback) { exportForPackager = callback; },
    setIsFullScreen: function (isFullScreen) { return inv('setIsFullScreen', { isFullScreen: !!isFullScreen }); },
    getSystemStats: function () { return inv('getSystemStats'); },
    getAISystemInfo: function () { return inv('getAISystemInfo'); },
    detachStage: function () { return inv('detachStage'); },
    reattachStage: function () { return inv('reattachStage'); },
    sendStageFrame: function (dataURL) {
      if (!java) return;
      try { java.forwardToWindow('detached-stage', 'stage-frame', JSON.stringify(dataURL)); } catch (e) {}
    },
    onStageDetached: function (callback) { editorListeners.stageDetached = callback; },
    onStageReattached: function (callback) { editorListeners.stageReattached = callback; },
    onDetachedStageInput: function (callback) { editorListeners.detachedStageInput = callback; },
    getCodeAreaBackgroundImage: function () { return sync('getCodeAreaBackgroundImage'); },
    setCodeAreaBackgroundImage: function (imageData) { return inv('setSetting', { key: 'codeAreaBackgroundImage', value: imageData }); },
    getStageAreaBackgroundImage: function () { return sync('getStageAreaBackgroundImage'); },
    setStageAreaBackgroundImage: function (imageData) { return inv('setSetting', { key: 'stageAreaBackgroundImage', value: imageData }); },
    getTopBarDeviceStats: function () { return sync('getTopBarDeviceStats'); },
    getNeowarpExpands: function () { return inv('getNeowarpExpands'); },
    openAI: function () {
      if (window.__nwEmbedPop) return window.__nwEmbedPop.open({key: 'ai', title: 'NeoWarp AI', url: '/ai-assistant/ai-assistant.html', width: 460, height: 620, eventModule: 'ai', uiModule: 'ai'});
      return inv('openWindow', { type: 'ai-assistant' });
    },
    openTodoList: function () {
      if (window.__nwEmbedPop) return window.__nwEmbedPop.open({key: 'todo', title: '待办清单', url: '/todo-list/todo-list.html', width: 440, height: 600, uiModule: 'todo-list'});
      return inv('openWindow', { type: 'todo-list' });
    },
    openProjectAnalysis: function () {
      if (window.__nwEmbedPop) return window.__nwEmbedPop.open({key: 'analysis', title: '项目分析', url: '/project-analysis/project-analysis.html', width: 460, height: 620, uiModule: 'project-analysis'});
      return inv('openWindow', { type: 'project-analysis' });
    },
    openTaskManager: function () {
      if (window.__nwEmbedPop) return window.__nwEmbedPop.open({key: 'taskmgr', title: '任务管理', url: '/task-manager/task-manager.html', width: 460, height: 620, uiModule: 'task-manager'});
      return inv('openWindow', { type: 'task-manager' });
    },
    openMobilePreview: function () { return inv('openWindow', { type: 'mobile-preview' }); },
    onRequestProjectJSON: function (callback) {
      deliverQueue['request-project-json'] = [callback];
      // flush 监听注册前暂存的取码请求（见 deferredProjectJSON 注释）
      var pending = deferredProjectJSON.splice(0);
      for (var i = 0; i < pending.length; i++) {
        try { callback(pending[i]); } catch (e) { console.error(e); }
      }
      // 监听注册后主动采集一次项目数据快照到 Java 缓存，供项目分析/AI 无跨窗口依赖地读取。
      // 工程可能仍在加载，延迟两轮确保 vm 就绪；失败也无妨（Java 仅在拿到有效数据时缓存）。
      setTimeout(function () {
        try { fire('request-project-json', { requestId: '__cache__' }); } catch (e) {}
      }, 1200);
    },
    sendProjectJSON: function (data) {
      // 上报项目数据快照到 Java 缓存（项目分析优先读缓存，绕开跨窗口 evaluateJs 时序问题）
      if (java && data && data.projectJSON) {
        try { java.rpcAsync(WIN_TYPE, 'cacheProjectData', JSON.stringify({ data: JSON.stringify(data) }), 'cb-cache-' + (cbSeq++)); } catch (e) {}
      }
      // 兼容两种路径：hub 请求（requestId 关联）或直接推送
      for (var k in pendingProjectJSONReply) {
        pendingProjectJSONReply[k](data);
      }
      pendingProjectJSONReply = Object.create(null);
    },
    onApplyProject: function (callback) { deliverQueue['apply-project'] = [callback]; },
    onApplySprite: function (callback) { deliverQueue['apply-sprite'] = [callback]; },
    onRequestSpriteLibrary: function (callback) { deliverQueue['request-sprite-library'] = [callback]; },
    sendSpriteLibrary: function (data) { replyPending(pendingSpriteLibrary, data); },
    fetchImage: function (url) {
      return fetch('/__fetch/?u=' + encodeURIComponent(url))
        .then(function (r) { if (!r.ok) throw new Error('fetchImage failed ' + r.status); return r.arrayBuffer(); })
        .then(function (buf) { return new Uint8Array(buf); });
    },
    onAIToolCall: function (callback) { deliverQueue['ai-tool-call'] = [callback]; },
    sendAIToolResponse: function (data) {
      if (data && pendingAI[data.requestId]) { pendingAI[data.requestId](data); delete pendingAI[data.requestId]; }
    },
    onAddExtension: function (callback) { deliverQueue['extension-add-to-project'] = [callback]; },
    sendAddExtensionResult: function (data) { window.__nw.hubRespond(WIN_TYPE, data && data.requestId, JSON.stringify(data)); },
    openExtensionInEditor: function (payload) { return inv('openWindow', { type: 'extension-editor', payload: payload }); },
    onMyExtensionsUpsert: function (callback) { deliverQueue['my-extensions-upsert'] = [callback]; },
    sendMyExtensionsUpsertResult: function (data) { window.__nw.hubRespond(WIN_TYPE, data && data.requestId, JSON.stringify(data)); },
    onSoloExportProject: function (callback) { deliverQueue['solo-export-project'] = [callback]; },
    sendSoloExportProject: function (data) { replyPending(pendingSoloExport, data); },
    onSoloStageStream: function (callback) { deliverQueue['solo-stage-stream'] = [callback]; },
    sendSoloStageFrame: function (dataURL) {
      if (!java) return;
      // 主通道：写 Java 帧槽，消费窗口轮询拉取。大 dataURL 拼进 evaluateJs
      // 的 __nw.evt 在真机上不可靠（诊断：宿主 749 帧 0 到达，而 cb 小消息
      // 通道正常），帧槽负载走已被证明可靠的 cb 回复通道。
      try { java.soloStore('frame', String(dataURL)); } catch (e) {}
      // 兼容通道：上游语义的窗口事件投递（小负载在这条路上没问题）
      try { java.forwardToWindow('solo-stage', 'solo-stage-window-frame', JSON.stringify(dataURL)); } catch (e) {}
      // 补投 SOLO 主窗口：侧边栏舞台缩略图监听 'solo','stage-frame'（上游主进程
      // 会把帧广播给 SOLO 页面与舞台窗口两者，Android 原先只发舞台窗口）
      try { java.forwardToWindow('solo', 'stage-frame', JSON.stringify(dataURL)); } catch (e) {}
    },
    sendSoloStageOverlays: function (data) {
      if (!java) return;
      try { java.soloStore('overlays', JSON.stringify(data)); } catch (e) {}
      try { java.forwardToWindow('solo-stage', 'solo-stage-window-overlays', JSON.stringify(data)); } catch (e) {}
    },
    onSoloStageAnswer: function (callback) { deliverQueue['solo-stage-answer'] = [callback]; },
    onSoloStageControl: function (callback) { deliverQueue['solo-stage-control'] = [callback]; },
    sendSoloStageControl: function (data) { window.__nw.hubRespond(WIN_TYPE, data && data.requestId, JSON.stringify(data)); },
    sendSoloStageRunStatus: function (data) {
      if (!java) return;
      try { java.soloStore('runStatus', JSON.stringify(data)); } catch (e) {}
      try { java.forwardToWindow('solo-stage', 'solo-stage-window-run-status', JSON.stringify(data)); } catch (e) {}
    },
    onRequestTheme: function (callback) { deliverQueue['request-theme'] = [callback]; },
    sendTheme: function (data) { replyPending(pendingTheme, data); },
    /* Android 上 GUI 自带一条桌面版主题同步链：切主题 → notifyThemeChanged →
       Java broadcastTheme → 又把 global-ui-theme-changed 广播回 editor 自己 →
       applyGlobalUITheme 再次 dispatch setTheme，形成自我回环；且广播会给每个
       窗口调 applySystemBarTheme() 重设系统栏，表现为「闪一下亮色又跳回暗色、
       UI 半亮半暗错乱」。这里截断该上行通知，主题完全由 GUI 自己的
       setTheme + persistTheme 决定。桌面设置里主动改主题仍走 Java
       broadcastTheme → onGlobalUIThemeChanged，那条链路保留且有效。 */
    notifyThemeChanged: function () { return Promise.resolve(); },
    /* 启动时不让 Java 的 effectiveTheme()（默认 system）覆盖用户持久化的
       tw:theme：返回 GUI 自己 localStorage 里已选的主题，使
       applyGlobalUITheme(mode) 成为无操作；从未选过则保持跟随系统语义。 */
    getGlobalUITheme: function () {
      var t = 'system';
      try {
        var raw = window.localStorage.getItem('tw:theme');
        if (raw === 'dark' || raw === 'light') t = raw;
        else {
          var o = JSON.parse(raw);
          if (o && (o.gui === 'dark' || o.gui === 'light')) t = o.gui;
        }
      } catch (e) {}
      return Promise.resolve(t);
    },
    onGlobalUIThemeChanged: function (callback) { on('editor', 'global-ui-theme-changed', callback); },
    onRequestSpriteStats: function (callback) { deliverQueue['request-sprite-stats'] = [callback]; },
    sendSpriteStats: function (data) { replyPending(pendingSpriteStats, data); },
    removeAllAIListeners: function () {
      ['request-project-json', 'apply-project', 'apply-sprite', 'ai-tool-call', 'request-theme'].forEach(function (k) {
        deliverQueue[k] = [];
      });
      pendingAI = Object.create(null);
      // GUI 卸载监听后回到未就绪态：后续请求继续走 deferred 暂存，防 fire 丢失
      aiListenersUp = false;
    },
    /* SOLO 手动选择的工程（solo-pick 的文件 handle）：Java 转发到本页后由下面
       on('editor','solo-load-project') 按 handleId 取文件（sb3 zip → ArrayBuffer）
       加载进 VM，并启动舞台画面流。上游由 Electron 主进程完成，GUI bundle
       不认识这个事件，只能由 bridge 自理。 */
    openCollaborationHost: function () {
      if (window.__nwEmbedPop) return window.__nwEmbedPop.open({key: 'collab', title: '发起协作', url: '/collaboration/collaboration.html', width: 460, height: 620, mode: 'host', eventModule: 'collab', uiModule: 'collaboration'});
      return inv('openWindow', { type: 'collaboration', payload: { mode: 'host' } });
    },
    openCollaborationJoin: function () {
      if (window.__nwEmbedPop) return window.__nwEmbedPop.open({key: 'collab', title: '加入协作', url: '/collaboration/collaboration.html', width: 460, height: 620, mode: 'join', eventModule: 'collab', uiModule: 'collaboration'});
      return inv('openWindow', { type: 'collaboration', payload: { mode: 'join' } });
    },
    endCollaboration: function () { return inv('collabEnd'); },
    leaveCollaboration: function () { return inv('collabEnd'); },
    openCollaborationChat: function () {
      // 竖屏编辑器不弹独立协作窗，改为在编辑器内浮窗显示聊天（见 nw-collab-chat IIFE）
      if (window.__nwCollabChat && window.__nwCollabChat.open) {
        window.__nwCollabChat.open();
        return Promise.resolve(null);
      }
      return inv('openWindow', { type: 'collaboration', payload: { mode: 'chat' } });
    },
    onCollaborationStateChange: function (callback) {
      on('editor', 'collaboration-state-changed', callback);
      if (collabStateBacklog) {
        var st = collabStateBacklog;
        collabStateBacklog = null;
        try { callback(st); } catch (e) { console.error(e); }
      }
      notifyCollabSubscribed();
    },
    onCollabRequestProjectJSON: function (callback) {
      deliverQueue['collab-request-project-json'] = [callback];
      if (collabReqBacklog.length) {
        var reqs = collabReqBacklog.slice();
        collabReqBacklog.length = 0;
        for (var i = 0; i < reqs.length; i++) {
          try { callback(reqs[i]); } catch (e) { console.error(e); }
        }
      }
      notifyCollabSubscribed();
    },
    sendCollabProjectJSON: function (project, targetUsername) { return inv('collabSend', { project: project, targetUsername: targetUsername }); },
    onCollabProjectUpdate: function (callback) {
      on('editor', 'collab-project-update', callback);
      if (collabUpdateBacklog.length) {
        var ups = collabUpdateBacklog.slice();
        collabUpdateBacklog.length = 0;
        for (var i = 0; i < ups.length; i++) {
          try { callback(ups[i]); } catch (e) { console.error(e); }
        }
      }
      notifyCollabSubscribed();
    },
    sendCollabProjectUpdate: function (project) { return inv('collabSend', { project: project }); }
  };

  /* ── 最近项目舞台缩略图 ──
     主页「继续上次项目」与最近列表用 filesDir/recent_thumbs/<md5>.jpg。
     舞台画布是 WebGL（未开启 preserveDrawingBuffer），只能在渲染任务内
     用 renderer.requestSnapshot 读回帧：打开项目后多拍几帧覆盖加载过程
     中的过渡画面；离开编辑器（切后台/关闭文件）时补拍最终画面；保存
     完成时由写流 finish 回调传 edited=true 更新缩略图与保存时间。
     打开/离开时的抓帧只调用 cacheRecentThumb，不篡改「编辑于」时间。 */
  if (WIN_TYPE === 'editor') {
    (function () {
      var curHandle = null;
      var timers = [];
      var lastCached = '';
      var lastCachedHandle = '';
      var captureSeq = 0;
      var appliedSeq = 0;

      function clearTimers() {
        while (timers.length) clearTimeout(timers.pop());
      }

      function saveJpeg(jpeg, handle, edited, seq) {
        if (!jpeg || seq < appliedSeq) return;
        appliedSeq = seq;
        try {
          if (edited) {
            lastCached = jpeg;
            lastCachedHandle = handle;
            if (java && java.saveRecentThumb) java.saveRecentThumb(handle, jpeg);
          } else {
            if (jpeg === lastCached && handle === lastCachedHandle) return;
            lastCached = jpeg;
            lastCachedHandle = handle;
            if (java && java.cacheRecentThumb) {
              java.cacheRecentThumb(handle, jpeg);
            } else if (java && java.saveRecentThumb) {
              java.saveRecentThumb(handle, jpeg);
            }
          }
        } catch (e) {}
      }

      function encodeThumb(dataURL, handle, edited, seq) {
        if (!dataURL || dataURL.indexOf('data:image/') !== 0) return;
        try {
          var img = new Image();
          img.onload = function () {
            try {
              if (!img.width || !img.height) return;
              var out = document.createElement('canvas');
              out.width = 384;
              out.height = 288;
              var ctx = out.getContext('2d');
              ctx.fillStyle = '#0e0e10';
              ctx.fillRect(0, 0, 384, 288);
              // 完整保留舞台：按比例缩进 4:3 画布，不裁切自定义比例舞台边缘
              var s = Math.min(384 / img.width, 288 / img.height);
              var dw = img.width * s, dh = img.height * s;
              ctx.drawImage(img, (384 - dw) / 2, (288 - dh) / 2, dw, dh);
              saveJpeg(out.toDataURL('image/jpeg', 0.72), handle, edited, seq);
            } catch (e) {}
          };
          img.onerror = function () {};
          img.src = dataURL;
        } catch (e) {}
      }

      function captureStage(handle, edited) {
        if (!handle) return;
        var vm = window.vm;
        if (!vm || !vm.runtime || !vm.renderer ||
            !vm.renderer.requestSnapshot || !vm.renderer.draw) return;
        var r = vm.renderer;
        var seq = ++captureSeq;
        try {
          r.requestSnapshot(function (dataURL) {
            encodeThumb(dataURL, handle, edited, seq);
          });
          r.draw();
        } catch (e) {}
      }

      function noteOpened(id) {
        curHandle = id ? String(id) : null;
        lastCached = '';
        lastCachedHandle = '';
        appliedSeq = 0;
        clearTimers();
        if (!curHandle) return;
        var handle = curHandle;
        // 项目加载/舞台首帧时间不定：分档重拍，后拍覆盖前拍
        var delays = [300, 800, 1600, 3000, 5000, 8000, 12000];
        for (var i = 0; i < delays.length; i++) {
          (function (delay) {
            timers.push(setTimeout(function () {
              if (curHandle === handle) captureStage(handle, false);
            }, delay));
          })(delays[i]);
        }
      }

      function flushThumb() {
        clearTimers();
        if (curHandle) captureStage(curHandle, false);
      }

      function noteClosed() {
        if (curHandle) captureStage(curHandle, false);
        curHandle = null;
        clearTimers();
      }

      var EP = window.EditorPreload;
      if (EP && typeof EP.openedFile === 'function') {
        var origOpenedFile = EP.openedFile;
        EP.openedFile = function (id) {
          try { noteOpened(id); } catch (e) {}
          return origOpenedFile.apply(this, arguments);
        };
        var origClosedFile = EP.closedFile;
        EP.closedFile = function () {
          try { noteClosed(); } catch (e) {}
          return origClosedFile.apply(this, arguments);
        };
      }
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) flushThumb();
      });
      window.addEventListener('pagehide', flushThumb);

      // 保存写流 finish 回调（上方写流处理器）调用：edited=true 同时刷新保存时间
      window.__nwCaptureRecentThumb = function (handleId, edited) {
        var handle = handleId ? String(handleId) : curHandle;
        if (handle) captureStage(handle, edited !== false);
      };
    })();
  }

  /* ── SOLO 舞台帧泵 ──
     宿主编辑器被 solo 全屏覆盖后 Activity 进入 stopped 态，WebView 的
     requestAnimationFrame 停摆，GUI 的渲染循环（rAF 驱动 renderer.draw）
     不再执行——requestSnapshot 只是把回调压栈等下一次 draw，draw 永远
     不来，舞台窗口就永远停在「Waiting for stage…」。
     但 GL 命令提交与页面可见性无关：draw() 是同步 GL 调用，toDataURL
     读回 framebuffer 也不需要合成器。这里暴露 __nw.soloPump，由 Java
     Handler 定时 pulse（主驱动，evaluateJavascript 不受页面节流）+
     本地 setInterval 兜底（后台节流后约 1fps，保证画面不至于完全冻结），
     同步驱动一帧渲染并把快照推给 solo-stage 窗口与 SOLO 缩略图。
     GUI 自己堆积的快照回调会在 draw 里一并 flush（其回调内含完整
     monitors/提问覆盖层推送），所以只保留最新一个避免瞬间生成几百张
     dataURL 造成卡顿。 */
  // 诊断统计：Java 的 soloDebug 会把这些带回 solo-stage 窗口显示，
  // 用于真机上定位「Waiting for stage…」卡在哪一环
  window.__nwSoloStats = { calls: 0, vmSeen: false, drawOk: 0, frames: 0, err: '', reported: 0 };
  function soloPumpReport(force) {
    var st = window.__nwSoloStats;
    if (!force && st.calls - st.reported < 8) return; // 约 1s 上报一次
    st.reported = st.calls;
    try { inv('soloPumpReport', JSON.parse(JSON.stringify(st))); } catch (e) {}
  }
  window.__nw.soloPump = function () {
    var st = window.__nwSoloStats;
    st.calls++;
    var vm = window.vm;
    if (!vm || !vm.runtime || !vm.renderer || !vm.renderer.draw || !vm.renderer.requestSnapshot) {
      soloPumpReport(false);
      return;
    }
    st.vmSeen = true;
    var r = vm.renderer;
    try {
      if (r._snapshotCallbacks && r._snapshotCallbacks.length > 1) {
        r._snapshotCallbacks.length = 1;
      }
      r.requestSnapshot(function (dataURL) {
        try { EditorPreload.sendSoloStageFrame(dataURL); st.frames++; } catch (e) { st.err = 'send:' + e; }
      });
      r.draw();
      st.drawOk++;
    } catch (e) {
      st.err = 'draw:' + e;
      // WebGL context 丢失等情况：记录后等下一轮
    }
    soloPumpReport(false);
  };
  var soloPumpTimer = null;
  function startSoloPumpTimer() {
    if (soloPumpTimer) return;
    soloPumpTimer = setInterval(function () {
      try { window.__nw.soloPump(); } catch (e) {}
    }, 1000);
  }

  // SOLO 手动选工程 → 宿主编辑器加载（solo-load-project 事件由 Java 从
  // soloLoadProjectToEditor 转发而来）。拿到后按 handleId 取 sb3 zip，
  // vm.loadProject(ArrayBuffer) 直接吃 zip；加载完启动舞台画面流。
  // 仅 editor 窗口执行：此前这段在顶层作用域，solo/solo-stage 窗口启动时
  // 也会执行——soloPullPendingProject 会把 Java 暂存的 pending 工程抢走，
  // 再从非宿主窗口 evt 投给 editor（editor 可能尚不存在）而丢失，
  // 舞台于是永远「工程尚未加载完成」。
  if (WIN_TYPE === 'editor') {
    inv('soloPullPendingProject').then(function (pending) {
      if (pending && pending.handleId) {
        try { evt('editor', 'solo-load-project', JSON.stringify(pending)); } catch (e) {}
      }
    });
    // 宿主页面 bridge.js 已就绪：通知 Java 重投暂存期间收到的 hub 请求
    // （宿主缺失时 requestEditor 不再直接 reply null，而是暂存 + 拉宿主）
    inv('soloPullPendingEditorReqs').catch(function () {});

    on('editor', 'solo-load-project', function (d) {
      var handleId = d && (d.handleId || d.id);
      if (!handleId) return;
      // 记录工程 handle：此后每次 AI 工具调用完成后自动回写该文件（自动保存）
      soloLoadedHandle = { handleId: String(handleId), name: String((d && d.name) || '') };
      // 宿主刚拉起时 GUI bundle 加载较慢，30s 覆盖真机冷启动
      waitHostVM(30000).then(function (vm) {
        if (!vm) return;
        return fetch('/__file/' + handleId).then(function (r) {
          if (!r.ok) throw new Error('fetch handle failed ' + r.status);
          return r.arrayBuffer();
        }).then(function (buf) {
          return vm.loadProject(buf);
        }).then(function () {
          startSoloPumpTimer();
          try { fire('solo-stage-stream', { active: true }); } catch (e) {}
          setTimeout(function () { try { fire('solo-stage-stream', { active: true }); } catch (e) {} }, 1200);
        });
      }).catch(function (e) {
        console.error('solo-load-project failed:', e);
        try { window.__nwSoloStats.err = 'load:' + e; soloPumpReport(true); } catch (e2) {}
      });
    });
  }

  function replyPending(map, data) {
    var keys = Object.keys(map);
    if (!keys.length) return;
    // Electron 里响应带 requestId（data.requestId）以并发去串台
    var rid = data && data.requestId;
    if (rid != null && map[rid]) {
      map[rid](data); delete map[rid];
    } else if (keys.length === 1) {
      map[keys[0]](data); delete map[keys[0]];
    } else {
      for (var k in map) { try { map[k](data); } catch (e) {} }
      // 全部清空避免泄漏
      for (var k2 in map) delete map[k2];
    }
  }

  // editor 窗口被动接收的 Java 事件
  on('editor', 'stage-detached', function () { if (editorListeners.stageDetached) editorListeners.stageDetached(); });
  on('editor', 'stage-reattached', function () { if (editorListeners.stageReattached) editorListeners.stageReattached(); });
  on('editor', 'detached-stage-input', function (d) { if (editorListeners.detachedStageInput) editorListeners.detachedStageInput(d); });

  /* ============================================================
   * 6. HomePreload
   * ============================================================ */
  if (WIN_TYPE === 'home') {
    window.HomePreload = {
      // 兜底对象：sync 失败也不让页面初始化脚本崩掉
      getInfo: function () { var v = sync('homeGetInfo'); return v || { locale: 'zh-CN', version: '0.0.1' }; },
      getTheme: function () { return inv('getTheme'); },
      themeApplied: function (theme) { return inv('themeApplied', { theme: theme }); },
      onThemeChanged: function (callback) { on('home', 'theme-changed', callback); },
      onBrandingChanged: function (callback) { on('home', 'branding-changed', callback); },
      newScratchProject: function () { return inv('openWindow', { type: 'editor' }); },
      newExtension: function () { return inv('openWindow', { type: 'extension-editor' }); },
      openFromFile: function () { return inv('homeOpenFile'); },
      openCollabJoin: function () { return inv('openWindow', { type: 'collaboration', payload: { mode: 'join' } }); },
      openCollabHostNew: function () { return inv('openWindow', { type: 'collaboration', payload: { mode: 'host' } }); },
      // 桌面版流程：先选 sb3 文件，再以该文件发起协作
      openCollabHostFromFile: function () { return inv('collabOpenSb3'); },
      openImageEditor: function () { return inv('openWindow', { type: 'image-editor' }); },
      openSettings: function () { return inv('openWindow', { type: 'desktop-settings' }); },
      // SOLO 必须开 "solo" 类型：URL 带 ?nwwin=solo → WIN_TYPE='solo' → 注入 SoloPreload（IS_SOLO=true），
      // 且 solo 不在浮动窗口列表 → 全屏。之前误用 ai-assistant 类型导致普通 AI 小窗。
      openSolo: function () { return inv('openWindow', { type: 'solo' }); },
      openHandoff: function () { return inv('openWindow', { type: 'handoff' }); },
      getRecentProjects: function () { return inv('getRecentProjects'); },
      openRecentProject: function (filePath) { return inv('openRecentProject', { path: filePath }); },
      onRecentChanged: function (callback) { on('home', 'recent-changed', callback); }
    };
  }

  /* ============================================================
   * 6.1 OnboardingPreload（2.3.0 新增引导页）
   * ============================================================ */
  if (WIN_TYPE === 'onboarding') {
    window.OnboardingPreload = {
      getInfo: function () {
        var v = sync('onboardingGetInfo');
        return v || { locale: 'zh-CN', uiTheme: 'system', version: '0.0.1', logo: null };
      },
      getTheme: function () { return inv('getTheme'); },
      themeApplied: function (theme) { return inv('themeApplied', { theme: theme }); },
      onThemeChanged: function (callback) { on('onboarding', 'theme-changed', callback); },
      setLocale: function (locale) { sync('setLocale', { locale: locale }); return inv('applyLocale', { locale: locale }); },
      setUiTheme: function (theme) { return inv('setUITheme', { value: theme }); },
      getModelConfigs: function () { return inv('getAiModelConfigs'); },
      saveModelConfigs: function (payload) { return inv('saveAiModelConfigs', { payload: payload }); },
      done: function () { return inv('onboardingDone'); }
    };
  }

  /* ============================================================
   * 7. 其余窗口 Preload
   * ============================================================ */
  if (WIN_TYPE === 'about') {
    window.AboutPreload = { getInfo: function () { var v = sync('aboutGetInfo'); return v || { version: '0.0.1', electron: '', chrome: '' }; } };
  }

  if (WIN_TYPE === 'privacy') {
    window.PrivacyPreload = {
      isUpdateCheckerAllowed: function () { return sync('isUpdateCheckerAllowed') || false; },
      openDesktopSettings: function () { return inv('openWindow', { type: 'desktop-settings' }); }
    };
  }

  if (WIN_TYPE === 'migrate') {
    window.MigratePreload = {
      getInfo: function () { return sync('migrateGetInfo'); },
      done: function () { return inv('migrateDone'); },
      continueAnyways: function () { return inv('migrateContinue'); }
    };
  }

  if (WIN_TYPE === 'contact') {
    window.ContactPreload = {
      getTheme: function () { return inv('getTheme'); },
      onThemeChanged: function (callback) { on('contact', 'theme-changed', callback); }
    };
  }

  if (WIN_TYPE === 'image-editor') {
    // 图片另存为：分块把完整 data:image/...;base64,... 字符串上传到 Java 缓冲，再触发 Finish 弹 SAF。
    // 此前传的是裸 base64（无 data: 前缀）且小图直接 inv('imageEditorSave')（Java 无此 handler）：
    // 大图落盘成 base64 文本伪装成 .png、小图永远保存失败。这里统一传完整 dataURL。
    function uploadImageDataUrl(name, mime, dataUrl) {
      var bytes = encBytes(dataUrl); // dataURL 为纯 ASCII，UTF-8 编码与原串逐字节一致
      var CHUNK = 256 * 1024;
      var total = Math.max(1, Math.ceil(bytes.length / CHUNK));
      return inv('imageEditorSaveBegin', { isDataURL: 'true', name: name, mime: mime, total: total, size: bytes.length })
        .then(function () {
          var p = Promise.resolve();
          for (var i = 0; i < total; i++) {
            (function (i) {
              p = p.then(function () {
                var slice = bytes.subarray(i * CHUNK, Math.min(bytes.length, (i + 1) * CHUNK));
                var bin = '';
                for (var j = 0; j < slice.length; j += 8192) {
                  bin += String.fromCharCode.apply(null, slice.subarray(j, Math.min(slice.length, j + 8192)));
                }
                return inv('imageEditorSaveChunk', { b64: btoa(bin) });
              });
            })(i);
          }
          return p;
        });
    }

    window.ImageEditorPreload = {
      getTheme: function () { return inv('getTheme'); },
      themeApplied: function (theme) { return inv('themeApplied', { theme: theme }); },
      onThemeChanged: function (callback) { on('image-editor', 'theme-changed', callback); },
      getLocale: function () { return inv('getLocale'); },
      onLocaleChanged: function (callback) { on('image-editor', 'locale-changed', callback); },
      // 同步通知 Java「当前是否有内层浮层/编辑态可消费返回键」，供侧滑返回/返回键优先关浮层
      setUiBackIntercept: function (enabled) { return sync('setUiBackIntercept', { enabled: !!enabled }); },
      openFile: function () { return inv('imageEditorOpenFile'); },
      saveFile: function (payload) {
        var dataUrl = null;
        if (payload && typeof payload === 'object') dataUrl = payload.dataUrl || payload.dataURL || null;
        else if (typeof payload === 'string') dataUrl = payload;
        var mime = (payload && typeof payload === 'object' && payload.mime) || 'image/png';
        if (typeof dataUrl === 'string' && dataUrl.indexOf('data:') !== 0) {
          var bare = dataUrl.replace(/^[^,]*,/, '');
          dataUrl = 'data:' + mime + ';base64,' + bare;
        }
        if (typeof dataUrl !== 'string' || dataUrl.length < 32) return Promise.resolve(null);
        var mMatch = dataUrl.match(/^data:([^;,]+)[^,]*,/);
        if (mMatch) mime = mMatch[1];
        var name = (payload && typeof payload === 'object' && (payload.name || payload.defaultName)) || ('image.' + (mime === 'image/jpeg' ? 'jpg' : (mime === 'image/webp' ? 'webp' : 'png')));
        return uploadImageDataUrl(name, mime, dataUrl).then(function () {
          return inv('imageEditorSaveFinish');
        });
      },
      // 「导出到 Scratch 项目」：查询真实用户编辑器（非 SOLO 隐藏宿主）的角色列表
      listProjects: function () {
        return inv('imageEditorQuerySprites').then(function (res) {
          if (res && Array.isArray(res.sprites)) {
            return [{ id: 1, title: res.title || '当前项目', sprites: res.sprites }];
          }
          return [];
        });
      },
      importToProject: function (payload) { return inv('imageEditorImportToProject', payload || {}); },
      onProjectsChanged: function (callback) { on('image-editor', 'projects-changed', callback); }
    };
  }

  function encBytes(str) {
    var utf8 = unescape(encodeURIComponent(str));
    var u8 = new Uint8Array(utf8.length);
    for (var i = 0; i < utf8.length; i++) u8[i] = utf8.charCodeAt(i);
    return u8;
  }

  if (WIN_TYPE === 'security-prompt') {
    window.SecurityPromptPreload = {
      init: function () { return sync('securityInit'); },
      ready: function (options) { return inv('securityReady', { options: options }); },
      allow: function () { return inv('securityDone', { allowed: true }); },
      deny: function () { return inv('securityDone', { allowed: false }); }
    };
  }

  if (WIN_TYPE === 'packager') {
    window.GlobalPackagerImporter = function () {
      return inv('requestEditorExport')
        .then(function (res) {
          if (!res || res.error) throw new Error('Failed to import');
          return readFileBytes(res.token).then(function (buf) {
            return { name: res.name, data: new Uint8Array(buf) };
          });
        });
    };
    window.IsDesktop = true;
  }

  if (WIN_TYPE === 'addons') {
    window.AddonsPreload = { exportSettings: function (settings) { return inv('addonsExportSettings', { settings: settings }); } };
  }

  if (WIN_TYPE === 'mobile-preview') {
    window.MobilePreviewPreload = {
      start: function () { return inv('mobilePreviewStart'); },
      stop: function () { return inv('mobilePreviewStop'); },
      getQRCode: function (url) { return inv('mobilePreviewQR', { url: url }); },
      copyText: function (text) { return inv('mobilePreviewCopy', { text: String(text) }); },
      getTheme: function () { return inv('getTheme'); },
      onThemeChanged: function (callback) { on('mobile-preview', 'theme-changed', callback); }
    };
  }

  if (WIN_TYPE === 'file-access') {
    window.FileAccessPreload = {
      init: function () { return sync('fileAccessInit'); },
      onNewPath: function (callback) { on('file-access', 'new-path', callback); }
    };
  }

  if (WIN_TYPE === 'project-analysis') {
    window.ProjectAnalysisPreload = {
      // 优先读 editor 上报的 Java 缓存（不依赖跨窗口 evaluateJs 时序）；无缓存时回退到实时请求。
      getProjectData: function () {
        return inv('getCachedProjectData').then(function (cached) {
          if (cached && cached.projectJSON) return cached;
          return inv('requestEditorProjectData');
        });
      },
      getTheme: function () { return inv('getTheme'); },
      closeWindow: function () { return inv('closeWindow'); },
      saveImage: function (dataUrl) {
        return uploadBytes('saveImage', {}, encBytes(dataUrl)).then(function () { return inv('saveImageFinish'); });
      },
      onThemeChanged: function (callback) { on('project-analysis', 'theme-changed', callback); },
      removeThemeListener: function () { off('project-analysis', 'theme-changed'); }
    };
  }

  if (WIN_TYPE === 'task-manager') {
    window.TaskManagerPreload = {
      getSystemStats: function () { return inv('getSystemStats'); },
      getSpriteStats: function () { return inv('requestEditorSpriteStats'); },
      getTheme: function () { return inv('getTheme'); },
      closeWindow: function () { return inv('closeWindow'); },
      onThemeChanged: function (callback) { on('task-manager', 'theme-changed', callback); },
      removeThemeListener: function () { off('task-manager', 'theme-changed'); }
    };
  }

  if (WIN_TYPE === 'todo-list') {
    window.TodoListPreload = {
      getTheme: function () { return inv('getTheme'); },
      closeWindow: function () { return inv('closeWindow'); },
      onThemeChanged: function (callback) { on('todo-list', 'theme-changed', callback); },
      removeThemeListener: function () { off('todo-list', 'theme-changed'); },
      setReminder: function (todoId, todoText, reminderTime) { return inv('todoSetReminder', { todoId: todoId, todoText: todoText, reminderTime: reminderTime }); },
      cancelReminder: function (todoId) { return inv('todoCancelReminder', { todoId: todoId }); },
      getReminders: function () { return inv('todoGetReminders'); },
      onReminderTriggered: function (callback) { on('todo-list', 'reminder-triggered', callback); },
      removeReminderTriggeredListener: function () { off('todo-list', 'reminder-triggered'); }
    };
  }

  if (WIN_TYPE === 'desktop-settings') {
    window.DesktopSettingsPreload = {
      init: function () { return sync('settingsInit'); },
      setUITheme: function (v) { return inv('setUITheme', { value: v }); },
      enumerateMediaDevices: function () { return inv('enumerateMediaDevices'); },
      setMicrophone: function (v) { return inv('setSetting', { key: 'microphone', value: v }); },
      setCamera: function (v) { return inv('setSetting', { key: 'camera', value: v }); },
      setHardwareAcceleration: function (v) { return inv('setSetting', { key: 'hardwareAcceleration', value: v }); },
      setBackgroundThrottling: function (v) { return inv('setBackgroundThrottling', { value: v }); },
      setBypassCORS: function (v) { return inv('setSetting', { key: 'bypassCORS', value: v }); },
      setSpellchecker: function (v) { return inv('setSetting', { key: 'spellchecker', value: v }); },
      setExitFullscreenOnEscape: function (v) { return inv('setSetting', { key: 'exitFullscreenOnEscape', value: v }); },
      setRichPresence: function (v) { return inv('setSetting', { key: 'richPresence', value: v }); },
      openUserData: function () { return inv('openUserData'); },
      setCodeAreaBackgroundImage: function (v) { return inv('setSetting', { key: 'codeAreaBackgroundImage', value: v }); },
      setStageAreaBackgroundImage: function (v) { return inv('setSetting', { key: 'stageAreaBackgroundImage', value: v }); },
      // 2.3.0 新增设置项
      setToolbarHeight: function (v) { return inv('setSetting', { key: 'toolbarHeight', value: v }); },
      setCompactWindowStyle: function (v) { return inv('setSetting', { key: 'compactWindowStyle', value: v }); },
      setContextMenuGlass: function (v) { return inv('setSetting', { key: 'contextMenuGlass', value: v }); },
      setShowSourceCodeButton: function (v) { return inv('setSetting', { key: 'showSourceCodeButton', value: v }); },
      setEditorLayout: function (v) { return inv('setSetting', { key: 'editorLayout', value: v }); },
      setSmartStage: function (v) { return inv('setSetting', { key: 'smartStage', value: v }); },
      setLocale: function (v) { sync('setLocale', { locale: v }); return inv('applyLocale', { locale: v }); },
      getFileAssociations: function () { return inv('getFileAssociations'); },
      setFileAssociation: function (ext, enabled) { return inv('setFileAssociation', { ext: ext, enabled: enabled }); },
      setHomeLogo: function (v) { return inv('setBranding', { key: 'homeLogo', value: v }); },
      setHomeLogoText: function (v) { return inv('setBranding', { key: 'homeLogoText', value: v }); },
      setHomeBackground: function (v) { return inv('setBranding', { key: 'homeBackground', value: v }); },
      resetHomeBranding: function () { return inv('resetHomeBranding'); },
      setShowRecentProjects: function (v) { return inv('setSetting', { key: 'showRecentProjects', value: v }); },
      getDefaultLogo: function () { return inv('getDefaultLogo'); },
      getAiModelConfigs: function () { return inv('getAiModelConfigs'); },
      saveAiModelConfigs: function (payload) { return inv('saveAiModelConfigs', { payload: payload }); },
      onAiModelConfigsChanged: function (callback) { on('settings', 'ai-model-configs-changed', callback); },
      getTheme: function () { return inv('getTheme'); },
      onThemeChanged: function (callback) { on('desktop-settings', 'theme-changed', callback); },
      // 分区跳转：AI 助手/SOLO 请求直达设置里的 AI 模型页（section='ai'）。
      // Java 侧经 BridgeHub 推 'ds-navigate-to' 事件；此处注册监听。
      onNavigateTo: function (callback) { on('desktop-settings', 'navigate-to', callback); },
      getStorageInfo: function () { return inv('getStorageInfo'); },
      clearCache: function () { return inv('clearCache'); },
      openAppDetails: function () { return inv('openAppDetails'); }
    };
  }

  if (WIN_TYPE === 'ai-assistant' || WIN_TYPE === 'solo') {
    var AIPreload = {
      getProjectCode: function () { return inv('requestEditorProjectCode'); },
      applyProject: function (projectJSON) { return inv('editorApplyProject', { projectJSON: projectJSON }); },
      applySprite: function (spriteJSON, targetId) { return inv('editorApplySprite', { spriteJSON: spriteJSON, targetId: targetId }); },
      getSpriteLibrary: function () { return inv('requestEditorSpriteLibrary'); },
      getModelConfigs: function () { return inv('getAiModelConfigs'); },
      saveModelConfigs: function (payload) { return inv('saveAiModelConfigs', { payload: payload }); },
      // 2.4.0 AI 请求代理令牌：Android 的 /__fetch/ 代理无需鉴权，返回占位即可；
      // 新版 ai-assistant.html 的 aiFetch 必需此方法，缺失会回退直连被 CORS 拦截。
      getAiProxyToken: function () { return Promise.resolve('android-local-proxy'); },
      // 2.4.0 导出对话 JSONL：复用 extSaveAs 的文本 SAF 保存通道。
      exportConversationJsonl: function (payload) {
        var p = payload || {};
        return inv('extSaveAs', {
          suggestedName: p.defaultName || 'conversation.jsonl',
          content: String(p.content || '')
        }).then(function (r) {
          if (r && r.path) return { success: true, path: r.path };
          return { success: false, canceled: true };
        }).catch(function () { return { success: false }; });
      },
      // 2.3.0 AI 工作流设置
      getSettings: function () { return inv('aiGetSettings'); },
      saveSettings: function (payload) { return inv('aiSaveSettings', payload || {}); },
      getWorkflowSettings: function () { return inv('aiGetWorkflowSettings'); },
      saveWorkflowSettings: function (payload) { return inv('aiSaveWorkflowSettings', payload || {}); },
      pickWorkflowDocsDir: function () { return inv('aiPickWorkflowDocsDir'); },
      saveWorkflowDoc: function (payload) { return inv('aiSaveWorkflowDoc', payload || {}); },
      openWorkflowDocsDir: function () { return inv('aiOpenWorkflowDocsDir'); },
      onWorkflowSettingsChanged: function (callback) { on('ai', 'workflow-settings-changed', callback); },
      openDesktopSettings: function () { return inv('openWindow', { type: 'desktop-settings' }); },
      callTool: function (toolName, params) {
        return inv('requestEditorAITool', { toolName: toolName, params: params }).then(function (res) {
          // 编辑器响应统一为 {requestId, result} 双层包裹（Java hubRespond 原样透传）。
          // 页面侧（工具结果卡片渲染、撤销状态刷新、SOLO create_project 的 chip
          // 同步、截图多模态替换）全都按桌面版的扁平 {success, data, error} 消费，
          // 不解包的话这些判断全部失效（chip 停在「选择工程」、卡片误标红 Failed）。
          if (res && typeof res === 'object' && 'result' in res && 'requestId' in res) {
            return res.result;
          }
          return res;
        });
      },
      webSearch: function (query) { return inv('webSearch', { query: query }); },
      getTheme: function () { return inv('getTheme'); },
      getLocale: function () { return inv('getLocale'); },
      closeWindow: function () { return inv('closeWindow'); },
      getPhoneLink: function () { return inv('getPhoneLink'); },
      phoneSyncBroadcast: function (payload) { return inv('phoneSyncBroadcast', { payload: payload }); },
      onPhoneClientsChanged: function (callback) { on('ai', 'phone-clients', callback); },
      onProjectCodeResponse: function (callback) { on('ai', 'project-code-response', callback); },
      onThemeChanged: function (callback) { on('ai', 'theme-changed', callback); },
      onAiModelConfigsChanged: function (callback) { on('settings', 'ai-model-configs-changed', callback); },
      onLocaleChanged: function (callback) { on('ai', 'locale-changed', callback); },
      removeThemeListener: function () { off('ai', 'theme-changed'); },
      removeLocaleListener: function () { off('ai', 'locale-changed'); }
    };
    window.AIAssistantPreload = AIPreload;
    if (WIN_TYPE === 'solo') {
    var soloThumbTimer = null;
    var soloThumbCb = null;
    var soloThumbSeq = 0;
      window.SoloPreload = {
        getState: function () { return inv('soloGetState'); },
        // SOLO 状态机（对齐桌面 solo.js）：未保存标记、按会话切换工程、清空工作区
        setUnsaved: function (value) { return inv('soloSetUnsaved', { value: !!value }); },
        adoptProject: function (payload) { return inv('soloAdoptProject', payload || {}); },
        clearProject: function () { return inv('soloClearProject'); },
        pickProject: function (type) { return inv('soloPickProject', { type: type }); },
        // SOLO AI 建工程：由 Java 真正创建并落盘（sb3 空工程 / js 源码文件），
        // 返回 {id,name,type,path}。不依赖后台编辑器宿主窗口，
        // chip 与保存路径都能可靠拿到。
        createProject: function (name, type, content) {
          return inv('soloCreateProject', { name: name, type: type || 'sb3', content: content == null ? null : String(content) });
        },
        // SOLO js 工程源码读写：直接走 Java 落盘（桌面版由主进程处理，
        // 编辑器 GUI bundle 没有这两个工具，转发只会 Unknown tool）
        readProjectFile: function (id) { return inv('soloReadProjectFile', { id: id }); },
        writeProjectFile: function (id, content) { return inv('soloWriteProjectFile', { id: id, content: String(content == null ? '' : content) }); },
        saveProject: function () { return inv('soloSaveProject'); },
        openStageWindow: function () { return inv('openWindow', { type: 'solo-stage' }); },
        // Android：把手动选中的工程真正加载进后台编辑器宿主（上游由主进程完成）；
        // 宿主加载完自动开始推舞台帧，侧边栏缩略图与舞台窗口才有画面
        loadProjectToEditor: function (handleId, name) { return inv('soloLoadProjectToEditor', { handleId: handleId, name: name }); },
        onProjectChanged: function (callback) { on('solo', 'project-changed', callback); },
        // 舞台缩略图取帧：大 dataURL 的 evt 投递不可靠，主通道改为轮询帧槽；
        // evt 通道保留并存（同帧重画无害）
        onStageFrame: function (callback) {
          on('solo', 'stage-frame', callback);
          if (!soloThumbTimer) {
            soloThumbTimer = setInterval(function () {
              inv('soloPullSlots').then(function (r) {
                if (r && r.frameSeq && r.frameSeq !== soloThumbSeq && soloThumbCb) {
                  soloThumbSeq = r.frameSeq;
                  if (typeof r.frame === 'string') {
                    try { soloThumbCb(r.frame); } catch (e) {}
                  }
                }
              });
            }, 400);
          }
        },
        removeStageFrameListener: function () { off('solo', 'stage-frame'); soloThumbCb = null; }
      };
    }
  }

  if (WIN_TYPE === 'collaboration') {
    window.CollaborationPreload = {
      getMode: function () { return inv('collabGetMode'); },
      getSession: function () { return inv('collabGetSession'); },
      getTheme: function () { return inv('getTheme'); },
      getLocalIP: function () { return inv('collabGetLocalIP'); },
      // Android 17+ 本地网络权限：旧系统立即返回 true；需要时弹系统授权框
      ensureLanPermission: function () { return inv('collabEnsureLanPermission'); },
      discoverSessions: function (port) { return inv('collabDiscover', { port: port }); },
      startHost: function (password, port, permissions, nickname, avatar) { return inv('collabStartHost', { password: password, port: port, permissions: permissions, nickname: nickname, avatar: avatar }); },
      endHost: function () { return inv('collabEnd'); },
      joinConnect: function (ip, port, password, nickname, avatar) { return inv('collabJoin', { ip: ip, port: port, password: password, nickname: nickname, avatar: avatar }); },
      leave: function () { return inv('collabEnd'); },
      sendMessage: function (text) { return inv('collabChat', { text: text }); },
      closeWindow: function () { return inv('closeWindow'); },
      onHostStarted: function (callback) { on('collab', 'host-started', callback); },
      onJoinConnected: function (callback) { on('collab', 'join-connected', callback); },
      onChatMessage: function (callback) { on('collab', 'chat-message', callback); },
      onClientJoin: function (callback) { on('collab', 'client-join', callback); },
      onClientLeave: function (callback) { on('collab', 'client-leave', callback); },
      onMemberJoined: function (callback) { on('collab', 'member-joined', callback); },
      onMemberLeft: function (callback) { on('collab', 'member-left', callback); },
      onCollaborationEnded: function (callback) { on('collab', 'collaboration-ended', callback); },
      onPermissionDenied: function (callback) { on('collab', 'permission-denied', callback); },
      onFocusChat: function (callback) { on('collab', 'focus-chat', callback); },
      onSetupMode: function (callback) { on('collab', 'setup-mode', callback); },
      onEndRequested: function (callback) { on('collab', 'end-requested', callback); },
      onLeaveRequested: function (callback) { on('collab', 'leave-requested', callback); },
      // Java broadcastTheme 用窗口 type 'collaboration' 作 module、推裸主题字符串；
      // 这里对齐实际投递，并兼容 {theme} 对象，保证协作窗口跟随全局主题切换
      onThemeChanged: function (callback) {
        on('collaboration', 'theme-changed', function (data) {
          callback(typeof data === 'string' ? { theme: data } : data);
        });
      }
    };
  }

  if (WIN_TYPE === 'extension-editor') {
    window.ExtensionEditorPreload = {
      getInitial: function () { return inv('extGetInitial'); },
      save: function (path, content) { return inv('extSave', { path: path, content: content }); },
      saveAs: function (suggestedName, content) { return inv('extSaveAs', { suggestedName: suggestedName, content: content }); },
      openDialog: function () { return inv('extOpenDialog'); },
      confirmClose: function (fileName) { return inv('extConfirmClose', { fileName: fileName }); },
      rename: function (path, newName) { return inv('extRename', { path: path, newName: newName }); },
      listProjects: function () { return inv('extListProjects'); },
      addToProject: function (targetId, name, code) { return inv('extAddToProject', { targetId: targetId, name: name, code: code }); },
      onProjectsChanged: function (callback) { on('ext', 'projects-changed', callback); },
      addToMyExtensions: function (id, name, code) { return inv('extAddToMyExtensions', { id: id, name: name, code: code }); },
      onOpenMemoryFiles: function (callback) { on('ext', 'open-memory-file', callback); },
      onOpenPaths: function (callback) { on('ext', 'open-paths', callback); },
      getAiModelConfigs: function () { return inv('getAiModelConfigs'); },
      saveAiModelConfigs: function (payload) { return inv('saveAiModelConfigs', { payload: payload }); },
      onAiModelConfigsChanged: function (callback) { on('settings', 'ai-model-configs-changed', callback); },
      openDesktopSettings: function () { return inv('openWindow', { type: 'desktop-settings' }); },
      popoutAi: function (state) { return inv('openWindow', { type: 'ai-assistant', payload: { popout: true, state: state } }); },
      onPopoutClosed: function (callback) { on('ext', 'ai-popout-closed', callback); },
      // 积木预览弹窗：开窗 + 关闭回调。解析在页面内完成，无需 IPC 传积木数据。
      popoutBlocks: function () { return inv('openWindow', { type: 'blocks-preview' }); },
      onBlocksPopoutClosed: function (callback) { on('ext', 'blocks-popout-closed', callback); },
      onEditorRequest: function (callback) { on('ext', 'editor-request', callback); },
      sendEditorResponse: function (requestId, result) { window.__nw.hubRespond(WIN_TYPE, requestId, JSON.stringify(result)); },
      getPopoutInitial: function () { return inv('extGetPopoutInitial'); },
      onPopoutInit: function (callback) { on('ext', 'popout-init', callback); },
      popoutGetCode: function () { return inv('extPopoutGetCode'); },
      popoutInsertCode: function (code) { return inv('extPopoutInsertCode', { code: code }); },
      popoutReplaceCode: function (code) { return inv('extPopoutReplaceCode', { code: code }); },
      popoutGetAiModelConfigs: function () { return inv('getAiModelConfigs'); },
      popoutSaveAiModelConfigs: function (payload) { return inv('saveAiModelConfigs', { payload: payload }); },
      reportPopoutState: function (state) { return inv('extReportPopoutState', { state: state }); },
      dockBack: function () { return inv('extDockBack'); }
    };
    // Android WebView：软键盘只认「触摸手势同步调用栈内」的焦点变化。
    // monaco 隐形 textarea 的焦点在部分内核上收不到手势授权，表现为
    // 点代码区光标在动但输入法不弹。touchstart 捕获阶段补一次同步 focus
    // （monaco 随后的 pointerdown 只负责定位光标，不受影响）。
    document.addEventListener('touchstart', function (e) {
      try {
        var t = e.target;
        if (!t || !t.closest || !t.closest('.monaco-editor')) return;
        var ta = document.querySelector('.monaco-editor .inputarea');
        if (ta && document.activeElement !== ta) ta.focus();
      } catch (err) {}
    }, true);
  }

  if (WIN_TYPE === 'blocks-preview') {
    // 积木预览弹窗：复用扩展编辑器的跨窗口中继读取当前代码，locale 取 WebView 语言。
    window.ExtensionEditorPreload = {
      getBlocksPopoutInitial: function () {
        return Promise.resolve({locale: navigator.language || 'en'});
      },
      onBlocksPopoutInit: function (callback) {
        on('blocks-preview', 'init', callback);
      },
      // 通过 Java 中继向扩展编辑器窗口请求当前代码（复用 extPopoutGetCode 通道）
      popoutGetCode: function () { return inv('extPopoutGetCode'); },
      // 关闭弹窗并通知扩展编辑器重新停靠
      close: function () { return inv('extBlocksPreviewClose'); }
    };
  }

  if (WIN_TYPE === 'detached-stage') {
    var dsListeners = {};
    window.DetachedStagePreload = {
      onFrame: function (cb2) { dsListeners.frame = cb2; },
      onClose: function (cb2) { dsListeners.close = cb2; },
      onDimensions: function (cb2) { dsListeners.dimensions = cb2; },
      sendInput: function (inputData) { return inv('detachedStageInput', { inputData: inputData }); },
      ready: function () { return inv('detachedStageReady'); }
    };
    on('detached-stage', 'stage-frame', function (d) { if (dsListeners.frame) dsListeners.frame(typeof d === 'string' ? d : d && d.value); });
    on('detached-stage', 'close', function () { if (dsListeners.close) dsListeners.close(); });
    on('detached-stage', 'dimensions', function (d) { if (dsListeners.dimensions) dsListeners.dimensions(d); });
  }

  if (WIN_TYPE === 'solo-stage') {
    var ssListeners = {};
    window.SoloStagePreload = {
      onFrame: function (cb2) { ssListeners.frame = cb2; },
      onRunStatus: function (cb2) { ssListeners.runStatus = cb2; },
      onState: function (cb2) { ssListeners.state = cb2; },
      onOverlays: function (cb2) { ssListeners.overlays = cb2; },
      sendControl: function (action) { return inv('soloStageControl', { action: action }); },
      sendStageAreaSize: function (size) { return inv('soloStageAreaSize', size || {}); },
      sendAnswer: function (text) { return inv('soloStageAnswer', { text: String(text == null ? '' : text) }); },
      ready: function () { return inv('soloStageReady'); },
      /** 诊断：宿主/泵/编辑器 VM 的链路状态，画面出不来时显示在 hint 里 */
      debug: function () { return inv('soloDebug'); }
    };
    on('solo-stage', 'solo-stage-window-frame', function (d) { if (ssListeners.frame) ssListeners.frame(typeof d === 'string' ? d : d && d.value); });
    on('solo-stage', 'solo-stage-window-run-status', function (d) { if (ssListeners.runStatus) ssListeners.runStatus(d); });
    on('solo-stage', 'solo-stage-window-state', function (d) { if (ssListeners.state) ssListeners.state(d); });
    on('solo-stage', 'solo-stage-window-overlays', function (d) { if (ssListeners.overlays) ssListeners.overlays(d); });

    // 帧槽轮询：大 dataURL 的事件投递在真机上不可靠，主动拉取才稳。
    // seq 未变的周期只拉不画；槽里的帧/覆盖层/运行状态分发到已注册回调，
    // 与 evt 通道并存（同帧重画无害）
    var ssSeqs = {};
    setInterval(function () {
      inv('soloPullSlots').then(function (r) {
        if (!r) return;
        if (r.frameSeq && r.frameSeq !== ssSeqs.frame) {
          ssSeqs.frame = r.frameSeq;
          if (ssListeners.frame && typeof r.frame === 'string') {
            try { ssListeners.frame(r.frame); } catch (e) {}
          }
        }
        if (r.overlaysSeq && r.overlaysSeq !== ssSeqs.overlays) {
          ssSeqs.overlays = r.overlaysSeq;
          if (ssListeners.overlays) {
            try { ssListeners.overlays(typeof r.overlays === 'string' ? JSON.parse(r.overlays) : r.overlays); } catch (e) {}
          }
        }
        if (r.runStatusSeq && r.runStatusSeq !== ssSeqs.runStatus) {
          ssSeqs.runStatus = r.runStatusSeq;
          if (ssListeners.runStatus) {
            try { ssListeners.runStatus(typeof r.runStatus === 'string' ? JSON.parse(r.runStatus) : r.runStatus); } catch (e) {}
          }
        }
      });
    }, 250);
  }
})();
