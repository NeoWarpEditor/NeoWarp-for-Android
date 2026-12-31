#!/usr/bin/env python3
"""把 image-editor-src 下的模块源码拼装为自包含单文件 www/image-editor/index.html。

保持与桌面版一致的「单 HTML 内联脚本/样式」结构（也避免多文件在 Electron 自定义协议下
产生额外的资源路径问题），同时让源码按模块清晰维护。
"""
import os

SRC_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(SRC_DIR)
OUT = os.path.join(ROOT, "www", "image-editor", "index.html")


def read(name):
    with open(os.path.join(SRC_DIR, name), "r", encoding="utf-8") as f:
        return f.read()


def main():
    shell = read("shell.html")
    html = (shell
            .replace("/*__STYLES__*/", read("styles.css"))
            .replace("/*__CORE__*/", read("core.js"))
            .replace("/*__TOOLS__*/", read("tools.js"))
            .replace("/*__UI__*/", read("ui.js"))
            .replace("/*__UI_SHEETS__*/", read("ui-sheets.js"))
            .replace("/*__UI_BOOT__*/", read("ui-boot.js")))
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"Built {OUT} ({len(html)} bytes)")


if __name__ == "__main__":
    main()
