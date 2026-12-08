package org.neowarp.android;

import android.net.Uri;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;

/**
 * NeoWarp 多设备协同「接续」引擎（手机端）。
 *
 * 协议：NeoWarp 多设备协同「接续」协议 v1（桌面端 handoff-server.js）。
 * 全部传输走 Java（大文件流式，不经过 WebView 内存），进度通过 BridgeHub
 * notifyWindows 推送到 handoff 窗口（__nw.evt('handoff','handoff-status',…)）。
 *
 * 两个方向：
 *  - startSend     手机 → 电脑（receive）：SAF 源文件流式分片上传，断点续传 + SHA-256
 *  - startDownload 电脑 → 手机（send）：GET /project 流式下载落盘，Range 续传 + SHA-256 校验
 *
 * 状态机 stage：idle / connecting / waiting / uploading / downloading /
 * verifying / done / error / cancelled
 */
public final class HandoffEngine {

    private static final String TAG = "NeoWarpHandoff";
    /** 上传分片大小（8MB，协议建议 4-16MB） */
    private static final int CHUNK = 8 * 1024 * 1024;
    /** 轮询确认间隔 ms */
    private static final int POLL_INTERVAL = 800;
    /** 确认框最长等待（桌面端 2 分钟超时） */
    private static final long POLL_MAX_MS = 130_000;
    /** 分片上传失败重试次数 */
    private static final int CHUNK_RETRIES = 3;

    private static volatile Session session;

    public static final class Session {
        public String baseUrl;
        public String token;
        public String mode;
        public String offerId;
        public String fileName;
        public String kind;
        public long sizeBytes;
        public String sha256;
        public Uri sourceUri;      // receive：SAF 源
        public String localPath;   // send：下载落盘路径
        public volatile boolean cancel;
        public volatile String stage = "idle";
        public volatile long received;
        public String error;

        Session(String baseUrl, String token, String mode) {
            this.baseUrl = baseUrl;
            this.token = token;
            this.mode = mode;
        }
    }

    private HandoffEngine() {}

    public static Session current() {
        return session;
    }

    /** 用户主动取消（终止当前任务；receive 方向会 DELETE offer 释放桌面名额） */
    public static void cancel() {
        Session s = session;
        if (s != null) s.cancel = true;
    }

    /** 进度推送（JSON 字符串已就绪，直接进 __nw.evt） */
    public interface Sink {
        void push(String stage, String message, long received, long total, String extraJson);
    }

    private static Sink sink;

    public static void setSink(Sink s) {
        sink = s;
    }

    private static void push(String stage, String message, long received, long total) {
        Session s = session;
        if (s != null) {
            s.stage = stage;
            s.received = received;
        }
        Sink k = sink;
        if (k != null) k.push(stage, message, received, total, "{}");
    }

    /** 带附加载荷的推送（done 状态携带落盘路径/类型/文件名） */
    private static void pushExtra(String stage, String message, long received, long total, String extraJson) {
        Session s = session;
        if (s != null) {
            s.stage = stage;
            s.received = received;
        }
        Sink k = sink;
        if (k != null) k.push(stage, message, received, total, extraJson == null ? "{}" : extraJson);
    }

    private static void pushError(String message) {
        Session s = session;
        if (s != null) {
            s.stage = "error";
            s.error = message;
        }
        Sink k = sink;
        if (k != null) k.push("error", message, 0, 0, "{}");
    }

    /* ==================== 二维码解析与 /info ==================== */

    /** 解析二维码 URL：http + /v1/handoff + token。返回 {ok, baseUrl, token} 或 {ok:false, error} */
    public static JSONObject parseQrUrl(String url) {
        JSONObject out = new JSONObject();
        try {
            URL u = new URL(url.trim());
            String proto = u.getProtocol();
            String path = u.getPath() == null ? "" : u.getPath();
            String token = u.getQuery() == null ? "" : u.getQuery();
            if (!"http".equals(proto)) {
                return out.put("ok", false).put("error", "二维码不是 http 链接");
            }
            if (!path.startsWith("/v1/handoff")) {
                return out.put("ok", false).put("error", "二维码不是 NeoWarp 接续链接");
            }
            // token 可能混有其它参数，取 token= 后的第一个 & 前段
            String t = token;
            int ti = t.indexOf("token=");
            if (ti < 0) {
                return out.put("ok", false).put("error", "二维码缺少会话令牌");
            }
            t = t.substring(ti + 6);
            int amp = t.indexOf('&');
            if (amp >= 0) t = t.substring(0, amp);
            if (t.isEmpty()) {
                return out.put("ok", false).put("error", "二维码缺少会话令牌");
            }
            int port = u.getPort();
            String base = "http://" + u.getHost() + (port > 0 ? ":" + port : "");
            return out.put("ok", true).put("baseUrl", base).put("token", t);
        } catch (Exception e) {
            try {
                return out.put("ok", false).put("error", "二维码无法解析：" + e.getMessage());
            } catch (Exception ignored) {}
            return out;
        }
    }

    /** GET /v1/handoff/info（同步；网络线程调用）。返回原始 JSON 或抛异常。 */
    public static JSONObject fetchInfo(String baseUrl, String token) throws Exception {
        HttpURLConnection c = open(baseUrl + "/v1/handoff/info", token, "GET", 5000, 5000);
        try {
            int code = c.getResponseCode();
            String body = readAll(c);
            JSONObject o = new JSONObject(body);
            if (code != 200) throwHandoffError(code, o);
            return o;
        } finally {
            c.disconnect();
        }
    }

    /* ==================== 手机 → 电脑（receive） ==================== */

    /**
     * 上传任务（后台线程调用）。
     *
     * @param resolver ContentResolver（读 SAF 源文件）
     * @param source   源文件（SAF 或本地 file://）
     * @param fileName 建议文件名
     * @param kind     "scratch" | "extension"
     * @param onOpen   收尾回调（completed 后在主线程执行；可为 null）
     */
    public static void startSend(final android.content.ContentResolver resolver,
                                 final Uri source,
                                 final String fileName,
                                 final String kind,
                                 final String baseUrl,
                                 final String token,
                                 final Runnable onOpen) {
        final Session s = new Session(baseUrl, token, "receive");
        s.fileName = fileName;
        s.kind = kind;
        s.sourceUri = source;
        session = s;
        s.cancel = false;

        new Thread(() -> {
            try {
                push("connecting", "连接电脑…", 0, 0);
                // 1) 流式读源文件 + 计算整文件 SHA-256
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                long total = 0;
                InputStream in = resolver.openInputStream(source);
                if (in == null) throw new Exception("无法读取所选文件");
                byte[] buf = new byte[64 * 1024];
                try {
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        if (s.cancel) throw new CancelledException();
                        md.update(buf, 0, n);
                        total += n;
                    }
                } finally {
                    try { in.close(); } catch (Exception ignored) {}
                }
                byte[] digest = md.digest();
                StringBuilder hex = new StringBuilder();
                for (byte b : digest) hex.append(String.format(Locale.ROOT, "%02x", b));
                s.sizeBytes = total;
                s.sha256 = hex.toString();
                Log.i(TAG, "源文件 " + total + " 字节 sha256=" + s.sha256);

                // 2) POST /offers
                push("waiting", "发起接续请求…", 0, total);
                JSONObject offerBody = new JSONObject()
                        .put("fileName", fileName)
                        .put("kind", kind)
                        .put("sizeBytes", total)
                        .put("sha256", s.sha256);
                HttpURLConnection c = open(baseUrl + "/v1/handoff/offers", token, "POST", 10_000, 10_000);
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                OutputStream os = c.getOutputStream();
                os.write(offerBody.toString().getBytes("UTF-8"));
                os.close();
                int code = c.getResponseCode();
                String body = readAll(c);
                c.disconnect();
                if (code != 200) throwHandoffError(code, new JSONObject(body));
                JSONObject offer = new JSONObject(body).getJSONObject("offer");
                s.offerId = offer.getString("id");
                Log.i(TAG, "offer id=" + s.offerId);

                // 3) 轮询确认（含断连后查询已收字节）
                long deadline = System.currentTimeMillis() + POLL_MAX_MS;
                while (true) {
                    if (s.cancel) throw new CancelledException();
                    if (System.currentTimeMillis() > deadline) {
                        throw new Exception("电脑端确认超时，请重试");
                    }
                    Thread.sleep(POLL_INTERVAL);
                    HttpURLConnection pc = open(baseUrl + "/v1/handoff/offers/" + s.offerId, token, "GET", 5000, 5000);
                    int pcode = pc.getResponseCode();
                    String pbody = readAll(pc);
                    pc.disconnect();
                    JSONObject po = new JSONObject(pbody);
                    if (pcode != 200) throwHandoffError(pcode, po);
                    String status = po.getJSONObject("offer").getString("status");
                    long received = po.getJSONObject("offer").optLong("receivedBytes", 0);
                    if ("approved".equals(status)) {
                        push("uploading", "开始上传…", received, total);
                        break;
                    }
                    if ("denied".equals(status)) {
                        throw new Exception("电脑拒绝了接续请求（60 秒冷却后可重试）");
                    }
                    if ("failed".equals(status)) {
                        throw new Exception("电脑端接收失败，请重新发起");
                    }
                    if ("expired".equals(status)) {
                        throw new Exception("电脑端确认超时，请重试");
                    }
                }

                // 4) 分片上传（断点续传）
                InputStream src = resolver.openInputStream(source);
                if (src == null) throw new Exception("无法读取所选文件");
                long sent = 0;
                int round = 0;
                try {
                    while (sent < total) {
                        if (s.cancel) throw new CancelledException();
                        long end = Math.min(sent + CHUNK, total) - 1;
                        int len = (int) (end - sent + 1);
                        byte[] chunk = new byte[len];
                        int off = 0;
                        while (off < len) {
                            int n = src.read(chunk, off, len - off);
                            if (n < 0) break;
                            off += n;
                        }
                        boolean okPiece = false;
                        Exception lastErr = null;
                        for (int retry = 0; retry < CHUNK_RETRIES && !okPiece; retry++) {
                            if (s.cancel) throw new CancelledException();
                            try {
                                HttpURLConnection uc = open(baseUrl + "/v1/handoff/offers/" + s.offerId + "/file",
                                        token, "PUT", 15_000, 60_000);
                                uc.setDoOutput(true);
                                uc.setFixedLengthStreamingMode(len);
                                uc.setRequestProperty("Content-Type", "application/octet-stream");
                                uc.setRequestProperty("Content-Range",
                                        "bytes " + sent + "-" + end + "/" + total);
                                uc.setRequestProperty("X-File-Sha256", s.sha256);
                                OutputStream uo = uc.getOutputStream();
                                uo.write(chunk, 0, len);
                                uo.close();
                                int ucode = uc.getResponseCode();
                                String ubody = readAll(uc);
                                uc.disconnect();
                                JSONObject uo2 = new JSONObject(ubody);
                                if (ucode == 200) {
                                    sent = uo2.optLong("receivedBytes", end + 1);
                                    // 桌面已收字节为准（可能已被续传覆盖推进）
                                    if (sent >= total) {
                                        boolean completed = uo2.optBoolean("completed", sent >= total);
                                        if (completed) {
                                            okPiece = true;
                                            push("verifying", "校验完整性…", total, total);
                                            break;
                                        }
                                    }
                                    push("uploading", "上传中…", Math.min(sent, total), total);
                                    okPiece = true;
                                } else if (ucode == 409 && "offset_mismatch".equals(uo2.optJSONObject("error") == null ? "" : uo2.optJSONObject("error").optString("code"))) {
                                    long rb = uo2.optLong("receivedBytes", 0);
                                    sent = rb;
                                    // 对位后重读源流
                                    try { src.close(); } catch (Exception ignored) {}
                                    src = resolver.openInputStream(source);
                                    skipFully(src, sent);
                                    okPiece = true; // 跳出重试循环继续 while
                                } else {
                                    throwHandoffError(ucode, uo2);
                                }
                            } catch (CancelledException ce) {
                                throw ce;
                            } catch (Exception e) {
                                lastErr = e;
                                Log.w(TAG, "分片失败（第 " + (retry + 1) + " 次）", e);
                                // 断连恢复：查桌面已收字节，从断点续传
                                Thread.sleep(1200);
                                try {
                                    HttpURLConnection pc = open(baseUrl + "/v1/handoff/offers/" + s.offerId, token, "GET", 5000, 5000);
                                    int pcode = pc.getResponseCode();
                                    String pbody = readAll(pc);
                                    pc.disconnect();
                                    JSONObject po = new JSONObject(pbody);
                                    if (pcode != 200) throwHandoffError(pcode, po);
                                    String st = po.getJSONObject("offer").getString("status");
                                    long rb = po.getJSONObject("offer").optLong("receivedBytes", 0);
                                    if ("approved".equals(st) && rb != sent) {
                                        sent = rb;
                                        try { src.close(); } catch (Exception ignored) {}
                                        src = resolver.openInputStream(source);
                                        skipFully(src, sent);
                                    } else if (!"approved".equals(st)) {
                                        throwHandoffError(pcode, po);
                                    }
                                } catch (CancelledException ce) {
                                    throw ce;
                                } catch (Exception e2) {
                                    Log.w(TAG, "续传对位失败", e2);
                                }
                                push("uploading", "网络不稳定，从断点继续…", sent, total);
                            }
                        }
                        if (!okPiece) {
                            throw new Exception("上传失败：" + (lastErr == null ? "网络异常" : lastErr.getMessage()));
                        }
                        if (sent >= total) break;
                    }
                } finally {
                    try { src.close(); } catch (Exception ignored) {}
                }
                try {
                    pushExtra("done", "已发送到电脑：" + fileName, total, total,
                            new JSONObject().put("kind", kind).put("name", fileName).toString());
                } catch (Exception ignored) {}
            } catch (CancelledException e) {
                // 主动取消：DELETE offer 释放桌面名额
                Session cs = session;
                if (cs != null && cs.offerId != null) {
                    try {
                        HttpURLConnection c = open(cs.baseUrl + "/v1/handoff/offers/" + cs.offerId, cs.token, "DELETE", 5000, 5000);
                        c.getResponseCode();
                        c.disconnect();
                    } catch (Exception ignored) {}
                }
                push("cancelled", "已取消接续", 0, 0);
            } catch (HandoffProtocolException e) {
                pushError(e.getMessage());
            } catch (Exception e) {
                Log.e(TAG, "send failed", e);
                pushError("接续失败：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
            }
        }, "handoff-send").start();
    }

    /* ==================== 电脑 → 手机（send） ==================== */

    /**
     * 下载任务（后台线程调用）。落盘到 destDir，文件名取自响应头。
     *
     * @param onDone 完成回调（主线程外执行）：参数为落盘文件
     */
    public static void startDownload(final BridgeHub hub,
                                     final String baseUrl,
                                     final String token,
                                     final File destDir) {
        final Session s = new Session(baseUrl, token, "send");
        session = s;
        s.cancel = false;

        new Thread(() -> {
            try {
                push("connecting", "连接电脑…", 0, 0);
                File dest = null;
                String kind = "scratch";
                String expectSha = null;
                long total = -1;
                // 断点续传：.part 文件已写字节数
                File part = null;
                long have = 0;
                int attempts = 0;
                while (attempts < 5) {
                    attempts++;
                    if (s.cancel) throw new CancelledException();
                    HttpURLConnection c = open(baseUrl + "/v1/handoff/project", token, "GET", 15_000, 60_000);
                    if (have > 0) {
                        c.setRequestProperty("Range", "bytes=" + have + "-");
                    }
                    int code = c.getResponseCode();
                    if (code == 403) {
                        // download_denied：桌面端弹确认框被拒，提示用户
                        c.disconnect();
                        throw new Exception("电脑拒绝了下载，请在电脑端点「允许下载」后重试");
                    }
                    if (code != 200 && code != 206) {
                        String body = readAll(c);
                        c.disconnect();
                        throwHandoffError(code, body.isEmpty() ? new JSONObject() : new JSONObject(body));
                    }
                    kind = header(c, "X-NeoWarp-Kind", kind);
                    expectSha = header(c, "X-NeoWarp-Sha256", null);
                    String encName = header(c, "X-NeoWarp-File-Name", null);
                    total = -1;
                    try { total = Long.parseLong(header(c, "X-NeoWarp-Size", "-1")); } catch (Exception ignored) {}
                    String disp = header(c, "Content-Disposition", null);
                    if (total <= 0) {
                        String cl = header(c, "Content-Length", null);
                        try { total = Long.parseLong(cl); } catch (Exception ignored) {}
                    }
                    if (code == 206) {
                        String crange = header(c, "Content-Range", null);
                        if (crange != null && crange.contains("/")) {
                            try { total = Long.parseLong(crange.substring(crange.lastIndexOf('/') + 1)); } catch (Exception ignored) {}
                        }
                    }
                    String name = encName != null ? java.net.URLDecoder.decode(encName, "UTF-8")
                            : extractName(disp);
                    if (name == null || name.isEmpty()) name = "handoff.sb3";
                    s.fileName = name;
                    s.kind = kind;
                    s.sizeBytes = total;
                    s.sha256 = expectSha;
                    if (dest == null) {
                        destDir.mkdirs();
                        dest = new File(destDir, name);
                        s.localPath = dest.getAbsolutePath();
                        part = new File(destDir, name + ".part");
                    }
                    // 206 起点 = part 现有长度
                    if (code == 206 && part.exists() && have == 0) have = part.length();

                    MessageDigest md = MessageDigest.getInstance("SHA-256");
                    InputStream in = c.getInputStream();
                    FileOutputStream fo = new FileOutputStream(part, code == 206 && part.exists());
                    if (code == 206 && have > 0) {
                        // 续传：先把已收部分喂进摘要
                        java.io.FileInputStream fi = new java.io.FileInputStream(part);
                        byte[] rb = new byte[64 * 1024];
                        int rn;
                        while ((rn = fi.read(rb)) > 0) md.update(rb, 0, rn);
                        fi.close();
                    }
                    have = code == 206 ? have : 0;
                    byte[] buf = new byte[64 * 1024];
                    long read = have;
                    int lastPct = -1;
                    try {
                        int n;
                        while ((n = in.read(buf)) > 0) {
                            if (s.cancel) throw new CancelledException();
                            fo.write(buf, 0, n);
                            md.update(buf, 0, n);
                            read += n;
                            have = read;
                            int pct = total > 0 ? (int) (read * 100 / total) : 0;
                            if (pct != lastPct) {
                                lastPct = pct;
                                push("downloading", "下载中…", read, total > 0 ? total : read);
                            }
                        }
                    } finally {
                        try { fo.close(); } catch (Exception ignored) {}
                        try { in.close(); } catch (Exception ignored) {}
                    }
                    c.disconnect();

                    if (total > 0 && read < total) {
                        // 连接中断：part 保留，外层 while 重新 Range 续传
                        push("downloading", "网络中断，从断点继续…", read, total);
                        continue;
                    }
                    // 下载完成：SHA-256 校验
                    push("verifying", "校验完整性…", read, total);
                    byte[] digest = md.digest();
                    StringBuilder hex = new StringBuilder();
                    for (byte b : digest) hex.append(String.format(Locale.ROOT, "%02x", b));
                    if (expectSha != null && !expectSha.equalsIgnoreCase(hex.toString())) {
                        // 校验失败：丢弃重来
                        Log.w(TAG, "下载 SHA-256 不符，丢弃重下");
                        if (part.exists()) part.delete();
                        have = 0;
                        push("downloading", "校验不符，重新下载…", 0, total);
                        continue;
                    }
                    // 落盘为最终文件名
                    if (dest.exists()) dest.delete();
                    if (!part.renameTo(dest)) {
                        throw new Exception("保存文件失败");
                    }
                    s.localPath = dest.getAbsolutePath();
                    try {
                        pushExtra("done", "已保存：" + name, total, total,
                                new JSONObject()
                                        .put("path", s.localPath)
                                        .put("kind", kind)
                                        .put("name", name)
                                        .toString());
                    } catch (Exception ignored) {}
                    return;
                }
                throw new Exception("下载重试次数过多，请检查网络后重试");
            } catch (CancelledException e) {
                push("cancelled", "已取消接续", 0, 0);
            } catch (Exception e) {
                Log.e(TAG, "download failed", e);
                pushError("接续失败：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
            }
        }, "handoff-download").start();
    }

    /* ==================== 工具 ==================== */

    static final class CancelledException extends Exception {}

    static final class HandoffProtocolException extends Exception {
        HandoffProtocolException(String msg) { super(msg); }
    }

    private static HttpURLConnection open(String url, String token, String method, int connTimeout, int readTimeout) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setRequestMethod(method);
        c.setConnectTimeout(connTimeout);
        c.setReadTimeout(readTimeout);
        c.setUseCaches(false);
        c.setRequestProperty("Authorization", "Bearer " + token);
        c.setRequestProperty("X-Handoff-Token", token);
        c.setRequestProperty("X-NeoWarp-Client", "NeoWarpMobile/" + BuildVersionName());
        return c;
    }

    private static String BuildVersionName() {
        try {
            return android.os.Build.VERSION.RELEASE != null ? "1.0" : "1.0";
        } catch (Exception e) {
            return "1.0";
        }
    }

    private static String readAll(HttpURLConnection c) throws Exception {
        InputStream in = null;
        try {
            in = c.getErrorStream() != null && c.getResponseCode() >= 400 ? c.getErrorStream() : c.getInputStream();
        } catch (Exception e) {
            try { in = c.getErrorStream(); } catch (Exception ignored) {}
        }
        if (in == null) return "";
        java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        try {
            while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
        } catch (Exception ignored) {}
        try { in.close(); } catch (Exception ignored) {}
        return bo.toString("UTF-8");
    }

    private static String header(HttpURLConnection c, String name, String def) {
        String v = c.getHeaderField(name);
        return v == null || v.isEmpty() ? def : v;
    }

    private static void skipFully(InputStream in, long count) throws Exception {
        long skipped = 0;
        while (skipped < count) {
            long n = in.skip(count - skipped);
            if (n <= 0) {
                if (in.read() < 0) break;
                skipped += 1;
            } else {
                skipped += n;
            }
        }
    }

    private static String extractName(String disposition) {
        if (disposition == null) return null;
        int i = disposition.indexOf("filename*=");
        if (i >= 0) {
            String v = disposition.substring(i + 10);
            int q = v.indexOf('\'');
            if (q >= 0) v = v.substring(v.indexOf('\'', q + 1) + 1);
            try { return java.net.URLDecoder.decode(v.replace("\"", ""), "UTF-8"); } catch (Exception ignored) {}
        }
        i = disposition.indexOf("filename=");
        if (i >= 0) {
            String v = disposition.substring(i + 9).replace("\"", "");
            int semi = v.indexOf(';');
            if (semi >= 0) v = v.substring(0, semi);
            try { return java.net.URLDecoder.decode(v.trim(), "UTF-8"); } catch (Exception ignored) {}
        }
        return null;
    }

    /** 统一把协议错误转成中文异常 */
    private static void throwHandoffError(int code, JSONObject body) throws Exception {
        String msg = null;
        try {
            msg = body.getJSONObject("error").optString("message", null);
        } catch (Exception ignored) {}
        if (msg == null || msg.isEmpty()) msg = "电脑端返回错误（HTTP " + code + "）";
        throw new HandoffProtocolException(msg);
    }
}
