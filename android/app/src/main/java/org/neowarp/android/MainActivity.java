package org.neowarp.android;

import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

/**
 * 主 Activity（Capacitor 壳入口）。
 *
 * 启动即进入主页 home.html —— 与 Electron 版启动行为一致
 * （src-main/index.js：无命令行文件参数时 HomeWindow.show()）。
 *
 * 系统「打开方式」传入的 .sb3 / .viewsb3 / .np1 / .npnp 等 content:// URI
 * 在此记录为待打开文件，并直接打开编辑器窗口加载；应用已在后台时通过
 * onNewIntent 接收，不会只停在主页。
 */
public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (!handleOpenIntent(getIntent())) {
            WindowActivity.show(this, "home", null);
        }
        finish();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleOpenIntent(intent);
        finish();
    }

    /** 返回 true 表示已作为外部文件打开请求处理，无需再进入主页 */
    private boolean handleOpenIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return false;
        Uri uri = intent.getData();
        if (uri == null) {
            ClipData clip = intent.getClipData();
            if (clip != null && clip.getItemCount() > 0) uri = clip.getItemAt(0).getUri();
        }
        if (uri == null) return false;
        try {
            getContentResolver().takePersistableUriPermission(uri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        } catch (Exception ignored) {
            // 非 persistable provider 仅依赖 Intent 临时授权，下一行会转发给编辑器窗口
        }
        BridgeHub.get(this).setPendingInitialFile(uri);
        WindowActivity.showInitialFile(this, uri);
        return true;
    }
}
