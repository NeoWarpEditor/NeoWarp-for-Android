package org.neowarp.android;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;

import androidx.annotation.Nullable;

/**
 * NeoWarp 多窗口 Activity。
 *
 * 对应 Electron 的 AbstractWindow 体系：编辑器里的「桌面设置 / 任务管理器 /
 * AI 助手 / 扩展编辑器 / 打包器…」每一个都是一个独立窗口。
 * Android 上以独立 Activity（独立 WebView）承载，编辑器窗口保持存活于返回栈，
 * 主题/项目数据等经 BridgeHub 在窗口间路由。
 */
public class WindowActivity extends NWActivity {

    private static final String EXTRA_TYPE = "nw.type";
    private static final String EXTRA_PAYLOAD = "nw.payload";
    private static final String EXTRA_SOLO_HOST = "nw.soloHost";

    /** SOLO 透明隐形宿主模式：窗口透明、WebView 不可见、触摸穿透、不抢焦点。
     *  补建时即使压到栈顶也不产生任何视觉/交互变化，用户看到的一直是 SOLO。 */
    private boolean soloHostMode = false;

    /** 以浮动卡片形式叠在编辑器之上的窗口（对应桌面版的非模态小窗）。
     *  SOLO 是全屏 AI 编程窗口，不在此列——须占满整屏，而非缩小成卡片。 */
    private static boolean isFloatingType(String type) {
        switch (type) {
            case "ai-assistant":
            case "collaboration":
            case "task-manager":
            case "project-analysis":
            case "todo-list":
            case "blocks-preview":
                return true;
            default:
                return false;
        }
    }

    private boolean floatSized = false;

    /** 打开（或前置已存在的）窗口，对应 Electron AbstractWindow.show() */
    public static void show(Context ctx, String type, @Nullable String payloadJson) {
        NWActivity existing = BridgeHub.get(ctx).findFirstByType(type);
        if (existing != null) {
            // 单例窗口已存在：前置即可（数据类 payload 通过 hub 事件另行同步）
            Intent i = new Intent(existing, WindowActivity.class);
            i.setFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            existing.startActivity(i);
            return;
        }
        Intent i = new Intent(ctx, WindowActivity.class);
        i.putExtra(EXTRA_TYPE, type);
        if (payloadJson != null) i.putExtra(EXTRA_PAYLOAD, payloadJson);
        if (!(ctx instanceof android.app.Activity)) {
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        }
        // NeoWarp: SOLO 禁用转场动画。SOLO 与透明宿主背靠背启动时，
        // 转场编排竞态会吞掉 SOLO 的进入动画，窗口停在动画起始位
        //（屏幕外），其全屏不透明窗口加入后主页被系统判遮挡进入
        // stopped，透明宿主之下无内容 → 黑屏。无动画即无中间态。
        if ("solo".equals(type)) {
            i.addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION);
        }
        ctx.startActivity(i);
    }

    /** 打开 SOLO 透明隐形宿主（仅当不存在时）：见 AppTheme.TranslucentHost 注释。
     *  透明宿主不抢视觉/焦点，无需任何"前置回去"补偿逻辑。 */
    public static void showSoloHost(Context ctx) {
        NWActivity existing = BridgeHub.get(ctx).findFirstByType("editor");
        if (existing != null) return; // 已有（透明宿主或用户手动打开的编辑器）
        Intent i = new Intent(ctx, WindowActivity.class);
        i.putExtra(EXTRA_TYPE, "editor");
        i.putExtra(EXTRA_SOLO_HOST, true);
        if (!(ctx instanceof android.app.Activity)) {
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        }
        ctx.startActivity(i);
    }

    /** 强制新建一个窗口（不复用已有同类型实例），用于编辑器「新窗口」菜单项。
     *  「新窗口」语义 = 再开一个独立编辑器，和当前窗口分属两个任务栈：
     *  最近任务里显示成两个独立条目，返回键不会退回原编辑器，两者互不干扰。 */
    public static void showNew(Context ctx, String type, @Nullable String payloadJson) {
        Intent i = new Intent(ctx, WindowActivity.class);
        i.putExtra(EXTRA_TYPE, type);
        if (payloadJson != null) i.putExtra(EXTRA_PAYLOAD, payloadJson);
        // NEW_TASK + MULTIPLE_TASK：即使已有同类型窗口也必定新建独立任务栈，
        // 等价于桌面上「再开一个软件」，而不是在当前 task 内压入一个新页面。
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_MULTIPLE_TASK);
        ctx.startActivity(i);
    }

    /** 系统「打开方式」：新建编辑器窗口并携带外部文件 URI 的读权限 */
    public static void showInitialFile(Context ctx, Uri uri) {
        Intent i = new Intent(ctx, WindowActivity.class);
        i.putExtra(EXTRA_TYPE, "editor");
        i.setData(uri);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_MULTIPLE_TASK
                | Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        ctx.startActivity(i);
    }

    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        String type = getIntent().getStringExtra(EXTRA_TYPE);
        if (type == null) type = "home";
        soloHostMode = getIntent().getBooleanExtra(EXTRA_SOLO_HOST, false);
        if (soloHostMode) {
            // 透明宿主主题必须在 super.onCreate 之前设置
            setTheme(R.style.AppTheme_TranslucentHost);
        }
        if (isFloatingType(type)) {
            // 浮动卡片主题必须在 super.onCreate 之前设置
            setTheme(R.style.AppTheme_Floating);
        }
        super.onCreate(savedInstanceState);
        windowType = type;

        createWebView();

        String payload = getIntent().getStringExtra(EXTRA_PAYLOAD);
        BridgeHub.get(this).onWindowCreated(this, payload);

        // Android 13+ 全面屏手势返回（编辑器未保存时弹确认框）
        registerBackGestureCallback();

        if ("solo".equals(type)) {
            // NeoWarp: 与 NO_ANIMATION 双保险关闭 SOLO 的转场动画
            overridePendingTransition(0, 0);
        }

        loadMain();
    }

    @Override
    public boolean isSoloHost() {
        return soloHostMode;
    }

    /** 浮动窗口尺寸：居中卡片（需在窗口获得焦点后设置才生效） */
    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && !floatSized && isFloatingType(windowType)) {
            floatSized = true;
            android.util.DisplayMetrics dm = getResources().getDisplayMetrics();
            android.view.Window w = getWindow();
            w.setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(0x00000000));
            // 触摸窗口外穿透到底层编辑器，保持其可继续操作
            w.addFlags(android.view.WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL);
            android.view.WindowManager.LayoutParams lp = w.getAttributes();
            lp.width = (int) (dm.widthPixels * 0.94f);
            lp.height = (int) (dm.heightPixels * 0.82f);
            lp.gravity = android.view.Gravity.CENTER;
            w.setAttributes(lp);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // 前置既有窗口；payload 类参数（如插件文档路径）此场景忽略
    }

    /** 页面型布局（主页 / 桌面设置）内容延伸进状态栏，状态栏透明沉浸式；
     *  编辑器等 app 布局保持状态栏下方。页面内部再用 safe-area 避让状态栏文字。 */
    @Override
    protected boolean extendIntoStatusBar() {
        if ("home".equals(windowType) || "desktop-settings".equals(windowType)) return true;
        /* 编辑器横屏：内容延伸进状态栏与摄像头挖孔区。挖孔区 shortEdges 只在
           窗口 edge-to-edge 时生效，否则系统会在挖孔一侧给整窗加黑边（横屏
           表现为左侧一条竖直黑条）。edge 窗口内页面用 env(safe-area-inset-*)
           避让状态栏文字与挖孔；旋转回竖屏由 onConfigurationChanged →
           applySystemBarTheme 自动恢复状态栏下方布局。 */
        if ("editor".equals(windowType)) {
            return getResources().getConfiguration().orientation
                    == android.content.res.Configuration.ORIENTATION_LANDSCAPE;
        }
        return false;
    }
}
