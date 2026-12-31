# NeoWarp Android

NeoWarp 桌面版（Electron / TurboWarp fork）的 Android 移植。APK 内置完整编辑器产物，
用 Capacitor 6 工程结构 + 自研 Java 桥替代 Electron 主进程，页面代码零改动。

- 应用名：**NeoWarp**（`org.neowarp.android`）
- 版本：**1.0.0**（versionCode 100）
- 系统要求：Android 8.0（API 26）及以上
- 启动行为：打开 APK 直接进入主页（home.html），与桌面版无参启动一致
- 横竖屏：竖屏为重排后的移动布局；横屏恢复 Scratch 原版桌面 UI（见「横屏编辑器 UI」）
- 图标：`art/icon.png` 生成全密度 mipmap + 自适应图标（foreground/background）
- 全面屏：`resizeableActivity` + `maxAspectRatio=3.0` + 刘海区 `shortEdges` 绘制

## 架构

Electron 的进程模型在 Android 上的对应实现：

| Electron | Android |
| --- | --- |
| 主进程（窗口/IPC/文件/协议） | `BridgeHub`（Java 单例中枢） |
| preload（contextBridge） | `bridge.js`（构建期注入到每个 html 的 `<head>`） |
| 每个窗口一个 BrowserWindow | 每个窗口一个 `WindowActivity`（独立 WebView） |
| `ipcRenderer.invoke/sendSync` | `@JavascriptInterface` `rpcAsync/rpcSync` + 回调 ID |
| 自定义协议 tw-editor:// 等 20+ | 统一 origin `https://localhost/**`（`shouldInterceptRequest` 伺服 assets） |
| 素材本地重定向（dist-library-files） | `assets.scratch.mit.edu` 请求按 md5ext 命中 `www/library/` 即本地返回 |
| 主进程 fetch / tw-ai-proxy:// | `/__fetch/?u=` Java 代理（免 CORS） |
| 系统"另存为"对话框 | SAF `ACTION_CREATE_DOCUMENT` |
| `<input type=file>` | `onShowFileChooser` → SAF `ACTION_GET_CONTENT` |
| .npnp / .viewsb3 加密 | Java AES-256-GCM 逐字节复刻（PBKDF2 格式与桌面版一致） |

### Java 侧（`android/app/src/main/java/org/neowarp/android/`）

- `BridgeHub` — 中枢：窗口注册表、百余个 RPC method 分发、SAF 文件句柄与写流、
  SharedPreferences 设置、主题/语言广播、最近项目、CPU/内存统计、npnp/viewsb3 加密、
  Expands 扫描、编辑器"服务端请求"hub、局域网协作引擎（与桌面版协议互通）、
  SOLO 工程（舞台画面流/工具调用/自动持久化）、资产伺服（.br brotli 透传）与网络代理
- `NWActivity` — 窗口基类：WebView 配置（JS+DOM storage+多窗口+自动播放）、
  SAF 结果路由、返回键（含 WebView 历史回退与手势返回）、系统栏随主题切换、全面屏 cutout
- `WindowActivity` — 多窗口承载（编辑器/主页/SOLO/手机预览/图片编辑器/打包器等 40+ 种窗口类型）
- `MainActivity` — LAUNCHER 入口，承接系统"打开方式"传入的 .sb3，随即转入主页窗口
- `NeoWarpBridge` — 注入为 `window.NeoWarpAndroid` 的 JS 桥薄壳
- `BridgeWebViewClient` — 协议拦截：本地资产、SAF 流（`/__file/`）、代理（`/__fetch/`）、
  素材本地重定向、tw-* scheme 映射、外链交系统浏览器
- `BridgeWebChromeClient` — 文件选择器、JS 对话框、麦克风/摄像头授权、window.open 多窗口

### JS 侧（`bridge.js`）

复刻全部 24 个 preload 契约：`EditorPreload`（保存/打开/加密/写流/AI/协作接口）、
`HomePreload`、`PromptsPreload` 等。关键协议：

- 保存写流：接管 GUI 的 `postMessage({ipcStartWriteStream})` + MessageChannel
  `{write}/{finish}/{abort}` 协议 → Java SAF `OutputStream`
- 大文件：`uploadBytes()` 分块上传（512KB/chunk，base64）→ Java 加密/落盘
- 窗口类型 `WIN_TYPE` 由 URL 判定（`/editor/**` → editor，`?nwwin=solo` → solo）
- 编辑器内嵌页浮窗代理模式：AI 助手/待办/项目分析/任务管理/协作不再弹独立 Activity，
  而是编辑器内的 iframe 浮层。iframe 中的 bridge.js 以 `?__nwembed=1` 进入代理模式——
  `inv`/`hubRespond` 经 postMessage 交给编辑器宿主走真正的桥，结果回投再转发回 iframe；
  `theme-changed` / `locale-changed` / `collab-*` 事件按浮窗的 uiModule 映射转发。
  SOLO 与 AI 共用同一份 HTML，SOLO 走独立窗口不带该参数，完全不受影响。
- 竖屏样式：三段 CSS 前缀（P/P0/PV）统一注入 `#nw-portrait-css`，主题变量
  `--nw-*` 随 `data-nw-ui="light/dark"` 切换；横屏不套用竖屏规则，仅保留
  原版 UI 的触屏补丁（nw-landscape 前缀）与 NeoWarp 自有浮窗样式（PX 前缀）
- i18n：`www/l10n/<locale>.json` 由 `src-main/l10n` 扁平化生成，Java 侧按应用语言
  （未设置时跟随系统）加载后随 `settingsInit` 下发

## Android 窗口形态

| 窗口 | 呈现方式 |
| --- | --- |
| 主页 home | 全屏铺满（含状态栏/导航栏区域），内容按安全区避让 |
| 编辑器 editor | 独立 Activity 全屏；竖屏重排布局，横屏恢复原版桌面 UI |
| AI 助手 / 待办清单 / 项目分析 / 任务管理器 / 发起·加入协作 | **编辑器内嵌浮窗**（iframe，标题栏可拖动、右下角缩放、点击置顶，主题/语言跟随全局） |
| SOLO | 全屏独立窗口（主页入口），AI 工具对工程的改动自动回写原 sb3 |
| 手机预览 | 窗口可打开，投屏功能暂不可用（见下表） |
| 图片编辑器 | 全屏 + 竖屏适配样式 |

## 竖屏编辑器 UI

- 智能舞台预览：点击 X/Y/大小/方向输入框弹出，按 vm 舞台真实比例渲染（非固定 4:3），
  输入框聚焦或按住"眼睛"按钮时显示
- X/Y/大小调节：参考"方向"的弹出式横向滑动轴（非线性变速、松手回中），大小最小值 1
- 书包：竖屏下支持拖入/取出
- 协作工具栏：仅显示"协作中"状态按钮，点击打开编辑器内协作浮窗（完整复刻独立协作窗：
  房间信息、成员管理、结束协作、消息合并、字数统计，支持拖动/缩放）
- 设置页：系统手势返回优先回设置目录而非关闭；搜索覆盖到具体配置项

## 横屏编辑器 UI

- 方向判定用物理视口尺寸（visualViewport × scale），不随软键盘弹出误判横竖屏
- 横屏不套用任何竖屏改造，完全恢复 Scratch 原版桌面 UI；竖屏 JS 写入的内联
  定位/隐藏（查找框、二级菜单、下拉箭头等）在进入横屏时由 `restoreNativeUi()`
  统一还原，原版 UI 零残留
- 手机横屏可视区域通常小于原版 UI 的最小设计尺寸（1024×640）：此时把 viewport
  切成「虚拟桌面视口」（scale = min(1, 宽/1024, 高/640)），原版桌面 UI 等比
  缩放铺满横屏，布局/事件坐标/Blockly 落点仍在同一虚拟坐标系内工作；平板、
  折叠屏展开等大横屏直接用普通视口
- 原版 UI 的触屏适配照常生效：二级菜单点开（nw-touch）、角色列表长按拖动、
  横竖短边刘海避让（safe-area）；NeoWarp 自有浮窗（AI/待办/项目分析/协作）
  两方向共用同一套样式
- 竖屏专属能力在横屏自动禁用：智能舞台预览、属性滑动轴、底栏添加按钮、
  舞台胶囊按钮、排列方式（horizontal/vertical）等；转回竖屏自动恢复
- 旋转链路：Manifest `configChanges` 不重建 Activity，`onConfigurationChanged`
  触发 WebView 重排并派发 resize/orientationchange，bridge.js 状态机按新
  视口切换 UI；软键盘在横屏虚拟桌面下只滚动焦点控件入视野（landscapeKeyboardFix），
  不重排布局

## 构建

```bash
# 一键构建：同步 www/ → assets，Gradle assembleDebug，zipalign + debug 签名
./build-apk.sh
# 产物：/workspace/NeoWarp-<versionName>-release.apk（版本号读自 android/app/build.gradle）

# 环境要求：JDK 17 + Android SDK 34（脚本内 ANDROID_HOME=/opt/android-sdk、Gradle 8.7，
# 本机路径不同时改脚本头部的 BT/ANDROID_HOME 即可）

# 从桌面版产物重新生成 www/（产物已随仓库提交，一般无需重跑）
python3 prepare-www.py
```

## CI

`.github/workflows/android-build.yml`：推送到 `main`（或 PR / 手动 workflow_dispatch）
自动构建 debug APK 并上传 artifact。仓库已包含 `www/`，直接使用。

## 与桌面版的行为差异（优雅降级）

| 功能 | 桌面版 | Android 版 |
| --- | --- | --- |
| 另存为 / 打开 / 导出 sb3 | 系统对话框 | SAF 系统对话框 ✓ |
| .npnp 加密保存 / .viewsb3 只读工程 | ✓ | ✓（格式逐字节兼容） |
| 素材库离线命中 | ✓ | ✓（md5ext 本地重定向） |
| 本地扩展（Expands） | ✓ | ✓（assets 扫描 `// ID:` 头） |
| 麦克风 / 摄像头扩展 | ✓ | ✓（系统权限） |
| 多窗口（AI 助手/打包器/任务管理器…） | BrowserWindow | 独立 Activity ✓ |
| 编辑器内工具浮窗 | 无（桌面无需） | ✓（AI/待办/项目分析/任务管理/协作） |
| 局域网多人协作 | ✓（协议 v3） | ✓（协议 v3：PBKDF2 + 会话密钥帧签名；编辑器内浮窗发起/加入） |
| SOLO 工程后台宿主 | ✓ | ✓（全屏 SOLO 窗口，AI 改动自动回写 sb3） |
| 手机预览（二维码投屏） | ✓ | 入口保留，投屏暂不可用 |
| 网页搜索（AI 助手内置） | ✓ | 暂不可用 |
| 内置更新检查 / 更新日志 | 已移除（12-18 同步） | 已移除（与桌面版一致） |

其余功能（编辑器、扩展加载、打包器导出、任务管理器、桌面设置、最近项目、
主题跟随系统深色模式等）与桌面版一致。
