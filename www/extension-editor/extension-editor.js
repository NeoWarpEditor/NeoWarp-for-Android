/* NeoWarp 扩展编辑器：Monaco 多标签 + AI 面板（逻辑在 ai-shared.js） */
(function () {
  'use strict';

  var P = window.ExtensionEditorPreload;

  // ── 多语言（编辑器部分；AI 面板文案在 ai-shared.js） ────────
  var STRINGS = {
    zh: {
      untitled: '未命名.js',
      save: '保存',
      saveAs: '另存为',
      addToProject: '添加到项目',
      addToMyExtensions: '添加到我的扩展',
      addTo: '添加到',
      openFrom: '从打开',
      updateMyExtensions: '更新我的扩展',
      addedToMyExtensions: '已添加到我的扩展',
      updatedToMyExtensions: '我的扩展已更新',
      myExtFailed: '保存到我的扩展失败：',
      untitledProject: '未命名项目',
      noOpenProjects: '没有已打开的 Scratch 项目',
      adding: '正在添加…',
      added: '已添加到项目',
      addFailed: '添加失败：',
      cancel: '取消',
      newTab: '新建标签页 (Ctrl+T)',
      openFiles: '打开文件 (Ctrl+O)',
      handoff: '接续（与电脑互传）',
      saved: '已保存',
      saveFailed: '保存失败：',
      openFailed: '文件打开失败：',
      unsaved: '未保存',
      close: '关闭',
      renameFailed: '重命名失败：',
      emptyHint: '按 Ctrl+T 新建标签页，或 Ctrl+O 打开文件',
      inserted: '代码已插入编辑器',
      replaced: '已替换编辑器全部内容（Ctrl+Z 可撤销）',
      aiEditApplied: 'AI 修改已写入编辑器（Ctrl+Z 可撤销）',
      aiEditFailed: 'AI 修改写入失败：',
      aiPatchNotFound: 'AI 修改失败：未找到要替换的原代码',
      popout: '弹出为独立窗口',
      blocksPreview: '积木预览',
      blocksRefresh: '刷新',
      blocksNoBlocks: '未检测到积木',
      blocksNoTab: '编辑器无可用标签',
      blocksErrorPrefix: '无法解析扩展代码：',
      statusNotSaved: '尚未保存',
      appTitle: '扩展编辑器',
      aiShort: 'AI 助手',
      emptyHintMobile: '点击右上角 + 新建标签页，或从菜单打开 .js 文件',
      spaces: '空格：',
      newFileTemplate: [
        '// NeoWarp 扩展模板',
        '(function (Scratch) {',
        '  \'use strict\';',
        '',
        '  class MyExtension {',
        '    getInfo () {',
        '      return {',
        '        id: \'myExtension\',',
        '        name: \'My Extension\',',
        '        blocks: [',
        '          {',
        '            opcode: \'hello\',',
        '            blockType: Scratch.BlockType.REPORTER,',
        '            text: \'你好\'',
        '          }',
        '        ]',
        '      };',
        '    }',
        '',
        '    hello () {',
        '      return \'Hello, NeoWarp!\';',
        '    }',
        '  }',
        '',
        '  Scratch.extensions.register(new MyExtension());',
        '})(Scratch);',
        ''
      ].join('\n')
    },
    en: {
      untitled: 'untitled.js',
      save: 'Save',
      saveAs: 'Save As',
      addToProject: 'Add to Project',
      addToMyExtensions: 'Add to My Extensions',
      addTo: 'Add to',
      openFrom: 'Open',
      updateMyExtensions: 'Update My Extension',
      addedToMyExtensions: 'Added to My Extensions',
      updatedToMyExtensions: 'My Extension updated',
      myExtFailed: 'Failed to save to My Extensions: ',
      untitledProject: 'Untitled project',
      noOpenProjects: 'No open Scratch projects',
      adding: 'Adding…',
      added: 'Added to project',
      addFailed: 'Failed to add: ',
      cancel: 'Cancel',
      newTab: 'New Tab (Ctrl+T)',
      openFiles: 'Open File (Ctrl+O)',
      handoff: 'Handoff (Transfer with PC)',
      saved: 'Saved',
      saveFailed: 'Save failed: ',
      openFailed: 'Failed to open file: ',
      unsaved: 'Unsaved',
      close: 'Close',
      renameFailed: 'Rename failed: ',
      emptyHint: 'Press Ctrl+T for a new tab, or Ctrl+O to open the file',
      inserted: 'Code inserted into editor',
      replaced: 'Editor content replaced (Ctrl+Z to undo)',
      aiEditApplied: 'AI edit applied (Ctrl+Z to undo)',
      aiEditFailed: 'Failed to apply AI edit: ',
      aiPatchNotFound: 'AI edit failed: original snippet not found',
      popout: 'Pop out to separate window',
      blocksPreview: 'Blocks Preview',
      blocksRefresh: 'Refresh',
      blocksNoBlocks: 'No blocks found',
      blocksNoTab: 'No active tab in the editor',
      blocksErrorPrefix: 'Failed to parse extension code: ',
      statusNotSaved: 'Not saved yet',
      appTitle: 'Extension Editor',
      aiShort: 'AI Assistant',
      emptyHintMobile: 'Tap + to create a new tab, or open a .js file from the menu',
      spaces: 'Spaces: ',
      newFileTemplate: [
        '// NeoWarp extension template',
        '(function (Scratch) {',
        '  \'use strict\';',
        '',
        '  class MyExtension {',
        '    getInfo () {',
        '      return {',
        '        id: \'myExtension\',',
        '        name: \'My Extension\',',
        '        blocks: [',
        '          {',
        '            opcode: \'hello\',',
        '            blockType: Scratch.BlockType.REPORTER,',
        '            text: \'hello\'',
        '          }',
        '        ]',
        '      };',
        '    }',
        '',
        '    hello () {',
        '      return \'Hello, NeoWarp!\';',
        '    }',
        '  }',
        '',
        '  Scratch.extensions.register(new MyExtension());',
        '})(Scratch);',
        ''
      ].join('\n')
    }
  };

  var lang = 'en';
  var strings = STRINGS.en;

  // ── 编辑器状态（多标签） ────────────────────────────────────
  var editor = null;
  // {id, path, name, model, viewState, dirty, myExtId}
  // myExtId：来自「我的扩展」右键编辑的标签，保存回对应条目
  var tabs = [];
  var activeTabId = null;
  var nextTabId = 1;
  var untitledCounter = 0;
  // 正在就地重命名的标签 id；null 表示没有进行中的重命名
  var renamingTabId = null;

  // ── Android 手机端布局辅助 ──
  var mobileTitleEl = null;
  var lastLayoutWidth = window.innerWidth;
  var maxViewportHeight = window.innerHeight || 800;

  function isMobileLayout () {
    return window.innerWidth <= 760 || window.innerHeight <= 540;
  }

  function syncMobileClass () {
    document.body.classList.toggle('nw-mobile-ui', isMobileLayout());
  }
  syncMobileClass();

  function buildMobileChrome () {
    if (!mobileTitleEl) {
      mobileTitleEl = document.createElement('div');
      mobileTitleEl.className = 'nw-ext-title';
      mobileTitleEl.innerHTML = '<span class="nw-ext-title-text"></span>';
      var tb = $('titlebar');
      tb.insertBefore(mobileTitleEl, tb.firstChild);
    }
    if (!$('activity-ai-label')) {
      [['activity-ai', 'activity-ai-label'], ['activity-blocks', 'activity-blocks-label']].forEach(function (pair) {
        var sp = document.createElement('span');
        sp.id = pair[1];
        sp.className = 'activity-label';
        $(pair[0]).appendChild(sp);
      });
    }
  }
  buildMobileChrome();

  // 软键盘弹出检测：视口高度明显缩小（或 visualViewport 缩小）时收起底部栏
  function onViewportResize () {
    if (Math.abs(window.innerWidth - lastLayoutWidth) > 40) {
      lastLayoutWidth = window.innerWidth;
      maxViewportHeight = window.innerHeight || 800;
    } else if (window.innerHeight > maxViewportHeight) {
      maxViewportHeight = window.innerHeight;
    }
    var curH = (window.visualViewport && window.visualViewport.height) || window.innerHeight || maxViewportHeight;
    var kbOpen = curH < maxViewportHeight - 150 || (window.visualViewport && window.visualViewport.height < maxViewportHeight - 150);
    document.body.classList.toggle('nw-kb-open', isMobileLayout() && !!kbOpen);
    syncMobileClass();
  }
  window.addEventListener('resize', onViewportResize);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', onViewportResize);

  function $ (id) {
    return document.getElementById(id);
  }

  function activeTab () {
    for (var i = 0; i < tabs.length; i++) {
      if (tabs[i].id === activeTabId) return tabs[i];
    }
    return null;
  }

  function makeUntitledName () {
    untitledCounter++;
    if (untitledCounter === 1) return strings.untitled;
    return strings.untitled.replace(/\.js$/, '') + '-' + untitledCounter + '.js';
  }

  /** 新建标签并激活；path 相同的已开文件只切换不重复打开。 */
  function createTab (options) {
    if (options.path) {
      for (var i = 0; i < tabs.length; i++) {
        if (tabs[i].path === options.path) {
          activateTab(tabs[i].id);
          return tabs[i];
        }
      }
    }
    // 「我的扩展」来的内存文件按 myExtId 去重：未修改时刷新为最新代码，有改动则保留
    if (options.myExtId) {
      for (var j = 0; j < tabs.length; j++) {
        if (tabs[j].myExtId === options.myExtId) {
          var existing = tabs[j];
          activateTab(existing.id);
          if (!existing.dirty &&
              typeof options.content === 'string' &&
              existing.model.getValue() !== options.content) {
            existing.model.setValue(options.content);
            existing.dirty = false;
            renderTabsBar();
            updateTitle();
          }
          return existing;
        }
      }
    }
    var tab = {
      id: nextTabId++,
      path: options.path || null,
      name: options.name || makeUntitledName(),
      model: window.monaco.editor.createModel(options.content || '', 'javascript'),
      viewState: null,
      dirty: false,
      myExtId: options.myExtId || null
    };
    tabs.push(tab);
    activateTab(tab.id);
    return tab;
  }

  function activateTab (id) {
    var previous = activeTab();
    if (previous && editor && previous.id !== id) {
      previous.viewState = editor.saveViewState();
    }
    activeTabId = id;
    var tab = activeTab();
    if (editor && tab) {
      editor.setModel(tab.model);
      if (tab.viewState) {
        editor.restoreViewState(tab.viewState);
      }
      editor.focus();
    }
    renderTabsBar();
    updateTitle();
    updateStatusPath();
    updateMyExtButtonLabel();
    updateEditorEmptyState();
  }

  /** 没有任何标签时在编辑器区域显示空状态提示 */
  function updateEditorEmptyState () {
    var empty = !tabs.length;
    $('editor-empty').classList.toggle('hidden', !empty);
    if (empty && $('editor-empty-text').textContent === '') {
      $('editor-empty-text').textContent = strings.emptyHint;
    }
  }

  function closeTab (id) {
    var tab = null;
    var index = -1;
    for (var i = 0; i < tabs.length; i++) {
      if (tabs[i].id === id) { tab = tabs[i]; index = i; break; }
    }
    if (!tab) return;

    var doClose = function () {
      tab.model.dispose();
      tabs.splice(index, 1);
      if (!tabs.length) {
        // 全部关闭后保留空编辑器，不再自动新建文件
        activeTabId = null;
        if (editor) editor.setModel(null);
        renderTabsBar();
        updateTitle();
        updateStatusPath();
        updateMyExtButtonLabel();
        updateEditorEmptyState();
        return;
      }
      if (activeTabId === id) {
        activateTab(tabs[Math.max(0, index - 1)].id);
      } else {
        renderTabsBar();
      }
    };

    if (!tab.dirty) {
      doClose();
      reportDirty();
      return;
    }
    P.confirmClose(tab.name).then(function (choice) {
      if (choice === 'cancel') return;
      if (choice === 'discard') {
        doClose();
        reportDirty();
        return;
      }
      // 'save'：保存成功才关闭
      saveTab(tab).then(function (saved) {
        if (saved) doClose();
        reportDirty();
      });
    });
  }

  /** 渲染标签栏 DOM */
  function renderTabsBar () {
    var bar = $('tabs-bar');
    bar.innerHTML = '';
    tabs.forEach(function (tab) {
      var el = document.createElement('div');
      el.className = 'file-tab' + (tab.id === activeTabId ? ' active' : '') + (tab.dirty ? ' dirty' : '');
      el.title = tab.path || tab.name;

      var icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('class', 'file-icon');
      var iconPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      iconPath.setAttribute('d', 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zM14 3.5 18.5 8H14V3.5z');
      iconPath.setAttribute('fill', '#e8d44d');
      icon.appendChild(iconPath);

      var name = document.createElement('span');
      name.className = 'tab-name';
      name.textContent = tab.name;

      var dirtyDot = document.createElement('span');
      dirtyDot.className = 'tab-dirty';
      dirtyDot.title = strings.unsaved;

      var closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'tab-close';
      closeBtn.textContent = '×';
      closeBtn.title = strings.close;
      closeBtn.addEventListener('click', function (event) {
        event.stopPropagation();
        closeTab(tab.id);
      });

      // 双击标签名进入就地重命名
      name.addEventListener('dblclick', function (event) {
        event.stopPropagation();
        startRename(tab);
      });

      if (tab.id === renamingTabId) {
        var input = document.createElement('input');
        input.type = 'text';
        input.className = 'tab-rename-input';
        input.value = tab.name;
        input.spellcheck = false;
        input.addEventListener('keydown', function (event) {
          event.stopPropagation();
          if (event.key === 'Enter') {
            finishRename(tab, input.value, true);
          } else if (event.key === 'Escape') {
            finishRename(tab, input.value, false);
          }
        });
        input.addEventListener('blur', function () {
          finishRename(tab, input.value, true);
        });
        input.addEventListener('input', function () {
          input.style.width = Math.max(4, input.value.length) + 'ch';
        });
        el.appendChild(icon);
        el.appendChild(input);
        el.appendChild(dirtyDot);
        el.appendChild(closeBtn);
        // 让输入框先完成挂载再聚焦选中
        setTimeout(function () {
          input.focus();
          input.select();
        }, 0);
        bar.appendChild(el);
        return;
      }

      el.appendChild(icon);
      el.appendChild(name);
      el.appendChild(dirtyDot);
      el.appendChild(closeBtn);
      var lpTimer = null, lpStart = null, suppressClick = false;
      el.addEventListener('touchstart', function (ev) {
        if (ev.touches.length !== 1 || !isMobileLayout()) return;
        lpStart = { x: ev.touches[0].clientX, y: ev.touches[0].clientY };
        suppressClick = false;
        lpTimer = setTimeout(function () {
          lpTimer = null;
          suppressClick = true;
          startRename(tab);
        }, 560);
      }, { passive: true });
      el.addEventListener('touchmove', function (ev) {
        if (!lpTimer || !lpStart) return;
        var t = ev.touches[0];
        if (Math.abs(t.clientX - lpStart.x) > 10 || Math.abs(t.clientY - lpStart.y) > 10) {
          clearTimeout(lpTimer); lpTimer = null;
        }
      }, { passive: true });
      function cancelLp () { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } lpStart = null; }
      el.addEventListener('touchend', cancelLp);
      el.addEventListener('touchcancel', cancelLp);
      el.addEventListener('click', function () {
        if (suppressClick) { suppressClick = false; return; }
        if (activeTabId !== tab.id) activateTab(tab.id);
      });
      bar.appendChild(el);
    });
    // 让当前标签保持在标签条可视区域内（不触发整页滚动）
    var activeEl = bar.querySelector('.file-tab.active');
    if (activeEl) {
      var br = bar.getBoundingClientRect(), ar = activeEl.getBoundingClientRect();
      if (ar.left < br.left + 8) bar.scrollLeft -= (br.left + 8 - ar.left);
      else if (ar.right > br.right - 8) bar.scrollLeft += (ar.right - (br.right - 8));
    }
  }

  /** Android：上报未保存状态（宿主据此在返回/手势退出时弹确认框） */
  function reportDirty () {
    try {
      var dirty = tabs.some(function (t) { return t.dirty; });
      if (window.__nw && typeof window.__nw.setDirty === 'function') window.__nw.setDirty(dirty);
    } catch (e) { /* 桌面端忽略 */ }
  }
  /** Android：关闭当前窗口 */
  function closeEditorWindow () {
    if (window.__nw && typeof window.__nw.closeSelf === 'function') window.__nw.closeSelf();
    else { try { window.close(); } catch (e) {} }
  }

  function markActiveTabDirty () {
    var tab = activeTab();
    if (!tab || tab.dirty) return;
    tab.dirty = true;
    renderTabsBar();
    updateTitle();
    reportDirty();
  }

  // ── 双击标签名就地重命名 ────────────────────────────────────
  function startRename (tab) {
    if (renamingTabId !== null) return;
    renamingTabId = tab.id;
    renderTabsBar();
  }

  /**
   * 结束重命名。commit 为 false（Esc）或名字未变化时直接还原。
   * 已关联磁盘文件的标签在主进程重命名文件；未命名的内存标签只改标签名；
   * 来自「我的扩展」的标签同时更新对应条目的名字。
   */
  function finishRename (tab, rawName, commit) {
    if (renamingTabId !== tab.id) return;
    renamingTabId = null;
    var newName = (rawName || '').trim();
    if (!commit || !newName || newName === tab.name) {
      renderTabsBar();
      return;
    }
    if (!/\.js$/i.test(newName)) {
      newName += '.js';
    }
    if (newName === tab.name) {
      renderTabsBar();
      return;
    }
    if (tab.path) {
      P.rename(tab.path, newName).then(function (result) {
        if (result && !result.error) {
          tabs.forEach(function (other) {
            if (other.path === tab.path) {
              other.path = result.path;
              other.name = result.name;
            }
          });
        } else {
          showToast(strings.renameFailed + ((result && result.error) || ''));
        }
        renderTabsBar();
        updateTitle();
        updateStatusPath();
      });
      return;
    }
    tab.name = newName;
    if (tab.myExtId) {
      // 同步更新「我的扩展」条目名（代码不变）
      P.addToMyExtensions(tab.myExtId, newName.replace(/\.js$/i, '') || newName, tab.model.getValue());
    }
    renderTabsBar();
    updateTitle();
    updateStatusPath();
  }

  // ── Toast ───────────────────────────────────────────────────
  var toastTimer = null;
  function showToast (message) {
    var toast = $('toast');
    toast.textContent = message;
    toast.classList.add('visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toast.classList.remove('visible');
    }, 2600);
  }

  // ── 初始化 ──────────────────────────────────────────────────
  P.getInitial().then(function (initial) {
    lang = (initial.locale || 'en').toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en';
    strings = STRINGS[lang];
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    applyStrings();
    initEditor(initial);
    initAiPanel();
    initBlocksPanel();
  }).catch(function (error) {
    document.body.textContent = 'Failed to initialize: ' + error;
  });

  function applyStrings () {
    $('btn-add-to-project-label').textContent = strings.addToProject;
    $('btn-add-to-project').title = strings.addToProject;
    updateMyExtButtonLabel();
    $('project-picker-title').textContent = strings.addToProject;
    $('project-picker-cancel').textContent = strings.cancel;
    $('btn-save-label').textContent = strings.save;
    $('btn-save-as-label').textContent = strings.saveAs;
    $('btn-save').title = strings.save + ' (Ctrl+S)';
    $('btn-save-as').title = strings.saveAs + ' (Ctrl+Shift+S)';
    $('btn-new-tab').title = strings.newTab;
    $('dd-add-label').textContent = strings.addTo;
    $('dd-save-label').textContent = strings.save;
    $('btn-open-file-label').textContent = strings.openFrom;
    $('btn-open-file').title = strings.openFiles;
    $('btn-handoff-label').textContent = strings.handoff;
    $('activity-ai').title = 'AI';
    $('activity-blocks').title = strings.blocksPreview;
    $('blocks-title').textContent = strings.blocksPreview;
    $('blocks-refresh-btn').title = strings.blocksRefresh;
    $('blocks-close-btn').title = strings.close;
    $('status-lang').textContent = 'JavaScript';
    $('status-indent').textContent = strings.spaces + '2';
    $('status-cursor').textContent = 'Ln 1, Col 1';
    if (mobileTitleEl) mobileTitleEl.querySelector('.nw-ext-title-text').textContent = strings.appTitle || '扩展编辑器';
    if ($('activity-ai-label')) {
      $('activity-ai-label').textContent = strings.aiShort || 'AI 助手';
      $('activity-blocks-label').textContent = strings.blocksPreview;
    }
    if (isMobileLayout()) {
      strings.emptyHint = strings.emptyHintMobile;
      if (!$('editor-empty').classList.contains('hidden')) {
        $('editor-empty-text').textContent = strings.emptyHintMobile;
      }
    }
  }

  // ── 标题 / 状态栏 ───────────────────────────────────────────
  function updateTitle () {
    var tab = activeTab();
    if (!tab) {
      document.title = 'NeoWarp';
      return;
    }
    document.title = tab.name + (tab.dirty ? ' •' : '');
  }

  function updateStatusPath () {
    var tab = activeTab();
    $('status-path').textContent = tab ? ((tab && tab.path) || strings.statusNotSaved) : '';
  }

  // ── Monaco ──────────────────────────────────────────────────
  function initEditor (initial) {
    window.require.config({paths: {vs: './vs'}});
    window.require(['vs/editor/editor.main'], function () {
      // 首个标签：外部传入的文件，或新文件模板
      if (initial.file) {
        createTab({
          path: initial.file.path,
          name: initial.file.name,
          content: initial.file.content,
          myExtId: initial.file.myExtId || null
        });
      } else {
        if (initial.error) {
          showToast(strings.openFailed + initial.error);
        }
        createTab({content: strings.newFileTemplate});
      }

      editor = window.monaco.editor.create($('editor-container'), {
        model: activeTab().model,
        theme: 'vs-dark',
        automaticLayout: true,
        fontSize: 14,
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
        lineNumbersMinChars: 2,
        lineDecorationsWidth: 4,
        glyphMargin: false,
        folding: false,
        tabSize: 2,
        insertSpaces: true,
        minimap: {enabled: !isMobileLayout()},
        renderIndentGuides: true,
        scrollBeyondLastLine: false,
        wordWrap: isMobileLayout() ? 'on' : 'off',
        padding: {top: 10, bottom: 16},
        smoothScrolling: true,
        scrollbar: { verticalScrollbarSize: isMobileLayout() ? 8 : 12, horizontalScrollbarSize: 8 }
      });

      editor.addCommand(window.monaco.KeyMod.CtrlCmd | window.monaco.KeyCode.KeyS, saveFile);
      editor.addCommand(
        window.monaco.KeyMod.CtrlCmd | window.monaco.KeyMod.Shift | window.monaco.KeyCode.KeyS,
        saveFileAs
      );

      editor.onDidChangeModelContent(function () {
        markActiveTabDirty();
      });
      editor.onDidChangeCursorPosition(function (e) {
        $('status-cursor').textContent = 'Ln ' + e.position.lineNumber + ', Col ' + e.position.column;
      });
      editor.focus();
    });
  }

  // Monaco 自带查找控件；焦点在 AI 面板等处时把常用快捷键也路由过去
  document.addEventListener('keydown', function (event) {
    var key = (event.key || '').toLowerCase();
    if (!(event.ctrlKey || event.metaKey)) return;
    if (key === 's') {
      event.preventDefault();
      if (event.shiftKey) {
        saveFileAs();
      } else {
        saveFile();
      }
    } else if (key === 'f' && editor) {
      event.preventDefault();
      editor.getAction('actions.find').run();
    } else if (key === 'o') {
      event.preventDefault();
      openFilesViaDialog();
    } else if (key === 't') {
      event.preventDefault();
      createTab({content: strings.newFileTemplate});
    } else if (key === 'w') {
      event.preventDefault();
      if (activeTabId !== null) closeTab(activeTabId);
    } else if (key === 'tab' && tabs.length > 1) {
      event.preventDefault();
      cycleTab(event.shiftKey ? -1 : 1);
    }
  });

  function cycleTab (direction) {
    var index = tabs.findIndex(function (tab) { return tab.id === activeTabId; });
    if (index === -1) return;
    var next = (index + direction + tabs.length) % tabs.length;
    activateTab(tabs[next].id);
  }

  $('btn-save').addEventListener('click', saveFile);
  $('btn-save-as').addEventListener('click', saveFileAs);

  // ── 工具栏下拉菜单开关 ────────────────────────────────────
  (function initToolbarDropdowns () {
    var dds = Array.prototype.slice.call(document.querySelectorAll('.tb-dropdown'));
    function closeAll (except) {
      dds.forEach(function (d) { if (d !== except) d.classList.remove('open'); });
    }
    dds.forEach(function (dd) {
      var trigger = dd.querySelector('.dd-trigger');
      if (!trigger) return;
      trigger.addEventListener('click', function (e) {
        e.stopPropagation();
        var willOpen = !dd.classList.contains('open');
        closeAll(dd);
        dd.classList.toggle('open', willOpen);
      });
    });
    // 点击任意菜单项后收起
    document.querySelectorAll('.dd-item').forEach(function (item) {
      item.addEventListener('click', function () { closeAll(null); });
    });
    // 点击空白处收起
    document.addEventListener('click', function (e) {
      if (!e.target.closest('.tb-dropdown')) closeAll(null);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeAll(null);
    });
  })();
  $('btn-new-tab').addEventListener('click', function () {
    createTab({content: strings.newFileTemplate});
  });
  $('btn-open-file').addEventListener('click', openFilesViaDialog);
  $('btn-handoff').addEventListener('click', function () {
    if (window.__nw && typeof window.__nw.inv === 'function') {
      window.__nw.inv('openWindow', {type: 'handoff'}).catch(function () {});
    }
  });

  // ── 添加到项目 / 添加到我的扩展 ─────────────────────────────
  // 两个按钮的显隐都跟随已打开的 Scratch 编辑器（主进程在编辑器开/关时广播；
  // SOLO 的后台宿主不在列表里，不算数——「我的扩展」数据也存放在编辑器里）
  function updateProjectButtons (projects) {
    var has = !!(projects && projects.length);
    $('btn-add-to-project').classList.toggle('hidden', !has);
    $('btn-add-to-my-extensions').classList.toggle('hidden', !has);
    // 没有可添加目标时，整个「添加到」下拉都收起，避免点出空菜单
    var ddAdd = $('dd-add');
    if (ddAdd) ddAdd.classList.toggle('hidden', !has);
  }
  P.listProjects().then(updateProjectButtons).catch(function () {});
  P.onProjectsChanged(updateProjectButtons);

  // 当前标签来自「我的扩展」时按钮变为「更新我的扩展」
  function updateMyExtButtonLabel () {
    var tab = activeTab();
    var isUpdate = !!(tab && tab.myExtId);
    var label = isUpdate ? strings.updateMyExtensions : strings.addToMyExtensions;
    $('btn-add-to-my-extensions-label').textContent = label;
    $('btn-add-to-my-extensions').title = label;
  }

  $('btn-add-to-project').addEventListener('click', openProjectPicker);
  $('btn-add-to-my-extensions').addEventListener('click', addToMyExtensions);
  $('project-picker-cancel').addEventListener('click', function () {
    showProjectPicker(false);
  });
  $('project-picker-backdrop').addEventListener('click', function () {
    showProjectPicker(false);
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      showProjectPicker(false);
    }
  });

  function showProjectPicker (visible) {
    $('project-picker').classList.toggle('hidden', !visible);
  }

  function projectDisplayName (project) {
    return project.title || strings.untitledProject;
  }

  function renderProjectPickerList (projects) {
    var list = $('project-picker-list');
    list.innerHTML = '';
    projects.forEach(function (project) {
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'picker-item';
      item.title = projectDisplayName(project);

      var icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('viewBox', '0 0 24 24');
      var iconPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      iconPath.setAttribute('d', 'M21 3H3a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h18a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2zm0 16H3V5h18v14z');
      icon.appendChild(iconPath);

      var name = document.createElement('span');
      name.className = 'picker-item-name';
      name.textContent = projectDisplayName(project);

      item.appendChild(icon);
      item.appendChild(name);
      item.addEventListener('click', function () {
        addActiveTabToProject(project);
      });
      list.appendChild(item);
    });
  }

  function openProjectPicker () {
    P.listProjects().then(function (projects) {
      projects = projects || [];
      if (!projects.length) {
        showToast(strings.noOpenProjects);
        return;
      }
      renderProjectPickerList(projects);
      showProjectPicker(true);
    });
  }

  function showPickerLoading () {
    var list = $('project-picker-list');
    list.innerHTML = '';
    var row = document.createElement('div');
    row.className = 'picker-loading';
    var spinner = document.createElement('div');
    spinner.className = 'picker-spinner';
    var text = document.createElement('span');
    text.textContent = strings.adding;
    row.appendChild(spinner);
    row.appendChild(text);
    list.appendChild(row);
  }

  function addActiveTabToProject (project) {
    var tab = activeTab();
    if (!tab) {
      showProjectPicker(false);
      return;
    }
    showPickerLoading();
    P.addToProject(project.id, tab.name, tab.model.getValue()).then(function (result) {
      showProjectPicker(false);
      if (result && result.success) {
        showToast(strings.added);
      } else {
        showToast(strings.addFailed + ((result && result.error) || ''));
      }
    }).catch(function (error) {
      showProjectPicker(false);
      showToast(strings.addFailed + error);
    });
  }

  // 把当前标签代码写入「我的扩展」；标签来自「我的扩展」时为更新对应条目，
  // 成功后把返回的条目 id 记到标签上，后续再点就是更新而不是重复新增
  function addToMyExtensions () {
    var tab = activeTab();
    if (!tab) return;
    var isUpdate = !!tab.myExtId;
    var name = tab.name.replace(/\.js$/i, '') || tab.name;
    P.addToMyExtensions(tab.myExtId || null, name, tab.model.getValue()).then(function (result) {
      if (result && result.success) {
        if (!isUpdate && result.data && result.data.id) {
          tab.myExtId = result.data.id;
          updateMyExtButtonLabel();
        }
        showToast(isUpdate ? strings.updatedToMyExtensions : strings.addedToMyExtensions);
      } else {
        showToast(strings.myExtFailed + ((result && result.error) || ''));
      }
    }).catch(function (error) {
      showToast(strings.myExtFailed + error);
    });
  }

  function openFilesViaDialog () {
    P.openDialog().then(function (files) {
      if (!files) return;
      addFileTabs(files);
    });
  }

  /** 把读取到的文件数组开成标签；读失败的提示原因。 */
  function addFileTabs (files) {
    files.forEach(function (file) {
      if (file.error) {
        showToast(strings.openFailed + file.error);
        return;
      }
      createTab({path: file.path, name: file.name, content: file.content});
    });
  }

  /** 「我的扩展」右键「编辑」投送来的内存文件（无磁盘路径，带 myExtId）。 */
  function addMemoryFileTab (file) {
    if (!file) return;
    createTab({
      name: file.name,
      content: file.content,
      myExtId: file.myExtId || null
    });
  }

  // 外部路由（双击 .js / 主页「从文件中打开」）投送过来的文件
  P.onOpenPaths(function (files) {
    addFileTabs(files || []);
  });

  P.onOpenMemoryFiles(addMemoryFileTab);

  /**
   * 保存指定标签；成功返回 true 并更新标签的路径/文件名/脏标记。
   * @returns {Promise<boolean>}
   */
  function saveTab (tab) {
    if (!tab) return Promise.resolve(false);
    var content = tab.model.getValue();
    var request = tab.path ? P.save(tab.path, content) : P.saveAs(tab.name, content);
    return request.then(function (result) {
      if (result === null) return false; // 用户取消
      if (result.error) {
        showToast(strings.saveFailed + result.error);
        return false;
      }
      tab.path = result.path;
      tab.name = result.name;
      tab.dirty = false;
      renderTabsBar();
      updateTitle();
      updateStatusPath();
      showToast(strings.saved);
      reportDirty();
      return true;
    });
  }

  function saveFile () {
    saveTab(activeTab());
  }

  function saveFileAs () {
    var tab = activeTab();
    if (!tab) return;
    P.saveAs(tab.name, tab.model.getValue()).then(function (result) {
      if (result === null) return;
      if (result.error) {
        showToast(strings.saveFailed + result.error);
        return;
      }
      tab.path = result.path;
      tab.name = result.name;
      tab.dirty = false;
      renderTabsBar();
      updateTitle();
      updateStatusPath();
      showToast(strings.saved);
      reportDirty();
    });
  }

  function insertIntoEditor (code) {
    if (!editor) return;
    var selection = editor.getSelection();
    editor.executeEdits('ai-insert', [{
      range: selection,
      text: code,
      forceMoveMarkers: true
    }]);
    editor.focus();
    showToast(strings.inserted);
  }

  /** 用 AI 生成的代码替换当前标签全部内容（走 Monaco 编辑事务，Ctrl+Z 可撤销） */
  function replaceIntoEditor (code) {
    if (!editor || !editor.getModel()) return;
    editor.executeEdits('ai-replace', [{
      range: editor.getModel().getFullModelRange(),
      text: code,
      forceMoveMarkers: true
    }]);
    editor.focus();
    showToast(strings.replaced);
  }

  /** 应用 AI 编辑指令：replace / insert / patch，均通过 Monaco 编辑事务，可撤销 */
  function applyAiEdit (edit) {
    var model = editor && editor.getModel();
    if (!model || !edit) return false;
    var action = edit.action;
    var text = typeof edit.code === 'string' ? edit.code : '';
    try {
      if (action === 'replace') {
        editor.executeEdits('ai-edit-replace', [{
          range: model.getFullModelRange(),
          text: text,
          forceMoveMarkers: true
        }]);
      } else if (action === 'insert') {
        editor.executeEdits('ai-edit-insert', [{
          range: editor.getSelection() || new window.monaco.Range(1, 1, 1, 1),
          text: text,
          forceMoveMarkers: true
        }]);
      } else if (action === 'patch') {
        var find = String(edit.find || '');
        var matches = model.findMatches(find, false, false, true, null, false, 1);
        if (!matches.length) {
          showToast(strings.aiPatchNotFound);
          return false;
        }
        editor.executeEdits('ai-edit-patch', [{
          range: matches[0].range,
          text: typeof edit.with === 'string' ? edit.with : '',
          forceMoveMarkers: true
        }]);
      } else {
        return false;
      }
      editor.focus();
      showToast(strings.aiEditApplied);
      return true;
    } catch (error) {
      showToast(strings.aiEditFailed + String((error && error.message) || error));
      return false;
    }
  }

  // ── AI 面板（逻辑在 ai-shared.js；此处负责停靠/弹出接线） ───
  var aiPanel = null;
  var aiPoppedOut = false;

  function initAiPanel () {
    aiPanel = window.createNeoWarpAiPanel({
      lang: lang,
      getCode: function () {
        var tab = activeTab();
        return tab ? {name: tab.name, content: tab.model.getValue()} : null;
      },
      insertCode: insertIntoEditor,
      replaceCode: replaceIntoEditor,
      applyEdit: applyAiEdit,
      settingsApi: {
        getConfigs: P.getAiModelConfigs,
        saveActive: function (activeId, configs) {
          return P.saveAiModelConfigs({configs: configs, activeId: activeId});
        },
        onChanged: P.onAiModelConfigsChanged,
        openSettings: P.openDesktopSettings
      }
    });

    $('activity-ai').addEventListener('click', function () {
      if (aiPoppedOut) {
        // 已弹出时点击侧栏图标：聚焦独立窗口
        P.popoutAi(null);
        return;
      }
      toggleAiPanel();
    });
    $('ai-close-btn').addEventListener('click', toggleAiPanel);

    // 独立窗口关闭（含点「恢复停靠」）：把聊天状态带回来并重新停靠
    P.onPopoutClosed(function (state) {
      aiPoppedOut = false;
      $('activity-ai').classList.remove('popped-out');
      if (state) {
        aiPanel.setState(state);
      }
      setAiPanelOpen(true);
    });

    // 独立窗口请求当前代码 / 插入代码 / 替换全文的中继
    P.onEditorRequest(function (data) {
      if (!data) return;
      var result = null;
      var type = data.type;
      // Android bridge 中继发的事件名带 popout- 前缀，兼容两种命名
      if (type === 'popout-get-code') type = 'get-code';
      else if (type === 'popout-insert-code') type = 'insert-code';
      else if (type === 'popout-replace-code') type = 'replace-code';
      if (type === 'get-code') {
        var tab = activeTab();
        result = tab ? {name: tab.name, content: tab.model.getValue()} : null;
      } else if (type === 'insert-code') {
        insertIntoEditor(data.payload || data.code);
        result = true;
      } else if (type === 'replace-code') {
        replaceIntoEditor(data.payload || data.code);
        result = true;
      } else if (type === 'apply-edit') {
        result = applyAiEdit(data.payload);
      }
      P.sendEditorResponse(data.requestId, result);
    });
  }

  // 面板开合走宽度过渡（.closed），同时同步活动栏高亮
  function setAiPanelOpen (open) {
    if (open && isMobileLayout()) setBlocksPanelOpen(false);
    $('ai-panel').classList.toggle('closed', !open);
    $('activity-ai').classList.toggle('active', open);
  }

  function toggleAiPanel () {
    setAiPanelOpen($('ai-panel').classList.contains('closed'));
  }

  function popoutAi () {
    if (aiPoppedOut) {
      P.popoutAi(null);
      return;
    }
    aiPoppedOut = true;
    // 聊天状态随交接传给独立窗口
    P.popoutAi(aiPanel.getState());
    setAiPanelOpen(false);
    $('activity-ai').classList.remove('active');
    $('activity-ai').classList.add('popped-out');
  }

  /** Android：退出确认框点「保存」→ 串行保存所有脏标签后关窗 */
  window.__nwOnExitSave = function () {
    var dirtyTabs = tabs.filter(function (t) { return t.dirty; });
    if (dirtyTabs.length === 0) { closeEditorWindow(); return; }
    var chain = Promise.resolve();
    dirtyTabs.forEach(function (t) {
      chain = chain.then(function () { return saveTab(t); });
    });
    chain.then(function () { reportDirty(); closeEditorWindow(); });
  };

  reportDirty();

  // ── 积木预览面板（停靠/弹出接线，渲染在 blocks-render.js） ──
  var blocksPoppedOut = false;
  var blocksRequestSeq = 0;

  function initBlocksPanel () {
    $('activity-blocks').addEventListener('click', function () {
      if (blocksPoppedOut) {
        // 已弹出时点击侧栏图标：聚焦独立窗口
        P.popoutBlocks();
        return;
      }
      toggleBlocksPanel();
    });
    $('blocks-close-btn').addEventListener('click', function () {
      setBlocksPanelOpen(false);
    });
    $('blocks-refresh-btn').addEventListener('click', function () {
      refreshBlocksPanel();
    });

    // 独立窗口关闭：重新停靠回侧栏并刷新
    P.onBlocksPopoutClosed(function () {
      blocksPoppedOut = false;
      $('activity-blocks').classList.remove('popped-out');
      setBlocksPanelOpen(true);
    });
  }

  function setBlocksPanelOpen (open) {
    if (open && isMobileLayout()) setAiPanelOpen(false);
    $('blocks-panel').classList.toggle('closed', !open);
    $('activity-blocks').classList.toggle('active', open);
    if (open) {
      refreshBlocksPanel();
    }
  }

  function toggleBlocksPanel () {
    setBlocksPanelOpen($('blocks-panel').classList.contains('closed'));
  }

  function popoutBlocks () {
    if (blocksPoppedOut) {
      // 已弹出：聚焦现有独立窗口
      P.popoutBlocks();
      return;
    }
    blocksPoppedOut = true;
    P.popoutBlocks();
    setBlocksPanelOpen(false);
    $('activity-blocks').classList.remove('active');
    $('activity-blocks').classList.add('popped-out');
  }

  // 面板收起时跳过请求；序号防止旧请求覆盖新结果
  // Android：用页面内的 NeoWarpExtensionParser 直接解析当前标签代码，
  // 不走 preload/IPC（桌面版靠主进程 vm 沙箱，Android WebView 无 CSP 可直接执行）
  function refreshBlocksPanel () {
    if ($('blocks-panel').classList.contains('closed')) return;
    var seq = ++blocksRequestSeq;
    Promise.resolve().then(function () {
      var tab = activeTab();
      if (!tab) return {ok: false, error: 'no-tab'};
      var parser = window.NeoWarpExtensionParser;
      if (!parser) return {ok: false, error: 'parser-missing'};
      return parser.extractExtensionInfos(tab.model.getValue(), lang);
    }).then(function (res) {
      if (seq !== blocksRequestSeq) return;
      if ($('blocks-panel').classList.contains('closed')) return;
      renderBlocksPanel(res);
    }, function () {
      if (seq !== blocksRequestSeq) return;
      renderBlocksPanel(null);
    });
  }

  function renderBlocksPanel (res) {
    var body = $('blocks-body');
    if (!body) return;
    var R = window.NeoWarpBlocksRender;
    if (res && res.ok) {
      var extensions = res.extensions || [];
      if (!extensions.length) {
        body.innerHTML = '<div class="blocks-state">' + R.escapeXml(strings.blocksNoBlocks) + '</div>';
        return;
      }
      var html = '';
      for (var i = 0; i < extensions.length; i++) {
        html += R.buildExtensionSection(extensions[i], lang);
      }
      body.innerHTML = html;
      return;
    }
    var error = res && res.error;
    var message = error === 'no-tab' ?
      strings.blocksNoTab :
      strings.blocksErrorPrefix + (error || '');
    body.innerHTML = '<div class="blocks-state">' + R.escapeXml(message) + '</div>';
  }
})();
