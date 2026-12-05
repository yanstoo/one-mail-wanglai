/* eslint-disable */
"use strict";

// Experiment 父进程脚本可能没有注入 ExtensionCommon，显式导入一次兜底。
if (typeof ExtensionCommon === "undefined") {
  try {
    var { ExtensionCommon } = ChromeUtils.importESModule("resource://gre/modules/ExtensionCommon.sys.mjs");
  } catch (error) {
    console.error("[往来] 无法加载 ExtensionCommon", error);
  }
}

/**
 * 往来 · Experiment API（只做一件事：隐藏本扩展空间页顶部的地址栏）
 *
 * 为什么必须走 Experiment：
 *   Thunderbird 的 `spaces.create()` / `tabs.create()` 只能创建 contentTab，
 *   而 contentTab 的模板（`specialTabs.js` 的 openTab）无条件克隆 `#contentTab`，
 *   里面固定带 `#dummycontenttoolbox`（后退/前进 + URL 输入框），没有任何 pref 能关掉它。
 *   聊天、日历没有地址栏是因为它们走 chromeTab 模式，而扩展无法创建 chromeTab。
 *
 * 做法：在 chrome 侧给「属于本扩展的标签页」的 toolbox 打标记，并注入只作用于该标记的样式。
 */
var wanglai = class extends ExtensionCommon.ExtensionAPI {
  constructor(extension) {
    super(extension);
    this.observers = new Set();
    this.lastReport = [];
    this.windowObserver = null;
  }

  getAPI(context) {
    const api = this;
    return {
      wanglai: {
        async hideSpaceChrome() {
          api.tidyAllWindows();
          api.scheduleTidy();
          return api.probe();
        },
        async probe() {
          return api.probe();
        },
        async openSpace(name) {
          return api.openSpace(name || "wanglai");
        }
      }
    };
  }

  /** 本扩展页面的 URL 前缀，用来判断某个标签页是不是我们自己的 */
  get baseUrl() {
    try {
      return this.extension.baseURI.spec;
    } catch (error) {
      return "moz-extension://";
    }
  }

  injectStyle(doc) {
    const STYLE_ID = "wanglai-hide-chrome-style";
    if (doc.getElementById(STYLE_ID)) return;
    const style = doc.createElementNS("http://www.w3.org/1999/xhtml", "style");
    style.id = STYLE_ID;
    style.textContent =
      '[wanglai-space="1"] { display: none !important; }\n' +
      '[wanglai-space="1"] * { display: none !important; }';
    (doc.documentElement || doc).appendChild(style);
  }

  /** 找出本扩展标签页对应的 toolbox，打上标记 */
  tidyWindow(win) {
    let doc;
    try {
      doc = win.document;
    } catch (error) {
      return;
    }
    if (!doc) return;
    const toolboxes = doc.querySelectorAll('[id^="contentTabToolbox"]');
    if (toolboxes.length === 0) return;
    this.injectStyle(doc);

    const base = this.baseUrl;
    for (const toolbox of toolboxes) {
      // contentTabInstance > toolbox + stack > browser
      const host = toolbox.parentElement;
      const stack = host && host.querySelector("stack, .contentTabStack");
      const browser = stack ? stack.querySelector("browser") : null;
      if (!browser) continue;

      const mark = () => {
        try {
          let spec = "";
          try {
            spec = browser.currentURI ? browser.currentURI.spec : "";
          } catch (error) {
            spec = "";
          }
          if (!spec) spec = browser.getAttribute("src") || "";
          const ours = Boolean(spec) && spec.startsWith(base);
          this.lastReport.push({ id: toolbox.id, spec, ours, error: "" });
          if (ours) {
            toolbox.setAttribute("wanglai-space", "1");
            // XUL 元素没有 element.style（没有 CSSOM），必须走 style 属性
            if (!toolbox.hasAttribute("wanglai-orig-style")) {
              toolbox.setAttribute("wanglai-orig-style", toolbox.getAttribute("style") || "");
            }
            toolbox.setAttribute("style", "display: none !important;");
          } else if (toolbox.hasAttribute("wanglai-space")) {
            toolbox.removeAttribute("wanglai-space");
            const orig = toolbox.getAttribute("wanglai-orig-style") || "";
            if (orig) toolbox.setAttribute("style", orig);
            else toolbox.removeAttribute("style");
            toolbox.removeAttribute("wanglai-orig-style");
          }
        } catch (error) {
          this.lastReport.push({ id: toolbox.id, spec: "", ours: false, error: String(error) });
        }
      };

      mark();
      // XUL 元素没有 dataset，之前用 browser.dataset 直接抛异常，
      // 导致整个标记流程中断（诊断里表现为「可用｜0 命中」）
      if (browser.getAttribute("wanglai-hooked") !== "1") {
        browser.setAttribute("wanglai-hooked", "1");
        browser.addEventListener("load", mark, true);
      }
    }
  }

  /** 处理完当前窗口后延迟再补一次，覆盖「标签页稍后才导航」的情况 */
  scheduleTidy() {
    for (const delay of [250, 800, 1800]) {
      try {
        const timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
        timer.initWithCallback(
          () => this.tidyAllWindows(),
          delay,
          Ci.nsITimer.TYPE_ONE_SHOT
        );
      } catch (error) {
        /* 忽略 */
      }
    }
  }

  tidyAllWindows() {
    const windows = Services.wm.getEnumerator("mail:3pane");
    while (windows.hasMoreElements()) {
      this.tidyWindow(windows.getNext());
    }
  }

  /** 诊断：统计当前窗口的地址栏工具条数量与命中数量 */
  probe() {
    this.lastReport = [];
    const result = { windows: 0, toolboxes: 0, marked: 0, base: this.baseUrl, urls: [], details: [] };
    const windows = Services.wm.getEnumerator("mail:3pane");
    while (windows.hasMoreElements()) {
      const win = windows.getNext();
      result.windows += 1;
      let doc;
      try {
        doc = win.document;
      } catch (error) {
        continue;
      }
      for (const toolbox of doc.querySelectorAll('[id^="contentTabToolbox"]')) {
        result.toolboxes += 1;
        if (toolbox.getAttribute("wanglai-space") === "1") result.marked += 1;
        const browser = toolbox.parentElement?.querySelector("stack browser");
        try {
          if (browser?.currentURI) result.urls.push(browser.currentURI.spec);
        } catch (error) {
          /* 忽略 */
        }
      }
    }
    result.details = this.lastReport.slice(0, 10);
    return result;
  }

  /**
   * 启动时把左侧空间切到「往来」。
   *
   * 没有 WebExtension API 能切换当前空间（spaces.create 只能注册），
   * 所以只能在 chrome 侧点一下空间工具栏上的按钮。
   * 不同版本工具栏结构不同，这里按属性、文本逐级兜底，并把命中的选择器写进日志。
   */
  openSpace(name) {
    const win = Services.wm.getMostRecentWindow("mail:3pane");
    if (!win) return { ok: false, reason: "no-window" };
    let doc;
    try {
      doc = win.document;
    } catch (error) {
      return { ok: false, reason: "no-document" };
    }

    const selectors = [
      `[data-space-name="${name}"]`,
      `[spacesname="${name}"]`,
      `#spacesToolbar [space="${name}"]`,
      `[id="spacesToolbar"] [label="${name}"]`
    ];
    for (const selector of selectors) {
      let node = null;
      try {
        node = doc.querySelector(selector);
      } catch (error) {
        node = null;
      }
      if (!node) continue;
      try {
        node.click();
        return { ok: true, via: selector };
      } catch (error) {
        return { ok: false, reason: String(error), via: selector };
      }
    }

    // 兜底：按可见文字 / tooltip 找按钮
    const nodes = doc.querySelectorAll("#spacesToolbar *, .spaces-toolbar *");
    for (const node of nodes) {
      const text = [
        node.getAttribute?.("label"),
        node.getAttribute?.("tooltiptext"),
        node.getAttribute?.("aria-label"),
        node.getAttribute?.("title")
      ]
        .filter(Boolean)
        .join(" ");
      if (!text.includes("往来")) continue;
      try {
        node.click();
        return { ok: true, via: "text", label: text };
      } catch (error) {
        return { ok: false, reason: String(error), via: "text" };
      }
    }
    return { ok: false, reason: "not-found", count: nodes.length };
  }

  /** 监听标签页新增/切换，把新出现的 toolbox 也标记上 */
  hookWindow(win) {
    if (!win || this.observers.has(win)) return;
    let doc;
    try {
      doc = win.document;
    } catch (error) {
      return;
    }
    if (!doc) return;
    this.observers.add(win);

    const schedule = () => {
      win.setTimeout(() => this.tidyWindow(win), 60);
    };

    const observer = new win.MutationObserver(schedule);
    observer.observe(doc.documentElement, { childList: true, subtree: true });
    this.observers.add(observer);

    schedule();
  }

  onStartup() {
    const api = this;
    this.tidyAllWindows();

    // 新开窗口
    this.windowObserver = {
      observe(subject, topic) {
        if (topic !== "domwindowopened") return;
        try {
          subject.addEventListener(
            "load",
            () => {
              if (subject.document?.documentElement?.getAttribute("windowtype") === "mail:3pane") {
                api.hookWindow(subject);
              }
            },
            { once: true }
          );
        } catch (error) {
          /* 忽略 */
        }
      }
    };
    Services.obs.addObserver(this.windowObserver, "domwindowopened");

    // 已有窗口
    const windows = Services.wm.getEnumerator("mail:3pane");
    while (windows.hasMoreElements()) {
      this.hookWindow(windows.getNext());
    }
  }

  onShutdown(isAppShutdown) {
    if (this.windowObserver) {
      try {
        Services.obs.removeObserver(this.windowObserver, "domwindowopened");
      } catch (error) {
        /* 忽略 */
      }
      this.windowObserver = null;
    }
    for (const item of this.observers) {
      try {
        if (item && typeof item.disconnect === "function") item.disconnect();
      } catch (error) {
        /* 忽略 */
      }
    }
    this.observers.clear();
    if (!isAppShutdown) this.tidyAllWindows();
  }
};
