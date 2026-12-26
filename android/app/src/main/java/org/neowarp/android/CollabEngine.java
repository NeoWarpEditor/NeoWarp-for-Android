package org.neowarp.android;

import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.ByteBuffer;
import java.nio.channels.SelectionKey;
import java.nio.channels.Selector;
import java.nio.channels.SocketChannel;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.zip.Inflater;

import javax.crypto.Mac;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * NeoWarp 协作协议引擎（纯 Java，兼容桌面版 collaboration-server.js /
 * collaboration-project-payload.js / collaboration-project-policy.js /
 * windows/collaboration.js）。
 *
 * <p><b>所有 callback 均在网络线程调用，调用方需自行切 UI 线程。</b>
 * 本项目约定由 BridgeHub 包装 callback（其内部 evaluateJs 已自动切主线程），
 * 协议引擎本身只做网络 I/O 和调用 callback，不直接触碰任何 UI。</p>
 *
 * <p>仅依赖 JDK/Android 标准库；Java 8 语法。Host 作为 WebSocket 服务端，
 * Join 作为 WebSocket 客户端，二者在同一 TCP 端口上还提供 HTTP GET /discover。</p>
 */
public class CollabEngine {

    // ---- 认证常量（对齐 collaboration-server.js v3 / collaboration.js v3）----
    public static final int AUTH_PROTOCOL_VERSION = 3;
    public static final int AUTH_KDF_ITERATIONS = 210000;
    public static final int AUTH_NONCE_BYTES = 32;
    public static final int AUTH_SALT_BYTES = 16;
    public static final long AUTH_CHALLENGE_TTL_MS = 15000;
    private static final int AUTH_MAX_INIT_PER_CONNECTION = 10;
    private static final int AUTH_MAX_TRIES_PER_CONNECTION = 3;
    private static final int AUTH_MAX_FAILURES_PER_IP = 5;
    private static final long AUTH_IP_BLOCK_MS = 60000;
    private static final long AUTH_FAILURE_DELAY_MS = 400;
    // v3 协议常量（连接/限流/密码）
    private static final int MIN_PASSWORD_LENGTH = 8;
    private static final int MAX_PASSWORD_LENGTH = 128;
    private static final int MAX_CONNECTIONS = 64;
    private static final int MAX_CONNECTIONS_PER_IP = 16;
    private static final int MAX_UNAUTHENTICATED_CONNECTIONS = 32;
    private static final int MAX_UNAUTHENTICATED_BUFFER_BYTES = 16 * 1024;
    private static final long DISCOVER_RATE_WINDOW_MS = 60 * 1000;
    private static final int DISCOVER_RATE_MAX = 60;
    public static final String AUTH_INCOMPATIBLE_ERROR = "认证协议不兼容，请升级 NeoWarp";

    public static final String MAGIC_STRING = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

    // ---- WebSocket 操作码（对齐 server.js:26-32）----
    public static final int OPCODE_CONT = 0x0;
    public static final int OPCODE_TEXT = 0x1;
    public static final int OPCODE_BINARY = 0x2;
    public static final int OPCODE_CLOSE = 0x8;
    public static final int OPCODE_PING = 0x9;
    public static final int OPCODE_PONG = 0xA;

    // ---- sb3 载荷限制（对齐 payload.js:14-19）----
    public static final int MAX_PROJECT_JSON_BYTES = 32 * 1024 * 1024;
    public static final int MAX_PAYLOAD_TEXT_LENGTH = 96 * 1024 * 1024;
    private static final long ZIP_EOCD_SIGNATURE = 0x06054b50L;
    private static final long ZIP_CENTRAL_SIGNATURE = 0x02014b50L;
    private static final long ZIP_LOCAL_SIGNATURE = 0x04034b50L;
    private static final String ZIP_ENTRY_NAME = "project.json";

    private static final SecureRandom RNG = new SecureRandom();
    private static final char[] HEX = "0123456789abcdef".toCharArray();

    private CollabEngine() {
    }

    // ====================================================================
    // 1. WebSocket 帧编解码
    // ====================================================================

    /** 一帧 WebSocket 数据。payload 已解掩码；bytesRead 为从缓冲区起点消费的字节数。 */
    public static final class Frame {
        public final boolean fin;
        public final int opcode;
        public final byte[] payload;
        public final int bytesRead;

        Frame(boolean fin, int opcode, byte[] payload, int bytesRead) {
            this.fin = fin;
            this.opcode = opcode;
            this.payload = payload;
            this.bytesRead = bytesRead;
        }
    }

    /**
     * 解析服务端视角的入站帧（客户端帧带 mask，需解掩码）。
     * 对齐 server.js:364-414。返回 null 表示帧尚不完整。
     */
    public static Frame parseFrame(byte[] buffer, int len) {
        return parseFrame(buffer, 0, len);
    }

    /** 带起始偏移的内部版本，避免大帧反复拷贝。 */
    private static Frame parseFrame(byte[] buffer, int offset, int len) {
        if (buffer == null || len < 2 || offset < 0 || offset + len > buffer.length) return null;

        int b0 = buffer[offset] & 0xff;
        int b1 = buffer[offset + 1] & 0xff;
        boolean fin = (b0 & 0x80) != 0;
        int opcode = b0 & 0x0f;
        boolean masked = (b1 & 0x80) != 0;
        long payloadLength = b1 & 0x7f;

        int pos = offset + 2;
        if (payloadLength == 126) {
            if (len < 4) return null;
            payloadLength = ((long) (buffer[offset + 2] & 0xff) << 8) | (buffer[offset + 3] & 0xff);
            pos = offset + 4;
        } else if (payloadLength == 127) {
            if (len < 10) return null;
            long high = 0;
            for (int i = 0; i < 4; i++) high = (high << 8) | (buffer[offset + 2 + i] & 0xff);
            long low = 0;
            for (int i = 0; i < 4; i++) low = (low << 8) | (buffer[offset + 6 + i] & 0xff);
            payloadLength = (high << 32) | low; // 与 server.js 的 high*2^32+low 等价
            pos = offset + 10;
        }

        byte[] mask = null;
        if (masked) {
            if (len < (pos - offset) + 4) return null;
            mask = new byte[4];
            System.arraycopy(buffer, pos, mask, 0, 4);
            pos += 4;
        }

        if (payloadLength < 0 || payloadLength > Integer.MAX_VALUE) return null; // 防御超大帧
        int plen = (int) payloadLength;
        if (len - (pos - offset) < plen) return null;

        byte[] payload = new byte[plen];
        System.arraycopy(buffer, pos, payload, 0, plen);
        if (masked) {
            for (int i = 0; i < plen; i++) payload[i] ^= mask[i & 3];
        }

        return new Frame(fin, opcode, payload, (pos - offset) + plen);
    }

    /** 服务端发送帧：不掩码，长度 126/65535 分界。对齐 server.js:742-764。 */
    public static void sendFrame(OutputStream out, int opcode, byte[] payload) throws IOException {
        writeFrame(out, opcode, payload, null);
    }

    /** 客户端发送帧：带 4 字节随机掩码（Node ws 服务端强制要求客户端掩码）。 */
    public static void sendFrameMasked(OutputStream out, int opcode, byte[] payload) throws IOException {
        byte[] mask = new byte[4];
        RNG.nextBytes(mask);
        writeFrame(out, opcode, payload, mask);
    }

    private static void writeFrame(OutputStream out, int opcode, byte[] payload, byte[] mask) throws IOException {
        int n = payload.length;
        byte[] header;
        int hlen;
        if (n <= 125) {
            hlen = 2;
            header = new byte[2];
            header[1] = (byte) n;
        } else if (n <= 65535) {
            hlen = 4;
            header = new byte[4];
            header[1] = 126;
            header[2] = (byte) (n >>> 8);
            header[3] = (byte) n;
        } else {
            hlen = 10;
            header = new byte[10];
            header[1] = 127;
            header[6] = (byte) (n >>> 24);
            header[7] = (byte) (n >>> 16);
            header[8] = (byte) (n >>> 8);
            header[9] = (byte) n;
        }
        header[0] = (byte) (0x80 | opcode);
        if (mask != null) header[1] = (byte) (header[1] | 0x80);

        out.write(header);
        if (mask == null) {
            out.write(payload);
        } else {
            byte[] wire = new byte[n];
            for (int i = 0; i < n; i++) wire[i] = (byte) (payload[i] ^ mask[i & 3]);
            out.write(mask);
            out.write(wire);
        }
        out.flush();
    }

    /** 可增长的字节累加器，支持从头部消费，用于粘包/半包处理。 */
    private static final class ByteAccumulator {
        byte[] data = new byte[8192];
        int readPos = 0;
        int writePos = 0;

        void append(byte[] b, int off, int len) {
            if (len <= 0) return;
            if (writePos + len > data.length) {
                int size = writePos - readPos;
                if (readPos > 0 && size + len <= data.length) {
                    System.arraycopy(data, readPos, data, 0, size);
                    readPos = 0;
                    writePos = size;
                } else {
                    int cap = Math.max(data.length * 2, size + len);
                    byte[] nd = new byte[cap];
                    System.arraycopy(data, readPos, nd, 0, size);
                    data = nd;
                    readPos = 0;
                    writePos = size;
                }
            }
            System.arraycopy(b, off, data, writePos, len);
            writePos += len;
        }

        int size() {
            return writePos - readPos;
        }

        void consume(int n) {
            readPos += n;
            if (readPos == writePos) {
                readPos = 0;
                writePos = 0;
            }
        }
    }

    // ====================================================================
    // 2. 认证算法（PBKDF2-HMAC-SHA256 挑战-响应）
    // ====================================================================

    public static byte[] pbkdf2(String password, byte[] salt, int iterations) {
        try {
            PBEKeySpec spec = new PBEKeySpec(
                    (password == null ? "" : password).toCharArray(), salt, iterations, 256);
            try {
                SecretKeyFactory skf = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256");
                return skf.generateSecret(spec).getEncoded();
            } finally {
                spec.clearPassword();
            }
        } catch (Exception e) {
            return null;
        }
    }

    public static byte[] hmacSha256(byte[] key, byte[] data) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal(data);
        } catch (Exception e) {
            return null;
        }
    }

    /** hex(HMAC(PBKDF2(password, salt, iter), nonce))，对齐 collaboration.js:17-37。 */
    public static String computeProof(String password, byte[] salt, int iter, byte[] nonce) {
        byte[] key = pbkdf2(password, salt, iter);
        if (key == null) return null;
        byte[] mac = hmacSha256(key, nonce);
        return mac == null ? null : toHex(mac);
    }

    /** hex(HMAC(key, nonce || ":server"))，对齐 collaboration.js:41-46 / server.js:634。 */
    public static String computeServerProof(byte[] key, byte[] nonce) {
        byte[] suffix = ":server".getBytes(StandardCharsets.US_ASCII);
        byte[] data = new byte[nonce.length + suffix.length];
        System.arraycopy(nonce, 0, data, 0, nonce.length);
        System.arraycopy(suffix, 0, data, nonce.length, suffix.length);
        byte[] mac = hmacSha256(key, data);
        return mac == null ? null : toHex(mac);
    }

    public static boolean constantTimeEquals(byte[] a, byte[] b) {
        if (a == null || b == null || a.length != b.length) return false;
        int diff = 0;
        for (int i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
        return diff == 0;
    }

    public static String toHex(byte[] bytes) {
        if (bytes == null) return null;
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xff;
            out[i * 2] = HEX[v >>> 4];
            out[i * 2 + 1] = HEX[v & 0x0f];
        }
        return new String(out);
    }

    public static byte[] fromHex(String hex) {
        if (hex == null || (hex.length() & 1) != 0) return null;
        byte[] out = new byte[hex.length() / 2];
        for (int i = 0; i < out.length; i++) {
            int hi = Character.digit(hex.charAt(i * 2), 16);
            int lo = Character.digit(hex.charAt(i * 2 + 1), 16);
            if (hi < 0 || lo < 0) return null;
            out[i] = (byte) ((hi << 4) | lo);
        }
        return out;
    }

    private static boolean isHexOfLength(String s, int len) {
        if (s == null || s.length() != len) return false;
        for (int i = 0; i < len; i++) {
            if (Character.digit(s.charAt(i), 16) < 0) return false;
        }
        return true;
    }

    private static boolean isLowerHexOfLength(String s, int len) {
        if (s == null || s.length() != len) return false;
        for (int i = 0; i < len; i++) {
            char c = s.charAt(i);
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
        }
        return true;
    }

    // ====================================================================
    // 2.5 会话帧签名（v3：认证后所有消息 HMAC-SHA256(sessionKey, raw)）
    // ====================================================================

    /** sessionKey = HMAC-SHA256(key, nonce || ":session")，对齐 server.js deriveSessionKey。 */
    public static byte[] deriveSessionKey(byte[] key, byte[] nonce) {
        if (key == null || nonce == null) return null;
        byte[] suffix = ":session".getBytes(StandardCharsets.US_ASCII);
        byte[] data = new byte[nonce.length + suffix.length];
        System.arraycopy(nonce, 0, data, 0, nonce.length);
        System.arraycopy(suffix, 0, data, nonce.length, suffix.length);
        return hmacSha256(key, data);
    }

    /**
     * 将消息对象序列化（键保持插入顺序，数字/字符串转义对齐 JS JSON.stringify）
     * 并在末尾追加 ,"mac":"&lt;hex&gt;"}。返回 null 表示失败。
     */
    public static String signMessage(byte[] sessionKey, JSONObject message) {
        if (sessionKey == null || message == null) return null;
        String raw = jsStringify(message);
        byte[] mac = hmacSha256(sessionKey, raw.getBytes(StandardCharsets.UTF_8));
        if (mac == null) return null;
        return raw.substring(0, raw.length() - 1) + ",\"mac\":\"" + toHex(mac) + "\"}";
    }

    /**
     * 校验入站已签名消息（v3）。text 为收到的原始 JSON 文本。
     * 校验失败必须丢弃该消息（返回 false）。
     */
    public static boolean verifySignedMessage(byte[] sessionKey, JSONObject message, String text) {
        if (sessionKey == null || message == null) return false;
        Object macObj = message.opt("mac");
        if (!(macObj instanceof String)) return false;
        String mac = (String) macObj;
        if (!isHexOfLength(mac, 64)) return false;
        String raw = null;
        if (text != null) {
            String suffix = ",\"mac\":\"" + mac + "\"}";
            if (text.endsWith(suffix)) {
                raw = text.substring(0, text.length() - suffix.length()) + "}";
            }
        }
        if (raw == null) {
            // 兼容：原文字节可能与重新序列化不同（如有空白），按删 mac 后序列化还原
            JSONObject copy = new JSONObject();
            try {
                Iterator<String> it = message.keys();
                while (it.hasNext()) {
                    String k = it.next();
                    if ("mac".equals(k)) continue;
                    copy.put(k, message.opt(k));
                }
            } catch (JSONException e) {
                return false;
            }
            raw = jsStringify(copy);
        }
        byte[] expected = hmacSha256(sessionKey, raw.getBytes(StandardCharsets.UTF_8));
        if (expected == null) return false;
        return constantTimeEquals(fromHex(mac), expected);
    }

    /** JSON 序列化，与 JS JSON.stringify 的输出保持一致（键保留插入顺序）。 */
    public static String jsStringify(Object v) {
        StringBuilder sb = new StringBuilder();
        jsStringifyTo(sb, v);
        return sb.toString();
    }

    private static void jsStringifyTo(StringBuilder sb, Object v) {
        if (v == null || v == JSONObject.NULL) {
            sb.append("null");
        } else if (v instanceof String) {
            jsQuote(sb, (String) v);
        } else if (v instanceof Boolean) {
            sb.append(((Boolean) v) ? "true" : "false");
        } else if (v instanceof Number) {
            sb.append(jsNumber((Number) v));
        } else if (v instanceof JSONArray) {
            JSONArray a = (JSONArray) v;
            sb.append('[');
            for (int i = 0; i < a.length(); i++) {
                if (i > 0) sb.append(',');
                jsStringifyTo(sb, a.opt(i));
            }
            sb.append(']');
        } else if (v instanceof JSONObject) {
            JSONObject o = (JSONObject) v;
            sb.append('{');
            Iterator<String> it = o.keys();
            boolean first = true;
            while (it.hasNext()) {
                String k = it.next();
                if (!first) sb.append(',');
                first = false;
                jsQuote(sb, k);
                sb.append(':');
                jsStringifyTo(sb, o.opt(k));
            }
            sb.append('}');
        } else {
            jsQuote(sb, String.valueOf(v));
        }
    }

    /** ECMAScript Number -> JSON 文本（整数不带 .0，-0 输出 0，非有限数输出 null）。 */
    private static String jsNumber(Number n) {
        if (n instanceof Integer || n instanceof Long || n instanceof Short || n instanceof Byte) {
            return n.toString();
        }
        double d = n.doubleValue();
        if (Double.isNaN(d) || Double.isInfinite(d)) return "null";
        if (d == 0.0) return "0"; // 含 -0.0，JS JSON.stringify(-0) === "0"
        double abs = Math.abs(d);
        if (d == Math.rint(d) && abs < 9.007199254740992E15) {
            return Long.toString((long) d);
        }
        if (d == Math.rint(d) && abs < 1e21) {
            return new java.math.BigDecimal(d).toPlainString();
        }
        String s = Double.toString(d).replace('E', 'e');
        int e = s.indexOf('e');
        if (e >= 0) {
            String mant = s.substring(0, e);
            if (mant.endsWith(".0")) mant = mant.substring(0, mant.length() - 2);
            String exp = s.substring(e + 1);
            if (!exp.startsWith("-") && !exp.startsWith("+")) exp = "+" + exp;
            s = mant + "e" + exp;
        }
        return s;
    }

    /** JS JSON.stringify 字符串转义规则（不转义 / 与非 ASCII；控制字符用 Unicode 转义）。 */
    private static void jsQuote(StringBuilder sb, String s) {
        sb.append('"');
        int start = 0;
        int n = s.length();
        for (int i = 0; i < n; i++) {
            char c = s.charAt(i);
            boolean escape = c == '"' || c == '\\' || c < 0x20
                    || Character.isHighSurrogate(c) || Character.isLowSurrogate(c);
            if (!escape) continue;
            if (i > start) sb.append(s, start, i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\b': sb.append("\\b"); break;
                case '\f': sb.append("\\f"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20) {
                        appendUnicodeEscape(sb, c);
                    } else if (Character.isHighSurrogate(c)) {
                        if (i + 1 < n && Character.isLowSurrogate(s.charAt(i + 1))) {
                            sb.append(c).append(s.charAt(i + 1));
                            i++;
                        } else {
                            appendUnicodeEscape(sb, c);
                        }
                    } else {
                        appendUnicodeEscape(sb, c);
                    }
                    break;
            }
            start = i + 1;
        }
        if (start < n) sb.append(s, start, n);
        sb.append('"');
    }

    private static void appendUnicodeEscape(StringBuilder sb, char c) {
        sb.append("\\u");
        for (int shift = 12; shift >= 0; shift -= 4) {
            sb.append(HEX[(c >> shift) & 0x0f]);
        }
    }

    /** 客户端校验 challenge 并保存 key/nonce，用于计算 proof 与验证 serverProof。 */
    private static final class AuthState {
        final byte[] key;
        final byte[] nonce;
        final byte[] sessionKey;

        AuthState(byte[] key, byte[] nonce) {
            this.key = key;
            this.nonce = nonce;
            this.sessionKey = deriveSessionKey(key, nonce);
        }

        String proof() {
            byte[] mac = hmacSha256(key, nonce);
            return mac == null ? null : toHex(mac);
        }

        boolean verifyServerProof(String serverProof) {
            if (!isHexOfLength(serverProof, 64)) return false;
            byte[] given = fromHex(serverProof);
            byte[] expectedHex = fromHex(computeServerProof(key, nonce));
            return constantTimeEquals(given, expectedHex);
        }
    }

    private static AuthState createAuthState(String password, JSONObject challenge) {
        if (challenge == null) return null;
        // v3：只接受 version === 3 且 iterations 恰好等于 210000（不得接受服务端下发任意迭代次数）
        Object verObj = challenge.opt("version");
        if (!(verObj instanceof Number) || ((Number) verObj).doubleValue() != AUTH_PROTOCOL_VERSION) return null;
        Object iterObj = challenge.opt("iterations");
        if (!(iterObj instanceof Number) || ((Number) iterObj).doubleValue() != AUTH_KDF_ITERATIONS) return null;
        String nonceHex = challenge.optString("nonce", "");
        String saltHex = challenge.optString("salt", "");
        if (!isLowerHexOfLength(nonceHex, 64) || !isLowerHexOfLength(saltHex, 32)) return null;
        byte[] salt = fromHex(saltHex);
        byte[] nonce = fromHex(nonceHex);
        byte[] key = pbkdf2(password, salt, AUTH_KDF_ITERATIONS);
        if (salt == null || nonce == null || key == null) return null;
        return new AuthState(key, nonce);
    }

    // ====================================================================
    // 3. sb3 载荷解码（手写 ZIP，对齐 collaboration-project-payload.js）
    // ====================================================================

    private static final class DecodeResult {
        final JSONObject projectJSON;
        final String error;

        DecodeResult(JSONObject projectJSON, String error) {
            this.projectJSON = projectJSON;
            this.error = error;
        }

        static DecodeResult fail(String error) {
            return new DecodeResult(null, error);
        }

        static DecodeResult ok(JSONObject projectJSON) {
            return new DecodeResult(projectJSON, null);
        }
    }

    /** 公共 API：成功返回工程 JSON，失败返回 null。 */
    public static JSONObject decodeProjectPayload(String payloadJson) {
        DecodeResult r = decodeProjectPayloadResult(payloadJson);
        return r.error == null ? r.projectJSON : null;
    }

    private static DecodeResult decodeProjectPayloadResult(String payloadJson) {
        if (payloadJson == null || payloadJson.length() == 0) return DecodeResult.fail("项目数据格式无效");
        if (payloadJson.length() > MAX_PAYLOAD_TEXT_LENGTH) return DecodeResult.fail("项目数据过大");

        JSONObject value;
        if (exceedsJsonDepth(payloadJson, MAX_JSON_DEPTH)) {
            return DecodeResult.fail("项目数据嵌套过深");
        }
        try {
            value = new JSONObject(payloadJson);
        } catch (JSONException e) {
            return DecodeResult.fail("项目数据不是有效的 JSON");
        }

        if (SB3_FORMAT.equals(value.optString("format", ""))) {
            String data = value.optString("data", "");
            byte[] zip = decodeBase64Strict(data);
            if (zip == null) return DecodeResult.fail("sb3 数据不是有效的 base64");
            return extractProjectJSONFromZip(zip);
        }

        // v3 快路径：{"format":"json","data":...}（data 为 JSON 文本或已解析对象），与上游一致
        if (JSON_FORMAT.equals(value.optString("format", ""))) {
            Object project = value.opt("data");
            if (project instanceof String) {
                String s = (String) project;
                if (s.length() > MAX_PAYLOAD_TEXT_LENGTH) return DecodeResult.fail("项目数据过大");
                if (exceedsJsonDepth(s, MAX_JSON_DEPTH)) return DecodeResult.fail("项目数据嵌套过深");
                try {
                    project = new JSONObject(s);
                } catch (JSONException e) {
                    return DecodeResult.fail("项目数据不是有效的 JSON");
                }
            }
            if (!(project instanceof JSONObject) || !isProjectSnapshot((JSONObject) project)) {
                return DecodeResult.fail("缺少有效的工程结构");
            }
            return DecodeResult.ok((JSONObject) project);
        }

        if (!isProjectSnapshot(value)) return DecodeResult.fail("缺少有效的工程结构");
        return DecodeResult.ok(value);
    }

    private static final String SB3_FORMAT = "sb3";
    private static final String JSON_FORMAT = "json";
    /** 网络消息最大 JSON 嵌套深度：Scratch blocks 为扁平表，正常快照深度 <30。 */
    private static final int MAX_JSON_DEPTH = 128;

    /** 非递归扫描 JSON 文本嵌套深度（跳过字符串字面量），防止 org.json 递归解析栈溢出。 */
    static boolean exceedsJsonDepth(String text, int maxDepth) {
        if (text == null) return false;
        int depth = 0;
        boolean inStr = false, esc = false;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (inStr) {
                if (esc) esc = false;
                else if (c == '\\') esc = true;
                else if (c == '"') inStr = false;
                continue;
            }
            if (c == '"') { inStr = true; continue; }
            if (c == '{' || c == '[') {
                depth++;
                if (depth > maxDepth) return true;
            } else if (c == '}' || c == ']') {
                if (depth > 0) depth--;
            }
        }
        return false;
    }

    private static byte[] decodeBase64Strict(String text) {
        if (text == null || text.length() == 0) return null;
        if (text.length() > MAX_PAYLOAD_TEXT_LENGTH) return null;
        if (text.length() % 4 != 0) return null;
        int pad = 0;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c == '=') {
                pad++;
                if (pad > 2 || i < text.length() - 2) return null;
            } else {
                if (pad > 0) return null;
                boolean ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
                        || (c >= '0' && c <= '9') || c == '+' || c == '/';
                if (!ok) return null;
            }
        }
        try {
            return Base64.decode(text, Base64.DEFAULT);
        } catch (Exception e) {
            return null;
        }
    }

    private static DecodeResult extractProjectJSONFromZip(byte[] b) {
        try {
            int eocd = findEndOfCentralDirectory(b);
            if (eocd < 0) return DecodeResult.fail("不是有效的 sb3 压缩包");

            int totalEntries = readU16(b, eocd + 10);
            if (totalEntries == 0xffff) return DecodeResult.fail("不支持 zip64 存档");
            long centralOffset = readU32(b, eocd + 16);
            if (centralOffset >= b.length) return DecodeResult.fail("sb3 压缩包结构损坏");

            int offset = (int) centralOffset;
            CentralEntry found = null;
            for (int i = 0; i < totalEntries; i++) {
                CentralEntry cur = readCentralDirectoryEntry(b, offset);
                if (cur == null) return DecodeResult.fail("sb3 压缩包结构损坏");
                if (ZIP_ENTRY_NAME.equals(cur.name)) {
                    if (found != null) return DecodeResult.fail("sb3 压缩包含有重复的 project.json");
                    found = cur;
                }
                offset = cur.nextOffset;
            }
            if (found == null) return DecodeResult.fail("sb3 压缩包缺少 project.json");

            byte[] data = readEntryData(b, found);

            String pjText = new String(data, StandardCharsets.UTF_8);
            if (exceedsJsonDepth(pjText, MAX_JSON_DEPTH)) return DecodeResult.fail("project.json 嵌套过深");
            JSONObject projectJSON;
            try {
                projectJSON = new JSONObject(pjText);
            } catch (Throwable e) {
                return DecodeResult.fail("project.json 不是有效的 JSON");
            }
            if (!isProjectSnapshot(projectJSON)) return DecodeResult.fail("project.json 缺少有效的工程结构");
            return DecodeResult.ok(projectJSON);
        } catch (ZipFailure zf) {
            return DecodeResult.fail(zf.message);
        }
    }

    /** 解压 project.json；细分错误通过 ZipFailure 携带，由 extractProjectJSONFromZip 捕获。 */
    private static byte[] readEntryData(byte[] b, CentralEntry e) {
        if (e.compressedSize == 0xffffffffL || e.localHeaderOffset == 0xffffffffL) {
            throw new ZipFailure("不支持 zip64 存档");
        }
        if (e.uncompressedSize > MAX_PROJECT_JSON_BYTES) {
            throw new ZipFailure("project.json 过大");
        }

        int local = (int) e.localHeaderOffset;
        if (local + 30 > b.length || readU32(b, local) != ZIP_LOCAL_SIGNATURE) {
            throw new ZipFailure("sb3 压缩包结构损坏");
        }
        int localNameLen = readU16(b, local + 26);
        int localExtraLen = readU16(b, local + 28);
        long dataStartL = (long) local + 30 + localNameLen + localExtraLen;
        long dataEndL = dataStartL + e.compressedSize;
        if (dataStartL > b.length || dataEndL > b.length) {
            throw new ZipFailure("sb3 压缩包结构损坏");
        }
        int dataStart = (int) dataStartL;
        int compressed = (int) e.compressedSize;

        if (e.method == 0) {
            if (compressed > MAX_PROJECT_JSON_BYTES) throw new ZipFailure("project.json 过大");
            byte[] out = new byte[compressed];
            System.arraycopy(b, dataStart, out, 0, compressed);
            return out;
        }
        if (e.method != 8) throw new ZipFailure("不支持的 sb3 压缩方式");

        Inflater inf = new Inflater(true); // raw deflate，对齐 zlib.inflateRawSync
        try {
            inf.setInput(b, dataStart, compressed);
            ByteArrayOutputStream bos = new ByteArrayOutputStream(Math.min(compressed * 2, 1 << 16));
            byte[] buf = new byte[8192];
            while (!inf.finished()) {
                int n;
                try {
                    n = inf.inflate(buf);
                } catch (Exception ex) {
                    throw new ZipFailure("无法解压 project.json");
                }
                if (n > 0) {
                    bos.write(buf, 0, n);
                    if (bos.size() > MAX_PROJECT_JSON_BYTES) throw new ZipFailure("project.json 过大");
                } else {
                    if (inf.needsInput() || inf.needsDictionary()) break;
                    break;
                }
            }
            return bos.toByteArray();
        } finally {
            inf.end();
        }
    }

    private static final class ZipFailure extends RuntimeException {
        final String message;

        ZipFailure(String message) {
            super(message);
            this.message = message;
        }
    }

    private static int findEndOfCentralDirectory(byte[] b) {
        if (b.length < 22) return -1;
        int searchStart = Math.max(0, b.length - 22 - 0xffff);
        for (int offset = b.length - 22; offset >= searchStart; offset--) {
            if (readU32(b, offset) != ZIP_EOCD_SIGNATURE) continue;
            int commentLength = readU16(b, offset + 20);
            if (offset + 22 + commentLength > b.length) continue;
            return offset;
        }
        return -1;
    }

    private static final class CentralEntry {
        final String name;
        final int method;
        final long compressedSize;
        final long uncompressedSize;
        final long localHeaderOffset;
        final int nextOffset;

        CentralEntry(String name, int method, long compressedSize, long uncompressedSize,
                     long localHeaderOffset, int nextOffset) {
            this.name = name;
            this.method = method;
            this.compressedSize = compressedSize;
            this.uncompressedSize = uncompressedSize;
            this.localHeaderOffset = localHeaderOffset;
            this.nextOffset = nextOffset;
        }
    }

    private static CentralEntry readCentralDirectoryEntry(byte[] b, int offset) {
        if (offset + 46 > b.length) return null;
        if (readU32(b, offset) != ZIP_CENTRAL_SIGNATURE) return null;

        int method = readU16(b, offset + 10);
        long compressedSize = readU32(b, offset + 20);
        long uncompressedSize = readU32(b, offset + 24);
        int nameLength = readU16(b, offset + 28);
        int extraLength = readU16(b, offset + 30);
        int commentLength = readU16(b, offset + 32);
        long localHeaderOffset = readU32(b, offset + 42);

        long nameEnd = (long) offset + 46 + nameLength;
        if (nameEnd > b.length) return null;
        String name = new String(b, offset + 46, nameLength, StandardCharsets.UTF_8);
        long next = nameEnd + extraLength + commentLength;
        if (next > Integer.MAX_VALUE) return null;
        return new CentralEntry(name, method, compressedSize, uncompressedSize, localHeaderOffset, (int) next);
    }

    private static int readU16(byte[] b, int off) {
        return (b[off] & 0xff) | ((b[off + 1] & 0xff) << 8);
    }

    private static long readU32(byte[] b, int off) {
        return ((long) (b[off] & 0xff))
                | ((long) (b[off + 1] & 0xff) << 8)
                | ((long) (b[off + 2] & 0xff) << 16)
                | ((long) (b[off + 3] & 0xff) << 24);
    }

    /** targets 非空且至少一个 isStage===true。对齐 policy.js:44-49。 */
    public static boolean isProjectSnapshot(JSONObject project) {
        if (project == null) return false;
        Object targets = project.opt("targets");
        if (!(targets instanceof JSONArray) || ((JSONArray) targets).length() == 0) return false;
        JSONArray arr = (JSONArray) targets;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject t = arr.optJSONObject(i);
            if (t != null && Boolean.TRUE.equals(t.opt("isStage"))) return true;
        }
        return false;
    }

    // ====================================================================
    // 4. 权限策略（对齐 collaboration-project-policy.js）
    // ====================================================================

    public static final String OPERATION_DELETE_SPRITE = "deleteSprite";
    public static final String OPERATION_ADD_EXTENSION = "addExtension";
    public static final String OPERATION_DELETE_EXTENSION = "deleteExtension";
    public static final String OPERATION_CHANGE_EXTENSION_URL = "changeExtensionURL";

    private static final Set<String> CORE_EXTENSIONS = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
            "argument", "colour", "control", "data", "event", "looks", "math",
            "motion", "operator", "procedures", "sensing", "sound")));

    private static final Map<String, String> OPERATION_LABELS = new HashMap<>();
    private static final Map<String, String> OPERATION_PERMISSIONS = new HashMap<>();
    static {
        OPERATION_LABELS.put(OPERATION_DELETE_SPRITE, "删除角色");
        OPERATION_LABELS.put(OPERATION_ADD_EXTENSION, "添加扩展");
        OPERATION_LABELS.put(OPERATION_DELETE_EXTENSION, "删除扩展");
        OPERATION_LABELS.put(OPERATION_CHANGE_EXTENSION_URL, "修改扩展来源");
        OPERATION_PERMISSIONS.put(OPERATION_DELETE_SPRITE, "allowDeleteSprite");
        OPERATION_PERMISSIONS.put(OPERATION_ADD_EXTENSION, "allowAddExtension");
        OPERATION_PERMISSIONS.put(OPERATION_DELETE_EXTENSION, "allowDeleteExtension");
        OPERATION_PERMISSIONS.put(OPERATION_CHANGE_EXTENSION_URL, "allowAddExtension");
    }

    private static boolean isPlainObject(Object v) {
        return v instanceof JSONObject;
    }

    /** 递归按 key 排序的 JSON 序列化，对齐 policy.js:57-62。 */
    /** 显式栈迭代版本（v3 规范 §6.2），深嵌套对象不会因递归导致 StackOverflowError。 */
    public static String stableStringify(Object v) {
        StringBuilder sb = new StringBuilder();
        java.util.ArrayDeque<Object> stack = new java.util.ArrayDeque<>();
        stack.push(v);
        while (!stack.isEmpty()) {
            Object cur = stack.pop();
            // 结构符号用 StringBuilder 包裹以区别于原始 String 值
            if (cur instanceof StringBuilder) {
                sb.append((StringBuilder) cur);
            } else if (cur == null || cur == JSONObject.NULL) {
                sb.append("null");
            } else if (cur instanceof String) {
                sb.append(JSONObject.quote((String) cur));
            } else if (cur instanceof Boolean) {
                sb.append(((Boolean) cur) ? "true" : "false");
            } else if (cur instanceof Number) {
                sb.append(numberToString((Number) cur));
            } else if (cur instanceof JSONArray) {
                JSONArray a = cur instanceof JSONArray ? (JSONArray) cur : null;
                int n = a.length();
                stack.push(new StringBuilder("]"));
                for (int i = n - 1; i >= 0; i--) {
                    stack.push(a.opt(i));
                    if (i > 0) stack.push(new StringBuilder(","));
                }
                stack.push(new StringBuilder("["));
            } else if (cur instanceof JSONObject) {
                JSONObject o = (JSONObject) cur;
                List<String> keys = new ArrayList<>();
                Iterator<String> it = o.keys();
                while (it.hasNext()) keys.add(it.next());
                Collections.sort(keys);
                stack.push(new StringBuilder("}"));
                for (int i = keys.size() - 1; i >= 0; i--) {
                    String k = keys.get(i);
                    stack.push(o.opt(k));
                    stack.push(new StringBuilder(":"));
                    stack.push(k);
                    if (i > 0) stack.push(new StringBuilder(","));
                }
                stack.push(new StringBuilder("{"));
            } else {
                sb.append(JSONObject.quote(String.valueOf(cur)));
            }
        }
        return sb.toString();
    }

    private static String numberToString(Number n) {
        if (n instanceof Double || n instanceof Float) {
            double d = n.doubleValue();
            if (d == Math.rint(d) && !Double.isInfinite(d) && Math.abs(d) < 9.007199254740992E15) {
                return Long.toString((long) d);
            }
            return Double.toString(d);
        }
        return n.toString();
    }

    /** 忽略 name 的角色指纹。对齐 policy.js:66-73。 */
    private static String getTargetFingerprint(JSONObject target) {
        JSONObject rest = new JSONObject();
        Iterator<String> it = target.keys();
        while (it.hasNext()) {
            String k = it.next();
            if ("name".equals(k)) continue;
            try {
                rest.put(k, target.opt(k));
            } catch (JSONException ignored) {
            }
        }
        return stableStringify(rest);
    }

    private static JSONArray getTargets(JSONObject project) {
        if (project != null) {
            Object t = project.opt("targets");
            if (t instanceof JSONArray) return (JSONArray) t;
        }
        return new JSONArray();
    }

    private static List<JSONObject> getSpriteTargets(JSONObject project) {
        List<JSONObject> out = new ArrayList<>();
        JSONArray arr = getTargets(project);
        for (int i = 0; i < arr.length(); i++) {
            JSONObject t = arr.optJSONObject(i);
            if (t != null && !Boolean.TRUE.equals(t.opt("isStage"))) out.add(t);
        }
        return out;
    }

    private static Set<String> getSpriteNames(JSONObject project) {
        Set<String> names = new LinkedHashSet<>();
        for (JSONObject t : getSpriteTargets(project)) {
            Object nm = t.opt("name");
            if (nm instanceof String && !((String) nm).isEmpty()) names.add((String) nm);
        }
        return names;
    }

    private static String getExtensionIdForOpcode(Object opcodeObj) {
        if (!(opcodeObj instanceof String)) return null;
        String opcode = (String) opcodeObj;
        int index = opcode.indexOf('_');
        if (index == -1) return null;
        String prefix = opcode.substring(0, index).replaceAll("[^A-Za-z0-9_-]", "-");
        if (prefix.isEmpty() || CORE_EXTENSIONS.contains(prefix)) return null;
        return prefix;
    }

    private static Map<String, String> getExtensionURLMap(JSONObject project) {
        Map<String, String> urls = new LinkedHashMap<>();
        if (isPlainObject(project) && isPlainObject(project.opt("extensionURLs"))) {
            JSONObject eu = project.optJSONObject("extensionURLs");
            Iterator<String> it = eu.keys();
            while (it.hasNext()) {
                String id = it.next();
                Object url = eu.opt(id);
                if (url instanceof String && !((String) url).isEmpty()) urls.put(id, (String) url);
            }
        }
        return urls;
    }

    private static void collectBlockExtensionIds(Object blocks, Set<String> ids) {
        if (!isPlainObject(blocks)) return;
        JSONObject bo = (JSONObject) blocks;
        Iterator<String> it = bo.keys();
        while (it.hasNext()) {
            JSONObject block = bo.optJSONObject(it.next());
            if (block == null) continue;
            String id = getExtensionIdForOpcode(block.opt("opcode"));
            if (id != null) ids.add(id);
        }
    }

    private static Set<String> getExtensionIds(JSONObject project) {
        Set<String> ids = new LinkedHashSet<>();
        if (isPlainObject(project) && project.opt("extensions") instanceof JSONArray) {
            JSONArray ext = project.optJSONArray("extensions");
            for (int i = 0; i < ext.length(); i++) {
                Object id = ext.opt(i);
                if (id instanceof String && !((String) id).isEmpty()) ids.add((String) id);
            }
        }
        if (isPlainObject(project) && isPlainObject(project.opt("extensionURLs"))) {
            JSONObject eu = project.optJSONObject("extensionURLs");
            Iterator<String> it = eu.keys();
            while (it.hasNext()) {
                String id = it.next();
                if (!id.isEmpty()) ids.add(id);
            }
        }
        // 与 scratch-vm 一致：扫描所有 targets（含舞台）的 blocks 与 monitors
        JSONArray allTargets = getTargets(project);
        for (int i = 0; i < allTargets.length(); i++) {
            JSONObject t = allTargets.optJSONObject(i);
            if (t != null) collectBlockExtensionIds(t.opt("blocks"), ids);
        }
        if (isPlainObject(project) && project.opt("monitors") instanceof JSONArray) {
            JSONArray monitors = project.optJSONArray("monitors");
            for (int i = 0; i < monitors.length(); i++) {
                JSONObject monitor = monitors.optJSONObject(i);
                if (monitor == null) continue;
                String id = getExtensionIdForOpcode(monitor.opt("opcode"));
                if (id != null) ids.add(id);
            }
        }
        return ids;
    }

    private static void addOperation(JSONArray ops, String operation, String detail) {
        try {
            ops.put(new JSONObject().put("operation", operation).put("detail", detail == null ? "" : detail));
        } catch (JSONException ignored) {
        }
    }

    /** 语义 diff，对齐 policy.js:164-215。 */
    public static JSONArray diffProjectStates(JSONObject previous, JSONObject next) {
        JSONArray operations = new JSONArray();

        List<JSONObject> previousTargets = getSpriteTargets(previous);
        List<JSONObject> nextTargets = getSpriteTargets(next);
        Set<String> nextNames = getSpriteNames(next);
        Set<String> previousNames = new LinkedHashSet<>();
        for (JSONObject t : previousTargets) {
            Object nm = t.opt("name");
            if (nm instanceof String && !((String) nm).isEmpty()) previousNames.add((String) nm);
        }

        List<JSONObject> missingTargets = new ArrayList<>();
        for (JSONObject t : previousTargets) {
            Object nm = t.opt("name");
            if (nm instanceof String && !((String) nm).isEmpty() && !nextNames.contains(nm)) {
                missingTargets.add(t);
            }
        }
        if (!missingTargets.isEmpty()) {
            Map<String, String> nextNameByFingerprint = new HashMap<>();
            for (JSONObject t : nextTargets) {
                Object nm = t.opt("name");
                nextNameByFingerprint.put(getTargetFingerprint(t), nm instanceof String ? (String) nm : "");
            }
            for (JSONObject t : missingTargets) {
                String matchName = nextNameByFingerprint.get(getTargetFingerprint(t));
                if (matchName != null && !previousNames.contains(matchName)) continue; // 改名
                Object nm = t.opt("name");
                addOperation(operations, OPERATION_DELETE_SPRITE, nm instanceof String ? (String) nm : "");
            }
        }

        Set<String> previousExtensions = getExtensionIds(previous);
        Set<String> nextExtensions = getExtensionIds(next);
        for (String id : nextExtensions) {
            if (!previousExtensions.contains(id)) addOperation(operations, OPERATION_ADD_EXTENSION, id);
        }
        for (String id : previousExtensions) {
            if (!nextExtensions.contains(id)) addOperation(operations, OPERATION_DELETE_EXTENSION, id);
        }

        Map<String, String> previousURLs = getExtensionURLMap(previous);
        Map<String, String> nextURLs = getExtensionURLMap(next);
        for (Map.Entry<String, String> e : nextURLs.entrySet()) {
            if (previousURLs.containsKey(e.getKey()) && !previousURLs.get(e.getKey()).equals(e.getValue())) {
                addOperation(operations, OPERATION_CHANGE_EXTENSION_URL, e.getKey());
            }
        }

        return operations;
    }

    private static String describeOperations(JSONArray operations) {
        List<String> labels = new ArrayList<>();
        for (int i = 0; i < operations.length(); i++) {
            JSONObject op = operations.optJSONObject(i);
            if (op == null) continue;
            String label = OPERATION_LABELS.get(op.optString("operation", ""));
            if (label != null && !labels.contains(label)) labels.add(label);
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < labels.size(); i++) {
            if (i > 0) sb.append('、');
            sb.append(labels.get(i));
        }
        return sb.toString();
    }

    private static JSONObject decision(boolean allowed, String reason, String message,
                                       JSONArray operations, JSONArray violations) {
        try {
            return new JSONObject()
                    .put("allowed", allowed)
                    .put("reason", reason)
                    .put("message", message)
                    .put("operations", operations == null ? new JSONArray() : operations)
                    .put("violations", violations == null ? new JSONArray() : violations);
        } catch (JSONException e) {
            return new JSONObject();
        }
    }

    /** 权限判定，对齐 policy.js:236-296。 */
    public static JSONObject evaluateProjectUpdate(JSONObject previous, JSONObject next, JSONObject permissions) {
        if (!isProjectSnapshot(next)) {
            return decision(false, "invalid-project", "项目数据无效，已拒绝同步", null, null);
        }
        if (!isProjectSnapshot(previous)) {
            return decision(false, "not-synchronized", "房间项目尚未同步完成，请稍后重试", null, null);
        }

        JSONObject perms = isPlainObject(permissions) ? permissions : new JSONObject();

        if (Boolean.FALSE.equals(perms.opt("allowEdit"))) {
            if (!stableStringify(previous).equals(stableStringify(next))) {
                return decision(false, "edit-disabled", "主机不允许协作者修改项目", null, null);
            }
            return decision(true, "ok", "", null, null);
        }

        JSONArray operations = diffProjectStates(previous, next);
        if (operations.length() == 0) {
            return decision(true, "ok", "", null, null);
        }

        JSONArray violations = new JSONArray();
        for (int i = 0; i < operations.length(); i++) {
            JSONObject op = operations.optJSONObject(i);
            if (op == null) continue;
            String permission = OPERATION_PERMISSIONS.get(op.optString("operation", ""));
            if (permission != null && Boolean.FALSE.equals(perms.opt(permission))) {
                violations.put(op);
            }
        }

        if (violations.length() > 0) {
            return decision(false, "permission-denied",
                    "无权限执行：" + describeOperations(violations), operations, violations);
        }
        return decision(true, "ok", "", operations, null);
    }

    // ====================================================================
    // 通用工具
    // ====================================================================

    private static JSONObject putNullable(JSONObject o, String key, Object value) {
        try {
            o.put(key, value == null ? JSONObject.NULL : value);
        } catch (JSONException ignored) {
        }
        return o;
    }

    private static byte[] sha1(String s) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-1");
            return md.digest(s.getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            return new byte[0];
        }
    }

    private static String randomUUID() {
        return UUID.randomUUID().toString();
    }

    private static void closeQuietly(Socket s) {
        try {
            if (s != null && !s.isClosed()) s.close();
        } catch (IOException ignored) {
        }
    }

    // ====================================================================
    // 5. Host（WebSocket 服务端）
    // ====================================================================

    public interface HostCallback {
        void onClientJoin(String username, String avatar);

        void onClientLeave(String username);

        void onChatMessage(JSONObject message);

        void onProjectRequest(String username);

        void onProjectUpdate(JSONObject data);

        void onProjectUpdateRejected(String username, JSONObject decision);
    }

    public static class Host {
        private static final int MAX_BUFFER_BYTES = 64 * 1024 * 1024;
        private static final long HEARTBEAT_INTERVAL_MS = 30000;
        private static final long HEARTBEAT_TIMEOUT_MS = 65000;
        private static final long AUTH_TIMEOUT_MS = 30000;

        private final int port;
        private final String password;
        private final JSONObject permissions;
        private final String hostName;
        private final String hostAvatar;
        private final HostCallback cb;
        private final String id;
        private final AtomicInteger clientCounter = new AtomicInteger(0);
        /** 启动失败原因（与桌面版错误文案对齐），start() 失败后可读。 */
        public volatile String lastError = null;

        private ServerSocket serverSocket;
        private volatile boolean running = false;
        private final ConcurrentHashMap<Socket, Client> clients = new ConcurrentHashMap<>();
        private final ConcurrentHashMap<String, IpFail> ipFails = new ConcurrentHashMap<>();
        private final ConcurrentHashMap<String, DiscoverRate> discoverRates = new ConcurrentHashMap<>();
        private ScheduledExecutorService scheduler;
        private Thread acceptThread;
        private Thread heartbeatThread;

        private final Object projectLock = new Object();
        private String roomProjectPayload;
        private JSONObject roomProject;
        private String roomProjectDecodeError;

        public Host(int port, String password, JSONObject permissions, String hostName,
                    String hostAvatar, HostCallback cb) {
            this.port = port;
            this.password = password == null ? "" : password;
            this.permissions = permissions;
            this.hostName = (hostName == null || hostName.trim().isEmpty()) ? "主机" : hostName;
            this.hostAvatar = (hostAvatar == null || hostAvatar.isEmpty()) ? "🏠" : hostAvatar;
            this.cb = cb;
            this.id = randomUUID();
        }

        public boolean start() {
            if (password.isEmpty()) {
                lastError = "请先设置房间密码";
                return false;
            }
            if (password.length() < MIN_PASSWORD_LENGTH) {
                lastError = "房间密码至少需要 " + MIN_PASSWORD_LENGTH + " 个字符";
                return false;
            }
            if (password.length() > MAX_PASSWORD_LENGTH) {
                lastError = "房间密码过长";
                return false;
            }
            try {
                serverSocket = new ServerSocket();
                serverSocket.setReuseAddress(true);
                // 显式绑定 IPv4 通配地址 0.0.0.0：手机常同时有移动数据(10.x)、
                // Wi-Fi(192.168.x)、Wi-Fi Direct(p2p0) 与热点(ap0)，只绑单一网卡 IP
                // 会让其他网段的设备连接被拒；同时避免某些内核把通配 bind 解析成
                // 只监听 IPv6(::) 导致 IPv4 客户端全部连不上。
                serverSocket.bind(new InetSocketAddress(
                        InetAddress.getByAddress(new byte[]{0, 0, 0, 0}), port));
            } catch (IOException e) {
                serverSocket = null;
                lastError = "端口被占用，请更换端口";
                return false; // 端口占用等
            }
            lastError = null;
            running = true;
            scheduler = Executors.newScheduledThreadPool(2, new java.util.concurrent.ThreadFactory() {
                @Override public Thread newThread(Runnable r) {
                    Thread t = new Thread(r, "nw-host-sched");
                    t.setDaemon(true);
                    return t;
                }
            });
            heartbeatThread = new Thread(this::heartbeatLoop, "nw-host-heartbeat");
            heartbeatThread.setDaemon(true);
            heartbeatThread.start();
            acceptThread = new Thread(this::acceptLoop, "nw-host-accept");
            acceptThread.setDaemon(true);
            acceptThread.start();
            return true;
        }

        private void acceptLoop() {
            while (running) {
                try {
                    final Socket s = serverSocket.accept();
                    try { s.setTcpNoDelay(true); } catch (IOException ignored) {}
                    Thread t = new Thread(() -> handleConnection(s), "nw-host-conn");
                    t.setDaemon(true);
                    t.start();
                } catch (IOException e) {
                    if (running) {
                        // 临时接受失败，继续；端口关闭时 running 已置 false
                        try {
                            Thread.sleep(20);
                        } catch (InterruptedException ie) {
                            return;
                        }
                    } else {
                        return;
                    }
                }
            }
        }

        /** 读 HTTP 头（逐字节，避免越过 \r\n\r\n 吞掉帧数据）。 */
        private static String readHttpHeaders(InputStream in) throws IOException {
            ByteArrayOutputStream hb = new ByteArrayOutputStream();
            int last = 0;
            while (true) {
                int c = in.read();
                if (c < 0) throw new IOException("eof in headers");
                hb.write(c);
                last = ((last << 8) | c) & 0xffffffff;
                if (last == 0x0d0a0d0a) break;
                if (hb.size() > 65536) throw new IOException("headers too large");
            }
            return new String(hb.toByteArray(), StandardCharsets.ISO_8859_1);
        }

        private void handleConnection(Socket s) {
            String ip = s.getInetAddress().getHostAddress();
            try {
                s.setSoTimeout(10000);
                String header = readHttpHeaders(s.getInputStream());
                String[] lines = header.split("\r\n");
                if (lines.length == 0) {
                    closeQuietly(s);
                    return;
                }
                String[] request = lines[0].split(" ");
                String method = request.length > 0 ? request[0] : "";
                String target = request.length > 1 ? request[1] : "/";

                Map<String, String> headers = new HashMap<>();
                for (int i = 1; i < lines.length; i++) {
                    int idx = lines[i].indexOf(':');
                    if (idx > 0) {
                        headers.put(lines[i].substring(0, idx).trim().toLowerCase(Locale.US),
                                lines[i].substring(idx + 1).trim());
                    }
                }

                int q = target.indexOf('?');
                String pathname = q < 0 ? target : target.substring(0, q);
                String query = q < 0 ? "" : target.substring(q + 1);
                boolean discover = "/discover".equals(pathname);
                if (!discover) {
                    for (String param : query.split("&")) {
                        if ("discover=1".equals(param)) {
                            discover = true;
                            break;
                        }
                    }
                }

                OutputStream out = s.getOutputStream();
                if (discover) {
                    long now = System.currentTimeMillis();
                    DiscoverRate dr = discoverRates.get(ip);
                    boolean limited = false;
                    if (dr == null || now - dr.windowStart > DISCOVER_RATE_WINDOW_MS) {
                        dr = new DiscoverRate();
                        dr.windowStart = now;
                        dr.count = 1;
                        discoverRates.put(ip, dr);
                    } else {
                        dr.count++;
                        if (dr.count > DISCOVER_RATE_MAX) limited = true;
                    }
                    if (limited) {
                        byte[] body429 = "{\"ok\":false,\"error\":\"too many requests\"}"
                                .getBytes(StandardCharsets.UTF_8);
                        String resp429 = "HTTP/1.1 429 Too Many Requests\r\n"
                                + "Content-Type: application/json; charset=utf-8\r\n"
                                + "X-Content-Type-Options: nosniff\r\n"
                                + "Content-Length: " + body429.length + "\r\n"
                                + "Connection: close\r\n\r\n";
                        out.write(resp429.getBytes(StandardCharsets.US_ASCII));
                        out.write(body429);
                        out.flush();
                        closeQuietly(s);
                        return;
                    }
                    byte[] body = getDiscoveryInfo().toString().getBytes(StandardCharsets.UTF_8);
                    // v3：/discover 不附带 CORS 宽源头，阻止任意网页探测
                    String resp = "HTTP/1.1 200 OK\r\n"
                            + "Content-Type: application/json; charset=utf-8\r\n"
                            + "X-Content-Type-Options: nosniff\r\n"
                            + "Content-Length: " + body.length + "\r\n"
                            + "Connection: close\r\n\r\n";
                    out.write(resp.getBytes(StandardCharsets.US_ASCII));
                    out.write(body);
                    out.flush();
                    closeQuietly(s);
                    return;
                }

                String upgrade = headers.get("upgrade");
                String version = headers.get("sec-websocket-version");
                String key = headers.get("sec-websocket-key");
                boolean isUpgrade = upgrade != null && upgrade.toLowerCase(Locale.US).contains("websocket");
                if (!isUpgrade) {
                    // 非 /discover 的普通 HTTP 请求：404 text/plain
                    byte[] body404 = "NeoWarp Collaboration Server".getBytes(StandardCharsets.UTF_8);
                    String resp = "HTTP/1.1 404 Not Found\r\n"
                            + "Content-Type: text/plain\r\n"
                            + "X-Content-Type-Options: nosniff\r\n"
                            + "Content-Length: " + body404.length + "\r\n"
                            + "Connection: close\r\n\r\n";
                    out.write(resp.getBytes(StandardCharsets.US_ASCII));
                    out.write(body404);
                    out.flush();
                    closeQuietly(s);
                    return;
                }
                // v3：拒绝带 Origin 的 WS 升级（浏览器 WebSocket 总会带 Origin），
                // 桌面端/原生客户端默认不带，用于阻止任意网页连接本机协作端口。
                if (headers.containsKey("origin")) {
                    closeQuietly(s);
                    return;
                }
                if (!"13".equals(version) || !"/".equals(pathname) || key == null) {
                    closeQuietly(s);
                    return;
                }
                // 连接数上限：总量 / 单 IP / 未认证连接
                int sameIp = 0;
                int unauth = 0;
                int total = clients.size();
                for (Client c : clients.values()) {
                    if (ip.equals(c.ip)) sameIp++;
                    if (!c.authenticated) unauth++;
                }
                if (total >= MAX_CONNECTIONS || sameIp >= MAX_CONNECTIONS_PER_IP
                        || unauth >= MAX_UNAUTHENTICATED_CONNECTIONS) {
                    closeQuietly(s);
                    return;
                }

                String accept = Base64.encodeToString(sha1(key + MAGIC_STRING), Base64.NO_WRAP);
                String resp = "HTTP/1.1 101 Switching Protocols\r\n"
                        + "Upgrade: websocket\r\n"
                        + "Connection: Upgrade\r\n"
                        + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
                out.write(resp.getBytes(StandardCharsets.US_ASCII));
                out.flush();

                Client client = new Client(s, ip, out);
                clients.put(s, client);
                client.authTimeout = scheduler.schedule(() -> {
                    if (!client.authenticated) closeClient(client);
                }, AUTH_TIMEOUT_MS, TimeUnit.MILLISECONDS);

                s.setSoTimeout(30000);
                readClientLoop(client);
            } catch (Throwable t) {
                // 畸形/深嵌套输入导致的 JSONException、StackOverflowError 等一律只断开该连接，
                // 绝不冒泡为后台线程未捕获异常（Android 默认 handler 会杀掉整个 App）。
                closeQuietly(s);
            }
        }

        private void readClientLoop(Client client) {
            ByteAccumulator acc = client.acc;
            byte[] tmp = new byte[8192];
            while (running && !client.closed) {
                try {
                    int n = client.socket.getInputStream().read(tmp);
                    if (n < 0) {
                        handleClose(client);
                        break;
                    }
                    client.lastSeen = System.currentTimeMillis();
                    acc.append(tmp, 0, n);
                    // v3：认证前缓冲上限单独收紧到 16KB，认证后 64MB
                    int bufLimit = client.authenticated ? MAX_BUFFER_BYTES : MAX_UNAUTHENTICATED_BUFFER_BYTES;
                    if (acc.size() > bufLimit) {
                        handleClose(client);
                        break;
                    }
                    Frame frame;
                    while ((frame = parseFrame(acc.data, acc.readPos, acc.size())) != null) {
                        acc.consume(frame.bytesRead);
                        handleFrame(client, frame);
                        if (client.closed) break;
                    }
                } catch (SocketTimeoutException e) {
                    continue; // 由心跳负责判定失联
                } catch (IOException e) {
                    handleClose(client);
                    break;
                } catch (Throwable t) {
                    handleClose(client);
                    break;
                }
            }
        }

        private void handleFrame(Client client, Frame frame) {
            int opcode = frame.opcode;
            if (opcode == OPCODE_CLOSE) {
                handleClose(client);
                return;
            }
            if (opcode == OPCODE_PING) {
                try {
                    synchronized (client.sendLock) {
                        sendFrame(client.out, OPCODE_PONG, frame.payload);
                    }
                } catch (IOException ignored) {
                }
                return;
            }
            if (opcode == OPCODE_PONG) {
                client.lastSeen = System.currentTimeMillis();
                return;
            }
            if (opcode == OPCODE_TEXT) {
                String text = new String(frame.payload, StandardCharsets.UTF_8);
                handleMessage(client, text);
            }
        }

        private void handleMessage(Client client, String text) {
            // org.json 递归解析深嵌套 JSON 在 Android 默认栈大小下约 2000 层即 StackOverflowError
            if (exceedsJsonDepth(text, MAX_JSON_DEPTH)) {
                if (client.authenticated) closeClient(client); else handleClose(client);
                return;
            }
            JSONObject message;
            try {
                message = new JSONObject(text);
            } catch (Throwable e) {
                return;
            }

            String type = message.optString("type", "");
            if ("ping".equals(type)) {
                client.lastSeen = System.currentTimeMillis();
                // v3：认证后的 ping/pong 也必须签名验签
                if (client.authenticated && !verifySignedMessage(client.sessionKey, message, text)) return;
                try {
                    JSONObject pong = new JSONObject().put("type", "pong");
                    putNullable(pong, "onlineCount", getTotalOnlineCount());
                    if (client.authenticated) sendSecure(client, pong);
                    else sendJson(client, pong);
                } catch (JSONException ignored) {
                }
                return;
            }
            if ("auth-init".equals(type)) {
                if (!client.authenticated) handleAuthInit(client, message);
                return;
            }
            if ("auth".equals(type)) {
                if (!client.authenticated) handleAuthProof(client, message);
                return;
            }
            if (!client.authenticated) return;
            // v3：认证后每一条消息都必须带有有效的 sessionKey MAC，否则丢弃
            if (!verifySignedMessage(client.sessionKey, message, text)) return;

            if ("chat".equals(type)) {
                long timestamp = System.currentTimeMillis();
                Object textObj = message.opt("text");
                String chatText = (textObj == null || textObj == JSONObject.NULL) ? "" : String.valueOf(textObj);
                JSONObject chatData = new JSONObject();
                try {
                    chatData.put("type", "chat")
                            .put("from", client.username)
                            .put("avatar", client.avatar)
                            .put("text", chatText)
                            .put("timestamp", timestamp);
                } catch (JSONException ignored) {
                }
                for (Client other : clients.values()) {
                    if (other == client || !other.authenticated) continue;
                    sendSecure(other, withSelf(chatData, false));
                }
                sendSecure(client, withSelf(chatData, true));
                if (cb != null) cb.onChatMessage(withSelf(chatData, false));
                return;
            }

            if ("project-update".equals(type)) {
                Object proj = message.opt("project");
                String payload = proj instanceof String ? (String) proj
                        : (proj instanceof JSONObject ? proj.toString() : "");
                JSONObject decision = authorizeParticipantProjectUpdate(payload);
                if (!decision.optBoolean("allowed")) {
                    rejectProjectUpdate(client, decision);
                    return;
                }
                JSONObject updateData = new JSONObject();
                try {
                    // 与上游一致保留原始载荷形态（对象或字符串），接收端两种均可解析
                    updateData.put("type", "project-update")
                            .put("project", (proj instanceof JSONObject || proj instanceof String) ? proj : payload)
                            .put("from", client.username);
                } catch (JSONException ignored) {
                }
                for (Client other : clients.values()) {
                    if (other == client || !other.authenticated) continue;
                    sendSecure(other, updateData);
                }
                if (cb != null) cb.onProjectUpdate(updateData);
            }
        }

        private static JSONObject withSelf(JSONObject base, boolean self) {
            try {
                JSONObject copy = new JSONObject(base.toString());
                copy.put("isSelf", self);
                return copy;
            } catch (JSONException e) {
                return new JSONObject();
            }
        }

        private void handleAuthInit(Client client, JSONObject message) {
            if (client.authenticated) return;
            // v3：协议版本不匹配的旧客户端无法参与会话帧签名校验，直接拒绝并断开
            Object verObj = message.opt("version");
            boolean versionOk = verObj instanceof Number
                    && ((Number) verObj).doubleValue() == AUTH_PROTOCOL_VERSION;
            if (!versionOk) {
                sendAuthFailure(client, AUTH_INCOMPATIBLE_ERROR, true, false);
                return;
            }
            if (getAuthBlockRemaining(client.ip) > 0) {
                sendAuthFailure(client, "尝试次数过多，请稍后再试", true, false);
                return;
            }
            client.authInitCount++;
            if (client.authInitCount > AUTH_MAX_INIT_PER_CONNECTION) {
                sendAuthFailure(client, "认证请求过于频繁", true, false);
                return;
            }

            String nickname = String.valueOf(message.opt("nickname") == null ? "" : message.opt("nickname")).trim();
            String avatar = String.valueOf(message.opt("avatar") == null ? "" : message.opt("avatar")).trim();
            if (avatar.isEmpty()) avatar = "👤";

            byte[] nonce = new byte[AUTH_NONCE_BYTES];
            byte[] salt = new byte[AUTH_SALT_BYTES];
            RNG.nextBytes(nonce);
            RNG.nextBytes(salt);
            client.authChallenge = new Challenge(nonce, salt, AUTH_KDF_ITERATIONS,
                    System.currentTimeMillis() + AUTH_CHALLENGE_TTL_MS);
            client.authNickname = nickname;
            client.authAvatar = avatar;

            try {
                JSONObject challengeMsg = new JSONObject()
                        .put("type", "auth-challenge")
                        .put("version", AUTH_PROTOCOL_VERSION)
                        .put("nonce", toHex(nonce))
                        .put("salt", toHex(salt))
                        .put("iterations", AUTH_KDF_ITERATIONS);
                sendJson(client, challengeMsg);
            } catch (JSONException ignored) {
            }
        }

        private void handleAuthProof(Client client, JSONObject message) {
            if (client.authenticated) return;
            Challenge challenge = client.authChallenge;
            client.authChallenge = null; // challenge 单次使用
            // v3：封禁检查必须也在这里（否则可预先领 challenge 后在封禁期并发提交 proof）
            if (getAuthBlockRemaining(client.ip) > 0) {
                sendAuthFailure(client, "尝试次数过多，请稍后再试", true, false);
                return;
            }
            if (challenge == null) {
                sendAuthFailure(client, "认证请求无效，请重试", false, true);
                return;
            }
            if (System.currentTimeMillis() > challenge.expiresAt) {
                sendAuthFailure(client, "认证超时，请重试", false, true);
                return;
            }

            Object proofObj = message.opt("proof");
            String proofHex = proofObj instanceof String ? (String) proofObj : "";
            if (!isHexOfLength(proofHex, 64)) {
                sendAuthFailure(client, "密码错误", false, true);
                return;
            }

            byte[] key = pbkdf2(password, challenge.salt, challenge.iterations);
            if (key == null) {
                sendAuthFailure(client, "认证失败", false, false);
                return;
            }
            if (client.closed) return;

            byte[] expected = hmacSha256(key, challenge.nonce);
            byte[] given = fromHex(proofHex);
            if (!constantTimeEquals(given, expected)) {
                sendAuthFailure(client, "密码错误", false, true);
                return;
            }

            ipFails.remove(client.ip);
            client.authenticated = true;
            // v3：派生会话密钥，之后所有收发消息都用它做 HMAC 签名/验签
            client.sessionKey = deriveSessionKey(key, challenge.nonce);
            if (client.authTimeout != null) {
                client.authTimeout.cancel(false);
                client.authTimeout = null;
            }
            int num = 1000 + RNG.nextInt(9000);
            client.username = getUniqueUsername(client.authNickname.isEmpty() ? "用户-" + num : client.authNickname);
            client.avatar = client.authAvatar.isEmpty() ? "👤" : client.authAvatar;

            String serverProof = computeServerProof(key, challenge.nonce);
            try {
                JSONObject result = new JSONObject()
                        .put("type", "auth-result")
                        .put("success", true)
                        .put("serverProof", serverProof)
                        .put("username", client.username)
                        .put("avatar", client.avatar);
                putNullable(result, "permissions", permissions);
                result.put("onlineCount", getTotalOnlineCount())
                        .put("hostName", hostName)
                        .put("hostAvatar", hostAvatar)
                        .put("members", getRoster());
                sendJson(client, result);
            } catch (JSONException ignored) {
            }

            for (Client other : clients.values()) {
                if (other == client || !other.authenticated) continue;
                try {
                    sendSecure(other, new JSONObject()
                            .put("type", "member-joined")
                            .put("username", client.username)
                            .put("avatar", client.avatar)
                            .put("onlineCount", getTotalOnlineCount())
                            .put("members", getRoster()));
                } catch (JSONException ignored) {
                }
            }

            if (cb != null) cb.onClientJoin(client.username, client.avatar);
            if (cb != null) cb.onProjectRequest(client.username);
        }

        private void sendAuthFailure(Client client, String error, boolean destroy, boolean countFailure) {
            if (client.closed) return;
            int failures = 0;
            if (countFailure) {
                synchronized (ipFails) {
                    client.authFailures++;
                    failures = client.authFailures;
                    IpFail entry = ipFails.get(client.ip);
                    if (entry == null) entry = new IpFail();
                    entry.count++;
                    entry.lastFailure = System.currentTimeMillis();
                    if (entry.count >= AUTH_MAX_FAILURES_PER_IP) {
                        entry.count = 0;
                        entry.blockedUntil = System.currentTimeMillis() + AUTH_IP_BLOCK_MS;
                    }
                    ipFails.put(client.ip, entry);
                }
            } else {
                client.authFailures++;
            }

            final int f = failures;
            try {
                JSONObject response = new JSONObject()
                        .put("type", "auth-result")
                        .put("success", false)
                        .put("error", error);
                putNullable(response, "permissions", permissions);
                response.put("username", JSONObject.NULL);
                final String data = response.toString();
                if (scheduler != null) {
                    scheduler.schedule(() -> {
                        if (client.closed) return;
                        sendToClient(client, data);
                        if (destroy || f >= AUTH_MAX_TRIES_PER_CONNECTION) closeClient(client);
                    }, AUTH_FAILURE_DELAY_MS, TimeUnit.MILLISECONDS);
                }
            } catch (JSONException ignored) {
            }
        }

        private long getAuthBlockRemaining(String ip) {
            synchronized (ipFails) {
                IpFail entry = ipFails.get(ip);
                if (entry == null || entry.blockedUntil == 0) return 0;
                long remaining = entry.blockedUntil - System.currentTimeMillis();
                if (remaining <= 0) {
                    ipFails.remove(ip);
                    return 0;
                }
                return remaining;
            }
        }

        private String getUniqueUsername(String base) {
            Set<String> taken = new HashSet<>();
            for (Client c : clients.values()) {
                if (c.authenticated && c.username != null) taken.add(c.username);
            }
            if (!taken.contains(base)) return base;
            int i = 2;
            while (taken.contains(base + "-" + i)) i++;
            return base + "-" + i;
        }

        private void sendJson(Client client, JSONObject json) {
            sendToClient(client, json.toString());
        }

        /** v3：认证后所有消息都附加会话密钥 HMAC 再发送。 */
        private void sendSecure(Client client, JSONObject message) {
            if (client.closed || client.sessionKey == null) return;
            String signed = signMessage(client.sessionKey, message);
            if (signed == null) return;
            sendToClient(client, signed);
        }

        private void sendToClient(Client client, String message) {
            if (client.closed) return;
            try {
                synchronized (client.sendLock) {
                    sendFrame(client.out, OPCODE_TEXT, message.getBytes(StandardCharsets.UTF_8));
                }
            } catch (IOException ignored) {
            }
        }

        private JSONObject getRoomProject() {
            synchronized (projectLock) {
                if (roomProject != null) return roomProject;
                if (roomProjectPayload == null) return null;
                DecodeResult d = decodeProjectPayloadResult(roomProjectPayload);
                roomProjectPayload = null; // 载荷可能几十 MB，解完立即释放
                if (d.error != null) {
                    roomProjectDecodeError = d.error;
                    return null;
                }
                roomProject = d.projectJSON;
                roomProjectDecodeError = null;
                return roomProject;
            }
        }

        private JSONObject authorizeParticipantProjectUpdate(String payload) {
            DecodeResult d = decodeProjectPayloadResult(payload);
            if (d.error != null) {
                return decision(false, "invalid-project", "项目数据无效：" + d.error, null, null);
            }

            JSONObject previous = getRoomProject();
            if (previous == null) {
                String err;
                synchronized (projectLock) {
                    err = roomProjectDecodeError;
                }
                if (err != null) {
                    return decision(false, "host-state-unavailable", "主机项目状态不可用，已拒绝同步", null, null);
                }
                return decision(false, "not-synchronized", "房间项目尚未同步完成，请稍后重试", null, null);
            }

            JSONObject result = evaluateProjectUpdate(previous, d.projectJSON, permissions);
            if (result.optBoolean("allowed")) {
                synchronized (projectLock) {
                    roomProjectPayload = null;
                    roomProject = d.projectJSON;
                    roomProjectDecodeError = null;
                }
            }
            return result;
        }

        private void rejectProjectUpdate(Client client, JSONObject decision) {
            JSONArray ops = new JSONArray();
            JSONArray violations = decision.optJSONArray("violations");
            if (violations != null) {
                for (int i = 0; i < violations.length(); i++) {
                    JSONObject v = violations.optJSONObject(i);
                    if (v != null) {
                        ops.put(v.optString("operation", ""));
                    }
                }
            }
            try {
                sendSecure(client, new JSONObject()
                        .put("type", "project-update-rejected")
                        .put("reason", decision.optString("reason", ""))
                        .put("message", decision.optString("message", ""))
                        .put("operations", ops));
            } catch (JSONException ignored) {
            }
            if (cb != null) cb.onProjectUpdateRejected(client.username, decision);

            long now = System.currentTimeMillis();
            if (now - client.lastResyncAt > 5000) {
                client.lastResyncAt = now;
                if (cb != null) cb.onProjectRequest(client.username);
            }
        }

        // ---- Host 公共 API ----

        public JSONObject getDiscoveryInfo() {
            try {
                return new JSONObject()
                        .put("ok", true)
                        .put("id", id)
                        .put("roomName", hostName + " 的协作")
                        .put("hostName", hostName)
                        .put("hostAvatar", hostAvatar)
                        .put("onlineCount", getTotalOnlineCount())
                        .put("port", port);
            } catch (JSONException e) {
                return new JSONObject();
            }
        }

        public JSONArray getRoster() {
            JSONArray roster = new JSONArray();
            try {
                roster.put(new JSONObject().put("name", hostName).put("avatar", hostAvatar).put("role", "host"));
                for (Client c : clients.values()) {
                    if (!c.authenticated) continue;
                    roster.put(new JSONObject().put("name", c.username).put("avatar", c.avatar).put("role", "participant"));
                }
            } catch (JSONException ignored) {
            }
            return roster;
        }

        public int getOnlineCount() {
            int count = 0;
            for (Client c : clients.values()) if (c.authenticated) count++;
            return count;
        }

        public int getTotalOnlineCount() {
            return getOnlineCount() + 1;
        }

        public void broadcastProject(String projectJson, String targetUsername) {
            if (projectJson == null) return;
            synchronized (projectLock) {
                roomProjectPayload = projectJson;
                roomProject = null;
                roomProjectDecodeError = null;
            }
            try {
                JSONObject data = new JSONObject().put("type", "project-update").put("project", projectJson);
                for (Client c : clients.values()) {
                    if (!c.authenticated) continue;
                    if (targetUsername != null && !targetUsername.equals(c.username)) continue;
                    sendSecure(c, data);
                }
            } catch (JSONException ignored) {
            }
        }

        public void sendChat(String text) {
            long timestamp = System.currentTimeMillis();
            try {
                JSONObject data = new JSONObject()
                        .put("type", "chat")
                        .put("from", hostName)
                        .put("avatar", hostAvatar)
                        .put("text", text == null ? "" : text)
                        .put("timestamp", timestamp);
                for (Client c : clients.values()) {
                    if (!c.authenticated) continue;
                    sendSecure(c, withSelf(data, false));
                }
                if (cb != null) cb.onChatMessage(withSelf(data, true));
            } catch (JSONException ignored) {
            }
        }

        public void end() {
            if (!running && serverSocket == null) return;
            running = false;
            if (scheduler != null) scheduler.shutdownNow();

            try {
                JSONObject endMessage = new JSONObject()
                        .put("type", "collaboration-ended")
                        .put("reason", "host-ended");
                for (Client c : clients.values()) sendSecure(c, endMessage);
            } catch (JSONException ignored) {
            }
            for (Client c : clients.values()) closeClient(c);
            clients.clear();
            ipFails.clear();
            discoverRates.clear();
            synchronized (projectLock) {
                roomProjectPayload = null;
                roomProject = null;
                roomProjectDecodeError = null;
            }
            if (serverSocket != null) {
                try {
                    serverSocket.close();
                } catch (IOException ignored) {
                }
            }
        }

        private void heartbeatLoop() {
            while (running) {
                try {
                    Thread.sleep(HEARTBEAT_INTERVAL_MS);
                } catch (InterruptedException e) {
                    return;
                }
                if (!running) return;
                long now = System.currentTimeMillis();

                Iterator<Map.Entry<String, IpFail>> it = ipFails.entrySet().iterator();
                while (it.hasNext()) {
                    Map.Entry<String, IpFail> e = it.next();
                    IpFail entry = e.getValue();
                    boolean expired = entry.blockedUntil <= now;
                    boolean idle = now - entry.lastFailure > 10 * 60 * 1000;
                    if (expired && idle) it.remove();
                }
                Iterator<Map.Entry<String, DiscoverRate>> dit = discoverRates.entrySet().iterator();
                while (dit.hasNext()) {
                    Map.Entry<String, DiscoverRate> e = dit.next();
                    if (now - e.getValue().windowStart > DISCOVER_RATE_WINDOW_MS) dit.remove();
                }

                for (Client c : clients.values()) {
                    if (c.closed) continue;
                    if (now - c.lastSeen > HEARTBEAT_TIMEOUT_MS) {
                        handleClose(c);
                    } else {
                        try {
                            synchronized (c.sendLock) {
                                sendFrame(c.out, OPCODE_PING, new byte[0]);
                            }
                        } catch (IOException ignored) {
                        }
                    }
                }
            }
        }

        private void closeClient(Client c) {
            if (c.closed) return;
            c.closed = true;
            clients.remove(c.socket, c);
            if (c.authTimeout != null) {
                c.authTimeout.cancel(false);
                c.authTimeout = null;
            }
            c.authChallenge = null;
            closeQuietly(c.socket);
        }

        private void handleClose(Client c) {
            if (c.closed) return;
            boolean wasAuthenticated = c.authenticated;
            String username = c.username;
            closeClient(c);
            if (!wasAuthenticated) return;

            for (Client other : clients.values()) {
                if (!other.authenticated) continue;
                try {
                    sendSecure(other, new JSONObject()
                            .put("type", "member-left")
                            .put("username", username)
                            .put("onlineCount", getTotalOnlineCount())
                            .put("members", getRoster()));
                } catch (JSONException ignored) {
                }
            }
            if (cb != null) cb.onClientLeave(username);
        }

        // ---- Host 内部结构 ----

        private static final class Challenge {
            final byte[] nonce;
            final byte[] salt;
            final int iterations;
            final long expiresAt;

            Challenge(byte[] nonce, byte[] salt, int iterations, long expiresAt) {
                this.nonce = nonce;
                this.salt = salt;
                this.iterations = iterations;
                this.expiresAt = expiresAt;
            }
        }

        private static final class IpFail {
            int count = 0;
            long blockedUntil = 0;
            long lastFailure = 0;
        }

        private static final class DiscoverRate {
            long windowStart = 0;
            int count = 0;
        }

        private final class Client {
            final Socket socket;
            final String ip;
            final OutputStream out;
            final ByteAccumulator acc = new ByteAccumulator();
            final Object sendLock = new Object();
            final int id;

            volatile boolean closed = false;
            volatile boolean authenticated = false;
            volatile long lastSeen = System.currentTimeMillis();
            volatile String username;
            volatile String avatar;
            volatile byte[] sessionKey = null;
            volatile String authNickname = "";
            volatile String authAvatar = "";
            volatile Challenge authChallenge;
            volatile int authFailures = 0;
            volatile int authInitCount = 0;
            volatile long lastResyncAt = 0;
            ScheduledFuture<?> authTimeout;

            Client(Socket socket, String ip, OutputStream out) {
                this.socket = socket;
                this.ip = ip;
                this.out = out;
                this.id = clientCounter.incrementAndGet();
            }
        }
    }

    // ====================================================================
    // 6. Join（WebSocket 客户端）
    // ====================================================================

    public interface JoinCallback {
        void onConnected(JSONObject authResult);

        void onChatMessage(JSONObject message);

        void onProjectUpdate(JSONObject data);

        void onPermissionDenied(JSONObject message);

        void onMemberJoined(JSONObject message);

        void onMemberLeft(JSONObject message);

        void onEnded(String reason);

        void onError(String error);
    }

    public static class Join {
        private static final int CONNECT_TIMEOUT_MS = 10000;
        private static final long PING_INTERVAL_MS = 25000;
        private static final long PONG_TIMEOUT_MS = 70000;

        private final String ip;
        private final int port;
        private final String password;
        private final String nickname;
        private final String avatar;
        private final JoinCallback cb;

        private final Object sendLock = new Object();
        private final ByteAccumulator acc = new ByteAccumulator();

        private Socket socket;
        private InputStream in;
        private OutputStream out;
        private volatile boolean closed = false;
        private volatile boolean connected = false;

        // 握手状态
        private volatile boolean handshakeDone = false;
        private volatile boolean handshakeSuccess = false;
        private volatile String handshakeError = null;
        private volatile AuthState authState;
        private volatile JSONObject authResult;
        private volatile byte[] sessionKey = null;

        private volatile long lastPongTime = 0;
        private Thread readerThread;
        private Thread heartbeatThread;

        public Join(String ip, int port, String password, String nickname, String avatar, JoinCallback cb) {
            this.ip = ip;
            this.port = port;
            this.password = password;
            this.nickname = nickname == null ? "" : nickname.trim();
            this.avatar = (avatar == null || avatar.isEmpty()) ? "👤" : avatar;
            this.cb = cb;
        }

        /** 阻塞握手，成功返回 true；失败返回 false 并通过 onError 回调。 */
        public boolean connect() {
            try {
                socket = new Socket();
                socket.connect(new InetSocketAddress(ip, port), CONNECT_TIMEOUT_MS);
                try { socket.setTcpNoDelay(true); } catch (IOException ignored) {}
                socket.setSoTimeout(CONNECT_TIMEOUT_MS);
                in = socket.getInputStream();
                out = socket.getOutputStream();

                byte[] keyBytes = new byte[16];
                RNG.nextBytes(keyBytes);
                String key = Base64.encodeToString(keyBytes, Base64.NO_WRAP);
                String request = "GET / HTTP/1.1\r\n"
                        + "Host: " + ip + ":" + port + "\r\n"
                        + "Upgrade: websocket\r\n"
                        + "Connection: Upgrade\r\n"
                        + "Sec-WebSocket-Key: " + key + "\r\n"
                        + "Sec-WebSocket-Version: 13\r\n\r\n";
                out.write(request.getBytes(StandardCharsets.US_ASCII));
                out.flush();

                String header = readHttpHeaders(in);
                if (!header.startsWith("HTTP/1.1 101") && !header.startsWith("HTTP/1.0 101")) {
                    fail("连接失败");
                    return false;
                }
                String expectedAccept = Base64.encodeToString(sha1(key + MAGIC_STRING), Base64.NO_WRAP);
                boolean acceptOK = false;
                for (String line : header.split("\r\n")) {
                    int idx = line.indexOf(':');
                    if (idx > 0 && "sec-websocket-accept".equals(line.substring(0, idx).trim().toLowerCase(Locale.US))) {
                        acceptOK = expectedAccept.equals(line.substring(idx + 1).trim());
                        break;
                    }
                }
                if (!acceptOK) {
                    fail("房间身份校验失败，请确认网络环境");
                    return false;
                }

                sendPlainJson(new JSONObject().put("type", "auth-init")
                        .put("version", AUTH_PROTOCOL_VERSION)
                        .put("nickname", nickname).put("avatar", avatar));

                byte[] tmp = new byte[8192];
                while (!closed && !handshakeDone) {
                    int n;
                    try {
                        n = in.read(tmp);
                    } catch (SocketTimeoutException e) {
                        handshakeError = "连接超时";
                        break;
                    } catch (IOException e) {
                        handshakeError = "连接失败";
                        break;
                    }
                    if (n < 0) {
                        handshakeError = "连接已断开";
                        break;
                    }
                    acc.append(tmp, 0, n);
                    if (acc.size() > MAX_UNAUTHENTICATED_BUFFER_BYTES) {
                        handshakeError = "认证数据过大";
                        break;
                    }
                    Frame frame;
                    while ((frame = parseFrame(acc.data, acc.readPos, acc.size())) != null) {
                        acc.consume(frame.bytesRead);
                        handleFrame(frame);
                        if (handshakeDone) break;
                    }
                }

                if (!handshakeSuccess) {
                    fail(handshakeError == null ? "认证失败" : handshakeError);
                    return false;
                }

                socket.setSoTimeout(30000);
                connected = true;
                lastPongTime = System.currentTimeMillis();
                // 先回调 onConnected（发送 isCollaborating 状态、复位状态机），再启动读线程，
                // 避免主机立即推送的首个 project-update 早于协作状态到达编辑器。
                if (cb != null) cb.onConnected(authResult);
                readerThread = new Thread(this::readerLoop, "nw-join-reader");
                readerThread.setDaemon(true);
                readerThread.start();
                heartbeatThread = new Thread(this::heartbeatLoop, "nw-join-heartbeat");
                heartbeatThread.setDaemon(true);
                heartbeatThread.start();
                return true;
            } catch (Throwable e) {
                fail("连接失败");
                return false;
            }
        }

        private static String readHttpHeaders(InputStream in) throws IOException {
            ByteArrayOutputStream hb = new ByteArrayOutputStream();
            int last = 0;
            while (true) {
                int c = in.read();
                if (c < 0) throw new IOException("eof in headers");
                hb.write(c);
                last = ((last << 8) | c) & 0xffffffff;
                if (last == 0x0d0a0d0a) break;
                if (hb.size() > 65536) throw new IOException("headers too large");
            }
            return new String(hb.toByteArray(), StandardCharsets.ISO_8859_1);
        }

        private void fail(String error) {
            closeQuietly(socket);
            closed = true;
            if (cb != null) cb.onError(error);
        }

        private void handleFrame(Frame frame) {
            int opcode = frame.opcode;
            if (opcode == OPCODE_CLOSE) {
                onConnectionLost();
                return;
            }
            if (opcode == OPCODE_PING) {
                try {
                    synchronized (sendLock) {
                        sendFrameMasked(out, OPCODE_PONG, frame.payload);
                    }
                } catch (IOException ignored) {
                }
                return;
            }
            if (opcode == OPCODE_PONG) {
                lastPongTime = System.currentTimeMillis();
                return;
            }
            if (opcode != OPCODE_TEXT) return;

            String text = new String(frame.payload, StandardCharsets.UTF_8);
            if (exceedsJsonDepth(text, MAX_JSON_DEPTH)) {
                if (!handshakeSuccess) { handshakeError = "数据格式无效"; handshakeDone = true; }
                else onConnectionLost();
                return;
            }
            JSONObject message;
            try {
                message = new JSONObject(text);
            } catch (Throwable e) {
                return;
            }
            String type = message.optString("type", "");
            if ("auth-challenge".equals(type) || "auth-result".equals(type)) {
                if (!handshakeDone) handleHandshakeMessage(message);
                return;
            }
            // v3：认证成功前丢弃所有非认证消息（project-update / chat / member-* 等）
            if (!handshakeSuccess) return;
            // v3：认证后每条入站消息必须携带有效会话 MAC，否则丢弃
            if (!verifySignedMessage(sessionKey, message, text)) return;
            routeMessage(type, message);
        }

        private void handleHandshakeMessage(JSONObject message) {
            if (handshakeDone) return;
            String type = message.optString("type", "");
            if ("auth-challenge".equals(type)) {
                // v3：已处理过 challenge 时忽略后续 challenge
                if (authState != null) return;
                authState = createAuthState(password, message);
                if (authState == null) {
                    // 校验失败直接关闭连接并提示协议不兼容
                    handshakeDone = true;
                    handshakeSuccess = false;
                    handshakeError = AUTH_INCOMPATIBLE_ERROR;
                    closed = true;
                    closeQuietly(socket);
                    return;
                }
                try {
                    sendPlainJson(new JSONObject().put("type", "auth").put("proof", authState.proof()));
                } catch (Exception e) {
                    handshakeDone = true;
                    handshakeSuccess = false;
                    handshakeError = "连接失败";
                }
                return;
            }
            if ("auth-result".equals(type)) {
                handshakeDone = true;
                if (message.optBoolean("success")) {
                    if (authState == null || !authState.verifyServerProof(message.optString("serverProof", ""))) {
                        handshakeSuccess = false;
                        handshakeError = "房间身份校验失败，请确认网络环境";
                        return;
                    }
                    handshakeSuccess = true;
                    authResult = message;
                    sessionKey = authState.sessionKey;
                } else {
                    handshakeSuccess = false;
                    handshakeError = message.optString("error", "认证失败");
                }
            }
        }

        private void routeMessage(String type, JSONObject message) {
            if (cb == null) return;
            switch (type) {
                case "chat":
                    cb.onChatMessage(message);
                    break;
                case "project-update":
                    try {
                        Object proj = message.opt("project");
                        Object outProj = (proj == null || proj == JSONObject.NULL) ? "" : proj;
                        cb.onProjectUpdate(new JSONObject()
                                .put("project", outProj)
                                .put("from", message.optString("from", "")));
                    } catch (JSONException ignored) {
                    }
                    break;
                case "project-update-rejected":
                    cb.onPermissionDenied(message);
                    break;
                case "pong":
                    lastPongTime = System.currentTimeMillis();
                    break;
                case "member-joined":
                    cb.onMemberJoined(message);
                    break;
                case "member-left":
                    cb.onMemberLeft(message);
                    break;
                case "collaboration-ended":
                    closed = true;
                    connected = false;
                    handshakeSuccess = false;
                    sessionKey = null;
                    if (heartbeatThread != null) heartbeatThread.interrupt();
                    closeQuietly(socket);
                    cb.onEnded(message.optString("reason", ""));
                    break;
                default:
                    break;
            }
        }

        private void readerLoop() {
            byte[] tmp = new byte[8192];
            while (!closed) {
                try {
                    // 先排空握手阶段已读入但尚未处理的完整帧（主机紧随 auth-result 推送的工程），
                    // 否则 acc 中残留的完整帧会等下一次 in.read 或 30s soTimeout 后才被处理。
                    boolean progressed = true;
                    while (progressed && !closed) {
                        progressed = false;
                        Frame frame;
                        while ((frame = parseFrame(acc.data, acc.readPos, acc.size())) != null) {
                            acc.consume(frame.bytesRead);
                            progressed = true;
                            handleFrame(frame);
                            if (closed) return;
                        }
                    }
                    if (closed) break;
                    if (acc.size() > MAX_BUFFER_BYTES_CLIENT) {
                        onConnectionLost();
                        break;
                    }
                    int n = in.read(tmp);
                    if (n < 0) {
                        onConnectionLost();
                        break;
                    }
                    acc.append(tmp, 0, n);
                    if (acc.size() > MAX_BUFFER_BYTES_CLIENT) {
                        onConnectionLost();
                        break;
                    }
                    Frame frame;
                    while ((frame = parseFrame(acc.data, acc.readPos, acc.size())) != null) {
                        acc.consume(frame.bytesRead);
                        handleFrame(frame);
                        if (closed) break;
                    }
                } catch (SocketTimeoutException e) {
                    continue;
                } catch (IOException e) {
                    onConnectionLost();
                    break;
                } catch (Throwable t) {
                    onConnectionLost();
                    break;
                }
            }
        }

        private static final int MAX_BUFFER_BYTES_CLIENT = 64 * 1024 * 1024;

        private void heartbeatLoop() {
            while (!closed) {
                try {
                    Thread.sleep(PING_INTERVAL_MS);
                } catch (InterruptedException e) {
                    return;
                }
                if (closed) return;
                if (System.currentTimeMillis() - lastPongTime > PONG_TIMEOUT_MS) {
                    onConnectionLost();
                    return;
                }
                sendPing();
            }
        }

        private void onConnectionLost() {
            if (closed) return;
            closed = true;
            connected = false;
            handshakeSuccess = false;
            sessionKey = null;
            if (heartbeatThread != null) heartbeatThread.interrupt();
            closeQuietly(socket);
            if (cb != null) cb.onEnded("connection-lost");
        }

        /** 认证前明文 JSON（auth-init / auth）。 */
        private void sendPlainJson(JSONObject json) {
            try {
                synchronized (sendLock) {
                    if (closed || out == null) return;
                    sendFrameMasked(out, OPCODE_TEXT, json.toString().getBytes(StandardCharsets.UTF_8));
                }
            } catch (IOException ignored) {
            }
        }

        /** v3：认证后所有消息附加 sessionKey 的 HMAC 签名再发送。 */
        private void sendSignedJson(JSONObject json) {
            if (sessionKey == null) return;
            String signed = signMessage(sessionKey, json);
            if (signed == null) return;
            try {
                synchronized (sendLock) {
                    if (closed || out == null) return;
                    sendFrameMasked(out, OPCODE_TEXT, signed.getBytes(StandardCharsets.UTF_8));
                }
            } catch (IOException ignored) {
            }
        }

        // ---- Join 公共 API ----

        public void sendChat(String text) {
            if (!connected || closed) return;
            try {
                sendSignedJson(new JSONObject().put("type", "chat").put("text", text == null ? "" : text));
            } catch (JSONException ignored) {
            }
        }

        public void sendProjectUpdate(String projectJson) {
            if (!connected || closed) return;
            try {
                sendSignedJson(new JSONObject().put("type", "project-update")
                        .put("project", projectJson == null ? "" : projectJson));
            } catch (JSONException ignored) {
            }
        }

        public void sendPing() {
            if (!connected || closed) return;
            try {
                sendSignedJson(new JSONObject().put("type", "ping"));
            } catch (JSONException ignored) {
            }
        }

        public boolean isConnected() {
            return connected && !closed;
        }

        /** 主动离开：不发 connection-lost，不触发 onEnded。 */
        public void close() {
            closed = true;
            connected = false;
            handshakeSuccess = false;
            sessionKey = null;
            if (heartbeatThread != null) heartbeatThread.interrupt();
            closeQuietly(socket);
        }
    }

    /* ============================================================
     * 局域网 IP 选择、加入地址解析与房间发现
     * ============================================================ */
    private static final java.util.regex.Pattern AUTH_HEX_UUID =
            java.util.regex.Pattern.compile("^[0-9a-fA-F-]{8,}$");

    private static boolean isNonLanInterface(String iname) {
        String s = iname == null ? "" : iname.toLowerCase(Locale.US);
        return s.startsWith("rmnet") || s.startsWith("ccmni") || s.startsWith("wwan")
                || s.startsWith("pdp") || s.startsWith("tun") || s.startsWith("tap")
                || s.startsWith("ipsec") || s.startsWith("ppp") || s.startsWith("wg")
                || s.startsWith("utun") || s.startsWith("docker") || s.startsWith("veth")
                || s.startsWith("br-") || s.startsWith("virbr");
    }

    private static boolean isPrimaryLanInterface(String iname) {
        String s = iname == null ? "" : iname.toLowerCase(Locale.US);
        return s.startsWith("wlan") || s.startsWith("swlan") || s.startsWith("eth")
                || s.startsWith("en") || s.startsWith("ap") || s.startsWith("softap")
                || s.startsWith("rndis") || s.startsWith("usb") || s.startsWith("ncm");
    }

    private static long ipv4ToLong(String ip) {
        try {
            String[] p = ip.split("\\.");
            if (p.length != 4) return -1;
            long v = 0;
            for (int i = 0; i < 4; i++) {
                int n = Integer.parseInt(p[i]);
                if (n < 0 || n > 255) return -1;
                v = (v << 8) | n;
            }
            return v;
        } catch (Exception e) {
            return -1;
        }
    }

    private static String longToIpv4(long v) {
        return ((v >> 24) & 0xff) + "." + ((v >> 16) & 0xff) + "." + ((v >> 8) & 0xff) + "." + (v & 0xff);
    }

    private static boolean isPrivateIpv4(String ip) {
        long v = ipv4ToLong(ip);
        if (v < 0) return false;
        long b1 = (v >> 24) & 0xff, b2 = (v >> 16) & 0xff;
        return b1 == 10 || (b1 == 192 && b2 == 168) || (b1 == 172 && b2 >= 16 && b2 <= 31);
    }

    /** 选一个最适合展示/分享给他人的局域网 IPv4（Wi-Fi > 有线/热点 > USB > Wi-Fi Direct > 移动数据/VPN）。 */
    public static String getPreferredLanIP() {
        String bestIp = null;
        int bestScore = Integer.MIN_VALUE;
        try {
            java.util.Enumeration<java.net.NetworkInterface> nifs = java.net.NetworkInterface.getNetworkInterfaces();
            while (nifs.hasMoreElements()) {
                java.net.NetworkInterface nif = nifs.nextElement();
                if (nif.isLoopback() || !nif.isUp()) continue;
                String iname = nif.getName() == null ? "" : nif.getName().toLowerCase(Locale.US);
                java.util.Enumeration<java.net.InetAddress> addrs = nif.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    java.net.InetAddress a = addrs.nextElement();
                    if (!(a instanceof java.net.Inet4Address) || a.isLoopbackAddress()
                            || a.isLinkLocalAddress()) continue;
                    String ip = a.getHostAddress();
                    int score;
                    if (iname.startsWith("wlan") || iname.startsWith("swlan")) score = 1100;
                    else if (iname.startsWith("eth") || iname.startsWith("en")) score = 1000;
                    else if (iname.startsWith("ap") || iname.startsWith("softap")) score = 950;
                    else if (iname.startsWith("rndis") || iname.startsWith("usb") || iname.startsWith("ncm")) score = 900;
                    else if (iname.startsWith("p2p")) score = 400;
                    else if (isNonLanInterface(iname)) score = iname.startsWith("tun") || iname.startsWith("tap") ? 40 : 120;
                    else score = 600;
                    if (ip.startsWith("192.168.")) score += 100;
                    else if (isPrivateIpv4(ip)) score += 60;
                    if (score > bestScore) { bestScore = score; bestIp = ip; }
                }
            }
        } catch (Throwable ignored) {
        }
        return bestIp != null ? bestIp : "127.0.0.1";
    }

    /**
     * 归一化用户输入的加入地址：兼容粘贴 "http://192.168.1.5:8080"、"192.168.1.5:8080/..." 等。
     * 返回 {host, port}（显式写在地址里的端口优先于 defaultPort）。
     */
    public static JSONObject parseJoinTarget(String raw, int defaultPort) {
        String s = raw == null ? "" : raw.trim();
        s = s.replaceFirst("(?i)^(https?|wss?)://", "");
        int slash = s.indexOf('/');
        if (slash >= 0) s = s.substring(0, slash);
        String host = s;
        int outPort = (defaultPort >= 1 && defaultPort <= 65535) ? defaultPort : 8080;
        if (s.startsWith("[")) {
            int close = s.indexOf(']');
            if (close > 0) {
                host = s.substring(1, close);
                if (s.length() > close + 1 && s.charAt(close + 1) == ':') {
                    try {
                        int p = Integer.parseInt(s.substring(close + 2).trim());
                        if (p >= 1 && p <= 65535) outPort = p;
                    } catch (Exception ignored) {}
                }
            }
        } else {
            int firstColon = s.indexOf(':');
            if (firstColon >= 0 && firstColon == s.lastIndexOf(':')) {
                host = s.substring(0, firstColon).trim();
                try {
                    int p = Integer.parseInt(s.substring(firstColon + 1).trim());
                    if (p >= 1 && p <= 65535) outPort = p;
                } catch (Exception ignored) {}
            }
        }
        try {
            return new JSONObject().put("host", host).put("port", outPort);
        } catch (JSONException e) {
            return new JSONObject();
        }
    }

    /**
     * 扫描局域网内指定端口的协作房间（协议与桌面版一致：HTTP GET /discover）。
     * 使用非阻塞 NIO 并行探测候选地址（直连 SocketChannel，不经过系统 HTTP 代理；
     * 单线程同时发起全部连接，约 2 秒内完成整个网段，不像分波次线程池那样
     * 依赖上百个线程、也不会因等待超时截断而漏掉网段后半段的主机）。
     * 阻塞调用，必须由调用方放到子线程。
     */
    public static JSONArray discoverSessions(int port) {
        return discoverSessions(port, java.util.Collections.<String>emptyList(),
                java.util.Collections.<String>emptyList());
    }

    /**
     * @param extraLocalIPs   由系统 API 提供的本机 Wi-Fi/有线 IPv4（高优先级提示）
     * @param extraGatewayIPs 系统 Wi-Fi DHCP / 路由网关 IPv4（用于把网关所在 /24 也纳入主扫描）
     */
    public static JSONArray discoverSessions(int port, List<String> extraLocalIPs, List<String> extraGatewayIPs) {
        final int probePort = (port >= 1 && port <= 65535) ? port : 8080;
        final java.util.LinkedHashSet<String> ordered = new java.util.LinkedHashSet<>();

        // 1. 回环与本机 IPv4（含系统提示的 Wi-Fi/有线地址）优先
        ordered.add("127.0.0.1");
        final java.util.LinkedHashSet<String> localIPs = new java.util.LinkedHashSet<>();
        if (extraLocalIPs != null) {
            for (String ip : extraLocalIPs) {
                if (ip != null && ipv4ToLong(ip) >= 0 && !ip.startsWith("127.")) localIPs.add(ip);
            }
        }
        try {
            java.util.Enumeration<NetworkInterface> nifs = NetworkInterface.getNetworkInterfaces();
            while (nifs != null && nifs.hasMoreElements()) {
                NetworkInterface nif = nifs.nextElement();
                if (nif == null || nif.isLoopback() || !nif.isUp()) continue;
                java.util.Enumeration<InetAddress> addrs = nif.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress a = addrs.nextElement();
                    if (a instanceof Inet4Address && !a.isLoopbackAddress() && !a.isLinkLocalAddress()) {
                        localIPs.add(a.getHostAddress());
                    }
                }
            }
        } catch (Throwable ignored) {}
        ordered.addAll(localIPs);

        // 2. 各局域网接口所在 /24（Wi-Fi/热点/有线/网关网段优先；移动数据、VPN 等跳过）
        final java.util.LinkedHashSet<Long> primary = new java.util.LinkedHashSet<>();
        final java.util.LinkedHashSet<Long> secondary = new java.util.LinkedHashSet<>();
        if (extraGatewayIPs != null) {
            for (String gw : extraGatewayIPs) {
                long g = ipv4ToLong(gw);
                if (g >= 0 && !gw.startsWith("127.") && isPrivateIpv4(gw)) addSlash24(g, primary);
            }
        }
        try {
            java.util.Enumeration<NetworkInterface> nifs = NetworkInterface.getNetworkInterfaces();
            while (nifs != null && nifs.hasMoreElements()) {
                NetworkInterface nif = nifs.nextElement();
                if (nif == null || nif.isLoopback() || !nif.isUp()) continue;
                String iname = nif.getName() == null ? "" : nif.getName().toLowerCase(Locale.US);
                if (isNonLanInterface(iname)) continue; // 移动数据/VPN 网段不做整段空扫
                for (InterfaceAddress ia : nif.getInterfaceAddresses()) {
                    if (ia == null) continue;
                    InetAddress addr = ia.getAddress();
                    if (!(addr instanceof Inet4Address) || addr.isLoopbackAddress() || addr.isLinkLocalAddress()) continue;
                    String ip = addr.getHostAddress();
                    long v = ipv4ToLong(ip);
                    if (v < 0 || !isPrivateIpv4(ip)) continue; // 公网地址不整段扫描
                    java.util.LinkedHashSet<Long> target = isPrimaryLanInterface(iname) ? primary : secondary;
                    addSlash24(v, target);
                    // 前缀比 /24 更小的大子网（/23 等）：补齐本机相邻 ±768 地址（含相邻 /24），
                    // 其余仍交给主 /24；限制总数避免异常大子网产生海量探测。
                    int prefix = ia.getNetworkPrefixLength();
                    if (prefix < 24 && prefix >= 16) {
                        long mask = (0xffffffffL << (32 - prefix)) & 0xffffffffL;
                        long net = (v & mask) + 1;
                        long bcast = (v & mask) | (~mask & 0xffffffffL);
                        long lo = Math.max(net, v - 768), hi = Math.min(bcast - 1, v + 768);
                        for (long x = lo; x <= hi; x++) {
                            long mod = x & 0xffL;
                            if (mod != 0 && mod != 255) target.add(x);
                        }
                    }
                }
            }
        } catch (Throwable ignored) {}
        // 系统提示的本机 IP 所在 /24 也并入主扫描
        for (String ip : localIPs) {
            long v = ipv4ToLong(ip);
            if (v >= 0 && isPrivateIpv4(ip)) addSlash24(v, primary);
        }
        for (Long v : primary) ordered.add(longToIpv4(v));
        for (Long v : secondary) ordered.add(longToIpv4(v));

        final List<String> candidates = new ArrayList<>();
        for (String ip : ordered) {
            if (candidates.size() >= 1536) break; // 极端多网卡环境的上限保护
            candidates.add(ip);
        }
        final List<JSONObject> raw = probeDiscoverBulk(candidates, probePort, 1900, 3000);

        // 去重：同一房间 id 在多个地址（如回环 + 本机网卡）应答时只留一条，
        // 优先保留真实网卡地址（便于展示/分享），回环地址仅在没有其他地址时保留。
        JSONArray arr = new JSONArray();
        java.util.LinkedHashMap<String, JSONObject> byRoom = new java.util.LinkedHashMap<>();
        for (JSONObject info : raw) {
            if (!info.optBoolean("ok", false)) continue;
            String roomId = info.optString("id", "");
            String ip = info.optString("__probeIp", "");
            String key = !roomId.isEmpty() ? "id:" + roomId
                    : "name:" + info.optString("roomName", "") + "|" + info.optInt("port", probePort);
            JSONObject found = new JSONObject();
            try {
                found.put("id", roomId);
                found.put("ip", ip);
                found.put("port", info.optInt("port", probePort));
                found.put("roomName", info.optString("roomName", ""));
                found.put("hostName", info.optString("hostName", ""));
                found.put("hostAvatar", info.optString("hostAvatar", ""));
                found.put("onlineCount", info.optInt("onlineCount", 1));
            } catch (JSONException ignored) {}
            JSONObject existing = byRoom.get(key);
            if (existing != null) {
                if ("127.0.0.1".equals(existing.optString("ip", "")) && !ip.isEmpty() && !"127.0.0.1".equals(ip)) {
                    try { existing.put("ip", ip); } catch (JSONException ignored) {}
                }
                continue;
            }
            byRoom.put(key, found);
            arr.put(found);
        }
        return arr;
    }

    private static void addSlash24(long v, java.util.Set<Long> out) {
        long base = v & 0xffffff00L;
        for (int i = 1; i < 255; i++) out.add(base | i);
    }

    /** 单个非阻塞探测状态。 */
    private static final class DiscoverProbe {
        final String ip;
        final SocketChannel channel;
        final ByteArrayOutputStream resp = new ByteArrayOutputStream();
        ByteBuffer reqBuf;
        int phase; // 0=connecting, 1=writing request, 2=reading response
        DiscoverProbe(String ip, SocketChannel channel) {
            this.ip = ip;
            this.channel = channel;
        }
    }

    /**
     * 非阻塞并行探测：一次向所有候选 IP 发起 connect，单线程 Selector 回收响应。
     * 全程只用 1 个线程 + 1 个 Selector，避免手机上创建上百线程与分波次超时截断。
     */
    private static List<JSONObject> probeDiscoverBulk(List<String> ips, int port,
                                                       int connectTimeoutMs, int overallTimeoutMs) {
        final List<JSONObject> out = new ArrayList<>();
        if (ips == null || ips.isEmpty()) return out;
        Selector selector = null;
        final java.util.LinkedHashSet<DiscoverProbe> probes = new java.util.LinkedHashSet<>();
        try {
            selector = Selector.open();
            final long start = System.currentTimeMillis();
            final long deadline = start + Math.max(500, overallTimeoutMs);
            final long connectDeadline = start + Math.max(300, connectTimeoutMs);
            for (String ip : ips) {
                SocketChannel ch = null;
                try {
                    InetAddress addr = InetAddress.getByName(ip);
                    InetSocketAddress target = new InetSocketAddress(addr, port);
                    ch = SocketChannel.open();
                    ch.configureBlocking(false);
                    try { ch.socket().setTcpNoDelay(true); } catch (Throwable ignored) {}
                    boolean immediate = ch.connect(target);
                    DiscoverProbe p = new DiscoverProbe(ip, ch);
                    p.phase = immediate ? 1 : 0;
                    ch.register(selector, immediate ? SelectionKey.OP_WRITE : SelectionKey.OP_CONNECT, p);
                    probes.add(p);
                } catch (Throwable t) {
                    if (ch != null) try { ch.close(); } catch (Throwable ignored) {}
                }
            }
            while (!probes.isEmpty()) {
                long now = System.currentTimeMillis();
                if (now >= deadline) break;
                int ready;
                try {
                    ready = selector.select(Math.min(deadline - now, 100));
                } catch (Throwable t) {
                    break;
                }
                if (ready > 0) {
                    Iterator<SelectionKey> it = selector.selectedKeys().iterator();
                    while (it.hasNext()) {
                        SelectionKey key = it.next();
                        it.remove();
                        DiscoverProbe p = (DiscoverProbe) key.attachment();
                        if (p == null) continue;
                        try {
                            if (!key.isValid()) { closeProbe(selector, probes, p); continue; }
                            if (p.phase == 0 && key.isConnectable()) {
                                if (System.currentTimeMillis() > connectDeadline) {
                                    closeProbe(selector, probes, p);
                                    continue;
                                }
                                boolean ok;
                                try { ok = p.channel.finishConnect(); }
                                catch (Throwable t) { ok = false; }
                                if (!ok) { closeProbe(selector, probes, p); continue; }
                                p.phase = 1;
                                key.interestOps(SelectionKey.OP_WRITE);
                            }
                            if (p.phase == 1) {
                                if (p.reqBuf == null) {
                                    String req = "GET /discover HTTP/1.1\r\nHost: " + p.ip + ":" + port
                                            + "\r\nAccept: application/json\r\nConnection: close\r\n\r\n";
                                    p.reqBuf = ByteBuffer.wrap(req.getBytes(StandardCharsets.US_ASCII));
                                }
                                try { p.channel.write(p.reqBuf); } catch (Throwable ignored) {}
                                if (!p.reqBuf.hasRemaining()) {
                                    p.phase = 2;
                                    if (key.isValid()) key.interestOps(SelectionKey.OP_READ);
                                }
                            }
                            if (p.phase == 2) {
                                ByteBuffer buf = ByteBuffer.allocate(8192);
                                boolean done = false;
                                while (true) {
                                    buf.clear();
                                    int n;
                                    try { n = p.channel.read(buf); }
                                    catch (Throwable t) { n = -1; }
                                    if (n > 0) {
                                        p.resp.write(buf.array(), 0, n);
                                        if (p.resp.size() > 128 * 1024) { done = true; break; }
                                        if (discoverResponseComplete(p.resp)) { done = true; break; }
                                    } else if (n < 0) {
                                        done = true;
                                        break;
                                    } else {
                                        break;
                                    }
                                }
                                if (done) {
                                    addDiscoverResult(out, p);
                                    closeProbe(selector, probes, p);
                                }
                            }
                        } catch (Throwable t) {
                            closeProbe(selector, probes, p);
                        }
                    }
                }
                long now2 = System.currentTimeMillis();
                if (now2 >= connectDeadline) {
                    for (DiscoverProbe p : new ArrayList<>(probes)) {
                        if (p.phase == 0) closeProbe(selector, probes, p);
                    }
                }
            }
        } catch (Throwable ignored) {
        } finally {
            for (DiscoverProbe p : new ArrayList<>(probes)) {
                try { p.channel.close(); } catch (Throwable ignored) {}
            }
            try { if (selector != null) selector.close(); } catch (Throwable ignored) {}
        }
        return out;
    }

    private static void closeProbe(Selector selector, java.util.Set<DiscoverProbe> probes, DiscoverProbe p) {
        probes.remove(p);
        try {
            SelectionKey k = p.channel.keyFor(selector);
            if (k != null) k.cancel();
        } catch (Throwable ignored) {}
        try { p.channel.close(); } catch (Throwable ignored) {}
    }

    /** HTTP 响应是否已收齐（有 Content-Length 且正文收满）。 */
    private static boolean discoverResponseComplete(ByteArrayOutputStream resp) {
        try {
            byte[] b = resp.toByteArray();
            int hend = -1;
            for (int i = 0; i + 3 < b.length; i++) {
                if (b[i] == '\r' && b[i + 1] == '\n' && b[i + 2] == '\r' && b[i + 3] == '\n') {
                    hend = i + 4;
                    break;
                }
            }
            if (hend < 0) return false;
            String head = new String(b, 0, hend, StandardCharsets.ISO_8859_1);
            int cl = -1;
            for (String line : head.split("\r\n")) {
                int c = line.indexOf(':');
                if (c > 0 && "content-length".equalsIgnoreCase(line.substring(0, c).trim())) {
                    try { cl = Integer.parseInt(line.substring(c + 1).trim()); } catch (Exception ignored) {}
                }
            }
            return cl >= 0 && b.length - hend >= cl;
        } catch (Throwable t) {
            return false;
        }
    }

    /** 解析已收完的 /discover 响应并加入结果列表（异常一律忽略，单条坏响应不影响其他主机）。 */
    private static void addDiscoverResult(List<JSONObject> out, DiscoverProbe p) {
        try {
            byte[] b = p.resp.toByteArray();
            int hend = -1;
            for (int i = 0; i + 3 < b.length; i++) {
                if (b[i] == '\r' && b[i + 1] == '\n' && b[i + 2] == '\r' && b[i + 3] == '\n') {
                    hend = i + 4;
                    break;
                }
            }
            if (hend < 0) return;
            String head = new String(b, 0, hend, StandardCharsets.ISO_8859_1);
            String[] lines = head.split("\r\n");
            if (lines.length == 0) return;
            String[] status = lines[0].split(" ");
            if (status.length < 2 || !"200".equals(status[1])) return;
            String text = new String(b, hend, b.length - hend, StandardCharsets.UTF_8);
            if (text.trim().isEmpty() || exceedsJsonDepth(text, 16)) return;
            JSONObject o = new JSONObject(text);
            if (!o.optBoolean("ok", false)) return;
            o.put("__probeIp", p.ip);
            out.add(o);
        } catch (Throwable ignored) {}
    }
}
