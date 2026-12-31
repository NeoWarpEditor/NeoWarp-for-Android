package org.neowarp.android;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.webkit.WebResourceResponse;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

import javax.crypto.Cipher;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * NeoWarp 桥接中枢 —— Electron 主进程在 Android 上的等价物。
 *
 * 承担：窗口注册表与路由、SAF 文件句柄/另存为写流、设置存储、
 * 主题广播、最近项目、系统统计、npnp/viewsb3 加密、Expands 扫描、
 * 编辑器「服务端请求」hub、资产伺服（.br brotli 透传）与网络代理。
 */
public class BridgeHub {

    public static final String BASE_URL = "https://localhost";

    private static final String SETTINGS_PREF = "nw-settings";
    private static final String RECENT_PREF = "nw-recent";
    private static final int MAX_RECENT = 10;

    private static BridgeHub instance;

    public static synchronized BridgeHub get(Context ctx) {
        if (instance == null) instance = new BridgeHub(ctx.getApplicationContext());
        return instance;
    }

    private final Context app;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final SecureRandom random = new SecureRandom();

    /* ---------------- 窗口注册表 ---------------- */
    private final List<NWActivity> windows = new ArrayList<>(); // UI 线程访问
    private final Map<String, String> windowPayloads = new ConcurrentHashMap<>(); // type -> payload json

    /* ---------------- 协作会话（与桌面版协议互通） ----------------
     * host / join 均持有网络引擎实例；网络线程回调经 evaluateJs 推事件到窗口。
     * CollabEngine 本身线程安全，实例引用用 volatile 便于跨线程可见。 */
    private volatile CollabEngine.Host collabHost;
    private volatile CollabEngine.Join collabJoin;
    private volatile JSONObject collabPermissions = null;
    private String collabHostName = "主机";
    private String collabHostAvatar = "🏠";
    /** join 会话的认证结果快照：协作聊天窗被系统回收后重建时据此恢复聊天视图 */
    private volatile JSONObject collabJoinInfo = null;
    /** host 模式下编辑器最新工程的权威载荷（{format:'sb3',data:...} JSON 字符串） */
    private volatile String collabRoomProject = null;
    /** 编辑器 GUI 是否已挂载并订阅了协作回调（bridge.js 主动上报） */
    private volatile boolean collabEditorSubscribed = false;
    /** 最近一次协作状态：编辑器晚于会话启动完成挂载时重放给它 */
    private volatile JSONObject collabLastEditorState = null;
    /** 编辑器未就绪期间收到的最新工程更新（完整快照后者覆盖前者） */
    private volatile JSONObject pendingCollabProjectUpdate = null;
    /** 编辑器未就绪期间积累的工程请求目标（"*" 表示广播/全量） */
    private final java.util.Set<String> pendingProjectTargets =
            java.util.Collections.synchronizedSet(new java.util.LinkedHashSet<String>());
    /** 协作会话/扫描期间的 Wi-Fi 低延迟锁与组播锁，防止手机 Wi-Fi 省电丢包导致连不上/搜不到 */
    private android.net.wifi.WifiManager.WifiLock collabSessionWifiLock, collabDiscoverWifiLock;
    private android.net.wifi.WifiManager.MulticastLock collabSessionMulticastLock, collabDiscoverMulticastLock;
    /** 等待系统「本地网络」权限弹窗结果的回调（Android 17+ ACCESS_LOCAL_NETWORK） */
    private final Map<NWActivity, String> lanPermWaiters = new ConcurrentHashMap<>();

    /* ---------------- 未保存状态（退出确认用） ---------------- */
    /** 各窗口是否有未保存改动，key = 窗口 Activity 实例 */
    private final Map<NWActivity, Boolean> dirtyWindows = new ConcurrentHashMap<>();

    /** 页面内层浮层返回拦截标记：为 true 时，Android 返回键/侧滑手势优先交给 JS 关浮层 */
    private final Map<NWActivity, Boolean> uiBackInterceptMap = new ConcurrentHashMap<>();

    public boolean tryConsumeUiBack(NWActivity w) {
        if (w == null) return false;
        if (!Boolean.TRUE.equals(uiBackInterceptMap.get(w))) return false;
        // 先消费掉本次标记，JS 关闭顶层浮层后若仍有内层浮层会通过 rpcSync 立即重新置 true，
        // 这样用户快速连按返回时也不会一次穿透关掉多个浮层或漏关。
        uiBackInterceptMap.put(w, Boolean.FALSE);
        w.evaluateJs("window.__nwUiBack && window.__nwUiBack()");
        return true;
    }

    /** 查找用户真实打开的 Scratch 编辑器窗口（排除 SOLO 自动拉起的透明隐形宿主） */
    private synchronized NWActivity findUserEditor() {
        for (NWActivity w : windows) {
            if (w != null && "editor".equals(w.getWindowType()) && !w.isSoloHost() && !w.isFinishing()) return w;
        }
        return null;
    }

    /** 需要在退出前拦截确认的窗口类型 */
    private static boolean needsSaveGuard(String type) {
        if (type == null) return false;
        switch (type) {
            case "editor":
            case "extension-editor":
            case "image-editor":
                return true;
            default:
                return false;
        }
    }

    /** 记录窗口未保存状态 */
    public void setWindowDirty(NWActivity win, boolean dirty) {
        if (win == null) return;
        if (dirty) dirtyWindows.put(win, Boolean.TRUE);
        else dirtyWindows.remove(win);
    }

    /** 窗口是否有未保存改动 */
    public boolean isWindowDirty(NWActivity win) {
        return win != null && Boolean.TRUE.equals(dirtyWindows.get(win));
    }

    /* ---------------- 文件句柄与流 ---------------- */
    private final Map<String, NWActivity> cbOwners = new ConcurrentHashMap<>(); // cbId -> 发起窗口
    private static class FileHandle {
        Uri uri;
        String name;
    }
    private final Map<String, FileHandle> handles = new ConcurrentHashMap<>();
    private final Map<String, OutputStream> activeWrites = new ConcurrentHashMap<>();
    private final Map<String, byte[]> decryptCache = new ConcurrentHashMap<>();
    private int handleSeq = 1;

    /* ---------------- SAF 等待回调 ---------------- */
    private static class PendingSaf {
        String winType; String cbId; String kind; String suggestedName;
        String soloType;
        boolean multi;
        android.webkit.ValueCallback<Uri[]> chooserCallback;
    }
    private final Map<Integer, PendingSaf> pendingSaf = new ConcurrentHashMap<>();
    private int safSeq = 1000;

    /* ---------------- 编辑器服务端请求 ---------------- */
    private static class PendingHub {
        String fromType; long deadline;
    }
    private final Map<String, PendingHub> pendingHubReqs = new ConcurrentHashMap<>();
    private final Map<String, Object[]> exportBuffers = new ConcurrentHashMap<>(); // requestId -> {name, baos, total, count}
    private final Map<String, Object[]> uploadBuffers = new ConcurrentHashMap<>(); // key -> {baos, meta}

    // 编辑器最近一次上报的项目数据快照。项目分析/AI 取码优先读此缓存，
    // 避免依赖跨窗口 evaluateJs 的实时中转（editor 后台/未就绪时该链路易超时）。
    private volatile String cachedProjectJSON = null;

    private Uri pendingInitialFile = null;

    /* CPU 采样 */
    private long lastCpuIdle = 0, lastCpuTotal = 0, lastCpuTime = 0;

    private BridgeHub(Context app) {
        // NeoWarp: 接续（Handoff）引擎的进度推送到 handoff 窗口
        HandoffEngine.setSink((stage, message, received, total, extra) -> {
            try {
                JSONObject o = new JSONObject()
                        .put("stage", stage)
                        .put("message", message)
                        .put("received", received)
                        .put("total", total);
                // done 事件的 extra 携带落盘 path/kind/name —— 页面据此「打开项目」，
                // 之前这里把 extra 丢掉导致 path 为空 → 点打开永远提示「文件不存在」
                if (extra != null && !extra.isEmpty()) {
                    JSONObject ex = new JSONObject(extra);
                    java.util.Iterator<String> it = ex.keys();
                    while (it.hasNext()) {
                        String k = it.next();
                        o.put(k, ex.get(k));
                    }
                }
                notifyWindows("handoff", "handoff-status", o.toString());
            } catch (Exception ignored) {}
        });
        this.app = app;
    }

    /* ============================================================
     * 窗口管理
     * ============================================================ */

    public synchronized void registerWindow(NWActivity a) {
        windows.remove(a);
        windows.add(0, a);
    }

    /**
     * 退出前确认：窗口类型属于编辑器且有未保存改动时弹三选项对话框。
     *
     * @return true 表示已确认关闭（调用方应继续退出）；false 表示用户取消，窗口保持打开
     */
    public boolean requestCloseIfDirty(final NWActivity win) {
        if (win == null || win.isFinishing()) return true;
        if (!needsSaveGuard(win.getWindowType()) || !isWindowDirty(win)) return true;

        final String title;
        if (win.getWindowType().equals("image-editor")) {
            title = "图片编辑器";
        } else if (win.getWindowType().equals("extension-editor")) {
            title = "扩展编辑器";
        } else {
            title = "Scratch 编辑器";
        }

        main.post(() -> {
            try {
                new androidx.appcompat.app.AlertDialog.Builder(win)
                        .setTitle(title)
                        .setMessage("当前编辑的内容尚未保存，是否保存？")
                        .setPositiveButton("保存", (d, w) -> {
                            // 先清除脏标记，再请求页面执行保存并关闭
                            setWindowDirty(win, false);
                            win.evaluateJs("window.__nwOnExitSave && window.__nwOnExitSave()");
                        })
                        .setNegativeButton("放弃", (d, w) -> {
                            setWindowDirty(win, false);
                            win.finish();
                        })
                        .setNeutralButton("取消", null)
                        .setOnCancelListener(null)
                        .show();
            } catch (Exception e) {
                win.finish();
            }
        });
        return false;
    }

    public synchronized void unregisterWindow(NWActivity a) {
        windows.remove(a);
        dirtyWindows.remove(a);
        if (a != null && "editor".equals(a.getWindowType()) && findFirstByType("editor") == null) {
            collabEditorSubscribed = false;
        }
        for (Iterator<Map.Entry<String, String>> it = windowPayloads.entrySet().iterator(); it.hasNext(); ) {
            NWActivity w = findFirstByType(it.next().getKey());
            if (w == null) it.remove();
        }
    }

    public synchronized NWActivity findFirstByType(String type) {
        if (type == null) return null;
        for (NWActivity w : windows) {
            if (type.equals(w.getWindowType())) return w;
        }
        return null;
    }

    public synchronized NWActivity getEditor() {
        return findFirstByType("editor");
    }

    public void onWindowCreated(NWActivity a, String payload) {
        if (payload != null) windowPayloads.put(a.getWindowType(), payload);
        if (a != null && "editor".equals(a.getWindowType())) collabEditorSubscribed = false;
    }

    /** 返回键直接关窗的“弹窗型”窗口 */
    public static boolean isModalWindow(String type) {
        switch (type) {
            case "editor":
            case "home":
            case "extension-editor":
            case "ai-assistant":
            case "solo":
            // 设置窗口是可导航的多页结构：手势返回应先在 WebView 历史里回退
            // （二级页 → 目录页），到目录页无历史时才关窗，故不按弹窗型处理。
            case "desktop-settings":
                return false;
            default:
                return true;
        }
    }

    /** 单例窗口集合（与 Electron getWindowsByClass(...)[0].show() 行为一致） */
    public static final String SINGLETON_WINDOW = "__always__"; // 全部窗口均按类型单例

    public static String entryPathFor(String type) {
        switch (type) {
            case "editor": return "/editor/gui/gui.html";
            case "home": return "/home/home.html";
            case "onboarding": return "/onboarding/onboarding.html";
            case "task-manager": return "/task-manager/task-manager.html";
            case "desktop-settings": return "/desktop-settings/desktop-settings.html";
            case "about": return "/about/about.html";
            case "privacy": return "/privacy/privacy.html";
            case "contact": return "/contact/contact.html";
            case "todo-list": return "/todo-list/todo-list.html";
            case "ai-assistant": return "/ai-assistant/ai-assistant.html";
            case "solo": return "/ai-assistant/ai-assistant.html?nwwin=solo";
            case "collaboration": return "/collaboration/collaboration.html";
            case "image-editor": return "/image-editor/index.html";
            case "project-analysis": return "/project-analysis/project-analysis.html";
            case "security-prompt": return "/security-prompt/security-prompt.html";
            case "extension-editor": return "/extension-editor/extension-editor.html";
            case "blocks-preview": return "/extension-editor/blocks-preview.html?nwwin=blocks-preview";
            case "detached-stage": return "/detached-stage/index.html";
            case "solo-stage": return "/solo-stage/index.html";
            case "migrate": return "/migrate/migrate.html";
            case "file-access": return "/file-access/file-access.html";
            case "mobile-preview": return "/mobile-preview/mobile-preview.html";
            case "packager": return "/packager/standalone.html";
            case "addons": return "/editor/addons/addons.html";
            case "extensions": return "/extensions/index.html";
            case "handoff": return "/handoff/index.html";
            default: return "/home/home.html";
        }
    }

    public static String windowTypeForPath(String path) {
        if (path.startsWith("/editor/")) return "editor";
        int end = path.indexOf('/', 1);
        String seg = end < 0 ? path.substring(1) : path.substring(1, end);
        return seg.isEmpty() ? "home" : seg;
    }

    /** tw-editor://./gui/gui.html → /editor/gui/gui.html */
    public static String mapCustomSchemeToPath(Uri uri) {
        String scheme = uri.getScheme();
        String host = uri.getHost() == null ? "" : uri.getHost();
        String path = uri.getPath() == null ? "" : uri.getPath();
        String query = uri.getQuery() == null ? "" : ("?" + uri.getQuery());
        String frag = uri.getFragment() == null ? "" : ("#" + uri.getFragment());

        switch (scheme) {
            case "tw-editor": return "/editor" + path + query + frag;
            case "tw-library": return "/library" + path;
            case "tw-extensions": return "/extensions" + path;
            case "nw-expands": return "/expands" + path;
            case "tw-home": return "/home" + path;
            case "tw-onboarding": return "/onboarding" + path;
            case "tw-desktop-settings": return "/desktop-settings" + path;
            case "tw-privacy": return "/privacy" + path;
            case "tw-about": return "/about" + path;
            case "tw-contact": return "/contact" + path;
            case "tw-packager": return "/packager" + path;
            case "tw-update": return "/update" + path;
            case "tw-security-prompt": return "/security-prompt" + path;
            case "tw-file-access": return "/file-access" + path;
            case "tw-detached-stage": return "/detached-stage" + path;
            case "tw-ai-assistant": return "/ai-assistant" + path;
            case "tw-solo": return "/ai-assistant" + path + "?nwwin=solo";
            case "tw-solo-stage": return "/solo-stage" + path;
            case "tw-todo-list": return "/todo-list" + path;
            case "tw-image-editor": return "/image-editor" + path;
            case "tw-project-analysis": return "/project-analysis" + path;
            case "tw-task-manager": return "/task-manager" + path;
            case "tw-collaboration": return "/collaboration" + path;
            case "tw-mobile-preview": return "/mobile-preview" + path;
            case "tw-extension-editor": return "/extension-editor" + path;
            default: return null;
        }
        // host 段（./）被忽略，路径已含完整相对地址
    }

    /* ============================================================
     * JS 调用入口
     * ============================================================ */

    public String rpcSync(String winType, String method, String argsJson) {
        return rpcSync(winType, method, argsJson, null);
    }

    public String rpcSync(String winType, String method, String argsJson, NWActivity explicitCaller) {
        JSONObject args = parse(argsJson);
        try {
            switch (method) {
                case "isInitiallyFullscreen": return jstr(false);
                /* 全屏库（添加扩展等）：返回 WebView 与系统状态栏/导航栏的实际重叠量
                 * （物理 px），供 bridge.js 换算为 CSS px 做底部内容避让。 */
                case "getLibraryBarInsets": {
                    NWActivity t = explicitCaller != null ? explicitCaller : findFirstByType(winType);
                    if (t != null) return libraryBarInsets(t).toString();
                    return new JSONObject().put("top", 0).put("bottom", 0).put("wvWidth", 0).toString();
                }
                /* 横屏编辑器安全区：返回状态栏/挖孔/手势条在窗口内的实际内缩量
                 * （物理 px）与屏幕密度，供 bridge.js 换算为页面 px 避让
                 * （--nw-saf-*）。仅 edge-to-edge 窗口（横屏编辑器、home 等）
                 * 有非零值；其余窗口窗口不伸入系统栏，恒为 0。 */
                case "getSafeInsets": {
                    NWActivity t = explicitCaller != null ? explicitCaller : findFirstByType(winType);
                    JSONObject o = new JSONObject();
                    double density = 3d;
                    int it = 0, il = 0, ir = 0, ib = 0;
                    if (t != null) {
                        density = t.getResources().getDisplayMetrics().density;
                        try {
                            android.view.WindowInsets ins = t.getWindow().getDecorView().getRootWindowInsets();
                            if (ins != null) {
                                if (android.os.Build.VERSION.SDK_INT >= 30) {
                                    android.graphics.Insets sys = ins.getInsets(android.view.WindowInsets.Type.systemBars());
                                    android.graphics.Insets cut = ins.getInsets(android.view.WindowInsets.Type.displayCutout());
                                    it = Math.max(sys.top, cut.top);
                                    il = Math.max(sys.left, cut.left);
                                    ir = Math.max(sys.right, cut.right);
                                    ib = Math.max(sys.bottom, cut.bottom);
                                } else {
                                    it = ins.getSystemWindowInsetTop();
                                    il = ins.getSystemWindowInsetLeft();
                                    ir = ins.getSystemWindowInsetRight();
                                    ib = ins.getSystemWindowInsetBottom();
                                    if (android.os.Build.VERSION.SDK_INT >= 28) {
                                        android.view.DisplayCutout cut = ins.getDisplayCutout();
                                        if (cut != null) {
                                            it = Math.max(it, cut.getSafeInsetTop());
                                            il = Math.max(il, cut.getSafeInsetLeft());
                                            ir = Math.max(ir, cut.getSafeInsetRight());
                                            ib = Math.max(ib, cut.getSafeInsetBottom());
                                        }
                                    }
                                }
                            }
                        } catch (Exception ignored) { }
                    }
                    o.put("density", density);
                    o.put("top", it);
                    o.put("left", il);
                    o.put("right", ir);
                    o.put("bottom", ib);
                    return o.toString();
                }
                /* 全屏库打开/关闭时同步系统栏底色（open=false 恢复主题染色） */
                case "setLibraryModalChrome": {
                    NWActivity t = explicitCaller != null ? explicitCaller : findFirstByType(winType);
                    if (t == null) return ok();
                    boolean open = args != null && args.optBoolean("open", false);
                    if (!open) {
                        t.setModalBarColorOverride(null, true);
                        return ok();
                    }
                    Integer color = null;
                    String hex = args.optString("color", "");
                    try { if (hex.length() > 0) color = Integer.valueOf(android.graphics.Color.parseColor(hex)); }
                    catch (Exception ignored) { }
                    if (color == null) color = Integer.valueOf(BridgeHub.isDarkTheme(t) ? 0xFF111111 : 0xFFFFFFFF);
                    t.setModalBarColorOverride(color, args.optBoolean("dark", true));
                    return ok();
                }
                case "setLocale": {
                    if (args != null) settings().edit().putString("locale", args.optString("locale", "en")).apply();
                    return jstr(null);
                }
                case "setUiBackIntercept": {
                    NWActivity t = explicitCaller != null ? explicitCaller : findFirstByType(winType);
                    if (t != null) {
                        boolean on = args != null && args.optBoolean("enabled", false);
                        if (on) uiBackInterceptMap.put(t, Boolean.TRUE);
                        else uiBackInterceptMap.remove(t);
                    }
                    return ok();
                }
                // 返回未经归一化的原始语言代码，供编辑器写入 tw:language
                case "getGuiLocale": return jstr(settings().getString("locale", ""));
                // 编辑器 GUI 的 l10n 字符串表（setLocale 后需要它更新 this.messages）
                case "getGuiStrings": return loadStrings(effectiveLocale()).toString();
                case "getCodeAreaBackgroundImage": return jstr(settingsOpt("codeAreaBackgroundImage"));
                case "getStageAreaBackgroundImage": return jstr(settingsOpt("stageAreaBackgroundImage"));
                case "getTopBarDeviceStats": return jstr(false); // Android 顶部不显示 CPU/内存
                // ---- 2.3.0 新增同步读取 ----
                case "getToolbarHeight": {
                    String v = settings().getString("toolbarHeight", "");
                    return jstr(v == null || v.isEmpty() ? "normal" : v);
                }
                case "getShowSourceCodeButton": return jstr(settings().getBoolean("showSourceCodeButton", true));
                case "getContextMenuGlass": return jstr(settings().getBoolean("contextMenuGlass", true));
                // 智能显示舞台（竖屏下编辑 x/y/大小/方向时浮层预览舞台），默认开启
                case "getSmartStage": return jstr(settings().getBoolean("smartStage", true));
                case "getEditorLayout": {
                    /* 1.0.0 临时：横屏 UI 尚未适配到位，排列方式隐藏并强制纵向；
                       后续版本放开适配后恢复读取用户设置 */
                    return jstr("vertical");
                }
                /* 全屏舞台专用方向控制：Activity.setRequestedOrientation 运行时覆盖
                   Manifest 的 screenOrientation="portrait"，退出全屏时由 JS 切回 portrait */
                case "setScreenOrientation": {
                    NWActivity t = explicitCaller != null ? explicitCaller : findFirstByType(winType);
                    if (t == null) return ok();
                    String ori = args != null ? args.optString("orientation", "portrait") : "portrait";
                    int target = android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT;
                    if ("landscape".equals(ori)) {
                        target = android.content.pm.ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
                    }
                    final int req = target;
                    t.runOnUiThread(() -> {
                        try { t.setRequestedOrientation(req); } catch (Throwable ignored) { }
                    });
                    return ok();
                }
                case "getScreenOrientation": {
                    NWActivity t = explicitCaller != null ? explicitCaller : findFirstByType(winType);
                    if (t != null) {
                        int c = t.getResources().getConfiguration().orientation;
                        return jstr(c == android.content.res.Configuration.ORIENTATION_LANDSCAPE
                                ? "landscape" : "portrait");
                    }
                    return jstr("portrait");
                }
                case "getWindowControlsOverlayState": {
                    // Android 无 Windows 原生窗口控制覆盖层
                    return new JSONObject().put("hasOverlay", false).put("compact", false).toString();
                }
                case "onboardingGetInfo": {
                    JSONObject o = new JSONObject();
                    o.put("locale", effectiveLocale());
                    o.put("uiTheme", settings().getString("uiTheme", "system"));
                    o.put("version", versionName());
                    o.put("logo", settingsOpt("homeLogo"));
                    return o.toString();
                }
                case "aboutGetInfo": {
                    JSONObject o = new JSONObject();
                    o.put("version", versionName());
                    o.put("electron", "");
                    o.put("chrome", "");
                    return o.toString();
                }
                case "homeGetInfo": {
                    JSONObject o = new JSONObject();
                    o.put("locale", effectiveLocale());
                    o.put("version", versionName());
                    o.put("homeLogo", settingsOpt("homeLogo"));
                    o.put("homeLogoText", settingsOpt("homeLogoText"));
                    o.put("homeBackground", settingsOpt("homeBackground"));
                    return o.toString();
                }
                case "isUpdateCheckerAllowed": return jstr(settings().getBoolean("updateChecker", true));
                case "settingsInit": return desktopSettingsInit().toString();
                case "securityInit": {
                    JSONObject o = new JSONObject();
                    o.put("origin", "");
                    o.put("permission", "");
                    return o.toString();
                }
                case "migrateGetInfo": {
                    JSONObject o = new JSONObject();
                    o.put("files", new JSONArray());
                    o.put("rootPath", "");
                    return o.toString();
                }
                case "fileAccessInit": return jstr(null);
                default: return jstr(null);
            }
        } catch (Exception e) {
            return jstr(null);
        }
    }

    public void rpcAsync(String winType, String method, String argsJson, String cbId) {
        rpcAsync(winType, method, argsJson, cbId, null);
    }

    /** explicitCaller 由注入到具体 WebView 的 NeoWarpBridge 传入：
     *  多开同类型窗口（如两个 editor）时，reply 必须回投给真正发起调用的窗口，
     *  否则 findFirstByType 会命中旧窗口，新窗口所有 invoke 都拿不到回调。 */
    public void rpcAsync(String winType, String method, String argsJson, String cbId, NWActivity explicitCaller) {
        JSONObject args = parse(argsJson);
        NWActivity caller = explicitCaller != null ? explicitCaller : findFirstByType(winType);
        if (cbId != null && caller != null) cbOwners.put(cbId, caller); // reply 回投定位
        try {
            dispatch(winType, method, args, cbId, caller);
        } catch (Exception e) {
            reply(cbId, err(e));
        }
    }

    /** 把 rpcAsync 结果回投给发起窗口（bridge.js 的 __nw.cb 第二参数为 JSON 字符串） */
    private void reply(String cbId, String json) {
        if (cbId == null || cbId.isEmpty()) return;
        NWActivity owner = cbOwners.remove(cbId);
        if (owner == null) {
            synchronized (windows) {
                if (!windows.isEmpty()) owner = windows.get(0);
            }
            if (owner == null) return;
        }
        owner.evaluateJs("__nw.cb(" + jq(cbId) + "," + (json == null ? "null" : jq(json)) + ")");
    }

    private void dispatch(String winType, String method, JSONObject args, String cbId, NWActivity caller) throws Exception {
        if (args == null) args = new JSONObject();
        switch (method) {

            /* ---------- 窗口 ---------- */
            case "openWindow": {
                String type = args.optString("type", "editor");
                JSONObject payload = args.optJSONObject("payload");
                if (args.optString("search", "").length() > 0 && "addons".equals(type)) {
                    payload = new JSONObject().put("search", args.optString("search"));
                }
                /* SOLO 全屏模式依赖一个隐藏的编辑器宿主：SOLO 页面自己没有工程，
                   AI 工具（create_project/积木/文件读写等）经 requestEditorAITool
                   转发到宿主执行，舞台画面流也由宿主推送。没有宿主时 requestEditor
                   第一行 getEditor()==null 就 reply null，SOLO 的工具调用全部静默
                   失败——AI 报"已创建"，chip 却永远停在「选择工程」。
                   这里在打开 solo 前确保宿主存在：透明隐形宿主压入同一任务栈
                   （窗口透明 + 触摸穿透 + 不抢焦点，用户看到的一直是 SOLO，
                   不再跳转编辑器），随后 solo 全屏盖在它上面（宿主 WebView
                   继续存活）。宿主已存在则只开 solo。 */
                final boolean needSoloHost = "solo".equals(type) && caller != null && BridgeHub.get(caller).getEditor() == null;
                if (needSoloHost) {
                    WindowActivity.showSoloHost(caller);
                }
                /* 编辑器工具栏「在线人数」走 mode='chat'：对齐桌面版 focusChat——
                   只前置已存在的协作聊天窗并让它切到 chat，绝不新建窗口。
                   新建会带 mode='chat' 打开一个新协作页，而页面 getMode 只认
                   host/join，chat 落到 else 显示「加入协作」表单（本 bug 根因）。
                   没有活跃会话时桌面版同样什么都不做。 */
                if ("collaboration".equals(type) && "chat".equals(payload == null ? null : payload.optString("mode"))) {
                    focusCollabChat();
                    reply(cbId, "{\"success\":true}");
                    return;
                }
                /* 协作窗口：
                   - 已有进行中的会话（host/join）时只前置窗口并切回聊天，不重置会话；
                   - 无活动会话时按本次请求的 mode 打开协作窗并确保可见编辑器宿主存在
                     （协作编辑器必须可见，不同于 SOLO 的透明宿主）。
                     复用旧协作窗时必须补发 setup-mode：windowPayloads 只在新建窗口时写入，
                     否则从主页点「发起协作」可能看到上一次遗留的加入表单（反之亦然）。 */
                if ("collaboration".equals(type)) {
                    if (caller == null) { reply(cbId, "{\"success\":true}"); return; }
                    if (collabHost != null || collabJoin != null) {
                        focusCollabChat();
                        reply(cbId, "{\"success\":true}");
                        return;
                    }
                    if (getEditor() == null) WindowActivity.show(caller, "editor", null);
                    openCollabSetupWindow(caller, payload);
                    reply(cbId, "{\"success\":true}");
                    return;
                }
                if ("solo".equals(type) || "solo-stage".equals(type)) {
                    BridgeHub.get(caller).startSoloFramePump();
                }
                // NeoWarp: 宿主与 SOLO 背靠背启动时，转场编排竞态会吞掉
                // SOLO 的进入动画（SOLO 停在动画起始位=屏幕外，主页被
                // 判遮挡 stopped → 黑屏）。根治方式不是延迟启动（会导致
                // SOLO 打不开），而是给 SOLO 禁用转场动画（见
                // WindowActivity.show 的 NO_ANIMATION）——没有动画就没有
                // 「停在屏幕外」的中间态。
                WindowActivity.show(caller, type, payload == null ? null : payload.toString());
                // AI 助手「在应用设置中管理模型」：payload.section='ai' 时，
                // 设置页加载后推 ds-navigate-to 事件直达对应分区（Android onNavigateTo shim）
                if ("desktop-settings".equals(type) && payload != null && payload.optString("section").length() > 0) {
                    final String section = payload.optString("section");
                    main.postDelayed(() -> {
                        NWActivity ds = findFirstByType("desktop-settings");
                        if (ds != null) {
                            try {
                                ds.evaluateJs("__nw.evt('desktop-settings','navigate-to'," +
                                    jq(new JSONObject().put("section", section)) + ")");
                            } catch (Exception ignored) {}
                        }
                    }, 700);
                }
                // 带 success 标志：页面侧（SOLO 打开舞台窗口等）按 res.success
                // 判断成败，空 {} 会让它误报「工程尚未加载完成」
                reply(cbId, "{\"success\":true}");
                return;
            }
            case "openNewWindow": {
                // 编辑器「新窗口」：强制新建编辑器实例，不走单例前置复用
                String type = args == null ? "editor" : args.optString("type", "editor");
                JSONObject nwPayload = args == null ? null : args.optJSONObject("payload");
                WindowActivity.showNew(caller, type, nwPayload == null ? null : nwPayload.toString());
                reply(cbId, "{\"success\":true}");
                return;
            }
            case "closeWindow": {
                // 页面主动关闭（菜单栏关闭按钮等）：编辑器有未保存改动时同样先确认
                if (requestCloseIfDirty(caller)) {
                    if (caller != null) caller.finish();
                }
                reply(cbId, ok());
                return;
            }

            /* ---------- 文件打开/保存（系统“另存为”） ---------- */
            case "showSaveFilePicker": {
                PendingSaf p = new PendingSaf();
                p.winType = winType; p.cbId = cbId; p.kind = "save";
                p.suggestedName = args.optString("suggestedName", "project.sb3");
                Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("application/octet-stream");
                if (p.suggestedName != null) i.putExtra(Intent.EXTRA_TITLE, p.suggestedName);
                int req = nextSaf(p);
                caller.startIntentForResult(Intent.createChooser(i, "另存为"), req);
                return;
            }
            case "showOpenFilePicker": {
                PendingSaf p = new PendingSaf();
                p.winType = winType; p.cbId = cbId;
                // NeoWarp: kind 可由调用方指定（handoff-pick = 接续选文件，不自动开编辑器）
                p.kind = args.optString("pickerKind", "open");
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                i.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                        "application/octet-stream", "application/zip", "application/x-zip-compressed",
                        "application/json", "text/javascript", "*/*"});
                int req = nextSaf(p);
                caller.startIntentForResult(Intent.createChooser(i, "打开项目"), req);
                return;
            }

            /* ---------- 多设备协同「接续」（协议 v1） ---------- */
            case "handoffConnect": {
                // 后台线程解析二维码 URL 并 GET /info，结果直接 reply
                final String url = args.optString("url", "");
                final String cb = cbId;
                new Thread(() -> {
                    try {
                        JSONObject parse = HandoffEngine.parseQrUrl(url);
                        if (!parse.optBoolean("ok")) {
                            reply(cb, parse.toString());
                            return;
                        }
                        String baseUrl = parse.getString("baseUrl");
                        String token = parse.getString("token");
                        JSONObject info = HandoffEngine.fetchInfo(baseUrl, token);
                        JSONObject o = new JSONObject()
                                .put("ok", true)
                                .put("baseUrl", baseUrl)
                                .put("token", token)
                                .put("info", info);
                        reply(cb, o.toString());
                    } catch (Exception e) {
                        try {
                            reply(cb, new JSONObject().put("ok", false)
                                    .put("error", "连接失败：" + (e.getMessage() == null ? "网络异常" : e.getMessage())).toString());
                        } catch (Exception ignored) {}
                    }
                }, "handoff-connect").start();
                return;
            }
            case "handoffSendBegin": {
                String handleId = args.optString("fileId", "");
                FileHandle h = handle(handleId);
                // NeoWarp: 编辑器内发起接续时，文件是原生暂存的本地路径（无 SAF handle），
                // 这里按 path 直接注册 Uri.fromFile 的句柄，免掉用户再手动选文件
                String stagedPath = args.optString("path", "");
                if (h == null && !stagedPath.isEmpty()) {
                    java.io.File sf = new java.io.File(stagedPath);
                    if (sf.exists()) {
                        Uri su = Uri.fromFile(sf);
                        h = registerHandle(su, args.optString("fileName", sf.getName()));
                    }
                }
                if (h == null) { reply(cbId, new JSONObject().put("ok", false).put("error", "文件句柄失效，请重新选择文件").toString()); return; }
                HandoffEngine.startSend(app.getContentResolver(), h.uri,
                        args.optString("fileName", h.name),
                        args.optString("kind", "scratch"),
                        args.optString("baseUrl", ""),
                        args.optString("token", ""),
                        null);
                reply(cbId, ok());
                return;
            }
            case "handoffStageBegin": {
                String key = "handoffStage:" + cbId;
                uploadBuffers.put(key, new Object[]{new ByteArrayOutputStream(),
                        new String[]{args.optString("name", "project.sb3")},
                        args.optInt("total", 1), 0});
                uploadBuffers.put("lastBegin:editor", new Object[]{key});
                reply(cbId, ok());
                return;
            }
            case "handoffStageChunk": {
                String k = lastBeginKey(cbId);
                appendUpload(k, args.optString("b64"));
                reply(cbId, ok());
                return;
            }
            case "handoffStageEnd": {
                String k = lastBeginKey(cbId);
                Object[] buf = uploadBuffers.remove(k);
                if (buf == null) { reply(cbId, new JSONObject().put("error", "no staged data").toString()); return; }
                try {
                    byte[] bytes = ((ByteArrayOutputStream) buf[1]).toByteArray();
                    String nm = ((String[]) buf[2])[0];
                    if (nm == null || nm.isEmpty()) nm = "project.sb3";
                    if (!nm.endsWith(".sb3") && !nm.endsWith(".js")) nm += ".sb3";
                    File dir = new File(app.getFilesDir(), "handoff");
                    dir.mkdirs();
                    File out = new File(dir, "current-" + System.currentTimeMillis() + "-" + nm);
                    FileOutputStream fos = new FileOutputStream(out);
                    fos.write(bytes); fos.close();
                    JSONObject o = new JSONObject().put("path", out.getAbsolutePath()).put("name", nm);
                    reply(cbId, o.toString());
                } catch (Exception e) {
                    reply(cbId, new JSONObject().put("error", String.valueOf(e.getMessage())).toString());
                }
                return;
            }
            case "handoffDownloadBegin": {
                File dir = new File(app.getFilesDir(), "handoff");
                HandoffEngine.startDownload(this, args.optString("baseUrl", ""), args.optString("token", ""), dir);
                reply(cbId, ok());
                return;
            }
            case "handoffCancel": {
                HandoffEngine.cancel();
                reply(cbId, ok());
                return;
            }
            case "handoffOpenLocal": {
                // 接续下载完成后打开：scratch → 编辑器；extension → 扩展编辑器
                String path = args.optString("path", "");
                String kind = args.optString("kind", "scratch");
                // 按扩展名兜底：桌面端可能未带 X-NeoWarp-Kind 头，避免 .js 被当 scratch 打开
                if (path.toLowerCase(java.util.Locale.ROOT).endsWith(".js")) kind = "extension";
                else if (path.toLowerCase(java.util.Locale.ROOT).endsWith(".sb3")) kind = "scratch";
                try {
                    File f = new File(path);
                    if (!f.exists()) { reply(cbId, new JSONObject().put("result", "not-found").toString()); return; }
                    Uri uri = Uri.fromFile(f);
                    FileHandle h = registerHandle(uri, f.getName());
                    addRecent(uri, f.getName());
                    notifyWindows("home", "recent-changed", null);
                    if ("extension".equals(kind)) {
                        // NeoWarp: 用 showNew 强制新建扩展编辑器窗口，payload 一定写入
                        // （show 复用旧窗口时不会带 payload，导致文件打不开只跳主页）
                        String content = new String(readAll(uri), StandardCharsets.UTF_8);
                        JSONObject pl = new JSONObject()
                                .put("file", new JSONObject()
                                        .put("path", h.uri.toString())
                                        .put("name", f.getName())
                                        .put("content", content))
                                .put("locale", effectiveLocale());
                        windowPayloads.put("extension-editor", pl.toString());
                        WindowActivity.showNew(caller, "extension-editor", pl.toString());
                    } else {
                        // scratch：同样强制新建编辑器窗口，保证 pendingInitialFile 被读取
                        pendingInitialFile = uri;
                        WindowActivity.showNew(caller, "editor", null);
                    }
                    reply(cbId, new JSONObject().put("result", "opened").toString());
                } catch (Exception e) {
                    reply(cbId, new JSONObject().put("result", "error").put("message", e.getMessage()).toString());
                }
                return;
            }
            case "handoffRequestCamera": {
                // 运行时请求 CAMERA（扫码用）；结果经 evaluateJs 通知页面
                if (caller instanceof NWActivity) {
                    ((NWActivity) caller).requestAppPermissions(
                            new String[]{android.Manifest.permission.CAMERA}, 9101);
                }
                reply(cbId, ok());
                return;
            }

            /* ---------- 编辑器文件 ---------- */
            case "getInitialFile": {
                Uri uri = pendingInitialFile;
                pendingInitialFile = null;
                if (uri == null) { reply(cbId, jstr(null)); return; }
                FileHandle h = registerHandle(uri, nameOf(uri));
                JSONObject o = new JSONObject();
                o.put("id", handleId(h));
                reply(cbId, o.toString());
                return;
            }
            case "openedFile": {
                FileHandle h = handle(args.optString("id"));
                if (h != null) {
                    addRecent(h.uri, h.name);
                    notifyWindows("home", "recent-changed", null);
                }
                reply(cbId, ok());
                return;
            }
            case "closedFile": {
                reply(cbId, ok());
                return;
            }
            case "getFileInfo": {
                FileHandle h = handle(args.optString("id"));
                if (h == null) { reply(cbId, err(new Exception("File not found"))); return; }
                byte[] head = readHead(h.uri, 5);
                JSONObject o = new JSONObject();
                o.put("id", args.optString("id"));
                o.put("name", h.name);
                o.put("type", "file");
                String lowerName = h.name == null ? "" : h.name.toLowerCase(java.util.Locale.ROOT);
                boolean isView = lowerName.endsWith(".viewsb3") || magicEquals(head, "VSB3\u0001");
                boolean isEnc = lowerName.endsWith(".npnp") || magicEquals(head, "NPNP\u0001");
                if (isView) {
                    byte[] plain = decryptViewSb3(readAll(h.uri));
                    String token = cacheToken(plain);
                    o.put("token", token);
                    o.put("isViewOnly", true);
                } else if (isEnc) {
                    o.put("isEncrypted", true);
                    o.put("data", JSONObject.NULL);
                }
                reply(cbId, o.toString());
                return;
            }
            case "decryptFile": {
                FileHandle h = handle(args.optString("fileId"));
                if (h == null) { reply(cbId, err(new Exception("File not found"))); return; }
                byte[] all = readAll(h.uri);
                byte[] plain;
                if ("viewsb3".equals(args.optString("kind"))) {
                    plain = decryptViewSb3(all);
                } else {
                    plain = decryptNpnp(all, args.optString("password", ""));
                }
                JSONObject o = new JSONObject();
                o.put("token", cacheToken(plain));
                reply(cbId, o.toString());
                return;
            }

            /* ---------- 写流（另存为写入端） ---------- */
            case "setChanged": case "setIsFullScreen": {
                if ("setChanged".equals(method) && caller != null) {
                    // 记录未保存状态，返回/手势退出时据此弹确认框
                    setWindowDirty(caller, args.optBoolean("changed", false));
                }
                if ("setIsFullScreen".equals(method) && caller != null) {
                    boolean fs = args.optBoolean("isFullScreen", false);
                    caller.runOnUiThread(() -> {
                        android.view.Window w = caller.getWindow();
                        if (fs) {
                            w.getDecorView().setSystemUiVisibility(
                                    android.view.View.SYSTEM_UI_FLAG_FULLSCREEN
                                            | android.view.View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                            | android.view.View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
                        } else {
                            w.getDecorView().setSystemUiVisibility(android.view.View.SYSTEM_UI_FLAG_VISIBLE);
                        }
                    });
                }
                reply(cbId, ok());
                return;
            }

            /* ---------- 设置 ---------- */
            case "setSetting": {
                String key = args.optString("key");
                Object value = args.opt("value");
                setSettingValue(key, value);
                // 2.3.0：设置变更后实时推送给编辑器（顶栏高度、源码按钮、毛玻璃等）
                // 页面回调按标量消费，此处直接推 value，不包对象
                if ("toolbarHeight".equals(key) || "showSourceCodeButton".equals(key)
                        || "contextMenuGlass".equals(key) || "compactWindowStyle".equals(key)
                        || "editorLayout".equals(key) || "smartStage".equals(key)) {
                    notifyEditorEvent(key.replace("showSourceCodeButton", "show-source-code-button")
                            .replace("contextMenuGlass", "context-menu-glass")
                            .replace("compactWindowStyle", "compact-window-style")
                            .replace("editorLayout", "editor-layout")
                            .replace("toolbarHeight", "toolbar-height")
                            .replace("smartStage", "smart-stage") + "-changed", value);
                } else if ("topBarDeviceStats".equals(key)) {
                    notifyEditorEvent("top-bar-device-stats-changed", false);
                }
                reply(cbId, ok());
                return;
            }
            case "setUITheme": {
                settings().edit().putString("uiTheme", args.optString("value", "system")).apply();
                String theme = effectiveTheme();
                broadcastTheme(theme);
                reply(cbId, ok());
                return;
            }
            case "setBackgroundThrottling": case "setBypassCORS":
            case "setSpellchecker": case "setExitFullscreenOnEscape":
            case "setRichPresence": {
                reply(cbId, ok());
                return;
            }
            case "setBranding": {
                String key = args.optString("key");
                Object value = args.opt("value");
                setSettingValue(key, value);
                notifyWindows("home", "branding-changed", null);
                reply(cbId, ok());
                return;
            }
            case "resetHomeBranding": {
                settings().edit()
                        .putString("homeLogo", "")
                        .putString("homeLogoText", "")
                        .putString("homeBackground", "")
                        .apply();
                notifyWindows("home", "branding-changed", null);
                reply(cbId, ok());
                return;
            }
            case "getDefaultLogo": {
                reply(cbId, jstr(assetDataUrl("www/home/logo.png")));
                return;
            }
            case "enumerateMediaDevices": {
                JSONArray arr = new JSONArray();
                arr.put(new JSONObject().put("deviceId", "default").put("kind", "audioinput").put("label", "Default microphone"));
                arr.put(new JSONObject().put("deviceId", "default").put("kind", "videoinput").put("label", "Default camera"));
                arr.put(new JSONObject().put("deviceId", "default").put("kind", "audiooutput").put("label", "Default speaker"));
                JSONObject o = new JSONObject();
                o.put("devices", arr);
                reply(cbId, o.toString());
                return;
            }
            case "openUserData": {
                toast(caller, "数据目录：应用私有存储（Android/data/org.neowarp.android）");
                reply(cbId, ok());
                return;
            }

            /* ---------- 主题 ---------- */
            case "getTheme": {
                reply(cbId, jstr(effectiveTheme()));
                return;
            }
            case "themeApplied": {
                boolean dark = "dark".equals(args.optString("theme", "light"));
                caller.runOnUiThread(() -> caller.getWebView().setBackgroundColor(dark ? 0xFF333333 : 0xFFFFFFFF));
                reply(cbId, ok());
                return;
            }
            case "notifyThemeChanged": {
                broadcastTheme(args.optString("theme", effectiveTheme()));
                reply(cbId, ok());
                return;
            }
            case "getGlobalUITheme": {
                reply(cbId, jstr(effectiveTheme()));
                return;
            }

            /* ---------- 统计 ---------- */
            case "getSystemStats": reply(cbId, systemStats().toString()); return;
            case "getAISystemInfo": reply(cbId, aiSystemInfo().toString()); return;
            case "getStorageInfo": reply(cbId, storageInfo().toString()); return;
            case "clearCache": reply(cbId, clearAppCache().toString()); return;
            case "openAppDetails": {
                try {
                    android.content.Intent intent = new android.content.Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                    intent.setData(android.net.Uri.parse("package:" + caller.getPackageName()));
                    intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
                    caller.startActivity(intent);
                    reply(cbId, ok());
                } catch (Exception e) {
                    reply(cbId, new JSONObject().put("ok", false).put("error", String.valueOf(e)).toString());
                }
                return;
            }
            case "getPreferredMediaDevices": {
                JSONObject o = new JSONObject();
                o.put("microphone", settingsOpt("microphone"));
                o.put("camera", settingsOpt("camera"));
                reply(cbId, o.toString());
                return;
            }
            case "getAdvancedCustomizations": {
                JSONObject o = new JSONObject();
                o.put("userscript", "");
                o.put("userstyle", "");
                reply(cbId, o.toString());
                return;
            }

            /* ---------- 舞台脱离/附加 ---------- */
            case "detachStage": {
                WindowActivity.show(caller, "detached-stage", null);
                notifyEditorEvent("stage-detached", null);
                reply(cbId, ok());
                return;
            }
            case "reattachStage": {
                NWActivity ds = findFirstByType("detached-stage");
                if (ds != null) ds.finish();
                notifyEditorEvent("stage-reattached", null);
                reply(cbId, ok());
                return;
            }

            /* ---------- Expands 本地扩展 ---------- */
            case "getNeowarpExpands": {
                reply(cbId, scanExpands().toString());
                return;
            }

            /* ---------- 主页 ---------- */
            case "homeOpenFile": {
                PendingSaf p = new PendingSaf();
                p.winType = winType; p.cbId = cbId; p.kind = "home-open";
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                int req = nextSaf(p);
                caller.startIntentForResult(Intent.createChooser(i, "打开项目"), req);
                return;
            }
            case "getRecentProjects": {
                JSONObject o = new JSONObject();
                o.put("show", settings().getBoolean("showRecentProjects", true));
                o.put("projects", recentList());
                reply(cbId, o.toString());
                return;
            }
            case "openRecentProject": {
                String path = args.optString("path", "");
                try {
                    Uri uri = Uri.parse(path);
                    FileHandle h = registerHandle(uri, nameOf(uri));
                    pendingInitialFile = uri;
                    WindowActivity.show(caller, "editor", null);
                    JSONObject o = new JSONObject().put("result", "opened");
                    reply(cbId, o.toString());
                } catch (Exception e) {
                    reply(cbId, new JSONObject().put("result", "not-found").toString());
                }
                return;
            }

            /* ---------- 加密保存（npnp / viewsb3） ---------- */
            case "encryptSaveBegin": {
                String key = "encryptSave:" + cbId;
                uploadBuffers.put(key, new Object[]{new ByteArrayOutputStream(),
                        new String[]{args.optString("fileId"), args.optString("password")},
                        args.optInt("total", 1), 0});
                // Chunk/End 的 cbId 与 Begin 不同，按 winType 记录最近一次 Begin 的 key
                uploadBuffers.put("lastBegin:editor", new Object[]{key});
                reply(cbId, ok());
                return;
            }
            case "encryptSaveChunk": {
                appendUpload("encryptSave:" + lastBeginKey(cbId), args.optString("b64"));
                reply(cbId, ok());
                return;
            }
            case "encryptSaveEnd": {
                finishEncryptSave(cbId, false);
                return;
            }
            case "encryptSaveViewsb3Begin": {
                uploadBuffers.put("encryptSaveViewsb3:" + cbId, new Object[]{new ByteArrayOutputStream(),
                        new String[]{args.optString("fileId"), ""},
                        args.optInt("total", 1), 0});
                uploadBuffers.put("lastBegin:" + winType, new Object[]{"encryptSaveViewsb3:" + cbId});
                reply(cbId, ok());
                return;
            }
            case "encryptSaveViewsb3Chunk": {
                appendUpload(lastUploadKey(winType), args.optString("b64"));
                reply(cbId, ok());
                return;
            }
            case "encryptSaveViewsb3End": {
                finishEncryptSaveViewsb3(winType, cbId);
                return;
            }
            case "imageEditorOpenFile": {
                PendingSaf p = new PendingSaf();
                p.winType = winType; p.cbId = cbId; p.kind = "image-open";
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("image/*");
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                        | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                int req = nextSaf(p);
                caller.startIntentForResult(Intent.createChooser(i, "打开图片"), req);
                return;
            }
            case "imageEditorSaveBegin": case "saveImageBegin": {
                String key = method + ":" + cbId;
                uploadBuffers.put(key, new Object[]{new ByteArrayOutputStream(),
                        new String[]{args.optString("isDataURL", ""), args.optString("name", ""), args.optString("mime", "")},
                        args.optInt("total", 1), 0});
                uploadBuffers.put("lastBegin:" + winType, new Object[]{key});
                reply(cbId, ok());
                return;
            }
            case "imageEditorSaveChunk": case "saveImageChunk": {
                appendUpload(lastUploadKey(winType), args.optString("b64"));
                reply(cbId, ok());
                return;
            }
            case "imageEditorSaveEnd": case "saveImageEnd": {
                // 图片保存由 Finish 统一触发 SAF，这里只确认分块结束
                reply(cbId, ok());
                return;
            }
            case "imageEditorSaveFinish": case "saveImageFinish": {
                finishImageSave(caller, winType, method, cbId);
                return;
            }

            /* ---------- AI 助手 / SOLO / 扩展编辑器（经编辑器窗口） ---------- */
            case "requestEditorProjectCode": {
                requestEditor(winType, "project-json", new JSONObject().put("requestId", rid(cbId)), cbId, 30000);
                return;
            }
            case "editorApplyProject": {
                forwardToWindow(winType, "editor", "apply-project", args.opt("projectJSON"));
                reply(cbId, ok());
                return;
            }
            case "editorApplySprite": {
                JSONObject o = new JSONObject();
                o.put("spriteJSON", args.opt("spriteJSON"));
                o.put("targetId", args.opt("targetId"));
                forwardToWindow(winType, "editor", "apply-sprite", o);
                reply(cbId, ok());
                return;
            }
            case "requestEditorSpriteLibrary": {
                requestEditor(winType, "sprite-library", new JSONObject(), cbId, 5000);
                return;
            }
            case "requestEditorAITool": {
                JSONObject o = new JSONObject();
                o.put("requestId", rid(cbId));
                o.put("toolName", args.optString("toolName"));
                o.put("params", args.opt("params"));
                requestEditor(winType, "ai-tool", o, cbId, 180000);
                return;
            }
            case "requestEditorSpriteStats": {
                requestEditor(winType, "sprite-stats", new JSONObject(), cbId, 3000);
                return;
            }
            case "requestEditorProjectData": {
                requestEditor(winType, "project-json", new JSONObject(), cbId, 30000);
                return;
            }
            /* editor 主动上报项目数据快照（项目加载/变更时），供项目分析无跨窗口依赖地读取 */
            case "cacheProjectData": {
                String data = args.optString("data", null);
                if (data != null && data.length() > 0) cachedProjectJSON = data;
                reply(cbId, ok());
                return;
            }
            /* 项目分析优先读缓存；无缓存返回 null，由 JS 侧 fallback 到 requestEditorProjectData */
            case "getCachedProjectData": {
                reply(cbId, cachedProjectJSON == null ? jstr(null) : cachedProjectJSON);
                return;
            }
            case "webSearch": {
                JSONObject o = new JSONObject();
                o.put("success", false);
                o.put("error", "网页搜索在 Android 版暂不可用");
                reply(cbId, o.toString());
                return;
            }
            case "getAiModelConfigs": {
                String raw = settings().getString("aiModelConfigs", "[]");
                reply(cbId, raw);
                return;
            }
            case "saveAiModelConfigs": {
                settings().edit().putString("aiModelConfigs", args.opt("payload") == null ? "[]" : args.opt("payload").toString()).apply();
                broadcastSetting("ai-model-configs-changed", settings().getString("aiModelConfigs", "[]"));
                reply(cbId, ok());
                return;
            }
            case "getLocale": {
                reply(cbId, jstr(effectiveLocale()));
                return;
            }
            case "collabOpenSb3": {
                // 主页「发起协作 → 打开 sb3」：先走系统文件选择器，再带路径开协作窗口
                PendingSaf p = new PendingSaf();
                p.winType = winType; p.cbId = cbId; p.kind = "collab-open";
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                i.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                        "application/octet-stream", "application/zip", "application/x-zip-compressed"});
                int req = nextSaf(p);
                caller.startIntentForResult(Intent.createChooser(i, "选择要协作的 sb3 文件"), req);
                return;
            }
            case "getPhoneLink": { reply(cbId, jstr(null)); return; }
            case "phoneSyncBroadcast": { reply(cbId, ok()); return; }
            case "mobilePreviewStart": case "mobilePreviewStop": {
                JSONObject o = new JSONObject();
                o.put("success", false);
                o.put("error", "手机预览在 Android 版暂不可用");
                reply(cbId, o.toString());
                return;
            }
            case "mobilePreviewQR": { reply(cbId, jstr(null)); return; }

            /* ---------- 协作（与桌面版局域网协议互通） ---------- */
            case "collabGetMode": {
                String payload = windowPayloads.get(winType);
                String mode = "host";
                try { mode = new JSONObject(payload == null ? "{}" : payload).optString("mode", "host"); } catch (Exception ignored) {}
                reply(cbId, jstr(mode));
                return;
            }
            /* 供协作聊天窗重建时恢复会话：点「在线人数」应直接进聊天，
               而不是回到 host/join 表单。返回当前活跃会话的展示数据。 */
            case "collabGetSession": {
                try {
                    CollabEngine.Host h = collabHost;
                    CollabEngine.Join j = collabJoin;
                    if (h != null) {
                        JSONObject o = new JSONObject()
                                .put("role", "host")
                                .put("selfName", collabHostName)
                                .put("selfAvatar", collabHostAvatar)
                                .put("hostName", collabHostName)
                                .put("hostAvatar", collabHostAvatar)
                                .put("onlineCount", h.getTotalOnlineCount())
                                .put("members", h.getRoster());
                        reply(cbId, o.toString());
                    } else if (j != null && collabJoinInfo != null) {
                        JSONObject o = new JSONObject(collabJoinInfo.toString()).put("role", "participant");
                        reply(cbId, o.toString());
                    } else {
                        reply(cbId, "null");
                    }
                } catch (Exception e) { reply(cbId, "null"); }
                return;
            }
            case "collabGetLocalIP": { reply(cbId, jstr(localIP())); return; }
            case "collabEditorSubscribed": {
                handleCollabEditorSubscribed();
                reply(cbId, ok());
                return;
            }
            case "collabEnsureLanPermission": {
                // Android 17+（API 37）本地网络保护：访问/监听局域网设备需要
                // ACCESS_LOCAL_NETWORK 运行时权限。旧系统没有该权限（getPermissionInfo
                // 抛 NameNotFound）直接放行，避免无意义的权限弹窗。
                final String perm = "android.permission.ACCESS_LOCAL_NETWORK";
                boolean known = false;
                try {
                    app.getPackageManager().getPermissionInfo(perm, 0);
                    known = true;
                } catch (Throwable ignored) {}
                if (!known) { reply(cbId, jstr(true)); return; }
                boolean granted = false;
                try {
                    granted = app.checkSelfPermission(perm)
                            == android.content.pm.PackageManager.PERMISSION_GRANTED;
                } catch (Throwable ignored) {}
                if (granted) { reply(cbId, jstr(true)); return; }
                if (!(caller instanceof NWActivity)) { reply(cbId, jstr(false)); return; }
                lanPermWaiters.put((NWActivity) caller, cbId);
                ((NWActivity) caller).requestAppPermissions(new String[]{perm}, 9102);
                return;
            }
            case "collabDiscover": {
                final int port = args == null ? 8080 : args.optInt("port", 8080);
                final String cb = cbId;
                new Thread(() -> {
                    acquireCollabLocks(false);
                    try {
                        List<String> extraLocal = new ArrayList<>();
                        List<String> extraGw = new ArrayList<>();
                        collectDiscoveryHints(extraLocal, extraGw);
                        JSONArray sessions = CollabEngine.discoverSessions(port, extraLocal, extraGw);
                        JSONObject r = new JSONObject().put("success", true).put("sessions", sessions);
                        reply(cb, r.toString());
                    } catch (Throwable e) {
                        // Error（如 OOM）也必须回复，否则前端 Promise 永不 settle，一直卡在“正在搜索”
                        try { reply(cb, new JSONObject().put("success", false).put("sessions", new JSONArray()).put("error", String.valueOf(e)).toString()); }
                        catch (Throwable ignored) {}
                    } finally {
                        releaseCollabLocks(false);
                    }
                }, "nw-collab-discover").start();
                return;
            }
            case "collabStartHost": {
                final String password = args == null ? "" : args.optString("password", "");
                final int port = args == null ? 8080 : args.optInt("port", 8080);
                final JSONObject perms = args == null ? null : args.optJSONObject("permissions");
                final String nick = args == null ? "" : args.optString("nickname", "");
                final String avatar = args == null ? "" : args.optString("avatar", "");
                startCollabHost(password, port, perms, nick, avatar);
                reply(cbId, ok()); // 结果经 collab-host-started 事件推送
                return;
            }
            case "collabJoin": {
                final int defaultPort = args == null ? 8080 : args.optInt("port", 8080);
                // 兼容粘贴 ip:port 或带 http:// / ws:// 前缀的地址
                JSONObject target = CollabEngine.parseJoinTarget(args == null ? "" : args.optString("ip", ""), defaultPort);
                final String ip = target.optString("host", "");
                final int port = target.optInt("port", defaultPort);
                final String password = args == null ? "" : args.optString("password", "");
                final String nick = args == null ? "" : args.optString("nickname", "");
                final String avatar = args == null ? "" : args.optString("avatar", "");
                startCollabJoin(ip, port, password, nick, avatar);
                reply(cbId, ok()); // 结果经 collab-join-connected 事件推送
                return;
            }
            case "collabEnd": {
                endCollab();
                NWActivity c = findFirstByType("collaboration");
                if (c != null && c != caller) c.finish();
                if (c == caller) caller.finish();
                reply(cbId, ok());
                return;
            }
            case "collabChat": {
                final String text = args == null ? "" : args.optString("text", "");
                CollabEngine.Host h = collabHost;
                CollabEngine.Join j = collabJoin;
                if (h != null) h.sendChat(text);
                else if (j != null) j.sendChat(text);
                reply(cbId, ok());
                return;
            }
            case "collabSend": {
                // 编辑器 GUI 导出的工程载荷：host 广播给客户端 / join 上传到服务器
                String project = args == null ? null : args.optString("project", null);
                String target = args == null ? null : args.optString("targetUsername", null);
                if (project != null) {
                    CollabEngine.Host h = collabHost;
                    CollabEngine.Join j = collabJoin;
                    if (h != null) { collabRoomProject = project; h.broadcastProject(project, emptyToNull(target)); }
                    else if (j != null) j.sendProjectUpdate(project);
                }
                reply(cbId, ok());
                return;
            }

            /* ---------- 扩展编辑器 ---------- */
            case "getWindowPayload": {
                // 通用窗口 payload 读取（接续页等需要 openWindow payload 的页面）
                String wp = windowPayloads.get(winType);
                reply(cbId, wp == null ? "null" : wp);
                return;
            }
            case "extGetInitial": {
                String payload = windowPayloads.get("extension-editor");
                JSONObject o = parse(payload);
                if (o == null) o = new JSONObject();
                if (!o.has("locale")) o.put("locale", effectiveLocale()); // 页面 initial.locale 必须存在
                reply(cbId, o.toString());
                return;
            }
            case "extSave": {
                String content = args.optString("content", "");
                String path = args.optString("path", "");
                if (path.length() > 0) {
                    try {
                        Uri uri = Uri.parse(path);
                        FileHandle h = handleByUri(uri);
                        if (h == null) h = registerHandle(uri, nameOf(uri));
                        writeToUri(h.uri, content.getBytes(StandardCharsets.UTF_8));
                        JSONObject o = new JSONObject();
                        o.put("path", h.uri.toString());
                        o.put("name", h.name);
                        reply(cbId, o.toString());
                    } catch (Exception e) {
                        reply(cbId, err(e));
                    }
                } else {
                    promptSaveText(caller, winType, cbId, args.optString("suggestedName", "extension.js"), content);
                }
                return;
            }
            case "extSaveAs": {
                promptSaveText(caller, winType, cbId, args.optString("suggestedName", "extension.js"), args.optString("content", ""));
                return;
            }
            case "extOpenDialog": {
                PendingSaf p = new PendingSaf();
                p.winType = winType; p.cbId = cbId; p.kind = "ext-open"; p.multi = true;
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                int req = nextSaf(p);
                caller.startIntentForResult(Intent.createChooser(i, "打开扩展"), req);
                return;
            }
            case "extConfirmClose": {
                // 主进程原为三选项对话框：保存 / 放弃 / 取消
                final JSONObject fargs = args;
                main.post(() -> {
                    new AlertDialog.Builder(caller)
                            .setTitle(fargs.optString("fileName", "文件"))
                            .setMessage("是否保存更改？")
                            .setPositiveButton("保存", (d, w) -> reply(cbId, jstr("save")))
                            .setNegativeButton("放弃", (d, w) -> reply(cbId, jstr("discard")))
                            .setNeutralButton("取消", (d, w) -> reply(cbId, jstr("cancel")))
                            .setOnCancelListener(d -> reply(cbId, jstr("cancel")))
                            .show();
                });
                return;
            }
            case "extRename": {
                reply(cbId, err(new Exception("Android 版不支持重命名磁盘文件")));
                return;
            }
            case "extListProjects": {
                JSONArray arr = new JSONArray();
                try {
                    arr.put(new JSONObject().put("id", "editor").put("title", activeProjectTitle()));
                } catch (Exception ignored) {}
                reply(cbId, arr.toString());
                return;
            }
            case "extAddToProject": {
                JSONObject o = new JSONObject();
                o.put("name", args.optString("name"));
                o.put("code", args.optString("code"));
                NWActivity ed = getEditor();
                if (ed == null) { reply(cbId, err(new Exception("编辑器未打开"))); return; }
                String rid = rid(cbId);
                o.put("requestId", rid);
                PendingHub ph = new PendingHub();
                ph.fromType = winType;
                pendingHubReqs.put(rid, ph);
                hubCbIds.put(rid, cbId);
                ed.evaluateJs("__nw.evt('editor','extension-add-to-project'," + jq(o) + ")");
                main.postDelayed(() -> {
                    if (pendingHubReqs.remove(rid) != null) {
                        hubCbIds.remove(rid);
                        reply(cbId, err(new Exception("扩展添加超时")));
                    }
                }, 30000);
                return;
            }
            case "extAddToMyExtensions": {
                try {
                    JSONArray arr = new JSONArray(settings().getString("myExtensions", "[]"));
                    String id = args.optString("id", "");
                    JSONObject entry = new JSONObject()
                            .put("id", id.length() > 0 ? id : "myext" + System.currentTimeMillis())
                            .put("name", args.optString("name"))
                            .put("code", args.optString("code"));
                    JSONArray out = new JSONArray();
                    boolean replaced = false;
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject it = arr.getJSONObject(i);
                        if (it.optString("id").equals(entry.getString("id"))) {
                            out.put(entry); replaced = true;
                        } else out.put(it);
                    }
                    if (!replaced) out.put(entry);
                    settings().edit().putString("myExtensions", out.toString()).apply();
                    reply(cbId, ok());
                } catch (Exception e) {
                    reply(cbId, err(e));
                }
                return;
            }
            case "extGetPopoutInitial": {
                String payload = windowPayloads.get("ai-assistant");
                reply(cbId, payload == null ? jstr(null) : payload);
                return;
            }
            case "extPopoutGetCode": case "extPopoutInsertCode": case "extPopoutReplaceCode": {
                NWActivity ee = findFirstByType("extension-editor");
                if (ee == null) { reply(cbId, jstr(null)); return; }
                String ev = "extPopoutGetCode".equals(method) ? "popout-get-code" :
                    ("extPopoutReplaceCode".equals(method) ? "popout-replace-code" : "popout-insert-code");
                String reqId = rid(cbId);
                // 登记 hub 请求：editor-request 的结果经 hubRespond 回投到本窗口 cbId
                PendingHub ph = new PendingHub();
                ph.fromType = winType;
                ph.deadline = System.currentTimeMillis() + 15000;
                pendingHubReqs.put(reqId, ph);
                hubCbIds.put(reqId, cbId);
                ee.evaluateJs("__nw.evt('ext','editor-request'," + jq(new JSONObject().put("type", ev).put("requestId", reqId).put("code", args.optString("code"))) + ")");
                main.postDelayed(() -> {
                    if (pendingHubReqs.remove(reqId) != null) {
                        hubCbIds.remove(reqId);
                        reply(cbId, jstr(null));
                    }
                }, 15000);
                return;
            }
            case "extReportPopoutState": case "extDockBack": {
                NWActivity ee = findFirstByType("extension-editor");
                if (ee != null) ee.evaluateJs("__nw.evt('ext','ai-popout-closed'," + jq(args.opt("state")) + ")");
                caller.finish();
                reply(cbId, ok());
                return;
            }
            case "extBlocksPreviewClose": {
                // 积木预览弹窗关闭：通知扩展编辑器把停靠面板恢复 active 态，然后关窗
                NWActivity ee = findFirstByType("extension-editor");
                if (ee != null) ee.evaluateJs("__nw.evt('ext','blocks-popout-closed',null)");
                caller.finish();
                reply(cbId, ok());
                return;
            }
            case "extBlocksPreviewOpened": {
                // 预留：弹窗加载完成后可推送 init（当前 locale 由前端取 WebView 语言）
                reply(cbId, ok());
                return;
            }

            /* ---------- SOLO ---------- */
            case "soloGetState": {
                JSONObject o = new JSONObject();
                JSONObject cur = soloCurrentProject;
                o.put("project", cur == null ? JSONObject.NULL : cur);
                o.put("loadError", soloLoadError == null ? JSONObject.NULL : soloLoadError);
                o.put("unsaved", soloUnsaved);
                o.put("hasProject", cur != null);
                o.put("projectName", cur == null ? "" : cur.optString("name", ""));
                reply(cbId, o.toString());
                return;
            }
            case "soloSetUnsaved": {
                soloUnsaved = args.optBoolean("value", args.optBoolean("unsaved", false));
                reply(cbId, ok());
                return;
            }
            case "soloAdoptProject": {
                JSONObject res = adoptSoloProject(caller, winType, args.optString("path", ""), args.optString("type", "sb3"));
                reply(cbId, res.toString());
                return;
            }
            case "soloClearProject": {
                clearSoloProjectState();
                reply(cbId, ok());
                return;
            }
            case "soloPickProject": {
                PendingSaf p = new PendingSaf();
                p.winType = winType; p.cbId = cbId; p.kind = "solo-pick";
                p.soloType = args.optString("type", "sb3");
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                int req = nextSaf(p);
                caller.startIntentForResult(Intent.createChooser(i, "选择项目"), req);
                return;
            }
            /* SOLO 手动选中的工程交给后台编辑器宿主加载（上游由主进程完成）。
               宿主按 handleId 取文件加载进 VM，加载完自动推舞台帧。 */
            case "soloLoadProjectToEditor": {
                JSONObject o = new JSONObject();
                o.put("handleId", args.optString("handleId"));
                o.put("name", args.optString("name"));
                FileHandle sh = handle(args.optString("handleId"));
                if (sh != null) {
                    JSONObject sp = new JSONObject();
                    sp.put("id", handleId(sh));
                    sp.put("name", sh.name == null ? args.optString("name") : sh.name);
                    String ln = sh.name == null ? "" : sh.name.toLowerCase(java.util.Locale.ROOT);
                    sp.put("type", ln.endsWith(".js") ? "js" : "sb3");
                    sp.put("path", sh.uri.toString());
                    sp.put("uri", sh.uri.toString());
                    soloCurrentProject = sp;
                    soloUnsaved = false;
                    soloLoadError = null;
                }
                startSoloFramePump();
                NWActivity ed = getEditor();
                if (ed == null) {
                    // 宿主缺失（或刚拉起还没加载完）：暂存投递，宿主起来后由
                    // 泵/bridge.js 初始化拉取补投，避免 evt 投给未注册的监听器丢失。
                    // 补建透明隐形宿主：不抢视觉/焦点，用户看到的始终是 SOLO
                    pendingSoloLoad = o;
                    WindowActivity.showSoloHost(caller);
                } else {
                    pendingSoloLoad = null;
                    forwardToWindow(winType, "editor", "solo-load-project", o);
                }
                reply(cbId, ok());
                return;
            }
            case "soloCreateProject": {
                String name = args.optString("name", "Untitled");
                String type = args.optString("type", "sb3");
                String content = args.has("content") && !args.isNull("content") ? args.optString("content") : null;
                createSoloProject(cbId, name, type, content);
                return;
            }
            case "soloSaveProject": {
                promptSaveSb3(caller, winType, cbId, "solo-project.sb3", pendingInitialFile);
                return;
            }
            /* SOLO js 工程源码读写：AI 的 read_js_file/write_js_file 直接落盘。
               桌面版由主进程处理，Android 的编辑器 GUI bundle 没有这两个工具，
               经 requestEditorAITool 转发只会 Unknown tool。 */
            case "soloReadProjectFile": {
                FileHandle h = handle(args.optString("id"));
                if (h == null) { reply(cbId, jstr(null)); return; }
                try {
                    reply(cbId, jstr(new String(readAll(h.uri), StandardCharsets.UTF_8)));
                } catch (Exception e) { reply(cbId, jstr(null)); }
                return;
            }
            case "soloWriteProjectFile": {
                FileHandle h = handle(args.optString("id"));
                if (h == null) { reply(cbId, err(new Exception("File not found"))); return; }
                try {
                    writeToUri(h.uri, args.optString("content", "").getBytes(StandardCharsets.UTF_8));
                    JSONObject o = new JSONObject();
                    o.put("name", h.name);
                    o.put("path", h.uri.toString());
                    reply(cbId, o.toString());
                } catch (Exception e) { reply(cbId, err(e)); }
                return;
            }
            case "soloOpenStageWindow": {
                WindowActivity.show(caller, "solo-stage", null);
                reply(cbId, ok());
                return;
            }
            /* SOLO 工程自动保存：宿主编辑器在 AI 每次工具调用后把 vm.saveProject()
               序列化的 sb3（base64）回写到原 handle 文件——应用被杀或宿主重建后，
               重进 SOLO 加载到的仍是最新版本。 */
            case "soloWriteHandle": {
                FileHandle h = handle(args.optString("handleId"));
                if (h == null) { reply(cbId, err(new Exception("File not found"))); return; }
                try {
                    byte[] bytes = android.util.Base64.decode(args.optString("data", ""), android.util.Base64.NO_WRAP);
                    writeToUri(h.uri, bytes);
                    JSONObject o = new JSONObject();
                    o.put("name", h.name);
                    o.put("saved", true);
                    reply(cbId, o.toString());
                } catch (Exception e) { reply(cbId, err(e)); }
                return;
            }

            /* ---------- SOLO 舞台诊断 ---------- */
            case "soloPumpReport": {
                soloPumpReport = args.toString();
                reply(cbId, ok());
                return;
            }
            case "soloPullPendingProject": {
                JSONObject p = pendingSoloLoad;
                pendingSoloLoad = null;
                reply(cbId, p == null ? jstr(null) : p.toString());
                return;
            }
            case "soloPullPendingEditorReqs": {
                // 宿主页面 bridge.js 已就绪（此刻 getEditor() 即 caller）：
                // 重投宿主缺失期间暂存的 hub 请求。GUI 尚未挂载监听的 ai-tool
                // 由 bridge.js 的 deferred 队列兜住，不会丢。
                if (getEditor() == null) { reply(cbId, ok()); return; }
                String sReq;
                int nReq = 0;
                while ((sReq = pendingEditorReqs.poll()) != null && nReq < 50) {
                    try {
                        JSONObject p2 = new JSONObject(sReq);
                        requestEditor(p2.optString("fromType"), p2.optString("reqType"),
                                p2.optJSONObject("payload"), p2.optString("cbId"),
                                p2.optLong("timeoutMs", 180000));
                        nReq++;
                    } catch (Exception ignored) {}
                }
                reply(cbId, ok());
                return;
            }
            case "soloPullSlots": {
                JSONObject o = new JSONObject();
                for (java.util.Map.Entry<String, String> e : soloSlots.entrySet()) {
                    o.put(e.getKey() + "Seq", soloSlotSeqs.get(e.getKey()));
                    o.put(e.getKey(), e.getValue());
                }
                reply(cbId, o.toString());
                return;
            }
            case "soloDebug": {
                NWActivity ed = getEditor();
                JSONObject d = new JSONObject();
                d.put("editor", ed != null);
                d.put("pump", soloPumpRunning);
                d.put("ticks", soloPumpTicks);
                d.put("pending", pendingSoloLoad != null);
                d.put("js", soloPumpReport == null ? "" : soloPumpReport);
                reply(cbId, d.toString());
                return;
            }

            /* ---------- SOLO 舞台 / 脱离舞台 ---------- */
            case "soloStageReady": case "detachedStageReady": {
                if ("soloStageReady".equals(method)) startSoloFramePump();
                reply(cbId, ok());
                return;
            }
            case "soloStageControl": {
                forwardToWindow(winType, "editor", "solo-stage-control", args.opt("action"));
                reply(cbId, ok());
                return;
            }
            case "soloStageAreaSize": {
                // 舞台页面上报显示区设备像素尺寸（v3 SOLO 流式出图用；当前泵按舞台原生尺寸出图）
                soloStageAreaSize = args;
                reply(cbId, ok());
                return;
            }
            case "soloStageAnswer": {
                JSONObject o = new JSONObject().put("text", args.optString("text"));
                forwardToWindow(winType, "editor", "solo-stage-answer", o);
                reply(cbId, ok());
                return;
            }
            case "detachedStageInput": {
                forwardToWindow(winType, "editor", "detached-stage-input", args.opt("inputData"));
                reply(cbId, ok());
                return;
            }

            /* ---------- 待办提醒 ---------- */
            case "todoSetReminder": {
                try {
                    JSONArray arr = new JSONArray(settings().getString("reminders", "[]"));
                    JSONObject o = new JSONObject()
                            .put("todoId", args.optString("todoId"))
                            .put("todoText", args.optString("todoText"))
                            .put("reminderTime", args.optString("reminderTime"));
                    arr.put(o);
                    settings().edit().putString("reminders", arr.toString()).apply();
                    reply(cbId, ok());
                } catch (Exception e) { reply(cbId, err(e)); }
                return;
            }
            case "todoCancelReminder": {
                try {
                    JSONArray arr = new JSONArray(settings().getString("reminders", "[]"));
                    JSONArray out = new JSONArray();
                    for (int i = 0; i < arr.length(); i++) {
                        if (!arr.getJSONObject(i).optString("todoId").equals(args.optString("todoId"))) out.put(arr.getJSONObject(i));
                    }
                    settings().edit().putString("reminders", out.toString()).apply();
                    reply(cbId, ok());
                } catch (Exception e) { reply(cbId, err(e)); }
                return;
            }
            case "todoGetReminders": {
                reply(cbId, settings().getString("reminders", "[]"));
                return;
            }

            /* ---------- 其他 ---------- */
            case "addonsExportSettings": {
                settings().edit().putString("addonsSettings", args.opt("settings") == null ? "{}" : args.opt("settings").toString()).apply();
                reply(cbId, ok());
                return;
            }
            case "requestEditorExport": {
                NWActivity ed = getEditor();
                if (ed == null) { reply(cbId, err(new Exception("编辑器未打开"))); return; }
                String rid = rid(cbId);
                PendingHub ph = new PendingHub();
                ph.fromType = winType;
                ph.deadline = System.currentTimeMillis() + 120000;
                pendingHubReqs.put(rid, ph);
                hubCbIds.put(rid, cbId);
                exportBuffers.put(rid, new Object[]{"project.sb3", new ByteArrayOutputStream(), 0, 0});
                ed.evaluateJs("__nw.editorExport(" + jq(rid) + ")");
                main.postDelayed(() -> {
                    if (pendingHubReqs.remove(rid) != null) {
                        hubCbIds.remove(rid);
                        exportBuffers.remove(rid);
                        reply(cbId, err(new Exception("导出超时")));
                    }
                }, 120000);
                return;
            }

            /* ============================================================
             * 2.3.0 新增 RPC
             * ============================================================ */

            /* --- 语言/引导 --- */
            case "applyLocale": {
                String loc = args.optString("locale", "");
                if (!loc.isEmpty()) {
                    settings().edit().putString("locale", loc).apply();
                    applyLocaleEverywhere(loc);
                }
                reply(cbId, ok());
                return;
            }
            case "onboardingDone": {
                settings().edit().putBoolean("onboardingDone", true).apply();
                if (caller != null) caller.finish();
                reply(cbId, ok());
                return;
            }

            /* --- 文件关联（仅 Windows 支持） --- */
            case "getFileAssociations": {
                reply(cbId, new JSONObject().put("available", false).put("sb3", false).put("js", false).toString());
                return;
            }
            case "setFileAssociation": {
                reply(cbId, ok());
                return;
            }

            /* --- AI 工作流设置 --- */
            case "aiGetSettings": {
                reply(cbId, new JSONObject().put("settings", readJsonPref("aiSettings", new JSONObject())).toString());
                return;
            }
            case "aiSaveSettings": {
                saveJsonPref("aiSettings", args);
                reply(cbId, ok());
                return;
            }
            case "aiGetWorkflowSettings": {
                reply(cbId, readJsonPref("aiWorkflowSettings", new JSONObject()).toString());
                return;
            }
            case "aiSaveWorkflowSettings": {
                saveJsonPref("aiWorkflowSettings", args);
                reply(cbId, ok());
                return;
            }
            case "aiPickWorkflowDocsDir": case "aiOpenWorkflowDocsDir": {
                reply(cbId, jstr(null)); // Android 用 SAF，无固定目录选择
                return;
            }
            case "aiSaveWorkflowDoc": {
                reply(cbId, ok());
                return;
            }
            case "aiListenersReady": {
                reply(cbId, ok());
                return;
            }

            /* --- 图片编辑器 2.3.0「导出到 Scratch 项目」 --- */
            case "imageEditorQuerySprites": {
                // 只查询用户真实打开的编辑器（不拉起 SOLO 隐形宿主），返回原始 sprite-stats 结果
                NWActivity edU = findUserEditor();
                if (edU == null) { reply(cbId, jstr(null)); return; }
                String ridQ = rid(cbId);
                PendingHub phQ = new PendingHub();
                phQ.fromType = winType; phQ.deadline = System.currentTimeMillis() + 4500;
                pendingHubReqs.put(ridQ, phQ);
                hubCbIds.put(ridQ, cbId);
                final String ridQF = ridQ;
                try {
                    JSONObject spQ = new JSONObject().put("requestId", ridQ);
                    edU.evaluateJs("__nw.editorRequest(\"sprite-stats\"," + jqRaw(spQ) + "," + jq(ridQ) + ")");
                } catch (Exception ex) {
                    pendingHubReqs.remove(ridQF); hubCbIds.remove(ridQF);
                    reply(cbId, jstr(null)); return;
                }
                main.postDelayed(() -> {
                    if (pendingHubReqs.remove(ridQF) != null) {
                        hubCbIds.remove(ridQF);
                        reply(cbId, jstr(null));
                    }
                }, 4500);
                return;
            }
            case "imageEditorListProjects": {
                NWActivity ed = findUserEditor();
                JSONArray arr = new JSONArray();
                if (ed != null) {
                    JSONObject p = new JSONObject();
                    p.put("id", 1);
                    p.put("title", "当前项目");
                    p.put("sprites", new JSONArray());
                    arr.put(p);
                }
                reply(cbId, arr.toString());
                return;
            }
            case "imageEditorImportToProject": {
                NWActivity ed = findUserEditor();
                if (ed == null) { reply(cbId, new JSONObject().put("success", false).put("error", "没有已打开的 Scratch 项目").toString()); return; }
                String rid = rid(cbId);
                PendingHub ph = new PendingHub();
                ph.fromType = winType;
                ph.deadline = System.currentTimeMillis() + 30000;
                pendingHubReqs.put(rid, ph);
                hubCbIds.put(rid, cbId);
                JSONObject payload = new JSONObject();
                try {
                    payload.put("requestId", rid)
                            .put("targetId", args.opt("spriteId"))
                            .put("name", args.optString("name", "图片"))
                            .put("dataUrl", args.optString("dataUrl", ""))
                            .put("asNewSprite", args.optBoolean("asNewSprite", false));
                } catch (Exception ignored) {}
                ed.evaluateJs("__nw.evt('editor','import-costume'," + jqRaw(payload) + ")");
                final String timeoutResult = "{\"success\":false,\"error\":\"导入超时\"}";
                main.postDelayed(() -> {
                    if (pendingHubReqs.remove(rid) != null) {
                        hubCbIds.remove(rid);
                        reply(cbId, timeoutResult);
                    }
                }, 30000);
                return;
            }
            case "importCostumeResult": {
                String rid2 = args.optString("requestId", "");
                String cb = hubCbIds.remove(rid2);
                pendingHubReqs.remove(rid2);
                if (cb != null) {
                    JSONObject result = new JSONObject();
                    try {
                        result.put("success", args.optBoolean("success", false));
                        result.put("error", args.opt("error"));
                    } catch (Exception ignored) {}
                    reply(cb, result.toString());
                }
                reply(cbId, ok());
                return;
            }

            /* --- 移动端预览复制 --- */
            case "mobilePreviewCopy": {
                android.content.ClipboardManager cm = (android.content.ClipboardManager) app.getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) cm.setPrimaryClip(android.content.ClipData.newPlainText("NeoWarp", args.optString("text", "")));
                reply(cbId, ok());
                return;
            }

            default:
                reply(cbId, jstr(null));
        }
    }

    /* ============================================================
     * SAF 结果 / 文件句柄
     * ============================================================ */

    private int nextSaf(PendingSaf p) {
        int req = ++safSeq;
        pendingSaf.put(req, p);
        return req;
    }

    public void handleActivityResult(NWActivity activity, int requestCode, int resultCode, Intent data) {
        PendingSaf p = pendingSaf.remove(requestCode);
        if (p == null) return;
        Uri uri = (data != null && data.getData() != null) ? data.getData() : null;
        try {
            switch (p.kind) {
                case "save": {
                    if (uri == null) { reply(p.cbId, jstr(null)); return; }
                    persist(uri);
                    FileHandle h = registerHandle(uri, p.suggestedName != null ? p.suggestedName : nameOf(uri));
                    JSONObject o = new JSONObject().put("id", handleId(h)).put("name", h.name);
                    reply(p.cbId, o.toString());
                    return;
                }
                case "handoff-pick": {
                    // NeoWarp: 接续页选文件 —— 只回传 {path, name, kindGuess}，不开编辑器
                    if (uri == null) { reply(p.cbId, jstr(null)); return; }
                    persist(uri);
                    FileHandle h = registerHandle(uri, nameOf(uri));
                    String nm = h.name == null ? "" : h.name.toLowerCase(java.util.Locale.ROOT);
                    String kindGuess = nm.endsWith(".js") ? "extension" : "scratch";
                    JSONObject o = new JSONObject()
                            .put("path", uri.toString())
                            .put("name", h.name)
                            .put("handleId", handleId(h))
                            .put("kind", kindGuess);
                    reply(p.cbId, o.toString());
                    return;
                }
                case "open": case "home-open": case "solo-pick": {
                    if (uri == null) { reply(p.cbId, jstr(null)); return; }
                    persist(uri);
                    FileHandle h = registerHandle(uri, nameOf(uri));
                    JSONObject o = new JSONObject().put("id", handleId(h)).put("name", h.name);
                    if ("home-open".equals(p.kind)) {
                        pendingInitialFile = uri;
                        WindowActivity.show(activity, "editor", null);
                        o = new JSONObject().put("result", "opened");
                    } else if ("solo-pick".equals(p.kind)) {
                        // SOLO 页面靠 type 判定工程种类：侧边栏舞台缩略图只在
                        // sb3 工程时显示；实际类型按扩展名复核（选择器是 */*）
                        String nm = h.name == null ? "" : h.name.toLowerCase(java.util.Locale.ROOT);
                        String type = nm.endsWith(".js") ? "js" : "sb3";
                        o.put("type", type);
                    }
                    reply(p.cbId, o.toString());
                    return;
                }
                case "image-open": {
                    if (uri == null) { reply(p.cbId, jstr(null)); return; }
                    persist(uri);
                    byte[] bytes = readAll(uri);
                    String b64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
                    // 按实际文件类型返回 mime：SAF 选的是 image/*，硬编码 image/png
                    // 会让 JPG/WebP/GIF 的 data URL 声明类型与内容不符
                    String mime = null;
                    try { mime = app.getContentResolver().getType(uri); } catch (Exception ignored) {}
                    if (mime == null || !mime.startsWith("image/")) mime = "image/png";
                    String dataUrl = "data:" + mime + ";base64," + b64;
                    JSONObject o = new JSONObject()
                            .put("name", nameOf(uri))
                            .put("mime", mime)
                            // 前端 dataUrlFromPayload 读 dataUrl；保留 dataURL 兼容旧版
                            .put("dataUrl", dataUrl)
                            .put("dataURL", dataUrl);
                    reply(p.cbId, o.toString());
                    return;
                }
                case "ext-open": {
                    if (uri == null) { reply(p.cbId, jstr(null)); return; }
                    JSONArray arr = new JSONArray();
                    List<Uri> uris = new ArrayList<>();
                    if (data.getClipData() != null) {
                        for (int i = 0; i < data.getClipData().getItemCount(); i++) {
                            uris.add(data.getClipData().getItemAt(i).getUri());
                        }
                    } else if (uri != null) {
                        uris.add(uri);
                    }
                    for (Uri u : uris) {
                        persist(u);
                        JSONObject f = new JSONObject()
                                .put("path", u.toString())
                                .put("name", nameOf(u))
                                .put("content", new String(readAll(u), StandardCharsets.UTF_8));
                        arr.put(f);
                    }
                    reply(p.cbId, arr.toString());
                    return;
                }
                case "chooser": {
                    // <input type=file> 的 WebView 回调（必须在主线程，onActivityResult 即主线程）
                    if (p.chooserCallback != null) {
                        p.chooserCallback.onReceiveValue(uri == null ? null : new Uri[]{uri});
                    }
                    return;
                }
                case "collab-open": {
                    if (uri == null) { reply(p.cbId, jstr(null)); return; }
                    persist(uri);
                    String name = nameOf(uri);
                    JSONObject payload = new JSONObject()
                            .put("mode", "host")
                            .put("path", uri.toString())
                            .put("name", name);
                    // host 需要承载工程的编辑器作为权威源（对齐桌面版：协作底层
                    // 始终是编辑器窗口，协作聊天是浮动小窗）。先把选中的 sb3 设为
                    // 编辑器初始文件并拉起/重载编辑器，编辑器 getInitialFile 会加载它；
                    // 再打开浮动的协作聊天窗叠在上面。
                    // 复用已有编辑器时它不会再次调用 getInitialFile，必须重新加载页面，
                    // 否则新建的协作房间以旧工程为权威状态。
                    pendingInitialFile = uri;
                    NWActivity existingEditor = getEditor();
                    if (existingEditor != null) {
                        existingEditor.evaluateJs("location.reload()");
                    } else {
                        WindowActivity.show(activity, "editor", null);
                    }
                    openCollabSetupWindow(activity, payload);
                    reply(p.cbId, new JSONObject().put("result", "opened").toString());
                    return;
                }
                case "save-text": case "save-image": {
                    handleDeferredSave(activity, p, uri);
                    return;
                }
                default: reply(p.cbId, jstr(null));
            }
        } catch (Exception e) {
            reply(p.cbId, err(e));
        }
    }

    /** <input type=file> 的 SAF 选择器 */
    public void startFileChooser(NWActivity activity, android.webkit.ValueCallback<Uri[]> callback, String[] acceptTypes) {        PendingSaf p = new PendingSaf();
        p.winType = activity.getWindowType();
        p.kind = "chooser";
        p.chooserCallback = callback;
        Intent i = new Intent(Intent.ACTION_GET_CONTENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType(guessMime(acceptTypes));
        if ("*/*".equals(guessMime(acceptTypes))) {
            i.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                    "image/*", "audio/*", "application/zip", "application/octet-stream"});
        }
        int req = nextSaf(p);
        activity.startIntentForResult(Intent.createChooser(i, "选择文件"), req);
    }

    /** accept 类型 → SAF MIME 过滤（支持扩展名形式 .sb3/.png/...） */
    private static String guessMime(String[] types) {
        if (types == null || types.length == 0) return "*/*";
        String t = types[0] == null ? "" : types[0].trim().toLowerCase();
        if (t.isEmpty() || t.equals("*/*") || t.equals("*")) return "*/*";
        if (t.contains("image")) return "image/*";
        if (t.contains("audio")) return "audio/*";
        if (t.contains("video")) return "video/*";
        if (t.contains("json")) return "application/json";
        if (t.contains("javascript")) return "text/javascript";
        if (t.contains("zip") || t.contains("octet-stream")) return "application/zip";
        if (t.startsWith(".")) {
            switch (t) {
                case ".sb3": case ".zip": case ".sb2": return "application/zip";
                case ".png": return "image/png";
                case ".jpg": case ".jpeg": return "image/jpeg";
                case ".gif": return "image/gif";
                case ".svg": return "image/svg+xml";
                case ".webp": return "image/webp";
                case ".js": return "text/javascript";
                case ".json": return "application/json";
                case ".wav": return "audio/wav";
                case ".mp3": return "audio/mpeg";
                case ".txt": case ".md": return "text/plain";
                default: return "*/*";
            }
        }
        return "*/*";
    }

    private void persist(Uri uri) {
        try {
            app.getContentResolver().takePersistableUriPermission(uri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        } catch (Exception ignored) {
        }
    }

    private FileHandle registerHandle(Uri uri, String name) {
        FileHandle h = new FileHandle();
        h.uri = uri;
        h.name = name;
        handles.put(handleId(h), h);
        return h;
    }

    private String handleId(FileHandle h) {
        return "h" + h.uri.hashCode() + "_" + h.uri.toString().length();
    }

    private FileHandle handle(String id) {
        for (FileHandle h : handles.values()) {
            if (handleId(h).equals(id)) return h;
        }
        return null;
    }

    private FileHandle handleByUri(Uri uri) {
        for (FileHandle h : handles.values()) {
            if (h.uri.equals(uri)) return h;
        }
        return registerHandle(uri, nameOf(uri));
    }

    private String nameOf(Uri uri) {
        try {
            ContentResolver cr = app.getContentResolver();
            try (Cursor c = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                if (c != null && c.moveToFirst()) return c.getString(0);
            }
        } catch (Exception ignored) {
        }
        String last = uri.getLastPathSegment();
        return last == null ? "project.sb3" : last.substring(last.lastIndexOf('/') + 1);
    }

    /* ---------------- 写流（SAF 另存为） ---------------- */

    public void writeChunk(String handleId, String b64) {
        try {
            OutputStream os = activeWrites.get(handleId);
            if (os == null) {
                FileHandle h = handle(handleId);
                if (h == null) return;
                os = app.getContentResolver().openOutputStream(h.uri, "w");
                activeWrites.put(handleId, os);
            }
            byte[] chunk = Base64.decode(b64, Base64.NO_WRAP);
            os.write(chunk);
        } catch (Exception e) {
            android.util.Log.e("NeoWarp", "writeChunk", e);
        }
    }

    public void writeFinish(String handleId) {
        try {
            OutputStream os = activeWrites.remove(handleId);
            if (os != null) os.close();
        } catch (Exception e) {
            android.util.Log.e("NeoWarp", "writeFinish", e);
        }
    }

    public void writeAbort(String handleId) {
        try {
            OutputStream os = activeWrites.remove(handleId);
            if (os != null) os.close();
            FileHandle h = handle(handleId);
            if (h != null) {
                try {
                    DocumentsContract.deleteDocument(app.getContentResolver(), h.uri);
                } catch (Exception ignored) {
                }
            }
        } catch (Exception e) {
            android.util.Log.e("NeoWarp", "writeAbort", e);
        }
    }

    private void writeToUri(Uri uri, byte[] data) throws Exception {
        try (OutputStream os = app.getContentResolver().openOutputStream(uri, "w")) {
            os.write(data);
        }
    }

    /* ---------------- 加密保存分块上传 ---------------- */

    private String lastUploadKey(String winType) {
        Object[] v = uploadBuffers.get("lastBegin:" + winType);
        return v == null ? "" : String.valueOf(v[0]);
    }

    private String lastBeginKey(String cbId) {
        // encryptSave Begin 的 cbId 与 Chunk 的 cbId 不同：按 winType 的 lastBegin 记录
        // chunk 调用没有独立上下文，这里退化为最近一次 Begin（单窗口串行保存，够用）
        return lastUploadKey("editor");
    }

    private void appendUpload(String key, String b64) {
        Object[] buf = uploadBuffers.get(key);
        if (buf == null) return;
        try {
            ((ByteArrayOutputStream) buf[0]).write(Base64.decode(b64, Base64.DEFAULT));
            buf[3] = ((Integer) buf[3]) + 1;
        } catch (Exception e) {
            android.util.Log.e("NeoWarp", "appendUpload", e);
        }
    }

    private void finishEncryptSave(String chunkCbId, boolean unused) {
        String key = lastUploadKey("editor");
        Object[] buf = uploadBuffers.remove(key);
        uploadBuffers.remove("lastBegin:editor");
        if (buf == null) { reply(chunkCbId, err(new Exception("no upload"))); return; }
        try {
            byte[] data = ((ByteArrayOutputStream) buf[0]).toByteArray();
            String[] meta = (String[]) buf[1];
            FileHandle h = handle(meta[0]);
            if (h == null) { reply(chunkCbId, err(new Exception("file handle missing"))); return; }
            byte[] enc = encryptNpnp(data, meta[1]);
            writeToUri(h.uri, enc);
            reply(chunkCbId, ok());
        } catch (Exception e) {
            reply(chunkCbId, err(e));
        }
    }

    private void finishEncryptSaveViewsb3(String winType, String endCbId) {
        String key = lastUploadKey(winType);
        Object[] buf = uploadBuffers.remove(key);
        uploadBuffers.remove("lastBegin:" + winType);
        if (buf == null) { reply(endCbId, err(new Exception("no upload"))); return; }
        try {
            byte[] data = ((ByteArrayOutputStream) buf[0]).toByteArray();
            String[] meta = (String[]) buf[1];
            FileHandle h = handle(meta[0]);
            if (h == null) { reply(endCbId, err(new Exception("file handle missing"))); return; }
            byte[] enc = encryptViewSb3(data);
            writeToUri(h.uri, enc);
            reply(endCbId, ok());
        } catch (Exception e) {
            reply(endCbId, err(e));
        }
    }

    /** Begin 调用同时记录 key（bridge.js 的 Begin 与 Chunk 用不同 cbId） */
    // 说明：bridge.js 的 uploadBytes() 三段调用共享同一 method 前缀；
    // Begin 的 cbId 即 key 的一部分。为对齐 Chunk 的检索，这里在 Begin 时
    // 保存 lastBegin，Chunk 直接沿用。（单次保存只有一个并发流，安全）

    private void finishImageSave(NWActivity caller, String winType, String method, String cbId) {
        String key = lastUploadKey(winType);
        Object[] buf = uploadBuffers.remove(key);
        uploadBuffers.remove("lastBegin:" + winType);
        if (buf == null) { reply(cbId, err(new Exception("no upload"))); return; }
        try {
            byte[] data = ((ByteArrayOutputStream) buf[0]).toByteArray();
            String[] meta = (buf.length > 1 && buf[1] instanceof String[]) ? (String[]) buf[1] : new String[0];
            String suggested = meta.length > 1 ? meta[1] : "";
            String mime = meta.length > 2 ? meta[2] : "";

            // 兼容完整 dataURL、裸 base64 文本、原始二进制三种输入，确保落盘一定是真实图片字节
            byte[] imageBytes = decodeImageBytes(data);
            if (data.length > 30 && data[0] == 'd' && data[1] == 'a' && data[2] == 't' && data[3] == 'a') {
                String head = new String(data, 0, Math.min(data.length, 64), StandardCharsets.US_ASCII);
                int semi = head.indexOf(';');
                int colon = head.indexOf(':');
                if (colon >= 0 && (semi < 0 || semi > colon)) {
                    String m2 = head.substring(colon + 1, semi >= 0 ? semi : head.length()).trim();
                    if (m2.startsWith("image/")) mime = m2;
                }
            }
            String sniffMime = sniffImageMime(imageBytes);
            if (sniffMime != null) mime = sniffMime;
            if (mime == null || !mime.startsWith("image/")) mime = "image/png";
            final String outMime = mime;
            String ext = ".png";
            if ("image/jpeg".equals(outMime)) ext = ".jpg";
            else if ("image/webp".equals(outMime)) ext = ".webp";
            else if ("image/gif".equals(outMime)) ext = ".gif";

            String cleanName = suggested == null ? "" : suggested.replaceAll("[\\\\/:*?\"<>|]", "_").trim();
            if (cleanName.isEmpty()) cleanName = "image-" + System.currentTimeMillis();
            // 统一扩展名与真实 MIME 一致（避免把 JPG 字节命名为 .png）
            String lower = cleanName.toLowerCase(java.util.Locale.ROOT);
            if (!lower.endsWith(ext) || (".jpg".equals(ext) && lower.endsWith(".jpeg"))) {
                if (lower.matches(".*\\.(png|jpe?g|webp|gif|bmp|avif)$")) {
                    cleanName = cleanName.substring(0, cleanName.lastIndexOf('.')) + ext;
                } else {
                    cleanName = cleanName + ext;
                }
            }

            PendingSaf p = new PendingSaf();
            p.winType = winType; p.cbId = cbId; p.kind = "save-image";
            p.suggestedName = cleanName;
            Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
            i.addCategory(Intent.CATEGORY_OPENABLE);
            i.setType(outMime);
            i.putExtra(Intent.EXTRA_TITLE, cleanName);
            saveImageBytes.put("save-image:" + p.cbId, imageBytes);
            final int req = nextSaf(p);
            main.post(() -> {
                try { caller.startIntentForResult(Intent.createChooser(i, "保存图片"), req); }
                catch (Exception ex) { reply(cbId, err(ex)); }
            });
        } catch (Exception e) {
            reply(cbId, err(e));
        }
    }

    private static byte[] decodeImageBytes(byte[] data) {
        if (data == null || data.length == 0) return new byte[0];
        // 完整 dataURL
        if (data.length > 5 && data[0] == 'd' && data[1] == 'a' && data[2] == 't' && data[3] == 'a') {
            String s = new String(data, StandardCharsets.UTF_8);
            int comma = s.indexOf(',');
            String b64 = comma >= 0 ? s.substring(comma + 1) : s;
            return Base64.decode(b64.trim(), Base64.DEFAULT);
        }
        // 已经是二进制图片魔数 → 原样返回
        if (sniffImageMime(data) != null) return data;
        // 裸 base64 文本
        String text = new String(data, StandardCharsets.US_ASCII).trim();
        if (text.matches("^[A-Za-z0-9+/=\\r\\n]+$")) {
            try { return Base64.decode(text, Base64.DEFAULT); } catch (Exception ignored) {}
        }
        return data;
    }

    private static String sniffImageMime(byte[] b) {
        if (b == null || b.length < 4) return null;
        if ((b[0] & 0xFF) == 0x89 && b[1] == 'P' && b[2] == 'N' && b[3] == 'G') return "image/png";
        if ((b[0] & 0xFF) == 0xFF && (b[1] & 0xFF) == 0xD8 && (b[2] & 0xFF) == 0xFF) return "image/jpeg";
        if (b[0] == 'G' && b[1] == 'I' && b[2] == 'F') return "image/gif";
        if (b.length >= 12 && b[0] == 'R' && b[1] == 'I' && b[2] == 'F' && b[3] == 'F'
                && b[8] == 'W' && b[9] == 'E' && b[10] == 'B' && b[11] == 'P') return "image/webp";
        return null;
    }

    private final Map<String, byte[]> saveImageBytes = new ConcurrentHashMap<>();

    /* ============================================================
     * 编辑器服务端请求 hub
     * ============================================================ */

    /** 宿主 editor 未就绪时暂存的 hub 请求（宿主页面 bridge.js 就绪后拉取重投） */
    private static final java.util.concurrent.ConcurrentLinkedQueue<String> pendingEditorReqs =
            new java.util.concurrent.ConcurrentLinkedQueue<>();

    public void requestEditor(String fromType, String reqType, JSONObject payload, String cbId, long timeoutMs) {
        NWActivity ed = getEditor();
        if (ed == null) {
            // 宿主缺失：暂存请求并补建宿主。此前直接 reply null——SOLO 的所有
            // 工具调用在宿主没起来/已被关闭时全部静默失败（AI 眼里「无法调用
            // 任何 tool」）。宿主起来后由 soloPullPendingEditorReqs 重投，
            // 结果经 hubRespond 直达发起方回调。
            String key = cbId + "@" + System.nanoTime();
            try {
                JSONObject p = new JSONObject();
                p.put("fromType", fromType);
                p.put("reqType", reqType);
                p.put("payload", payload);
                p.put("cbId", cbId);
                p.put("timeoutMs", timeoutMs);
                p.put("key", key);
                if (pendingEditorReqs.size() < 50) pendingEditorReqs.add(p.toString());
            } catch (Exception ignored) {}
            NWActivity src = findFirstByType(fromType);
            if (src != null) ensureEditorHost(src);
            // 兜底：宿主迟迟没起来时把暂存请求作废并回 null，避免发起方 Promise 永挂
            final String cbF = cbId;
            main.postDelayed(() -> {
                for (String s : pendingEditorReqs) {
                    try {
                        if (new JSONObject(s).optString("key").equals(key)) {
                            pendingEditorReqs.remove(s);
                            reply(cbF, jstr(null));
                            break;
                        }
                    } catch (Exception ignored2) {}
                }
            }, 30000);
            return;
        }
        String rid = rid(cbId);
        PendingHub ph = new PendingHub();
        ph.fromType = fromType;
        ph.deadline = System.currentTimeMillis() + timeoutMs;
        pendingHubReqs.put(rid, ph);
        hubCbIds.put(rid, cbId); // hubRespond 直达回调时定位原始 cbId
        ed.evaluateJs("__nw.editorRequest(" + jq(reqType) + "," + jqRaw(payload) + "," + jq(rid) + ")");
        // 超时兜底
        main.postDelayed(() -> {
            if (pendingHubReqs.remove(rid) != null) {
                hubCbIds.remove(rid);
                reply(cbId, jstr(null));
            }
        }, timeoutMs);
    }

    /** 确保 SOLO 宿主编辑器存在；缺失时补建透明隐形宿主（窗口透明 + 触摸
     *  穿透 + 不抢焦点），即使压到栈顶抢前台也不产生任何视觉/交互变化——
     *  用户看到的一直是 SOLO，不再跳转到 Scratch 编辑器界面。 */
    private void ensureEditorHost(NWActivity caller) {
        if (caller == null || getEditor() != null) return;
        WindowActivity.showSoloHost(caller);
    }

    /* ============================================================
     * 协作集成：Java 网络引擎 ↔ WebView 事件桥
     * 所有 CollabEngine 回调都发生在网络线程，统一经 evaluateJs（自动切
     * 主线程）推给窗口；编辑器状态同步走 requestEditor / evt。
     * ============================================================ */

    private static String emptyToNull(String s) {
        return (s == null || s.isEmpty()) ? null : s;
    }

    /** 展示给用户的本机局域网 IP：优先活跃 Wi-Fi/有线连接的真实地址，避免选到移动数据 10.x 或 VPN IP。 */
    private String localIP() {
        try {
            android.net.ConnectivityManager cm =
                    (android.net.ConnectivityManager) app.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                for (android.net.Network n : cm.getAllNetworks()) {
                    android.net.NetworkCapabilities nc = cm.getNetworkCapabilities(n);
                    if (nc == null) continue;
                    boolean wifi = nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI);
                    boolean eth = nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET);
                    if (!wifi && !eth) continue;
                    android.net.LinkProperties lp = cm.getLinkProperties(n);
                    if (lp == null) continue;
                    for (android.net.LinkAddress la : lp.getLinkAddresses()) {
                        java.net.InetAddress a = la.getAddress();
                        if (a instanceof java.net.Inet4Address && !a.isLoopbackAddress()
                                && !a.isLinkLocalAddress()) return a.getHostAddress();
                    }
                }
            }
        } catch (Throwable ignored) {}
        return CollabEngine.getPreferredLanIP();
    }

    /** 收集系统 Wi-Fi/有线本机 IP 与网关 IP，供局域网扫描优先覆盖真实网段。 */
    private void collectDiscoveryHints(List<String> localOut, List<String> gwOut) {
        try {
            android.net.ConnectivityManager cm =
                    (android.net.ConnectivityManager) app.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                for (android.net.Network n : cm.getAllNetworks()) {
                    android.net.NetworkCapabilities nc = cm.getNetworkCapabilities(n);
                    if (nc == null) continue;
                    if (!nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI)
                            && !nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET)) continue;
                    android.net.LinkProperties lp = cm.getLinkProperties(n);
                    if (lp == null) continue;
                    for (android.net.LinkAddress la : lp.getLinkAddresses()) {
                        java.net.InetAddress a = la.getAddress();
                        if (a instanceof java.net.Inet4Address && !a.isLoopbackAddress()
                                && !a.isLinkLocalAddress()) localOut.add(a.getHostAddress());
                    }
                    for (android.net.RouteInfo r : lp.getRoutes()) {
                        java.net.InetAddress gw = r.getGateway();
                        if (gw instanceof java.net.Inet4Address && !gw.isAnyLocalAddress()) gwOut.add(gw.getHostAddress());
                    }
                }
            }
        } catch (Throwable ignored) {}
        try {
            android.net.wifi.WifiManager wm = (android.net.wifi.WifiManager)
                    app.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                android.net.DhcpInfo di = wm.getDhcpInfo();
                if (di != null && di.gateway != 0) {
                    int g = di.gateway;
                    gwOut.add((g & 0xff) + "." + ((g >> 8) & 0xff) + "." + ((g >> 16) & 0xff) + "." + ((g >> 24) & 0xff));
                }
            }
        } catch (Throwable ignored) {}
    }

    /** 系统本地网络权限弹窗结果回调（NWActivity.requestAppPermissions code=9102） */
    public void onLanPermissionResult(NWActivity who, boolean granted) {
        String cb = lanPermWaiters.remove(who);
        if (cb != null) reply(cb, jstr(granted));
    }

    /** 获取/释放 Wi-Fi 锁与组播锁：session=true 为会话期持有，false 为房间扫描期临时持有。 */
    private synchronized void acquireCollabLocks(boolean session) {
        try {
            android.net.wifi.WifiManager wm = (android.net.wifi.WifiManager)
                    app.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm == null) return;
            int mode = android.os.Build.VERSION.SDK_INT >= 29
                    ? android.net.wifi.WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                    : android.net.wifi.WifiManager.WIFI_MODE_FULL;
            if (session) {
                if (collabSessionWifiLock == null) {
                    collabSessionWifiLock = wm.createWifiLock(mode, "nw-collab-session");
                    collabSessionWifiLock.setReferenceCounted(false);
                }
                collabSessionWifiLock.acquire();
                if (collabSessionMulticastLock == null) {
                    collabSessionMulticastLock = wm.createMulticastLock("nw-collab-session");
                    collabSessionMulticastLock.setReferenceCounted(false);
                }
                collabSessionMulticastLock.acquire();
            } else {
                if (collabDiscoverWifiLock == null) {
                    collabDiscoverWifiLock = wm.createWifiLock(mode, "nw-collab-discover");
                    collabDiscoverWifiLock.setReferenceCounted(false);
                }
                collabDiscoverWifiLock.acquire();
                if (collabDiscoverMulticastLock == null) {
                    collabDiscoverMulticastLock = wm.createMulticastLock("nw-collab-discover");
                    collabDiscoverMulticastLock.setReferenceCounted(false);
                }
                collabDiscoverMulticastLock.acquire();
            }
        } catch (Throwable ignored) {}
    }

    private synchronized void releaseCollabLocks(boolean session) {
        try {
            if (session) {
                if (collabSessionWifiLock != null && collabSessionWifiLock.isHeld()) {
                    try { collabSessionWifiLock.release(); } catch (Throwable ignored) {}
                }
                if (collabSessionMulticastLock != null && collabSessionMulticastLock.isHeld()) {
                    try { collabSessionMulticastLock.release(); } catch (Throwable ignored) {}
                }
            } else {
                if (collabDiscoverWifiLock != null && collabDiscoverWifiLock.isHeld()) {
                    try { collabDiscoverWifiLock.release(); } catch (Throwable ignored) {}
                }
                if (collabDiscoverMulticastLock != null && collabDiscoverMulticastLock.isHeld()) {
                    try { collabDiscoverMulticastLock.release(); } catch (Throwable ignored) {}
                }
            }
        } catch (Throwable ignored) {}
    }

    /** 向协作窗口推事件（module='collab'，UI 的 on* 监听都用此 module） */
    private void collabUIEvent(String event, Object data) {
        NWActivity w = findFirstByType("collaboration");
        if (w != null) w.evaluateJs("__nw.evt('collab'," + jq(event) + "," + jqRaw(data) + ")");
        // 竖屏编辑器内的聊天浮层也需要这些事件：投到 editor，统一加 collab- 前缀
        NWActivity ed = getEditor();
        if (ed != null) ed.evaluateJs("__nw.evt('editor','collab-" + event + "'," + jqRaw(data) + ")");
    }

    /** 编辑器点「在线人数」：前置已存在的协作聊天窗（桌面版 focusChat 语义），
     *  绝不新建窗口。窗口若不存在但仍有活跃会话（被系统回收等），重建一个
     *  协作窗并靠 collabGetSession 恢复聊天视图；否则不做任何事。 */
    private void focusCollabChat() {
        NWActivity w = findFirstByType("collaboration");
        if (w != null) {
            WindowActivity.show(w, "collaboration", null); // REORDER_TO_FRONT 前置
            w.evaluateJs("__nw.evt('collab','focus-chat',null)");
            return;
        }
        if (collabHost == null && collabJoin == null) return; // 无会话：与桌面版一致，忽略
        NWActivity caller = getEditor();
        if (caller == null) caller = findFirstByType("home");
        if (caller != null) {
            WindowActivity.show(caller, "collaboration", "{\"mode\":\"chat\"}");
        }
    }

    /** 打开（或复用并重置）协作窗口到请求的 host/join 表单。
     *  复用旧窗口时 windowPayloads 不会经 onWindowCreated 更新，且页面不会重新
     *  getMode，因此这里主动写 payload 并推 setup-mode 事件让页面切换视图。 */
    private void openCollabSetupWindow(NWActivity caller, JSONObject payload) {
        if (caller == null) return;
        String payloadStr = payload == null ? null : payload.toString();
        if (payloadStr != null) windowPayloads.put("collaboration", payloadStr);
        boolean existed = findFirstByType("collaboration") != null;
        WindowActivity.show(caller, "collaboration", payloadStr);
        if (existed && payload != null) {
            String mode = payload.optString("mode", "host");
            NWActivity w = findFirstByType("collaboration");
            if (w != null) {
                try {
                    w.evaluateJs("__nw.evt('collab','setup-mode',"
                            + jq(new JSONObject().put("mode", mode)) + ")");
                } catch (Exception ignored) {}
            }
        }
    }

    /** 向编辑器推协作状态（role/onlineCount/permissions），同时缓存供晚挂载的编辑器重放 */
    private void collabEditorState(boolean active, String role, int online, JSONObject perms) {
        try {
            JSONObject o = new JSONObject()
                    .put("isCollaborating", active)
                    .put("role", active ? role : JSONObject.NULL)
                    .put("onlineCount", active ? online : 0);
            if (active && perms != null) o.put("permissions", perms);
            collabLastEditorState = o;
            notifyEditorEvent("collaboration-state-changed", o);
        } catch (Exception ignored) {}
    }

    /** host: 让编辑器把当前工程推给指定成员（或全部）。GUI 未就绪时先登记目标，就绪后统一补发。 */
    private void collabRequestEditorProject(final String targetUsername) {
        try {
            NWActivity ed = getEditor();
            if (collabEditorSubscribed && ed != null) {
                JSONObject payload = new JSONObject();
                if (targetUsername != null) payload.put("targetUsername", targetUsername);
                final String rid = rid("collabreq" + System.nanoTime());
                main.post(() -> ed.evaluateJs("__nw.editorRequest('collab-request-project-json',"
                        + jqRaw(payload) + "," + jq(rid) + ")"));
            } else {
                pendingProjectTargets.add(targetUsername == null ? "*" : targetUsername);
                if (ed == null) ensureCollabEditorWindow();
            }
        } catch (Exception ignored) {}
    }

    /** 会话进行中但编辑器窗口缺失时补开可见编辑器承载工程同步 */
    private void ensureCollabEditorWindow() {
        main.post(() -> {
            try {
                if (getEditor() != null || (collabHost == null && collabJoin == null)) return;
                NWActivity caller = findFirstByType("collaboration");
                if (caller == null) caller = findFirstByType("home");
                if (caller != null) WindowActivity.show(caller, "editor", null);
            } catch (Exception ignored) {}
        });
    }

    /** 会话内工程更新：编辑器已订阅则立即推，未就绪则缓存最新快照并在就绪后补发 */
    private void deliverCollabProjectUpdate(JSONObject data) {
        if (collabHost == null && collabJoin == null) return; // 会话已结束，丢弃迟到更新
        NWActivity ed = getEditor();
        if (collabEditorSubscribed && ed != null) {
            notifyEditorEvent("collab-project-update", data);
        } else {
            pendingCollabProjectUpdate = data;
            if (ed == null) ensureCollabEditorWindow();
        }
    }

    /** bridge.js 在编辑器 GUI 挂载并注册好协作回调后调用：补发缓存的状态/工程/工程请求 */
    private void handleCollabEditorSubscribed() {
        collabEditorSubscribed = true;
        main.post(() -> {
            try {
                JSONObject st = collabLastEditorState;
                if (st != null) notifyEditorEvent("collaboration-state-changed", st);
            } catch (Exception ignored) {}
            // 等编辑器 React setState 提交后再投递工程更新与请求，保证先拿到 isCollaborating
            main.postDelayed(() -> {
                try {
                    if (getEditor() == null || (collabHost == null && collabJoin == null)) {
                        pendingCollabProjectUpdate = null;
                        pendingProjectTargets.clear();
                        return;
                    }
                    JSONObject u = pendingCollabProjectUpdate;
                    pendingCollabProjectUpdate = null;
                    if (u != null) notifyEditorEvent("collab-project-update", u);

                    final List<String> targets = new ArrayList<>();
                    synchronized (pendingProjectTargets) {
                        targets.addAll(pendingProjectTargets);
                        pendingProjectTargets.clear();
                    }
                    if (targets.contains("*")) {
                        collabRequestEditorProject(null); // 广播全量同时覆盖所有刚加入的成员
                    } else {
                        for (String t : targets) collabRequestEditorProject(t);
                    }
                } catch (Exception ignored) {}
            }, 150);
        });
    }

    /** host: 把参与者/聊天/成员变更等网络事件接到 UI 与编辑器 */
    private CollabEngine.HostCallback hostCallback() {
        return new CollabEngine.HostCallback() {
            @Override public void onClientJoin(String username, String avatar) {
                try {
                    collabUIEvent("client-join", new JSONObject().put("username", username)
                            .put("avatar", avatar).put("onlineCount", collabHost == null ? 1 : collabHost.getTotalOnlineCount())
                            .put("members", collabHost == null ? new JSONArray() : collabHost.getRoster()));
                    collabEditorState(true, "host", collabHost == null ? 1 : collabHost.getTotalOnlineCount(), collabPermissions);
                } catch (Exception ignored) {}
            }
            @Override public void onClientLeave(String username) {
                try {
                    collabUIEvent("client-leave", new JSONObject().put("username", username)
                            .put("onlineCount", collabHost == null ? 1 : collabHost.getTotalOnlineCount())
                            .put("members", collabHost == null ? new JSONArray() : collabHost.getRoster()));
                    collabEditorState(true, "host", collabHost == null ? 1 : collabHost.getTotalOnlineCount(), collabPermissions);
                } catch (Exception ignored) {}
            }
            @Override public void onChatMessage(JSONObject message) {
                try { collabUIEvent("chat-message", message); } catch (Exception ignored) {}
            }
            @Override public void onProjectRequest(String username) {
                collabRequestEditorProject(username);
            }
            @Override public void onProjectUpdate(JSONObject data) {
                // 参与者改了工程 → 推给编辑器 apply（GUI 未就绪时先缓存）
                deliverCollabProjectUpdate(data);
            }
            @Override public void onProjectUpdateRejected(String username, JSONObject decision) {
                try {
                    collabUIEvent("permission-denied", new JSONObject().put("scope", "host")
                            .put("username", username).put("message",
                                    username + " 的项目更新被拒绝：" + decision.optString("message", "")));
                } catch (Exception ignored) {}
            }
        };
    }

    /** join: 连接建立后的网络事件桥 */
    private CollabEngine.JoinCallback joinCallback() {
        return new CollabEngine.JoinCallback() {
            @Override public void onConnected(JSONObject authResult) {
                try {
                    JSONObject perms = authResult.optJSONObject("permissions");
                    if (perms != null) collabPermissions = perms;
                    JSONObject o = new JSONObject()
                            .put("success", true)
                            .put("permissions", authResult.opt("permissions"))
                            .put("username", authResult.optString("username", ""))
                            .put("avatar", authResult.optString("avatar", "👤"))
                            .put("onlineCount", authResult.optInt("onlineCount", 1))
                            .put("hostName", authResult.optString("hostName", "主机"))
                            .put("hostAvatar", authResult.optString("hostAvatar", "🏠"))
                            .put("members", authResult.opt("members"));
                    collabJoinInfo = o; // 供聊天窗重建时恢复（含 role 由页面按 join 处理）
                    collabUIEvent("join-connected", o);
                    collabEditorState(true, "participant", authResult.optInt("onlineCount", 1),
                            authResult.optJSONObject("permissions"));
                    if (getEditor() == null) ensureCollabEditorWindow();
                } catch (Exception ignored) {}
            }
            @Override public void onChatMessage(JSONObject message) { try { collabUIEvent("chat-message", message); } catch (Exception ignored) {} }
            @Override public void onProjectUpdate(JSONObject data) { deliverCollabProjectUpdate(data); }
            @Override public void onPermissionDenied(JSONObject message) {
                try {
                    JSONObject o = new JSONObject().put("scope", "self")
                            .put("message", message.optString("message", "项目更新被主机拒绝"));
                    collabUIEvent("permission-denied", o);
                } catch (Exception ignored) {}
            }
            @Override public void onMemberJoined(JSONObject message) {
                try {
                    collabUIEvent("member-joined", message);
                    collabEditorState(true, "participant", message.optInt("onlineCount", 1), collabPermissions);
                } catch (Exception ignored) {}
            }
            @Override public void onMemberLeft(JSONObject message) {
                try {
                    collabUIEvent("member-left", message);
                    collabEditorState(true, "participant", message.optInt("onlineCount", 1), collabPermissions);
                } catch (Exception ignored) {}
            }
            @Override public void onEnded(String reason) {
                collabJoin = null;
                releaseCollabLocks(true);
                try { collabUIEvent("collaboration-ended", new JSONObject().put("reason", reason)); } catch (Exception ignored) {}
                collabEditorState(false, null, 0, null);
            }
            @Override public void onError(String error) {
                // 连接失败时释放本端 Wi-Fi 锁（若已转为其他会话则保留）
                if (collabHost == null && collabJoin == null) releaseCollabLocks(true);
                try { collabUIEvent("join-connected", new JSONObject().put("success", false).put("error", error)); } catch (Exception ignored) {}
            }
        };
    }

    private void startCollabHost(final String password, final int port, JSONObject perms,
                                  String nickname, String avatar) {
        endCollab();
        collabPermissions = perms != null ? perms : new JSONObject();
        collabHostName = (nickname == null || nickname.trim().isEmpty()) ? "主机" : nickname.trim();
        collabHostAvatar = (avatar == null || avatar.isEmpty()) ? "🏠" : avatar;
        final JSONObject p = collabPermissions;
        final String hn = collabHostName, ha = collabHostAvatar;
        new Thread(() -> {
            acquireCollabLocks(true);
            CollabEngine.Host h = new CollabEngine.Host(port, password, p, hn, ha, hostCallback());
            boolean started = h.start();
            if (!started) {
                releaseCollabLocks(true);
                String err = h.lastError != null ? h.lastError : "无法启动协作服务，请检查密码与端口是否被占用";
                try { collabUIEvent("host-started", new JSONObject().put("success", false)
                        .put("error", err)); } catch (Exception ignored) {}
                return;
            }
            collabHost = h;
            try {
                collabUIEvent("host-started", new JSONObject().put("success", true)
                        .put("onlineCount", 1).put("nickname", hn).put("avatar", ha)
                        .put("members", h.getRoster()));
                collabEditorState(true, "host", 1, p);
                // 主机启动后让编辑器把当前工程设为房间权威状态（供参与者 diff 比对）
                collabRequestEditorProject(null);
            } catch (Exception ignored) {}
        }, "nw-collab-host").start();
    }

    private void startCollabJoin(final String ip, final int port, final String password,
                                 String nickname, String avatar) {
        endCollab();
        final String nick = nickname == null ? "" : nickname.trim();
        final String av = (avatar == null || avatar.isEmpty()) ? "👤" : avatar;
        new Thread(() -> {
            acquireCollabLocks(true);
            final CollabEngine.Join j = new CollabEngine.Join(ip, port, password, nick, av, joinCallback());
            // 先赋给字段：connect() 内部同步触发 onConnected / 可能紧随的工程推送，必须能立即找到实例
            collabJoin = j;
            boolean ok = j.connect();
            if (ok) {
                if (collabJoin != j) j.close(); // connect 期间用户已主动结束
            } else {
                if (collabJoin == j) collabJoin = null;
                if (collabHost == null && collabJoin == null) releaseCollabLocks(true);
            }
        }, "nw-collab-join").start();
    }

    private void endCollab() {
        CollabEngine.Host h = collabHost;
        CollabEngine.Join j = collabJoin;
        collabHost = null;
        collabJoin = null;
        collabJoinInfo = null;
        collabRoomProject = null;
        pendingCollabProjectUpdate = null;
        pendingProjectTargets.clear();
        releaseCollabLocks(true);
        if (h != null) { try { h.end(); } catch (Exception ignored) {} }
        if (j != null) { try { j.close(); } catch (Exception ignored) {} }
        collabEditorState(false, null, 0, null);
    }

    /** 编辑器窗口回传 hub 请求结果 → 直达发起方回调 */
    public void hubRespond(String fromType, String requestId, String json) {
        PendingHub ph = pendingHubReqs.remove(requestId);
        if (ph == null) return;
        String cb = hubCbIds.remove(requestId);
        if (cb == null) return;
        NWActivity caller = findFirstByType(ph.fromType);
        if (caller == null) return;
        // __nw.cb(cbId, jsonStr)：第二参数为 JSON 字符串，bridge.js 内部 JSON.parse
        caller.evaluateJs("__nw.cb(" + jq(cb) + "," + (json == null ? "null" : jq(json)) + ")");
    }

    private String rid(String cbId) {
        return "req" + Math.abs((cbId + System.nanoTime()).hashCode());
    }

    /* 打包器导出分块 */
    public void exportBegin(String winType, String requestId, String name, int totalChunks) {
        exportBuffers.put(requestId, new Object[]{name, new ByteArrayOutputStream(), totalChunks, 0});
    }

    public void exportChunk(String requestId, String b64) {
        Object[] buf = exportBuffers.get(requestId);
        if (buf == null) return;
        try {
            ((ByteArrayOutputStream) buf[1]).write(Base64.decode(b64, Base64.NO_WRAP));
        } catch (Exception e) {
            android.util.Log.e("NeoWarp", "exportChunk", e);
        }
    }

    public void exportEnd(String requestId) {
        Object[] buf = exportBuffers.remove(requestId);
        PendingHub ph = pendingHubReqs.remove(requestId);
        if (buf == null || ph == null) return;
        try {
            byte[] bytes = ((ByteArrayOutputStream) buf[1]).toByteArray();
            String token = cacheToken(bytes);
            String name = String.valueOf(buf[0]);
            NWActivity caller = findFirstByType(ph.fromType);
            if (caller == null) return;
            JSONObject o = new JSONObject().put("token", token).put("name", name.endsWith(".sb3") ? name : name + ".sb3");
            caller.evaluateJs("__nw.cb(" + jq(hubCbId(requestId)) + "," + jq(o.toString()) + ")");
        } catch (Exception e) {
            android.util.Log.e("NeoWarp", "exportEnd", e);
        }
    }

    private final Map<String, String> hubCbIds = new ConcurrentHashMap<>();

    private String hubCbId(String requestId) {
        String id = hubCbIds.remove(requestId);
        return id == null ? ("cb-unknown-" + requestId) : id;
    }

    /* ============================================================
     * 窗口间转发
     * ============================================================ */

    public void forwardToWindow(String fromType, String targetType, String event, Object data) {
        NWActivity target = findFirstByType(targetType);
        if (target == null) return;
        target.evaluateJs("__nw.evt(" + jq(targetType) + "," + jq(event) + "," + jqRaw(data) + ")");
    }

    private void notifyEditorEvent(String event, Object data) {
        NWActivity ed = getEditor();
        if (ed != null) ed.evaluateJs("__nw.evt('editor'," + jq(event) + "," + jqRaw(data) + ")");
    }

    private void notifyWindows(String type, String event, Object data) {
        NWActivity w = findFirstByType(type);
        if (w != null) w.evaluateJs("__nw.evt(" + jq(type) + "," + jq(event) + "," + jqRaw(data) + ")");
    }

    /** 语言变更后同步到已打开的窗口：
     *  编辑器窗口收到事件后写 tw:language + dispatch redux，即时切换且不
     *  reload（reload 会丢失用户正在编辑的项目）；首页刷新后重新读取
     *  effectiveLocale()。桌面设置窗口自己会 reload，这里不广播，避免双重刷新。 */
    private void applyLocaleEverywhere(String rawLoc) {
        String guiLoc = rawLoc.trim().toLowerCase(java.util.Locale.ROOT).replace('_', '-');
        if (guiLoc.isEmpty()) guiLoc = "en";
        String data = "{\"locale\":" + jq(guiLoc) + "}";
        notifyEditorEvent("locale-changed", data);
        notifyWindows("home", "locale-changed", data);
        notifyWindows("image-editor", "locale-changed", data);
    }

    private void broadcastSetting(String event, String jsonRaw) {
        for (String t : new String[]{"editor", "desktop-settings", "ai-assistant", "solo", "extension-editor"}) {
            NWActivity w = findFirstByType(t);
            if (w != null) w.evaluateJs("__nw.evt('settings'," + jq(event) + "," + jsonRaw + ")");
        }
    }

    private void broadcastTheme(String theme) {
        Map<String, String[]> events = new LinkedHashMap<>();
        events.put("editor", new String[]{"global-ui-theme-changed", "theme-changed"});
        events.put("home", new String[]{"theme-changed"});
        events.put("desktop-settings", new String[]{"theme-changed"});
        events.put("task-manager", new String[]{"theme-changed"});
        events.put("contact", new String[]{"theme-changed"});
        events.put("todo-list", new String[]{"theme-changed"});
        events.put("ai-assistant", new String[]{"theme-changed"});
        events.put("solo", new String[]{"theme-changed"});
        events.put("collaboration", new String[]{"theme-changed"});
        events.put("project-analysis", new String[]{"theme-changed"});
        events.put("image-editor", new String[]{"theme-changed"});
        events.put("onboarding", new String[]{"theme-changed"});
        events.put("mobile-preview", new String[]{"theme-changed"});
        for (Map.Entry<String, String[]> e : events.entrySet()) {
            NWActivity w = findFirstByType(e.getKey());
            if (w == null) continue;
            w.applySystemBarTheme(); // 状态栏/导航栏随主题切换
            for (String ev : e.getValue()) {
                w.evaluateJs("__nw.evt(" + jq(e.getKey()) + "," + jq(ev) + "," + jq(theme) + ")");
            }
        }
    }

    /* ============================================================
     * 最近项目
     * ============================================================ */

    private void addRecent(Uri uri, String name) {
        try {
            JSONArray list = new JSONArray(settings().getString("recentProjects", "[]"));
            String path = uri.toString();
            // 重新打开项目只应置顶并刷新打开时间：保留已有 savedAt 与 thumb，
            // 否则每次从主页打开后缩略图记录都会被清掉，卡片退回占位图标。
            JSONObject prev = null;
            for (int i = 0; i < list.length(); i++) {
                JSONObject it = list.getJSONObject(i);
                if (path.equals(it.optString("path"))) { prev = it; break; }
            }
            JSONArray out = new JSONArray();
            JSONObject entry = new JSONObject()
                    .put("path", path)
                    .put("type", name.endsWith(".js") ? "extension" : "scratch")
                    .put("name", name)
                    .put("openedAt", System.currentTimeMillis());
            if (prev != null) {
                if (prev.has("savedAt")) entry.put("savedAt", prev.opt("savedAt"));
                if (prev.has("thumb")) entry.put("thumb", prev.opt("thumb"));
            }
            out.put(entry);
            for (int i = 0; i < list.length() && out.length() < MAX_RECENT; i++) {
                JSONObject it = list.getJSONObject(i);
                if (!path.equals(it.optString("path"))) out.put(it);
            }
            while (out.length() > MAX_RECENT) {
                JSONArray tmp = new JSONArray();
                for (int i = 0; i < out.length() - 1; i++) tmp.put(out.get(i));
                out = tmp;
            }
            settings().edit().putString("recentProjects", out.toString()).apply();
        } catch (Exception ignored) {
        }
    }

    private JSONArray recentList() {
        try {
            JSONArray list = new JSONArray(settings().getString("recentProjects", "[]"));
            JSONArray out = new JSONArray();
            for (int i = 0; i < list.length() && out.length() < MAX_RECENT; i++) {
                JSONObject it = list.getJSONObject(i);
                Uri u = Uri.parse(it.optString("path"));
                // NeoWarp: 不再直接过滤失效文件 —— 返回 exists 字段由主页置灰
                // 并提示「文件不可用」；mtime 取保存时间（缺省为加入时间）；
                // thumb 为主页保存时截取的舞台缩略图文件名。
                boolean exists = fileExists(u);
                it.put("exists", exists);
                long mtime = it.optLong("savedAt", 0);
                if (mtime <= 0) mtime = it.optLong("openedAt", 0);
                it.put("mtime", mtime);
                String thumb = it.optString("thumb", "");
                if (thumb.isEmpty() || !new File(app.getFilesDir(), "recent_thumbs/" + thumb).exists()) {
                    it.remove("thumb");
                }
                out.put(it);
            }
            return out;
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    /* ============================================================
     * 最近项目缩略图（保存时由编辑器截取舞台画面）
     * ============================================================ */

    private static String thumbKey(String path) {
        try {
            byte[] digest = java.security.MessageDigest.getInstance("MD5")
                    .digest(path.getBytes("UTF-8"));
            StringBuilder sb = new StringBuilder();
            for (byte b : digest) sb.append(String.format("%02x", b));
            return sb.toString() + ".jpg";
        } catch (Exception e) {
            return null;
        }
    }

    /** 编辑器保存完成时调用：按写流句柄定位最近项目记录，更新保存时间与缩略图 */
    @android.webkit.JavascriptInterface
    public void saveRecentThumb(String handleId, String dataUrl) {
        saveRecentThumbInternal(handleId, dataUrl, true);
    }

    /** 打开项目/离开编辑器时抓取的舞台截图：只更新缩略图，不改「编辑于」时间 */
    @android.webkit.JavascriptInterface
    public void cacheRecentThumb(String handleId, String dataUrl) {
        saveRecentThumbInternal(handleId, dataUrl, false);
    }

    private void saveRecentThumbInternal(String handleId, String dataUrl, boolean edited) {
        try {
            FileHandle h = handle(handleId);
            if (h == null || dataUrl == null || !dataUrl.startsWith("data:image/")) return;
            String key = thumbKey(h.uri.toString());
            if (key == null) return;
            String b64 = dataUrl.substring(dataUrl.indexOf(',') + 1);
            byte[] bytes = Base64.decode(b64, Base64.NO_WRAP);
            if (bytes.length < 64) return;
            File dir = new File(app.getFilesDir(), "recent_thumbs");
            if (!dir.exists()) dir.mkdirs();
            // 先写临时文件再原子替换：主页可能在抓帧同时刷新并读取缩略图
            File out = new File(dir, key);
            File tmp = new File(dir, key + ".tmp");
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                fos.write(bytes);
            }
            if (!tmp.renameTo(out)) {
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    fos.write(bytes);
                }
                tmp.delete();
            }
            boolean updated = updateRecentMeta(h.uri.toString(), key, edited);
            if (!updated) {
                // 抓帧可能早于 openedFile 的 addRecent 落库（或另存为新文件）：
                // 补一条最近记录再挂上缩略图，避免只写了文件却无记录引用。
                addRecent(h.uri, h.name != null ? h.name : "project.sb3");
                updateRecentMeta(h.uri.toString(), key, edited);
            }
            notifyWindows("home", "recent-changed", null);
        } catch (Exception e) {
            android.util.Log.e("NeoWarp", "saveRecentThumb", e);
        }
    }

    private boolean updateRecentMeta(String path, String thumbName, boolean edited) {
        try {
            JSONArray list = new JSONArray(settings().getString("recentProjects", "[]"));
            boolean changed = false;
            for (int i = 0; i < list.length(); i++) {
                JSONObject it = list.getJSONObject(i);
                if (path.equals(it.optString("path"))) {
                    if (edited) it.put("savedAt", System.currentTimeMillis());
                    if (thumbName != null) it.put("thumb", thumbName);
                    changed = true;
                    break;
                }
            }
            if (changed) settings().edit().putString("recentProjects", list.toString()).apply();
            return changed;
        } catch (Exception ignored) {
            return false;
        }
    }

    /** 主页缩略图伺服：/__thumb/<md5>.jpg -> filesDir/recent_thumbs/<md5>.jpg */
    public WebResourceResponse serveRecentThumb(String name) {
        try {
            if (name == null || !name.matches("[0-9a-f]{32}\\.jpg")) return null;
            File f = new File(new File(app.getFilesDir(), "recent_thumbs"), name);
            if (!f.exists()) return null;
            return new WebResourceResponse("image/jpeg", null, new java.io.FileInputStream(f));
        } catch (Exception e) {
            return null;
        }
    }

    private boolean fileExists(Uri uri) {
        try {
            InputStream is = app.getContentResolver().openInputStream(uri);
            if (is != null) { is.close(); return true; }
        } catch (Exception ignored) {
        }
        return false;
    }

    public void setPendingInitialFile(Uri uri) {
        this.pendingInitialFile = uri;
    }

    /* ============================================================
     * 设置
     * ============================================================ */

    private SharedPreferences settings() {
        return app.getSharedPreferences(SETTINGS_PREF, Context.MODE_PRIVATE);
    }

    private Object settingsOpt(String key) {
        // 设置项可能以 Boolean 或 String 写入，统一按 Object 读取避免 ClassCastException
        try {
            if (!settings().contains(key)) return JSONObject.NULL;
            Object v = settings().getAll().get(key);
            if (v == null) return JSONObject.NULL;
            if (v instanceof String && ((String) v).isEmpty()) return JSONObject.NULL;
            return v;
        } catch (Exception e) {
            return JSONObject.NULL;
        }
    }

    private void setSettingValue(String key, Object value) {
        SharedPreferences.Editor ed = settings().edit();
        if (value == null || value == JSONObject.NULL) {
            ed.putString(key, "");
        } else if (value instanceof Boolean) {
            ed.putBoolean(key, (Boolean) value);
        } else {
            ed.putString(key, value.toString());
        }
        ed.apply();
    }

    /** 2.3.0：以 JSON 字符串形式持久化一组设置（AI 设置 / 工作流设置） */
    private JSONObject readJsonPref(String key, JSONObject fallback) {
        String raw = settings().getString(key, "");
        if (raw == null || raw.isEmpty()) return fallback;
        try { return new JSONObject(raw); } catch (Exception e) { return fallback; }
    }

    private void saveJsonPref(String key, JSONObject value) {
        settings().edit().putString(key, value == null ? "{}" : value.toString()).apply();
    }

    /* ============================================================
     * 语言（l10n）—— 与桌面端 src-main/l10n/index.js 同构
     * ============================================================ */

    /** 生效语言：优先应用设置，否则跟随系统；归一化（zh* → zh / zh-tw） */
    public String effectiveLocale() {
        String saved = settings().getString("locale", "");
        String loc = (saved == null || saved.length() == 0) ? systemLocale() : saved;
        return normalizeLocale(loc);
    }

    private static String systemLocale() {
        try {
            java.util.Locale l = java.util.Locale.getDefault();
            String lang = l.getLanguage();
            if (lang == null || lang.isEmpty()) return "en";
            String country = l.getCountry();
            return country == null || country.isEmpty() ? lang : lang + "-" + country;
        } catch (Exception e) {
            return "en";
        }
    }

    private static String normalizeLocale(String loc) {
        if (loc == null) return "en";
        String l = loc.toLowerCase(java.util.Locale.ROOT).replace('_', '-');
        if (l.startsWith("zh")) {
            return (l.contains("hant") || l.contains("tw") || l.contains("hk") || l.contains("mo")) ? "zh-tw" : "zh";
        }
        int dash = l.indexOf('-');
        String base = dash > 0 ? l.substring(0, dash) : l;
        return base.isEmpty() ? "en" : base;
    }

    private final Map<String, JSONObject> stringsCache = new ConcurrentHashMap<>();

    /** 读取 assets/www/l10n/<locale>.json（缺失回退 en），结构同桌面端 getStrings() */
    private JSONObject loadStrings(String locale) {
        JSONObject cached = stringsCache.get(locale);
        if (cached != null) return cached;
        JSONObject out = null;
        String base = locale != null && locale.contains("-") ? locale.substring(0, locale.indexOf('-')) : locale;
        for (String cand : new String[]{locale, base, "en"}) {
            if (cand == null || cand.isEmpty()) continue;
            try {
                InputStream is = app.getAssets().open("www/l10n/" + cand + ".json");
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
                is.close();
                out = new JSONObject(new String(bos.toByteArray(), StandardCharsets.UTF_8));
                break;
            } catch (Exception ignored) {
            }
        }
        if (out == null) out = new JSONObject();
        stringsCache.put(locale, out);
        return out;
    }

    private static Object optOrNull(String v) {
        return v == null || v.isEmpty() ? JSONObject.NULL : v;
    }

    /** 桌面设置窗口 init：{locale, strings, settings, version}（字段名与桌面端一致） */
    private JSONObject desktopSettingsInit() {
        JSONObject o = new JSONObject();
        try {
            o.put("locale", effectiveLocale());
            o.put("strings", loadStrings(effectiveLocale()));
            o.put("version", versionName());
            JSONObject s = new JSONObject();
            s.put("uiTheme", settings().getString("uiTheme", "system"));
            s.put("microphone", optOrNull(settings().getString("microphone", "")));
            s.put("camera", optOrNull(settings().getString("camera", "")));
            s.put("hardwareAcceleration", true);
            s.put("backgroundThrottling", true);
            s.put("bypassCORS", true);
            s.put("spellchecker", settings().getBoolean("spellchecker", true));
            s.put("exitFullscreenOnEscape", true);
            s.put("richPresenceAvailable", false);
            s.put("richPresence", false);
            s.put("codeAreaBackgroundImage", optOrNull(settings().getString("codeAreaBackgroundImage", "")));
            s.put("stageAreaBackgroundImage", optOrNull(settings().getString("stageAreaBackgroundImage", "")));
            s.put("homeLogo", optOrNull(settings().getString("homeLogo", "")));
            s.put("homeLogoText", optOrNull(settings().getString("homeLogoText", "")));
            s.put("homeBackground", optOrNull(settings().getString("homeBackground", "")));
            s.put("showRecentProjects", settings().getBoolean("showRecentProjects", true));
            // ---- 2.3.0 新增设置项 ----
            s.put("toolbarHeight", settings().getString("toolbarHeight", "normal"));
            s.put("compactWindowStyle", settings().getBoolean("compactWindowStyle", false));
            s.put("contextMenuGlass", settings().getBoolean("contextMenuGlass", true));
            s.put("showSourceCodeButton", settings().getBoolean("showSourceCodeButton", true));
            s.put("editorLayout", "vertical"); // 1.0.0 临时强制纵向，后续版本恢复读取设置
            s.put("smartStage", settings().getBoolean("smartStage", true));
            s.put("fileAssociationsAvailable", false); // 文件关联仅 Windows 支持
            s.put("fileAssociations", new JSONObject());
            o.put("settings", s);
        } catch (Exception ignored) {
        }
        return o;
    }

    private JSONObject settingsSnapshot() {        JSONObject o = new JSONObject();
        try {
            o.put("locale", effectiveLocale());
            o.put("version", versionName());
            o.put("uiTheme", settings().getString("uiTheme", "system"));
            String mic = settings().getString("microphone", "");
            o.put("microphone", mic.isEmpty() ? JSONObject.NULL : mic);
            String cam = settings().getString("camera", "");
            o.put("camera", cam.isEmpty() ? JSONObject.NULL : cam);
            o.put("hardwareAcceleration", settings().getBoolean("hardwareAcceleration", true));
            o.put("backgroundThrottling", true);
            o.put("bypassCORS", settings().getBoolean("bypassCORS", true));
            o.put("spellchecker", settings().getBoolean("spellchecker", true));
            o.put("exitFullscreenOnEscape", true);
            o.put("richPresence", false);
            o.put("codeAreaBackgroundImage", settingsOpt("codeAreaBackgroundImage"));
            o.put("stageAreaBackgroundImage", settingsOpt("stageAreaBackgroundImage"));
            o.put("topBarDeviceStats", false);
            o.put("homeLogo", settingsOpt("homeLogo"));
            o.put("homeLogoText", settingsOpt("homeLogoText"));
            o.put("homeBackground", settingsOpt("homeBackground"));
            o.put("showRecentProjects", settings().getBoolean("showRecentProjects", true));
        } catch (Exception ignored) {
        }
        return o;
    }

    public static boolean isDarkTheme(Context ctx) {
        return "dark".equals(get(ctx).effectiveTheme());
    }

    private String effectiveTheme() {
        String uiTheme = settings().getString("uiTheme", "system");
        if ("light".equals(uiTheme) || "dark".equals(uiTheme)) return uiTheme;
        int mode = app.getResources().getConfiguration().uiMode
                & android.content.res.Configuration.UI_MODE_NIGHT_MASK;
        return mode == android.content.res.Configuration.UI_MODE_NIGHT_YES ? "dark" : "light";
    }

    private String versionName() {
        try {
            return app.getPackageManager().getPackageInfo(app.getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "0.0.6";
        }
    }

    private String activeProjectTitle() {
        return "Editor";
    }

    /* ============================================================
     * 系统统计
     * ============================================================ */

    /** 递归统计目录字节数（跟随普通文件，符号链接不追踪，避免循环） */
    private static long dirSize(java.io.File dir) {
        long size = 0;
        if (dir == null || !dir.exists()) return 0;
        java.io.File[] files = dir.listFiles();
        if (files == null) return 0;
        for (java.io.File f : files) {
            try {
                if (f.isDirectory() && !isSymbolicLink(f)) size += dirSize(f);
                else if (f.isFile()) size += f.length();
            } catch (Exception ignored) {
            }
        }
        return size;
    }

    private static boolean isSymbolicLink(java.io.File f) {
        try {
            return java.nio.file.Files.isSymbolicLink(f.toPath());
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * 储存空间分析：应用本体 / 项目文件 / 缓存 / 其他 + 系统总空间与可用空间（字节）。
     * 口径优先取系统 StorageStatsManager（与系统「应用信息」一致）：
     * appBinary=getAppBytes，cache=getCacheBytes，其余数据 = getDataBytes；
     * 权限/接口不可用时回退到目录扫描：应用本体=APK+split+native 库+oat，
     * 缓存=cacheDir+codeCacheDir+外部缓存，其他=整个 dataDir（含 databases、
     * shared_prefs、app_webview 等）与外部私有目录扣除项目目录后的占用。
     */
    private JSONObject storageInfo() {
        JSONObject o = new JSONObject();
        try {
            java.io.File cacheDir = app.getCacheDir();
            java.io.File codeCacheDir = app.getCodeCacheDir();
            java.io.File extCacheDir = app.getExternalCacheDir();
            long cacheManual = dirSize(cacheDir) + dirSize(codeCacheDir) + dirSize(extCacheDir);

            long filesTotal = dirSize(app.getFilesDir());
            long projects = 0;
            String[] projectDirs = {"ProjectData", "projects", "Projects", "sb3", "sprites", "backdrops", "sounds"};
            for (String name : projectDirs) {
                java.io.File d = new java.io.File(app.getFilesDir(), name);
                if (d.exists()) projects += dirSize(d);
            }
            if (projects > filesTotal) projects = filesTotal;

            // 外部私有目录（部分数据/下载落在这里），计入「其他数据」
            java.io.File ext = app.getExternalFilesDir(null);
            long external = dirSize(ext);

            // 应用自身占用（软件本体）：APK 本体 + split APK + native 库 + oat/dex。
            long appBinaryManual = 0;
            try {
                android.content.pm.ApplicationInfo ai = app.getApplicationInfo();
                if (ai.sourceDir != null) {
                    java.io.File base = new java.io.File(ai.sourceDir);
                    if (base.exists()) appBinaryManual += base.length();
                }
                if (ai.splitSourceDirs != null) {
                    for (String sp : ai.splitSourceDirs) {
                        java.io.File sf = new java.io.File(sp);
                        if (sf.exists()) appBinaryManual += sf.length();
                    }
                }
                if (ai.nativeLibraryDir != null) {
                    appBinaryManual += dirSize(new java.io.File(ai.nativeLibraryDir));
                }
                if (ai.sourceDir != null) {
                    java.io.File oat = new java.io.File(new java.io.File(ai.sourceDir).getParentFile(), "oat");
                    appBinaryManual += dirSize(oat);
                }
            } catch (Exception ignored) {
            }

            // 手动回退：扫描整个私有 data 目录（包含 databases / shared_prefs /
            // app_webview / no_backup 等），不再只算 filesDir 导致「其他数据」漏计。
            long dataManual;
            try {
                long rootSize = dirSize(app.getDataDir());
                long cacheAndCode = dirSize(cacheDir) + dirSize(codeCacheDir);
                dataManual = Math.max(0, rootSize - cacheAndCode) + external;
            } catch (Exception ignored) {
                dataManual = Math.max(0, filesTotal - projects) + external;
            }
            if (projects > dataManual) projects = dataManual;

            long appBinary = 0, cache = 0, dataTotal = 0;
            boolean statsOk = false;
            if (android.os.Build.VERSION.SDK_INT >= 26) {
                try {
                    android.os.storage.StorageManager sm =
                            (android.os.storage.StorageManager) app.getSystemService(Context.STORAGE_SERVICE);
                    android.app.usage.StorageStatsManager ssm =
                            (android.app.usage.StorageStatsManager) app.getSystemService(Context.STORAGE_STATS_SERVICE);
                    if (sm != null && ssm != null) {
                        java.util.UUID uuid = sm.getUuidForPath(app.getFilesDir());
                        if (uuid != null) {
                            android.app.usage.StorageStats st =
                                    ssm.queryStatsForUid(uuid, android.os.Process.myUid());
                            if (st != null) {
                                long sb = st.getAppBytes();
                                long sd = st.getDataBytes();
                                long sc = st.getCacheBytes();
                                if (sb > 0 || sd > 0 || sc > 0) {
                                    appBinary = Math.max(0, sb);
                                    dataTotal = Math.max(0, sd);
                                    cache = Math.max(0, sc);
                                    statsOk = true;
                                }
                            }
                        }
                    }
                } catch (Throwable ignored) {
                    // 部分系统需要 PACKAGE_USAGE_STATS 权限：静默回退目录扫描
                }
            }
            if (appBinary <= 0) appBinary = appBinaryManual;
            if (!statsOk || cache <= 0) cache = cacheManual;
            if (!statsOk || dataTotal <= 0) dataTotal = dataManual;
            if (projects > dataTotal) projects = dataTotal;
            long other = Math.max(0, dataTotal - projects);

            long total = 0, available = 0;
            try {
                android.os.StatFs stat = new android.os.StatFs(android.os.Environment.getDataDirectory().getPath());
                if (android.os.Build.VERSION.SDK_INT >= 18) {
                    total = stat.getTotalBytes();
                    available = stat.getAvailableBytes();
                } else {
                    total = (long) stat.getBlockCount() * stat.getBlockSize();
                    available = (long) stat.getAvailableBlocks() * stat.getBlockSize();
                }
            } catch (Exception ignored) {
            }

            o.put("appBinary", appBinary);
            o.put("cache", cache);
            o.put("projects", projects);
            o.put("other", other);
            o.put("appUsed", appBinary + cache + projects + other);
            o.put("total", total);
            o.put("available", available);
        } catch (Exception e) {
            try { o.put("error", String.valueOf(e)); } catch (Exception ignored) {}
        }
        return o;
    }

    /** 清理应用缓存目录内容，返回清理掉的字节数 */
    private JSONObject clearAppCache() {
        JSONObject o = new JSONObject();
        long freed = 0;
        try {
            java.io.File cache = app.getCacheDir();
            java.io.File codeCache = app.getCodeCacheDir();
            java.io.File extCache = app.getExternalCacheDir();
            freed = dirSize(cache) + dirSize(codeCache) + dirSize(extCache);
            deleteContents(cache);
            deleteContents(codeCache);
            deleteContents(extCache);
            o.put("freed", freed);
            o.put("ok", true);
        } catch (Exception e) {
            try { o.put("ok", false).put("error", String.valueOf(e)); } catch (Exception ignored) {}
        }
        return o;
    }

    private static void deleteContents(java.io.File dir) {
        if (dir == null || !dir.exists()) return;
        java.io.File[] files = dir.listFiles();
        if (files == null) return;
        for (java.io.File f : files) {
            try {
                if (f.isDirectory() && !isSymbolicLink(f)) { deleteContents(f); f.delete(); }
                else f.delete();
            } catch (Exception ignored) {
            }
        }
    }

    private JSONObject systemStats() {
        JSONObject o = new JSONObject();
        try {
            long[] times = cpuTimes();
            long now = System.currentTimeMillis();
            long totalDiff = times[1] - lastCpuTotal;
            long idleDiff = times[0] - lastCpuIdle;
            long dt = now - lastCpuTime;
            int cpuPercent = 0;
            if (lastCpuTime != 0 && dt > 0 && totalDiff > 0) {
                // 按时间比例归一化到百分比
                cpuPercent = (int) Math.round((1.0 - (double) idleDiff / totalDiff) * 100);
            }
            cpuPercent = Math.max(0, Math.min(100, cpuPercent));
            lastCpuIdle = times[0];
            lastCpuTotal = times[1];
            lastCpuTime = now;

            android.app.ActivityManager am = (android.app.ActivityManager) app.getSystemService(Context.ACTIVITY_SERVICE);
            android.app.ActivityManager.MemoryInfo mi = new android.app.ActivityManager.MemoryInfo();
            am.getMemoryInfo(mi);
            long totalMB = mi.totalMem / (1024 * 1024);
            long usedMB = (mi.totalMem - mi.availMem) / (1024 * 1024);
            o.put("cpuPercent", cpuPercent);
            o.put("ramUsedMB", usedMB);
            o.put("ramTotalMB", totalMB);
            // 任务管理器/悬浮层使用字节口径的字段，一并提供避免出现 NaN
            o.put("usedMemory", mi.totalMem - mi.availMem);
            o.put("totalMemory", mi.totalMem);
        } catch (Exception ignored) {
        }
        return o;
    }

    /** {idle, total} 采样自 /proc/stat */
    private long[] cpuTimes() {
        long idle = 0, total = 0;
        try {
            String[] lines = readProcStat();
            if (lines != null && lines.length > 0) {
                String[] parts = lines[0].trim().split("\\s+");
                // cpu  user nice system idle iowait irq softirq steal ...
                long user = Long.parseLong(parts[1]);
                long nice = Long.parseLong(parts[2]);
                long system = Long.parseLong(parts[3]);
                idle = Long.parseLong(parts[4]);
                long iowait = parts.length > 5 ? Long.parseLong(parts[5]) : 0;
                long irq = parts.length > 6 ? Long.parseLong(parts[6]) : 0;
                long softirq = parts.length > 7 ? Long.parseLong(parts[7]) : 0;
                long steal = parts.length > 8 ? Long.parseLong(parts[8]) : 0;
                idle += iowait;
                total = user + nice + system + idle + irq + softirq + steal;
            }
        } catch (Exception ignored) {
        }
        return new long[]{idle, total};
    }

    private String[] readProcStat() {
        try {
            java.io.BufferedReader r = new java.io.BufferedReader(
                    new java.io.FileReader("/proc/stat"));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) sb.append(line).append('\n');
            r.close();
            return sb.toString().split("\n");
        } catch (Exception e) {
            return null;
        }
    }

    private JSONObject aiSystemInfo() {
        JSONObject info = new JSONObject();
        JSONObject o = new JSONObject();
        try {
            info.put("model", Build.HARDWARE);
            info.put("cores", Runtime.getRuntime().availableProcessors());
            info.put("speed", "—");
            info.put("architecture", Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : "unknown");
            info.put("platform", "android");
            info.put("release", Build.VERSION.RELEASE);
            info.put("hostname", Build.MODEL);
            android.app.ActivityManager am = (android.app.ActivityManager) app.getSystemService(Context.ACTIVITY_SERVICE);
            android.app.ActivityManager.MemoryInfo mi = new android.app.ActivityManager.MemoryInfo();
            am.getMemoryInfo(mi);
            info.put("totalMemory", String.format("%.2f GB", mi.totalMem / 1024.0 / 1024 / 1024));
            info.put("freeMemory", String.format("%.2f GB", mi.availMem / 1024.0 / 1024 / 1024));
            info.put("uptime", String.format("%.2f hours", android.os.SystemClock.elapsedRealtime() / 3600000.0));
            info.put("userInfo", "android");
            info.put("homedir", app.getFilesDir().getAbsolutePath());
            info.put("endianness", "LE");
            o.put("success", true);
            o.put("data", info);
        } catch (Exception e) {
            try {
                o.put("success", false);
                o.put("error", String.valueOf(e));
            } catch (Exception ignored) {
            }
        }
        return o;
    }

    /* ============================================================
     * Expands 本地扩展扫描
     * ============================================================ */

    private static final java.util.Set<String> IMAGE_EXT = new java.util.HashSet<>(
            java.util.Arrays.asList("png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "avif"));

    private JSONArray scanExpands() {
        JSONArray out = new JSONArray();
        try {
            String[] exts = app.getAssets().list("www/expands");
            if (exts == null) return out;
            for (String ext : exts) {
                String base = "www/expands/" + ext;
                String logo = null, bigImage = null, author = null, description = null;
                String[] subs = app.getAssets().list(base);
                if (subs == null) continue;
                for (String sub : subs) {
                    if (isImage(sub) && logo == null) logo = "/expands/" + ext + "/" + sub;
                }
                for (String sub : subs) {
                    String subPath = base + "/" + sub;
                    String[] files = app.getAssets().list(subPath);
                    if (files == null) continue;
                    for (String f : files) {
                        if (f.endsWith(".js")) {
                            author = sub;
                            description = f.substring(0, f.length() - 3);
                            String url = "/expands/" + ext + "/" + sub + "/" + f;
                            String extensionId = readExtensionId(url);
                            JSONObject item = new JSONObject();
                            item.put("name", ext);
                            item.put("extensionId", extensionId == null ? ext.toLowerCase() : extensionId);
                            item.put("extensionURL", url);
                            item.put("iconURL", bigImage == null ? JSONObject.NULL : bigImage);
                            item.put("insetIconURL", logo == null ? JSONObject.NULL : logo);
                            item.put("description", description);
                            item.put("author", author);
                            out.put(item);
                        } else if (isImage(f) && bigImage == null) {
                            bigImage = "/expands/" + ext + "/" + sub + "/" + f;
                        }
                    }
                }
            }
        } catch (Exception e) {
            android.util.Log.e("NeoWarp", "scanExpands", e);
        }
        return out;
    }

    private boolean isImage(String name) {
        int dot = name.lastIndexOf('.');
        if (dot < 0) return false;
        return IMAGE_EXT.contains(name.substring(dot + 1).toLowerCase());
    }

    private String readExtensionId(String assetPath) {
        try {
            InputStream is = app.getAssets().open(assetPath.replaceFirst("^/", ""));
            byte[] head = new byte[2048];
            int n = is.read(head);
            is.close();
            if (n <= 0) return null;
            String s = new String(head, 0, n, StandardCharsets.UTF_8);
            java.util.regex.Matcher m = java.util.regex.Pattern
                    .compile("^//\\s*ID:\\s*(\\S+)", java.util.regex.Pattern.MULTILINE).matcher(s);
            return m.find() ? m.group(1) : null;
        } catch (Exception e) {
            return null;
        }
    }

    /* ============================================================
     * 加密（npnp / viewsb3 —— 与 src-main/windows/editor.js 格式一致）
     * ============================================================ */

    private static byte[] MAGIC_NPNP = {'N', 'P', 'N', 'P', 1};
    private static byte[] MAGIC_VSB3 = {'V', 'S', 'B', '3', 1};

    private boolean magicEquals(byte[] head, String magic) {
        if (head == null || head.length < magic.length()) return false;
        return magic.equals(new String(head, 0, magic.length(), StandardCharsets.UTF_8));
    }

    private byte[] readHead(Uri uri, int n) {
        try (InputStream is = app.getContentResolver().openInputStream(uri)) {
            byte[] buf = new byte[n];
            int read = is.read(buf);
            return read == buf.length ? buf : java.util.Arrays.copyOf(buf, Math.max(read, 0));
        } catch (Exception e) {
            return new byte[0];
        }
    }

    private byte[] readAll(Uri uri) throws Exception {
        InputStream is = app.getContentResolver().openInputStream(uri);
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[65536];
        int n;
        while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
        is.close();
        return bos.toByteArray();
    }

    private String cacheToken(byte[] data) {
        String token = "d" + Integer.toHexString(data.hashCode()) + System.nanoTime();
        decryptCache.put(token, data);
        return token;
    }

    private static byte[] pbkdf2(String password, byte[] salt, int iterations, int keyLen, String algo) throws Exception {
        PBEKeySpec spec = new PBEKeySpec(password.toCharArray(), salt, iterations, keyLen * 8);
        SecretKeyFactory f = SecretKeyFactory.getInstance(algo);
        return f.generateSecret(spec).getEncoded();
    }

    /** NPNP\x01 | salt(16) | iv(12) | tag(16) | AES-256-GCM */
    private byte[] encryptNpnp(byte[] data, String password) throws Exception {
        byte[] salt = new byte[16];
        byte[] iv = new byte[12];
        random.nextBytes(salt);
        random.nextBytes(iv);
        byte[] key = pbkdf2(password, salt, 100000, 32, "PBKDF2WithHmacSHA512");
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
        byte[] enc = c.doFinal(data); // doFinal 输出含 16 字节 tag
        byte[] tag = java.util.Arrays.copyOfRange(enc, enc.length - 16, enc.length);
        byte[] cipherText = java.util.Arrays.copyOfRange(enc, 0, enc.length - 16);
        return concat(concat(concat(concat(MAGIC_NPNP, salt), iv), tag), cipherText);
    }

    private byte[] decryptNpnp(byte[] data, String password) throws Exception {
        if (data.length < 5 + 16 + 12 + 16 || !magicEquals(data, "NPNP\u0001")) {
            throw new Exception("Not a valid .npnp file");
        }
        byte[] salt = slice(data, 5, 21);
        byte[] iv = slice(data, 21, 33);
        byte[] tag = slice(data, 33, 49);
        byte[] cipherText = slice(data, 49, data.length);
        byte[] key = pbkdf2(password, salt, 100000, 32, "PBKDF2WithHmacSHA512");
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
        c.update(cipherText);
        return c.doFinal(tag);
    }

    private static final byte[] VSB3_SALT = "NeoWarpViewSb3FixedSalt2024".getBytes(StandardCharsets.UTF_8);
    private static final byte[] VSB3_IV = "ViewSb3FixIV".getBytes(StandardCharsets.UTF_8);

    private byte[] encryptViewSb3(byte[] data) throws Exception {
        byte[] key = pbkdf2("neowarp-viewsb3-viewonly-v1", VSB3_SALT, 10000, 32, "PBKDF2WithHmacSHA256");
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, VSB3_IV));
        byte[] enc = c.doFinal(data);
        byte[] tag = java.util.Arrays.copyOfRange(enc, enc.length - 16, enc.length);
        byte[] cipherText = java.util.Arrays.copyOfRange(enc, 0, enc.length - 16);
        return concat(concat(concat(MAGIC_VSB3, VSB3_IV), tag), cipherText);
    }

    private byte[] decryptViewSb3(byte[] data) throws Exception {
        if (data.length < 5 + 12 + 16 || !magicEquals(data, "VSB3\u0001")) {
            throw new Exception("Not a valid .viewsb3 file");
        }
        byte[] iv = slice(data, 5, 17);
        byte[] tag = slice(data, 17, 33);
        byte[] cipherText = slice(data, 33, data.length);
        byte[] key = pbkdf2("neowarp-viewsb3-viewonly-v1", VSB3_SALT, 10000, 32, "PBKDF2WithHmacSHA256");
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
        c.update(cipherText);
        return c.doFinal(tag);
    }

    private static byte[] concat(byte[] a, byte[] b) {
        byte[] out = new byte[a.length + b.length];
        System.arraycopy(a, 0, out, 0, a.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }

    private static byte[] slice(byte[] data, int from, int to) {
        return java.util.Arrays.copyOfRange(data, from, to);
    }

    /* ============================================================
     * 资产伺服 & 代理
     * ============================================================ */

    public WebResourceResponse serveAsset(String path) {
        WebResourceResponse r = serveAssetNullable(path);
        if (r == null) r = errorResponse(404, "not found: " + path);
        return r;
    }

    public WebResourceResponse serveAssetNullable(String path) {
        try {
            String clean = normalizeAssetPath(path);
            if (clean == null) return null;
            AssetStream as = openAsset(clean);
            if (as == null) return null;
            String mime = mimeOf(clean);
            WebResourceResponse resp = new WebResourceResponse(mime, mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json") ? "utf-8" : null, as.stream);
            Map<String, String> headers = new HashMap<>();
            headers.put("Access-Control-Allow-Origin", "*");
            // 只有实际打开的是 .br 文件才声明 br（clean 是原始路径，永远不带 .br，
            // 旧代码用 clean.endsWith(".br") 判断是永不命中的死代码）。
            if (as.brotli) headers.put("Content-Encoding", "br");
            resp.setResponseHeaders(headers);
            return resp;
        } catch (Exception e) {
            return null;
        }
    }

    private String normalizeAssetPath(String path) {
        if (path == null) return null;
        if (path.indexOf("..") >= 0) return null; // 防目录穿越
        if (path.endsWith("/")) path = path + "index.html";
        return path;
    }

    /** 资源流 + 是否来自 .br 预压缩文件 */
    private static class AssetStream {
        final InputStream stream;
        final boolean brotli;
        AssetStream(InputStream stream, boolean brotli) {
            this.stream = stream;
            this.brotli = brotli;
        }
    }

    private AssetStream openAsset(String path) throws IOException {
        try {
            // 优先未压缩原件。素材库/扩展资源在打包阶段已从 .br 展开为原件：
            // WebView 的 shouldInterceptRequest 响应不经过 Chromium 的
            // Content-Encoding 解压层，直接返回 brotli 字节会被当成 SVG/PNG/JS
            // 原格式解析而失败，表现为从角色/造型库添加的素材全部显示问号。
            return new AssetStream(app.getAssets().open(path), false);
        } catch (java.io.FileNotFoundException e) {
            // 仅当原件缺失时才回退到 .br（兜底，并声明 Content-Encoding）
            try {
                return new AssetStream(app.getAssets().open(path + ".br"), true);
            } catch (Exception e2) {
                return null;
            }
        }
    }

    private static String mimeOf(String path) {
        String p = path.toLowerCase();
        String ext = p.substring(p.lastIndexOf('.') + 1);
        switch (ext) {
            case "html": case "htm": return "text/html";
            case "js": case "mjs": return "text/javascript";
            case "css": return "text/css";
            case "json": case "map": return "application/json";
            case "svg": return "image/svg+xml";
            case "png": return "image/png";
            case "jpg": case "jpeg": return "image/jpeg";
            case "webp": return "image/webp";
            case "gif": return "image/gif";
            case "bmp": return "image/bmp";
            case "avif": return "image/avif";
            case "ico": case "cur": return "image/x-icon";
            case "mp3": return "audio/mpeg";
            case "wav": return "audio/wav";
            case "ogg": return "audio/ogg";
            case "mp4": return "video/mp4";
            case "ttf": return "font/ttf";
            case "otf": return "font/otf";
            case "woff": return "font/woff";
            case "woff2": return "font/woff2";
            case "txt": return "text/plain";
            case "md": return "text/markdown";
            case "zip": return "application/zip";
            case "xml": return "text/xml";
            case "hex": return "application/octet-stream";
            default: return "application/octet-stream";
        }
    }

    /** SAF 文件句柄内容流（编辑器 getFile 的大文件通道） */
    public WebResourceResponse serveFileHandle(String handleId) {
        try {
            InputStream is;
            String mime = "application/octet-stream";
            if (handleId.startsWith("d")) {
                byte[] data = decryptCache.remove(handleId);
                if (data == null) return errorResponse(404, "expired");
                is = new ByteArrayInputStream(data);
            } else {
                FileHandle h = handle(handleId);
                if (h == null) return errorResponse(404, "no handle");
                is = app.getContentResolver().openInputStream(h.uri);
                String name = h.name.toLowerCase();
                if (name.endsWith(".json")) mime = "application/json";
                else if (name.endsWith(".js")) mime = "text/javascript";
            }
            WebResourceResponse resp = new WebResourceResponse(mime, null, is);
            Map<String, String> headers = new HashMap<>();
            headers.put("Access-Control-Allow-Origin", "*");
            resp.setResponseHeaders(headers);
            return resp;
        } catch (Exception e) {
            return errorResponse(404, String.valueOf(e));
        }
    }

    /** Java 网络代理（免 CORS，对应 Electron 主进程 fetch / tw-ai-proxy） */
    public WebResourceResponse proxyFetch(String urlStr) {
        HttpURLConnection conn = null;
        try {
            if (urlStr == null || urlStr.isEmpty()) return errorResponse(400, "missing u");

            String target = urlStr;
            String method = "GET";
            Map<String, String> reqHeaders = new HashMap<>();
            String reqBody = null;

            // /__fetch/?u=<target>&m=<method>&h=<base64(headers)>&b=<base64(body)>
            // 仅本机代理 URL 解析这些参数；Scratch CDN 素材代理走纯 GET（下方 else）
            Uri parsed = Uri.parse(urlStr);
            if ("localhost".equals(parsed.getHost()) && parsed.getPath() != null
                    && parsed.getPath().startsWith("/__fetch/")) {
                String u = parsed.getQueryParameter("u");
                if (u == null || u.isEmpty()) return errorResponse(400, "missing u");
                target = u;
                String m = parsed.getQueryParameter("m");
                if (m != null && !m.isEmpty()) method = m.toUpperCase(java.util.Locale.ROOT);
                String h = parsed.getQueryParameter("h");
                if (h != null && !h.isEmpty()) {
                    try {
                        String json = new String(Base64.decode(h, Base64.DEFAULT), StandardCharsets.UTF_8);
                        JSONObject jo = new JSONObject(json);
                        Iterator<String> it = jo.keys();
                        while (it.hasNext()) {
                            String k = it.next();
                            reqHeaders.put(k, jo.optString(k));
                        }
                    } catch (Exception ignore) { }
                }
                String b = parsed.getQueryParameter("b");
                if (b != null && !b.isEmpty()) {
                    try {
                        reqBody = new String(Base64.decode(b, Base64.DEFAULT), StandardCharsets.UTF_8);
                    } catch (Exception ignore) { }
                }
            }

            conn = (HttpURLConnection) new URL(target).openConnection();
            conn.setConnectTimeout(15000);
            // AI 对话是 SSE 长流，读超时放宽；流式响应由 InputStream 直接透传给 WebView
            conn.setReadTimeout(120000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestMethod(method);
            conn.setRequestProperty("User-Agent", "NeoWarp/0.0.1 (Android)");
            for (Map.Entry<String, String> e : reqHeaders.entrySet()) {
                conn.setRequestProperty(e.getKey(), e.getValue());
            }
            if (reqBody != null && !"GET".equals(method) && !"HEAD".equals(method)) {
                conn.setDoOutput(true);
                byte[] out = reqBody.getBytes(StandardCharsets.UTF_8);
                OutputStream os = conn.getOutputStream();
                try { os.write(out); os.flush(); } finally { os.close(); }
            }

            int code = conn.getResponseCode();
            String mime = conn.getContentType();
            String charset = null;
            if (mime != null) {
                String[] parts = mime.split(";");
                mime = parts[0].trim();
                for (String p : parts) {
                    p = p.trim();
                    if (p.startsWith("charset=")) charset = p.substring(8);
                }
            }
            InputStream body = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            final InputStream finalBody = body == null ? new ByteArrayInputStream(new byte[0]) : body;
            WebResourceResponse resp = new WebResourceResponse(
                    mime == null ? "application/octet-stream" : mime, charset, finalBody);
            // 透传响应头（跳过长度/编码类，避免与 WebView 流式解析冲突）
            Map<String, String> headers = new HashMap<>();
            String skip[] = {"content-length", "transfer-encoding", "content-encoding",
                             "content-type", "access-control-allow-origin", "access-control-allow-headers"};
            for (Map.Entry<String, List<String>> e : conn.getHeaderFields().entrySet()) {
                if (e.getKey() == null) continue;
                boolean skipIt = false;
                for (String s : skip) if (s.equalsIgnoreCase(e.getKey())) { skipIt = true; break; }
                if (skipIt) continue;
                StringBuilder sb = new StringBuilder();
                for (String v : e.getValue()) { if (sb.length() > 0) sb.append(", "); sb.append(v); }
                headers.put(e.getKey(), sb.toString());
            }
            headers.put("Access-Control-Allow-Origin", "*");
            headers.put("Access-Control-Allow-Headers", "*");
            resp.setResponseHeaders(headers);
            // 反映真实状态码，让前端 resp.ok / resp.status 判断正确
            String reason = conn.getResponseMessage();
            try { resp.setStatusCodeAndReasonPhrase(code, reason == null ? "" : reason); } catch (Exception ignore) { }
            // 交由 WebView 关闭 connection 时再断开；这里不立即 disconnect，否则会截断流
            return resp;
        } catch (Exception e) {
            if (conn != null) conn.disconnect();
            return errorResponse(502, "proxy: " + e);
        }
    }

    public static WebResourceResponse errorResponse(int code, String message) {
        try {
            byte[] body = message.getBytes(StandardCharsets.UTF_8);
            WebResourceResponse resp = new WebResourceResponse("text/plain", "utf-8",
                    new ByteArrayInputStream(body));
            resp.setStatusCodeAndReasonPhrase(code, code == 404 ? "Not Found" : "Error");
            return resp;
        } catch (Exception e) {
            return null;
        }
    }

    private String assetDataUrl(String assetPath) {
        try {
            InputStream is = app.getAssets().open(assetPath);
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[65536];
            int n;
            while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
            is.close();
            String mime = mimeOf(assetPath);
            return "data:" + mime + ";base64," + Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
        } catch (Exception e) {
            return "";
        }
    }

    /* ============================================================
     * 小工具
     * ============================================================ */

    private static JSONObject parse(String json) {
        if (json == null || json.isEmpty()) return null;
        try {
            return new JSONObject(json);
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * 把 Java 值序列化为 JSON。
     * Boolean / Number 必须原样输出为 JSON 字面量（false / 0），
     * 否则 JSON.parse 得到的将是字符串 "false"，在 JS 中恒为 truthy，
     * 会导致 isInitiallyFullscreen / getTopBarDeviceStats 之类的开关全部失效。
     * 其余类型按字符串处理。
     */
    private static String jstr(Object v) {
        if (v == null) return "null";
        if (v instanceof Boolean) return v.toString();
        if (v instanceof Number) return String.valueOf(v);
        try {
            return JSONObject.quote(String.valueOf(v));
        } catch (Exception e) {
            return "null";
        }
    }

    /** 主线程读取 WebView 屏幕位置与 WindowInsets，计算 WebView 伸入状态栏/导航栏的像素量。 */
    private JSONObject libraryBarInsets(NWActivity t) {
        final int[] r = new int[6]; // 0:topOverlap 1:bottomOverlap 2:wvWidth 3:statusBarPx 4:navBarPx
        final java.util.concurrent.CountDownLatch latch = new java.util.concurrent.CountDownLatch(1);
        t.runOnUiThread(() -> {
            try {
                android.webkit.WebView wv = t.getWebView();
                if (wv != null) {
                    int[] loc = new int[2];
                    wv.getLocationOnScreen(loc);
                    int wvTop = loc[1];
                    int wvBottom = loc[1] + wv.getHeight();
                    android.graphics.Point sz = new android.graphics.Point();
                    t.getWindowManager().getDefaultDisplay().getRealSize(sz);
                    androidx.core.view.WindowInsetsCompat wi =
                            androidx.core.view.ViewCompat.getRootWindowInsets(wv);
                    int stTop = 0, navBottom = 0;
                    if (wi != null) {
                        androidx.core.graphics.Insets sb =
                                wi.getInsets(androidx.core.view.WindowInsetsCompat.Type.systemBars());
                        stTop = sb.top;
                        navBottom = sb.bottom;
                    }
                    int topOv = Math.max(0, Math.min(stTop, stTop - wvTop));
                    int botOv = Math.max(0, Math.min(240, wvBottom - (sz.y - navBottom)));
                    if (botOv < 0) botOv = 0;
                    r[0] = topOv;
                    r[1] = botOv;
                    r[2] = wv.getWidth();
                    r[3] = stTop;
                    r[4] = navBottom;
                }
            } catch (Throwable ignored) {
            } finally {
                latch.countDown();
            }
        });
        try { latch.await(180, java.util.concurrent.TimeUnit.MILLISECONDS); }
        catch (Exception ignored) { }
        try {
            return new JSONObject()
                    .put("top", r[0]).put("bottom", r[1]).put("wvWidth", r[2])
                    .put("statusBar", r[3]).put("navBar", r[4]);
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private static String ok() {
        return "{}";
    }

    private static String err(Exception e) {
        try {
            return new JSONObject().put("__nwError", true).put("message", String.valueOf(e)).toString();
        } catch (Exception ignored) {
            return "{\"__nwError\":true,\"message\":\"error\"}";
        }
    }

    private static String jq(Object v) {
        try {
            return v == null ? "null" : JSONObject.quote(String.valueOf(v));
        } catch (Exception e) {
            return "null";
        }
    }

    private static String jqRaw(Object v) {
        if (v == null) return "null";
        if (v instanceof String) {
            String s = (String) v;
            s = s.trim();
            if (s.startsWith("{") || s.startsWith("[") || s.startsWith("\"")) return s;
            return JSONObject.quote(s);
        }
        return String.valueOf(v);
    }

    private void toast(Activity a, String msg) {
        if (a == null) return;
        a.runOnUiThread(() -> android.widget.Toast.makeText(a, msg, android.widget.Toast.LENGTH_SHORT).show());
    }

    private void promptSaveText(NWActivity caller, String winType, String cbId, String suggestedName, String content) {
        PendingSaf p = new PendingSaf();
        p.winType = winType;
        p.cbId = cbId;
        p.kind = "save-text";
        p.suggestedName = suggestedName;
        saveTextBytes.put("save-text:" + cbId, content.getBytes(StandardCharsets.UTF_8));
        Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("text/javascript");
        i.putExtra(Intent.EXTRA_TITLE, suggestedName);
        int req = nextSaf(p);
        caller.startIntentForResult(Intent.createChooser(i, "另存为"), req);
    }

    private final Map<String, byte[]> saveTextBytes = new ConcurrentHashMap<>();

    private void promptSaveSb3(NWActivity caller, String winType, String cbId, String suggestedName, Uri contentUri) {
        // SOLO 保存：当前无后台工程宿主，提示
        toast(caller, "SOLO 工程保存：请先在主页打开一个项目");
        reply(cbId, jstr(null));
    }

    /* SOLO AI create_project：真正创建并落盘一个空工程，避免只改内存 chip、
       用户却不知道项目存到哪。写到应用专属外部目录 Documents/NeoWarp/（
       Android 11+ 无需存储权限），生成最小 sb3（zip 包 + project.json），
       注册成 handle 供后续加载/保存，返回含可读路径的工程信息给 SOLO 页。 */
    /* ── SOLO 舞台帧泵 ──
       宿主编辑器被 solo 全屏覆盖后 Activity 进入 stopped 态，WebView 的
       requestAnimationFrame 停摆，GUI 渲染循环（rAF 驱动 renderer.draw）
       不再执行，requestSnapshot 的回调因此永远不触发——舞台窗口永远
       "Waiting for stage…"。GL 命令提交与页面可见性无关，且 evaluateJs
       在后台 WebView 照常执行：这里用 Handler 定时给宿主发 pulse，由
       JS 侧 __nw.soloPump 同步驱动一帧渲染并推给舞台窗口/缩略图。 */
    private static final int SOLO_PUMP_INTERVAL_MS = 125;
    private boolean soloPumpRunning = false;
    private int soloPumpTicks = 0;
    /** editor JS 上报的泵统计（诊断用）：vm 是否可见、draw/帧计数、最近错误 */
    private static volatile String soloPumpReport = null;
    private volatile JSONObject soloStageAreaSize = null;
    /* SOLO 当前工程与运行状态（对齐桌面 solo.js 的 solo-get-state / adopt / clear） */
    private volatile JSONObject soloCurrentProject = null;
    private volatile boolean soloUnsaved = false;
    private volatile String soloLoadError = null;
    /* SOLO 舞台帧槽：editor 持续覆盖写，舞台窗口/SOLO 缩略图轮询拉取。
       大 dataURL 的 __nw.evt evaluateJavascript 投递在真机上不可靠
       （诊断显示 749 帧 0 到达，而 cb 小消息通道正常），改走轮询。 */
    private static final java.util.concurrent.ConcurrentHashMap<String, String> soloSlots = new java.util.concurrent.ConcurrentHashMap<>();
    private static final java.util.concurrent.ConcurrentHashMap<String, Long> soloSlotSeqs = new java.util.concurrent.ConcurrentHashMap<>();

    public void storeSoloStage(String slot, String json) {
        if (slot == null || json == null) return;
        soloSlots.put(slot, json);
        Long cur = soloSlotSeqs.get(slot);
        soloSlotSeqs.put(slot, cur == null ? 1L : cur + 1);
    }
    /** 宿主未就绪时暂存的 solo-load-project 投递，宿主起来后由泵/拉取补投 */
    private volatile JSONObject pendingSoloLoad = null;
    private final Runnable soloPumpRunnable = new Runnable() {
        @Override public void run() {
            NWActivity ed = getEditor();
            if (ed == null) {
                // 宿主不存在：若 SOLO 窗口还在（可能随后补建宿主）就继续等，否则停泵
                if (findFirstByType("solo") != null || findFirstByType("solo-stage") != null) {
                    main.postDelayed(this, SOLO_PUMP_INTERVAL_MS);
                } else {
                    soloPumpRunning = false;
                }
                return;
            }
            soloPumpTicks++;
            ed.evaluateJs("window.__nw && window.__nw.soloPump && window.__nw.soloPump()");
            main.postDelayed(this, SOLO_PUMP_INTERVAL_MS);
        }
    };

    /** 启动舞台帧泵（幂等）。SOLO 工程创建/加载、舞台窗口打开时调用。 */
    public void startSoloFramePump() {
        if (soloPumpRunning) return;
        soloPumpRunning = true;
        main.postDelayed(soloPumpRunnable, SOLO_PUMP_INTERVAL_MS);
    }

    private void clearSoloProjectState() {
        soloCurrentProject = null;
        soloUnsaved = false;
        soloLoadError = null;
    }

    /** SOLO 会话切换：按工程路径/URI 把工程重新挂回后台编辑器（对齐桌面 solo-adopt-project）。 */
    private JSONObject adoptSoloProject(NWActivity caller, String winType, String pathStr, String type) {
        JSONObject res = new JSONObject();
        try {
            if (pathStr == null || pathStr.isEmpty()) {
                res.put("success", false);
                res.put("error", "Missing project path");
                return res;
            }
            Uri uri = Uri.parse(pathStr);
            if (uri.getScheme() == null) uri = Uri.fromFile(new File(pathStr));
            if (!"content".equals(uri.getScheme())) {
                File f = new File(uri.getPath() == null ? pathStr : uri.getPath());
                if (!f.exists() || !f.canRead()) {
                    res.put("success", false);
                    res.put("error", "Project file not found");
                    return res;
                }
            }
            String nm = nameOf(uri);
            boolean isJs = "js".equalsIgnoreCase(type)
                    || (nm != null && nm.toLowerCase(java.util.Locale.ROOT).endsWith(".js"));
            FileHandle h = handleByUri(uri);
            boolean same = soloCurrentProject != null
                    && uri.toString().equals(soloCurrentProject.optString("path", ""));
            JSONObject proj = new JSONObject();
            proj.put("id", handleId(h));
            proj.put("name", nm);
            proj.put("type", isJs ? "js" : "sb3");
            proj.put("path", uri.toString());
            proj.put("uri", uri.toString());
            soloCurrentProject = proj;
            if (!same) {
                soloUnsaved = false;
                soloLoadError = null;
                JSONObject load = new JSONObject();
                load.put("handleId", handleId(h));
                load.put("name", nm);
                if (!isJs) startSoloFramePump();
                NWActivity ed = getEditor();
                if (ed == null) {
                    pendingSoloLoad = load;
                    WindowActivity.showSoloHost(caller);
                } else {
                    pendingSoloLoad = null;
                    forwardToWindow(winType, "editor", "solo-load-project", load);
                }
            }
            res.put("success", true);
            res.put("project", soloCurrentProject);
        } catch (Exception e) {
            try {
                res.put("success", false);
                res.put("error", String.valueOf(e.getMessage()));
            } catch (Exception ignored) {}
        }
        return res;
    }

    private void createSoloProject(String cbId, String name, String type, String content) {
        try {
            String safe = name == null ? "Untitled" : name.replaceAll("[\\\\/:*?\"<>|]", "_").trim();
            if (safe.isEmpty()) safe = "Untitled";
            File dir = new File(app.getExternalFilesDir(android.os.Environment.DIRECTORY_DOCUMENTS), "NeoWarp");
            if (!dir.exists() && !dir.mkdirs()) throw new IOException("mkdirs failed: " + dir);
            // js 工程落盘为 .js 源码文件（write_js_file 后续直接覆盖此文件），
            // 不再像旧实现那样一律生成 sb3
            boolean isJs = "js".equalsIgnoreCase(type);
            String ext = isJs ? ".js" : ".sb3";
            String fileName = safe + ext;
            File target = new File(dir, fileName);
            int dup = 1;
            while (target.exists()) {
                fileName = safe + "_" + (dup++) + ext;
                target = new File(dir, fileName);
            }

            if (isJs) {
                String src = content == null ? "" : content;
                if (src.trim().isEmpty()) {
                    src = "// NeoWarp JS 工程: " + safe + "\n"
                        + "// 由 SOLO AI 创建。write_js_file 工具会覆盖整个文件。\n\n"
                        + "(function () {\n  'use strict';\n\n})();\n";
                }
                java.nio.file.Files.write(target.toPath(), src.getBytes(StandardCharsets.UTF_8));
            } else {
                // 最小 Scratch 3.0 空工程（只有舞台，无 costumes；scratch-vm 可加载）
                String projectJson = "{\"targets\":[{\"isStage\":true,\"name\":\"Stage\","
                    + "\"variables\":{},\"lists\":{},\"broadcasts\":{},\"blocks\":{},\"comments\":{},"
                    + "\"currentCostume\":0,\"costumes\":[],\"sounds\":[],\"volume\":100,\"layerOrder\":0,"
                    + "\"tempo\":60,\"videoTransparency\":50,\"videoState\":\"on\",\"textToSpeechLanguage\":null}],"
                    + "\"monitors\":[],\"extensions\":[],"
                    + "\"meta\":{\"semver\":\"3.0.0\",\"vm\":\"0.2.0\",\"agent\":\"\"}}";
                try (ZipOutputStream zos = new ZipOutputStream(new java.io.FileOutputStream(target))) {
                    zos.putNextEntry(new ZipEntry("project.json"));
                    zos.write(projectJson.getBytes(StandardCharsets.UTF_8));
                    zos.closeEntry();
                }
            }

            Uri uri = Uri.fromFile(target);
            FileHandle h = registerHandle(uri, isJs ? fileName : safe);
            JSONObject o = new JSONObject();
            o.put("id", handleId(h));
            o.put("name", safe);
            o.put("type", isJs ? "js" : "sb3");
            o.put("path", target.getAbsolutePath());
            o.put("uri", uri.toString());
            soloCurrentProject = o;
            soloUnsaved = false;
            soloLoadError = null;
            if (!isJs) startSoloFramePump(); // js 工程没有舞台画面流
            reply(cbId, o.toString());
        } catch (Exception e) {
            reply(cbId, jstr(null));
        }
    }

    /* handleActivityResult 里 save-text / save-image / save 补充处理 */
    void handleDeferredSave(NWActivity activity, PendingSaf p, Uri uri) throws Exception {
        String key = p.kind + ":" + p.cbId;
        byte[] bytes;
        if ("save-text".equals(p.kind)) {
            bytes = saveTextBytes.remove(key);
        } else {
            bytes = saveImageBytes.remove(key);
        }
        if (uri == null || bytes == null) {
            reply(p.cbId, jstr(null));
            return;
        }
        persist(uri);
        writeToUri(uri, bytes);
        JSONObject o = new JSONObject();
        o.put("path", uri.toString());
        o.put("name", nameOf(uri));
        o.put("uri", uri.toString());
        reply(p.cbId, o.toString());
    }
}
