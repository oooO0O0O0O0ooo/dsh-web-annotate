/**
 * The in-page annotation overlay.
 *
 * Injected by the Host into every document of a DSH Browser page. It draws a
 * slim edge handle (no floating button over the page), turns the page into an
 * element picker, keeps one session-wide numbered list, and lets the user edit
 * the element's basic display properties live before saving the note.
 *
 * The Host is the source of truth: after every document load it passes the
 * whole annotation list in `window.__dshAnnotateConfig`, and every change goes
 * back over a token-protected no-CORS POST.
 */
(function () {
  'use strict';

  var CONFIG = window.__dshAnnotateConfig || {};
  var OVERLAY_VERSION = 16;

  if (window.__dshAnnotate && typeof window.__dshAnnotate.ingest === 'function') {
    if (typeof window.__dshAnnotate.configure === 'function') {
      try {
        window.__dshAnnotate.configure(CONFIG);
      } catch (error) {}
    }
    return;
  }

  var HOST_ID = '__dsh_annotate_host__';
  var pageUrl = function () {
    return typeof CONFIG.url === 'string' && CONFIG.url !== '' ? CONFIG.url : location.href;
  };
  /** Same page under different spellings (trailing slash, /index.html, hash). */
  function canonicalUrl(value) {
    var text = typeof value === 'string' ? value : '';
    try {
      var parsed = new URL(text);
      var path = parsed.pathname.replace(/\/index\.html?$/i, '/');
      return parsed.protocol + '//' + parsed.host.toLowerCase() + path + parsed.search;
    } catch (error) {
      return text;
    }
  }
  /**
   * Events are queued locally. The Client half drains them over CDP — the page
   * itself never calls the Host, so CSP, mixed content and guest network
   * filtering cannot block a save.
   */
  var outbox = [];
  var send = function (payload) {
    payload.url = canonicalUrl(pageUrl());
    payload.title = document.title;
    if (payload.type === 'save' && payload.annotation) {
      var clean = Object.assign({}, payload.annotation);
      delete clean.el;
      payload.annotation = clean;
    }
    outbox.push(payload);
  };

  var state = {
    mode: false,
    annotations: [],
    selected: null,
    selectedElement: null,
    hoverElement: null,
    applying: false,
    toastTimer: 0,
    edit: null,
    editingId: null,
  };

  var ui = {};
  var host = null;
  var shadow = null;

  var FONTS = [
    { label: '系统默认', value: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif' },
    { label: '微软雅黑', value: '"Microsoft YaHei", sans-serif' },
    { label: '苹方', value: '"PingFang SC", sans-serif' },
    { label: '宋体', value: 'SimSun, serif' },
    { label: 'Arial', value: 'Arial, Helvetica, sans-serif' },
    { label: '等宽', value: 'ui-monospace, SFMono-Regular, Consolas, monospace' },
  ];
  var WEIGHTS = ['300', '400', '500', '600', '700'];

  function newId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    } catch (error) {}
    return 'a-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function isOurNode(node) {
    if (!host || !node) return false;
    if (node === host) return true;
    try {
      return typeof node.getRootNode === 'function' && node.getRootNode() === shadow;
    } catch (error) {
      return false;
    }
  }

  function pathTouchesOurUi(path) {
    if (!path) return false;
    for (var index = 0; index < path.length; index++) if (path[index] === host) return true;
    return false;
  }

  function cssEscape(value) {
    try {
      if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(value);
    } catch (error) {}
    return String(value).replace(/[^a-zA-Z0-9_-]/g, function (character) { return '\\' + character; });
  }

  function selectorFor(element) {
    if (!element || element.nodeType !== 1) return '';
    if (element.id) {
      try {
        if (document.querySelectorAll('#' + cssEscape(element.id)).length === 1) return '#' + cssEscape(element.id);
      } catch (error) {}
    }
    var parts = [];
    var node = element;
    var guard = 0;
    while (node && node.nodeType === 1 && guard < 12) {
      guard++;
      var tag = node.tagName.toLowerCase();
      var part = tag;
      if (node.id) {
        part += '#' + cssEscape(node.id);
        parts.unshift(part);
        break;
      }
      var parent = node.parentElement;
      if (parent) {
        var sameTag = [];
        for (var index = 0; index < parent.children.length; index++) {
          if (parent.children[index].tagName === node.tagName) sameTag.push(parent.children[index]);
        }
        if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      if (tag === 'body' || tag === 'html') break;
      node = parent;
    }
    return parts.join(' > ');
  }

  function readableIdentity(element) {
    var name = element.tagName.toLowerCase();
    if (element.id) name += '#' + element.id;
    var classes = [];
    try {
      for (var index = 0; index < element.classList.length && classes.length < 3; index++) classes.push('.' + element.classList[index]);
    } catch (error) {}
    return name + classes.join('');
  }

  function textOf(element) {
    try {
      var value = '';
      if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') value = element.value || '';
      else value = element.innerText || element.textContent || '';
      return String(value).replace(/\s+/g, ' ').trim().slice(0, 60);
    } catch (error) {
      return '';
    }
  }

  function rgbToHex(value) {
    var text = String(value || '');
    var match = text.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (!match) return /^#[0-9a-f]{3,8}$/i.test(text) ? text.slice(0, 7) : '#000000';
    return '#' + [1, 2, 3].map(function (index) {
      return ('0' + Number(match[index]).toString(16)).slice(-2);
    }).join('');
  }

  function computedStyle(element) {
    try {
      return window.getComputedStyle(element);
    } catch (error) {
      return null;
    }
  }

  function styleSummary(element) {
    var computed = computedStyle(element);
    if (!computed) return '';
    var pieces = [];
    if (computed.color) pieces.push('color ' + computed.color);
    if (computed.backgroundColor && computed.backgroundColor !== 'rgba(0, 0, 0, 0)') pieces.push('background ' + computed.backgroundColor);
    if (computed.fontSize) pieces.push('font-size ' + computed.fontSize);
    if (computed.fontWeight) pieces.push('weight ' + computed.fontWeight);
    var family = (computed.fontFamily || '').split(',')[0].replace(/["']/g, '').trim();
    if (family) pieces.push('font ' + family);
    return pieces.join('; ');
  }

  function readInitialStyle(element) {
    var computed = computedStyle(element);
    var background = computed ? computed.backgroundColor : '';
    return {
      color: computed ? rgbToHex(computed.color) : '#000000',
      backgroundColor: background && background !== 'rgba(0, 0, 0, 0)' ? rgbToHex(background) : '#ffffff',
      opacity: computed ? computed.opacity : '1',
      fontFamily: computed ? computed.fontFamily : FONTS[0].value,
      fontSize: computed ? Math.round(parseFloat(computed.fontSize) || 14) : 14,
      fontWeight: computed ? computed.fontWeight : '400',
    };
  }

  function describe(element) {
    var rect = element.getBoundingClientRect();
    var classes = [];
    try {
      for (var index = 0; index < element.classList.length && classes.length < 6; index++) classes.push(element.classList[index]);
    } catch (error) {}
    return {
      id: newId(),
      tag: element.tagName.toLowerCase(),
      idAttr: element.id || '',
      classes: classes,
      text: textOf(element),
      selector: selectorFor(element),
      rect: { x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) },
      viewport: { w: Math.round(window.innerWidth), h: Math.round(window.innerHeight) },
      styleSummary: styleSummary(element),
      comment: '',
      styleEdits: {},
      url: canonicalUrl(pageUrl()),
      title: document.title,
      createdAt: Date.now(),
    };
  }

  function css() {
    return [
      ':host{all:initial}',
      '*{box-sizing:border-box}',
      '.layer{position:fixed;inset:0;pointer-events:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:13px;line-height:1.45;color:#1d2129}',
      '.handle{position:fixed;right:0;top:38%;width:26px;height:104px;border-radius:10px 0 0 10px;background:linear-gradient(180deg,#60a5fa,#2563eb);box-shadow:-4px 0 14px rgba(15,23,42,.2);cursor:pointer;pointer-events:auto;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;opacity:1;z-index:2147483000;transition:width .16s ease}',
      '.handle:hover{width:34px}',
      '.handle .glyph{color:#fff;font-size:14px;line-height:1}',
      '.handle .label{display:block;color:#fff;font-size:12px;font-weight:600;letter-spacing:.08em;writing-mode:vertical-rl}',
      '.bar{position:fixed;top:10px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:10px;height:36px;padding:0 8px 0 14px;border-radius:10px;background:rgba(255,255,255,.97);border:1px solid rgba(0,0,0,.08);box-shadow:0 8px 24px rgba(15,23,42,.16);pointer-events:auto;white-space:nowrap;z-index:4}',
      '.bar .dot{width:7px;height:7px;border-radius:50%;background:#3b82f6;box-shadow:0 0 0 3px rgba(59,130,246,.18)}',
      '.bar .title{font-weight:600}',
      '.bar .hint{color:#86909c;font-size:12px}',
      '.btn{height:28px;padding:0 12px;border-radius:6px;border:1px solid rgba(0,0,0,.10);background:#fff;color:#1d2129;font-size:12px;font-weight:500;cursor:pointer;pointer-events:auto;font-family:inherit;transition:background .12s ease,border-color .12s ease}',
      '.btn:hover{background:#f7f8fa}',
      '.btn.primary{background:#3b82f6;border-color:#3b82f6;color:#fff}',
      '.btn.primary:hover{background:#2f74e0}',
      '.btn:disabled{opacity:.45;cursor:not-allowed}',
      '.btn.ghost{border-color:transparent;background:transparent;color:#4e5969}',
      '.btn.ghost:hover{background:#f2f3f5}',
      '.mini{height:20px;padding:0 7px;border-radius:4px;border:1px solid transparent;background:transparent;color:#86909c;font-size:11px;cursor:pointer;pointer-events:auto;font-family:inherit}',
      '.mini:hover{background:#f2f3f5;color:#4e5969}',
      '.highlight{position:fixed;pointer-events:none;border:2px solid #3b82f6;background:rgba(59,130,246,.08);border-radius:2px}',
      '.hover-label{position:fixed;pointer-events:none;max-width:340px;padding:3px 7px;border-radius:4px;background:#1d2129;color:#fff;font-size:11px;font-family:ui-monospace,Consolas,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 4px 12px rgba(0,0,0,.2)}',
      '.card{position:fixed;right:18px;bottom:18px;width:430px;max-width:calc(100vw - 36px);max-height:calc(100vh - 80px);background:#fff;border-radius:12px;border:1px solid rgba(0,0,0,.08);box-shadow:0 18px 50px rgba(15,23,42,.22);pointer-events:auto;overflow:auto;z-index:3}',
      '.card-head{display:flex;align-items:center;gap:8px;padding:12px 14px 0}',
      '.card-tag{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:4px;background:#eef4ff;color:#2f74e0;font-family:ui-monospace,Consolas,monospace;font-size:11px;max-width:46%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.card-sel{flex:1;min-width:0;color:#86909c;font-family:ui-monospace,Consolas,monospace;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.styles{margin:10px 14px 0;border:1px solid #eef0f3;border-radius:8px;padding:4px 10px;background:#fbfcfd}',
      '.srow{display:flex;align-items:center;gap:8px;height:32px;border-bottom:1px dashed #eef0f3}',
      '.srow:last-child{border-bottom:0}',
      '.srow label{width:58px;flex:0 0 58px;color:#86909c;font-size:12px}',
      '.srow .grow{flex:1;min-width:0;display:flex;align-items:center;gap:6px}',
      '.swatch{width:22px;height:22px;padding:0;border:1px solid #dcdfe6;border-radius:5px;background:#fff;cursor:pointer;pointer-events:auto}',
      '.hex{width:78px;height:24px;padding:0 6px;border:1px solid #dcdfe6;border-radius:5px;font-family:ui-monospace,Consolas,monospace;font-size:11px;color:#1d2129;outline:none}',
      '.num{width:64px;height:24px;padding:0 6px;border:1px solid #dcdfe6;border-radius:5px;font-size:12px;color:#1d2129;outline:none}',
      '.sel{flex:1;height:24px;border:1px solid #dcdfe6;border-radius:5px;font-size:12px;color:#1d2129;background:#fff;outline:none}',
      '.unit{color:#a9aeb8;font-size:11px}',
      '.style-note{margin:6px 14px 0;color:#a9aeb8;font-size:11px}',
      '.card textarea{display:block;width:calc(100% - 28px);margin:8px 14px 0;min-height:64px;max-height:150px;padding:9px 10px;border-radius:8px;border:1px solid #dcdfe6;background:#fff;color:#1d2129;font-family:inherit;font-size:13px;resize:vertical;outline:none}',
      '.card textarea:focus{border-color:#3b82f6;box-shadow:0 0 0 3px rgba(59,130,246,.14)}',
      '.card-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:10px 14px 12px}',
      '.card-actions .danger{margin-right:auto;color:#f53f3f}',
      '.card-actions .danger:hover{background:#ffece8}',
      '.list{position:fixed;left:16px;bottom:16px;width:360px;max-height:46vh;display:flex;flex-direction:column;background:#fff;border-radius:12px;border:1px solid rgba(0,0,0,.08);box-shadow:0 18px 50px rgba(15,23,42,.2);pointer-events:auto;overflow:hidden;z-index:2}',
      '.list-head{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-bottom:1px solid #f2f3f5;font-weight:600;font-size:12px}',
      '.list-head .count{display:inline-flex;align-items:center;justify-content:center;min-width:17px;height:17px;padding:0 5px;margin-left:5px;border-radius:9px;background:#eef4ff;color:#2f74e0;font-size:11px}',
      '.rows{overflow:auto;padding:4px 0}',
      '.row{display:flex;gap:9px;padding:8px 12px;cursor:pointer;pointer-events:auto}',
      '.row:hover{background:#f7f8fa}',
      '.row .num{flex:0 0 auto;width:20px;height:20px;border-radius:50%;background:#3b82f6;color:#fff;font-size:11px;font-weight:600;display:flex;align-items:center;justify-content:center}',
      '.row .body{flex:1;min-width:0}',
      '.row .comment{color:#1d2129;word-break:break-word;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
      '.row .edits{color:#2f74e0;font-size:11px;margin-top:1px}',
      '.row .selector{color:#a9aeb8;font-family:ui-monospace,Consolas,monospace;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:2px}',
      '.row .page{display:inline-block;max-width:100%;margin-top:2px;padding:0 5px;border-radius:4px;background:#f2f3f5;color:#86909c;font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.row .remove{align-self:flex-start;opacity:0;transition:opacity .12s ease}',
      '.row:hover .remove{opacity:1}',
      '.list-foot{padding:9px 12px;border-top:1px solid #f2f3f5;display:flex;gap:8px}',
      '.list-foot .btn{flex:1}',
      '.pins{position:fixed;inset:0;pointer-events:none}',
      '.pin{position:fixed;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:#3b82f6;color:#fff;font-size:11px;font-weight:600;display:flex;align-items:center;justify-content:center;border:2px solid #fff;box-shadow:0 4px 12px rgba(15,23,42,.28);cursor:pointer;pointer-events:auto;user-select:none}',
      '.pin:hover{background:#2f74e0;transform:scale(1.06)}',
      '.toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);padding:8px 14px;border-radius:8px;background:rgba(29,33,41,.94);color:#fff;font-size:12px;box-shadow:0 10px 30px rgba(0,0,0,.28);pointer-events:none;max-width:70vw;text-align:center}',
      '[hidden]{display:none !important}',
    ].join('\n');
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function build() {
    host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    shadow = host.attachShadow({ mode: 'open' });

    var style = document.createElement('style');
    style.textContent = css();
    shadow.appendChild(style);

    var layer = el('div', 'layer');
    shadow.appendChild(layer);

    ui.handle = el('div', 'handle');
    ui.handle.setAttribute('role', 'button');
    ui.handle.setAttribute('aria-label', '批注');
    ui.handle.appendChild(el('span', 'glyph', '✎'));
    ui.handle.appendChild(el('span', 'label', '批注'));
    layer.appendChild(ui.handle);

    ui.bar = el('div', 'bar');
    ui.bar.hidden = true;
    ui.bar.appendChild(el('span', 'dot'));
    ui.bar.appendChild(el('span', 'title', '批注模式'));
    ui.bar.appendChild(el('span', 'hint', '点击页面元素，Esc 退出'));
    ui.exit = el('button', 'btn', '退出批注模式');
    ui.exit.type = 'button';
    ui.bar.appendChild(ui.exit);
    layer.appendChild(ui.bar);

    ui.highlight = el('div', 'highlight');
    ui.highlight.hidden = true;
    layer.appendChild(ui.highlight);

    ui.hoverLabel = el('div', 'hover-label');
    ui.hoverLabel.hidden = true;
    layer.appendChild(ui.hoverLabel);

    ui.card = el('div', 'card');
    ui.card.hidden = true;
    var head = el('div', 'card-head');
    ui.cardTag = el('span', 'card-tag');
    ui.cardSel = el('span', 'card-sel');
    head.appendChild(ui.cardTag);
    head.appendChild(ui.cardSel);
    ui.card.appendChild(head);

    ui.styles = el('div', 'styles');
    ui.swatches = {};
    ui.inputs = {};
    var colorRow = styleRow('文本颜色');
    ui.swatches.color = el('input', 'swatch');
    ui.swatches.color.type = 'color';
    ui.swatches.color.setAttribute('data-style', 'color');
    ui.inputs.color = el('input', 'hex');
    ui.inputs.color.setAttribute('data-hex', 'color');
    ui.inputs.color.maxLength = 7;
    colorRow.appendChild(ui.swatches.color);
    colorRow.appendChild(ui.inputs.color);
    ui.styles.appendChild(colorRow);

    var bgRow = styleRow('背景');
    ui.swatches.backgroundColor = el('input', 'swatch');
    ui.swatches.backgroundColor.type = 'color';
    ui.swatches.backgroundColor.setAttribute('data-style', 'backgroundColor');
    ui.inputs.backgroundColor = el('input', 'hex');
    ui.inputs.backgroundColor.setAttribute('data-hex', 'backgroundColor');
    ui.inputs.backgroundColor.maxLength = 7;
    bgRow.appendChild(ui.swatches.backgroundColor);
    bgRow.appendChild(ui.inputs.backgroundColor);
    ui.styles.appendChild(bgRow);

    var opacityRow = styleRow('透明度');
    ui.inputs.opacity = el('input', 'num');
    ui.inputs.opacity.type = 'number';
    ui.inputs.opacity.min = '0';
    ui.inputs.opacity.max = '1';
    ui.inputs.opacity.step = '0.1';
    ui.inputs.opacity.setAttribute('data-style', 'opacity');
    opacityRow.appendChild(ui.inputs.opacity);
    ui.styles.appendChild(opacityRow);

    var fontRow = styleRow('字体');
    ui.inputs.fontFamily = el('select', 'sel');
    ui.inputs.fontFamily.setAttribute('data-style', 'fontFamily');
    FONTS.forEach(function (font) {
      var option = document.createElement('option');
      option.value = font.value;
      option.textContent = font.label;
      ui.inputs.fontFamily.appendChild(option);
    });
    fontRow.appendChild(ui.inputs.fontFamily);
    ui.styles.appendChild(fontRow);

    var sizeRow = styleRow('字号');
    ui.inputs.fontSize = el('input', 'num');
    ui.inputs.fontSize.type = 'number';
    ui.inputs.fontSize.min = '8';
    ui.inputs.fontSize.max = '96';
    ui.inputs.fontSize.setAttribute('data-style', 'fontSize');
    sizeRow.appendChild(ui.inputs.fontSize);
    sizeRow.appendChild(el('span', 'unit', 'px'));
    ui.styles.appendChild(sizeRow);

    var weightRow = styleRow('字重');
    ui.inputs.fontWeight = el('select', 'sel');
    ui.inputs.fontWeight.setAttribute('data-style', 'fontWeight');
    WEIGHTS.forEach(function (weight) {
      var option = document.createElement('option');
      option.value = weight;
      option.textContent = weight;
      ui.inputs.fontWeight.appendChild(option);
    });
    weightRow.appendChild(ui.inputs.fontWeight);
    ui.styles.appendChild(weightRow);
    ui.card.appendChild(ui.styles);

    ui.card.appendChild(el('div', 'style-note', '修改会实时应用到页面，保存后写进批注'));

    ui.input = el('textarea');
    ui.input.placeholder = '描述问题或期望的修改；只改样式也可以直接保存';
    ui.card.appendChild(ui.input);

    var actions = el('div', 'card-actions');
    ui.delete = el('button', 'btn ghost danger', '删除批注');
    ui.delete.type = 'button';
    ui.delete.hidden = true;
    ui.cancel = el('button', 'btn ghost', '取消');
    ui.cancel.type = 'button';
    ui.save = el('button', 'btn primary', '保存批注');
    ui.save.type = 'button';
    actions.appendChild(ui.delete);
    actions.appendChild(ui.cancel);
    actions.appendChild(ui.save);
    ui.card.appendChild(actions);
    layer.appendChild(ui.card);

    ui.list = el('div', 'list');
    ui.list.hidden = true;
    var listHead = el('div', 'list-head');
    var listTitle = el('span');
    listTitle.appendChild(document.createTextNode('批注'));
    ui.count = el('span', 'count', '0');
    listTitle.appendChild(ui.count);
    ui.clear = el('button', 'mini', '清空');
    ui.clear.type = 'button';
    listHead.appendChild(listTitle);
    listHead.appendChild(ui.clear);
    ui.list.appendChild(listHead);
    ui.rows = el('div', 'rows');
    ui.list.appendChild(ui.rows);
    var foot = el('div', 'list-foot');
    ui.apply = el('button', 'btn primary', '添加到对话');
    ui.apply.type = 'button';
    foot.appendChild(ui.apply);
    ui.list.appendChild(foot);
    layer.appendChild(ui.list);

    ui.pins = el('div', 'pins');
    layer.appendChild(ui.pins);

    ui.toast = el('div', 'toast');
    ui.toast.hidden = true;
    layer.appendChild(ui.toast);

    document.documentElement.appendChild(host);
    bind();
    renderAll();
  }

  function styleRow(label) {
    var row = el('div', 'srow');
    row.appendChild(el('label', '', label));
    var grow = el('div', 'grow');
    row.appendChild(grow);
    row._grow = grow;
    return Object.assign(row, { appendChild: function (child) { grow.appendChild(child); return row; } });
  }

  function toast(message, ms) {
    if (!ui.toast) return;
    ui.toast.textContent = message;
    ui.toast.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { ui.toast.hidden = true; }, ms || 2400);
  }

  function setMode(on) {
    state.mode = !!on;
    ui.bar.hidden = !state.mode;
    ui.handle.hidden = state.mode;
    if (!state.mode) {
      cancelCard();
      hideHighlight();
    }
    try {
      document.documentElement.style.cursor = state.mode ? 'crosshair' : '';
    } catch (error) {}
  }

  function hideHighlight() {
    state.hoverElement = null;
    ui.highlight.hidden = true;
    ui.hoverLabel.hidden = true;
  }

  function showHighlight(element) {
    state.hoverElement = element;
    var rect = element.getBoundingClientRect();
    ui.highlight.style.left = rect.left + 'px';
    ui.highlight.style.top = rect.top + 'px';
    ui.highlight.style.width = rect.width + 'px';
    ui.highlight.style.height = rect.height + 'px';
    ui.highlight.hidden = false;
    ui.hoverLabel.textContent = readableIdentity(element);
    var top = rect.top - 24;
    if (top < 4) top = rect.top + 4;
    var left = Math.max(4, Math.min(rect.left, window.innerWidth - 240));
    ui.hoverLabel.style.left = left + 'px';
    ui.hoverLabel.style.top = top + 'px';
    ui.hoverLabel.hidden = false;
  }

  function syncControls(initial) {
    ui.swatches.color.value = initial.color;
    ui.inputs.color.value = initial.color;
    ui.swatches.backgroundColor.value = initial.backgroundColor;
    ui.inputs.backgroundColor.value = initial.backgroundColor;
    ui.inputs.opacity.value = String(initial.opacity);
    var fontKnown = FONTS.some(function (font) { return font.value === initial.fontFamily; });
    ui.inputs.fontFamily.value = fontKnown ? initial.fontFamily : FONTS[0].value;
    ui.inputs.fontSize.value = String(initial.fontSize);
    var weightKnown = WEIGHTS.indexOf(String(initial.fontWeight)) >= 0;
    ui.inputs.fontWeight.value = weightKnown ? String(initial.fontWeight) : '400';
  }

  function openCard(element, existing) {
    state.selectedElement = element;
    var info = describe(element);
    if (existing && typeof existing.id === 'string') {
      info.id = existing.id;
      info.createdAt = existing.createdAt || info.createdAt;
      info.comment = existing.comment || '';
      info.styleEdits = Object.assign({}, existing.styleEdits || {});
    }
    state.selected = info;
    state.editingId = existing && typeof existing.id === 'string' ? existing.id : null;
    var initial = readInitialStyle(element);
    state.edit = {
      element: element,
      initial: initial,
      originals: {},
      touched: {},
      styleEdits: Object.assign({}, info.styleEdits || {}),
    };
    ui.cardTag.textContent = readableIdentity(element);
    ui.cardSel.textContent = info.selector;
    ui.cardSel.title = info.selector;
    ui.input.value = info.comment || '';
    ui.save.textContent = state.editingId ? '保存修改' : '保存批注';
    ui.delete.hidden = !state.editingId;
    syncControls(initial);
    ui.card.hidden = false;
    ui.list.hidden = true;
    ui.save.disabled = false;
    setTimeout(function () {
      try { ui.input.focus(); } catch (error) {}
    }, 30);
  }

  function applyControl(prop, value) {
    var edit = state.edit;
    if (!edit || !edit.element) return;
    if (!(prop in edit.originals)) edit.originals[prop] = edit.element.style[prop] || '';
    edit.touched[prop] = true;
    if (prop === 'opacity') edit.element.style.opacity = String(value);
    else if (prop === 'fontSize') edit.element.style.fontSize = value + 'px';
    else edit.element.style[prop] = value;
    var computed = computedStyle(edit.element);
    if (computed) {
      if (prop === 'color' || prop === 'backgroundColor') edit.styleEdits[prop] = { from: edit.initial[prop], to: rgbToHex(computed[prop]) };
      else if (prop === 'opacity') edit.styleEdits.opacity = { from: edit.initial.opacity, to: computed.opacity };
      else if (prop === 'fontFamily') edit.styleEdits.fontFamily = { from: (edit.initial.fontFamily || '').split(',')[0].replace(/["']/g, '').trim(), to: (computed.fontFamily || '').split(',')[0].replace(/["']/g, '').trim() };
      else if (prop === 'fontSize') edit.styleEdits.fontSize = { from: Math.round(parseFloat(edit.initial.fontSize) || 0) + 'px', to: computed.fontSize };
      else if (prop === 'fontWeight') edit.styleEdits.fontWeight = { from: String(edit.initial.fontWeight), to: computed.fontWeight };
    }
  }

  function cancelCard() {
    var edit = state.edit;
    if (edit && edit.element) {
      for (var prop in edit.touched) {
        try { edit.element.style[prop] = edit.originals[prop] || ''; } catch (error) {}
      }
    }
    state.edit = null;
    state.selected = null;
    state.selectedElement = null;
    state.editingId = null;
    if (ui.card) ui.card.hidden = true;
    renderCount();
  }

  function saveCard() {
    var edit = state.edit;
    if (!edit || !state.selected) return;
    var comment = String(ui.input.value || '').trim();
    var edits = edit.styleEdits || {};
    var hasEdits = Object.keys(edits).length > 0;
    if (comment === '' && !hasEdits) {
      toast('写一句批注，或先改一下样式');
      try { ui.input.focus(); } catch (error) {}
      return;
    }
    var annotation = Object.assign({}, state.selected, {
      comment: comment,
      styleEdits: edits,
      styleSummary: styleSummary(edit.element),
      title: document.title,
      url: canonicalUrl(pageUrl()),
      createdAt: Date.now(),
    });
    const existingIndex = state.annotations.findIndex(function (entry) { return entry.id === annotation.id; });
    const wasEditing = existingIndex >= 0;
    if (wasEditing) state.annotations[existingIndex] = annotation;
    else state.annotations.push(annotation);
    send({ type: 'save', annotation: annotation });
    state.edit = null;
    state.selected = null;
    state.selectedElement = null;
    state.editingId = null;
    ui.card.hidden = true;
    hideHighlight();
    renderAll();
    toast(wasEditing ? '已更新批注' : '已保存第 ' + state.annotations.length + ' 条批注');
  }

  function removeAnnotation(id) {
    state.annotations = state.annotations.filter(function (item) { return item.id !== id; });
    send({ type: 'delete', id: id });
    renderAll();
  }

  function editSummary(item) {
    if (!item.styleEdits || typeof item.styleEdits !== 'object') return '';
    var labels = { color: '颜色', backgroundColor: '背景', opacity: '透明度', fontFamily: '字体', fontSize: '字号', fontWeight: '字重' };
    var keys = Object.keys(item.styleEdits);
    if (keys.length === 0) return '';
    return keys.map(function (key) { return labels[key] || key; }).join(' / ') + ' 已调整';
  }

  function renderCount() {
    if (!ui.count) return;
    var count = state.annotations.length;
    ui.count.textContent = String(count);
    if (ui.list) ui.list.hidden = count === 0 || (ui.card !== undefined && !ui.card.hidden);
  }

  function resolveElement(item) {
    if (item.el && item.el.nodeType === 1 && document.documentElement.contains(item.el)) return item.el;
    if (!item.selector || canonicalUrl(item.url) !== canonicalUrl(pageUrl())) return null;
    try {
      var found = document.querySelector(item.selector);
      item.el = found || undefined;
      return found;
    } catch (error) {
      return null;
    }
  }

  function renderList() {
    if (!ui.list) return;
    var count = state.annotations.length;
    if (count === 0) {
      ui.rows.innerHTML = '';
      return;
    }
    ui.rows.innerHTML = '';
    state.annotations.forEach(function (item, index) {
      var row = el('div', 'row');
      var num = el('div', 'num', String(index + 1));
      var body = el('div', 'body');
      var comment = el('div', 'comment', item.comment || '（仅样式调整）');
      body.appendChild(comment);
      var edits = editSummary(item);
      if (edits !== '') body.appendChild(el('div', 'edits', edits));
      var selector = el('div', 'selector', item.selector || '');
      selector.title = item.selector || '';
      body.appendChild(selector);
      if (item.url && canonicalUrl(item.url) !== canonicalUrl(pageUrl())) {
        var page = el('div', 'page', item.url);
        page.title = item.url;
        body.appendChild(page);
      }
      var remove = el('button', 'mini remove', '删除');
      remove.type = 'button';
      remove.title = '删除这条批注';
      row.appendChild(num);
      row.appendChild(body);
      row.appendChild(remove);
      row.addEventListener('click', function (event) {
        if (event.target === remove) return;
        if (item.url && canonicalUrl(item.url) !== canonicalUrl(pageUrl())) {
          toast('这条批注在另一个页面：' + item.url, 3600);
          return;
        }
        var element = resolveElement(item);
        if (!element) {
          toast('当前页面上找不到这个元素，刷新后可以再编辑');
          return;
        }
        if (!state.mode) setMode(true);
        openCard(element, item);
      });
      remove.addEventListener('click', function (event) {
        event.stopPropagation();
        removeAnnotation(item.id);
      });
      ui.rows.appendChild(row);
    });
  }

  function renderPins() {
    if (!ui.pins) return;
    ui.pins.innerHTML = '';
    state.annotations.forEach(function (item, index) {
      var element = resolveElement(item);
      if (!element) return;
      var rect = element.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      var pin = el('div', 'pin', String(index + 1));
      pin.style.left = Math.max(12, rect.left) + 'px';
      pin.style.top = Math.max(12, rect.top) + 'px';
      pin.title = item.comment || '';
      pin.addEventListener('click', function (event) {
        event.stopPropagation();
        element.scrollIntoView({ block: 'center', behavior: 'smooth' });
        showHighlight(element);
        setTimeout(hideHighlight, 1200);
      });
      ui.pins.appendChild(pin);
    });
  }

  var pinFrame = 0;
  function schedulePins() {
    if (pinFrame) return;
    pinFrame = requestAnimationFrame(function () {
      pinFrame = 0;
      if (state.annotations.length > 0) renderPins();
    });
  }

  function renderAll() {
    renderCount();
    renderList();
    renderPins();
  }

  function applyAll() {
    if (state.annotations.length === 0) {
      toast('还没有批注');
      return;
    }
    if (state.applying) return;
    state.applying = true;
    ui.apply.disabled = true;
    ui.apply.textContent = '已添加';
    send({ type: 'apply' });
    toast('已添加到对话输入框，补充你的要求后发送', 3600);
    setTimeout(function () {
      state.applying = false;
      ui.apply.textContent = '添加到对话';
      ui.apply.disabled = state.annotations.length === 0;
    }, 1500);
  }

  function onPointerMove(event) {
    if (!state.mode) return;
    var path = event.composedPath ? event.composedPath() : null;
    if (pathTouchesOurUi(path)) return;
    var target = document.elementFromPoint(event.clientX, event.clientY);
    if (!target || isOurNode(target)) {
      hideHighlight();
      return;
    }
    if (target === state.hoverElement) return;
    showHighlight(target);
  }

  function onPointerDown(event) {
    if (!state.mode) return;
    var path = event.composedPath ? event.composedPath() : null;
    if (pathTouchesOurUi(path)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function onClick(event) {
    if (!state.mode) return;
    var path = event.composedPath ? event.composedPath() : null;
    if (pathTouchesOurUi(path)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    var target = document.elementFromPoint(event.clientX, event.clientY);
    if (!target || isOurNode(target)) return;
    if (target === document.documentElement || target === document.body) {
      toast('请点击具体的页面元素（不要点空白区域）');
      return;
    }
    openCard(target);
  }

  function onKeyDown(event) {
    if (event.altKey && (event.key === 'a' || event.key === 'A')) {
      event.preventDefault();
      setMode(!state.mode);
      return;
    }
    if (event.key !== 'Escape') return;
    if (ui.card && !ui.card.hidden) {
      cancelCard();
      return;
    }
    if (state.mode) setMode(false);
  }

  function bind() {
    ui.handle.addEventListener('click', function () { setMode(true); });
    ui.exit.addEventListener('click', function () { setMode(false); });
    ui.cancel.addEventListener('click', cancelCard);
    ui.save.addEventListener('click', saveCard);
    ui.delete.addEventListener('click', function () {
      if (!state.editingId) return;
      var id = state.editingId;
      cancelCard();
      removeAnnotation(id);
    });
    ui.clear.addEventListener('click', function () {
      state.annotations = [];
      send({ type: 'clear' });
      renderAll();
      toast('已清空批注');
    });
    ui.apply.addEventListener('click', applyAll);
    ui.input.addEventListener('keydown', function (event) {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        saveCard();
      }
    });
    // Style controls: apply live while editing.
    ui.styles.addEventListener('input', function (event) {
      var target = event.target;
      var prop = target.getAttribute && target.getAttribute('data-style');
      if (prop) {
        if (prop === 'fontSize' || prop === 'opacity') {
          var number = Number(target.value);
          if (!Number.isFinite(number)) return;
          applyControl(prop, number);
        } else if (prop === 'color' || prop === 'backgroundColor') {
          applyControl(prop, target.value);
          var hex = ui.inputs[prop];
          if (hex) hex.value = target.value;
        } else {
          applyControl(prop, target.value);
        }
        return;
      }
      var hexProp = target.getAttribute && target.getAttribute('data-hex');
      if (hexProp) {
        var value = String(target.value || '').trim();
        if (!/^#[0-9a-f]{6}$/i.test(value)) return;
        applyControl(hexProp, value);
        var swatch = ui.swatches[hexProp];
        if (swatch) swatch.value = value;
      }
    });
    ui.styles.addEventListener('change', function (event) {
      var target = event.target;
      var prop = target.getAttribute && target.getAttribute('data-style');
      if (prop === 'fontFamily' || prop === 'fontWeight') applyControl(prop, target.value);
    });
    window.addEventListener('mousemove', onPointerMove, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', schedulePins, true);
    window.addEventListener('resize', schedulePins, true);
  }

  function ingest(list) {
    if (!Array.isArray(list)) return;
    state.annotations = list.map(function (item) {
      var copy = Object.assign({}, item);
      delete copy.el;
      return copy;
    });
    renderAll();
  }

  /** Open the card for an existing annotation (used by the composer chips). */
  function editAnnotation(id) {
    var item = null;
    for (var index = 0; index < state.annotations.length; index++) {
      if (state.annotations[index].id === id) {
        item = state.annotations[index];
        break;
      }
    }
    if (item === null) return false;
    var element = resolveElement(item);
    if (!element) return false;
    if (!state.mode) setMode(true);
    openCard(element, item);
    return true;
  }

  /** Drop one annotation from this page's working copy (composer chip delete). */
  function removeLocal(id) {
    state.annotations = state.annotations.filter(function (item) { return item.id !== id; });
    renderAll();
  }

  /** Replace only the written text of an annotation (composer inline edit). */
  function setComment(id, comment) {
    var item = null;
    for (var index = 0; index < state.annotations.length; index++) {
      if (state.annotations[index].id === id) {
        item = state.annotations[index];
        break;
      }
    }
    if (item === null) return false;
    item.comment = typeof comment === 'string' ? comment : '';
    renderList();
    return true;
  }

  /** Apply a fresh Host config: token, endpoint, and the whole annotation list. */
  function configure(next) {
    if (!next || typeof next !== 'object') return;
    CONFIG = next;
    window.__dshAnnotateConfig = next;
    if (Array.isArray(next.annotations)) ingest(next.annotations);
  }

  /** Scroll to one annotation's element and return its viewport rect for capture. */
  function rectOfAnnotation(id) {
    var item = null;
    for (var index = 0; index < state.annotations.length; index++) {
      if (state.annotations[index].id === id) { item = state.annotations[index]; break; }
    }
    if (item === null) return null;
    var el = resolveElement(item);
    if (!el) return null;
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (error) { try { el.scrollIntoView(); } catch (error2) {} }
    var rect = el.getBoundingClientRect();
    var pad = 6;
    return {
      x: Math.max(0, rect.left - pad),
      y: Math.max(0, rect.top - pad),
      w: Math.min(window.innerWidth, rect.width + pad * 2),
      h: Math.min(window.innerHeight, rect.height + pad * 2),
    };
  }

  /** Hide or restore the overlay while the Client takes a screenshot. */
  function quiet(on) {
    if (!host) return false;
    host.style.display = on ? 'none' : '';
    return true;
  }

  var markEl = null;

  /** Scroll to the annotation and draw a red box in the page for a full screenshot. */
  function highlight(id) {
    var item = null;
    for (var index = 0; index < state.annotations.length; index++) {
      if (state.annotations[index].id === id) { item = state.annotations[index]; break; }
    }
    if (item === null) return false;
    var el = resolveElement(item);
    if (!el) return false;
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (error) { try { el.scrollIntoView(); } catch (error2) {} }
    var rect = el.getBoundingClientRect();
    if (!markEl) {
      markEl = document.createElement('div');
      markEl.id = '__dsh_annotate_mark__';
      markEl.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border:3px solid #f53f3f;border-radius:5px;background:rgba(245,63,63,.10);box-shadow:0 0 0 1px rgba(255,255,255,.8);display:none';
      (document.body || document.documentElement).appendChild(markEl);
    }
    markEl.style.left = Math.max(0, rect.left - 4) + 'px';
    markEl.style.top = Math.max(0, rect.top - 4) + 'px';
    markEl.style.width = Math.max(8, rect.width + 8) + 'px';
    markEl.style.height = Math.max(8, rect.height + 8) + 'px';
    markEl.style.display = 'block';
    return true;
  }

  function clearHighlight() {
    if (markEl) markEl.style.display = 'none';
  }

  window.__dshAnnotate = {
    ingest: ingest,
    configure: configure,
    version: OVERLAY_VERSION,
    count: function () { return state.annotations.length; },
    drain: function () { return outbox.splice(0, outbox.length); },
    edit: editAnnotation,
    removeLocal: removeLocal,
    setComment: setComment,
    rect: rectOfAnnotation,
    quiet: quiet,
    highlight: highlight,
    clearHighlight: clearHighlight,
    enter: function () { setMode(true); return true; },
  };

  function install() {
    try {
      if (/(^|\.)deepseek\.com$/i.test(location.hostname)) return;
      if (location.protocol === 'dsh-app:') return;
      if (document.getElementById(HOST_ID)) return;
      if (!document.documentElement) return;
      build();
      if (Array.isArray(CONFIG.annotations) && CONFIG.annotations.length > 0) ingest(CONFIG.annotations);
    } catch (error) {
      try {
        console.warn('[dsh-web-annotate] overlay failed', error);
      } catch (ignored) {}
    }
  }

  if (document.documentElement) install();
  else document.addEventListener('DOMContentLoaded', install, { once: true });
})();
