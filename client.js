/**
 * Client half of the Web Annotate bundle.
 *
 * Three jobs:
 *   1. Inject the annotation overlay into DSH's own Browser pages (Electron
 *      <webview> on Desktop) and replace overlays from older generations.
 *   2. Drain the page's local event queue over CDP and replay it to the Host
 *      from this renderer (same-origin, so guest network rules cannot block it).
 *   3. Render the composer attachment chips after "添加到对话": the annotations
 *      ride along invisibly with the next message through a scoped prompt
 *      section, so the chat keeps only the user's own wording.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-web-annotate',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const API = '/api/dsh-web-annotate';
    const OVERLAY_VERSION = 16;

    async function fetchJson(path, options) {
      const response = await fetch(API + path, options);
      let payload = null;
      try { payload = await response.json(); } catch {}
      if (!response.ok) throw new Error(payload && payload.error ? payload.error : `HTTP ${response.status}`);
      return payload;
    }

    async function post(path, body) {
      return fetchJson(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
    }

    /** This renderer's identity for the one-window delivery claim. */
    const ownerId = (() => {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
      } catch {}
      return 'client-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    })();

    // ---------- overlay injection ----------

    let scriptCache;
    let watcherRefs = 0;
    let watcherStop = null;
    let watcherInject = null;

    async function overlayScript() {
      if (typeof scriptCache === 'string') return scriptCache;
      const response = await fetch(`${API}/script`, { headers: { accept: 'text/javascript' } });
      if (!response.ok) throw new Error(`overlay script HTTP ${response.status}`);
      scriptCache = await response.text();
      return scriptCache;
    }

    function safeCall(fn, fallback) {
      try { return fn(); } catch { return fallback; }
    }

    let dshOrigin = '';

    /** Only real web pages are annotatable; DSH's own pages and DeepSeek Chat are not. */
    function shouldSkipUrl(raw) {
      if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw)) return true;
      try {
        const parsed = new URL(raw);
        const host = parsed.hostname.toLowerCase();
        if (host === 'deepseek.com' || host.endsWith('.deepseek.com')) return true;
        if (dshOrigin !== '' && parsed.origin === dshOrigin) return true;
        return false;
      } catch {
        return true;
      }
    }

    /**
     * Only the right-sidebar Browser owns webviews we may annotate: its carrier
     * marks them with `data-sidebar-browser-frame="webview"`. Other webviews in
     * the app (for example the official DeepSeek Chat page) stay untouched.
     */
    function browserWebviews() {
      try {
        return Array.from(document.querySelectorAll('webview[data-sidebar-browser-frame="webview"]')).filter((webview) => {
          const url = safeCall(() => webview.getURL(), '') || '';
          return !shouldSkipUrl(url);
        });
      } catch {
        return [];
      }
    }

    async function diag(detail) {
      try {
        await fetch(`${API}/diag`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ source: 'client', detail: `${ownerId} ${detail}` }),
        });
      } catch {}
    }

    function startWatcher() {
      const hooked = new WeakSet();
      const injecting = new WeakSet();
      const lastAttempt = new WeakMap();
      let scanning = false;
      let timer = 0;

      const inject = async (webview, reason) => {
        if (injecting.has(webview)) return;
        const now = Date.now();
        if (now - (lastAttempt.get(webview) || 0) < 1200) return;
        lastAttempt.set(webview, now);
        injecting.add(webview);
        const url = safeCall(() => webview.getURL(), '') || '';
        try {
          const [state, script] = await Promise.all([fetchJson('/state'), overlayScript()]);
          const config = {
            url: typeof url === 'string' ? url : '',
            annotations: Array.isArray(state.annotations) ? state.annotations : [],
          };
          const code = `(function(){
  var cfg = ${JSON.stringify(config)};
  window.__dshAnnotateConfig = cfg;
  if (window.__dshAnnotate && window.__dshAnnotate.version === ${OVERLAY_VERSION}) { window.__dshAnnotate.configure(cfg); return 'configured'; }
  if (window.__dshAnnotate) {
    try { var old = document.getElementById('__dsh_annotate_host__'); if (old && old.parentNode) old.parentNode.removeChild(old); } catch (e) {}
    window.__dshAnnotate = undefined;
  }
${script}
  return 'installed';
})();`;
          const result = await webview.executeJavaScript(code, true);
          console.info(`[web-annotate] ${reason} inject ${url || '(empty url)'} -> ${result} (${config.annotations.length})`);
          diag(`${reason} inject ${url || '(empty)'} -> ${result} count=${config.annotations.length}`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.info('[web-annotate] injection failed:', message);
          diag(`${reason} inject FAILED ${url || '(empty)'}: ${message}`);
        } finally {
          injecting.delete(webview);
        }
      };

      const hook = (webview) => {
        if (hooked.has(webview)) return;
        hooked.add(webview);
        const re = () => inject(webview, 'event');
        try {
          for (const name of ['dom-ready', 'did-navigate', 'did-navigate-in-page', 'did-stop-loading', 'did-frame-finish-load']) {
            webview.addEventListener(name, re);
          }
        } catch {}
        inject(webview, 'initial');
      };

      const scan = () => {
        if (scanning) return;
        scanning = true;
        timer = window.setTimeout(() => {
          scanning = false;
          try {
            for (const webview of browserWebviews()) hook(webview);
          } catch {}
        }, 30);
      };

      const outbox = [];
      let flushing = false;

      const flush = async () => {
        if (flushing || outbox.length === 0) return;
        flushing = true;
        const batch = outbox.splice(0, outbox.length);
        try {
          await fetchJson('/sync', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ events: batch }),
          });
          const kinds = batch.map((event) => (event && event.type) || '?').join(',');
          diag(`sync ${batch.length} event(s): ${kinds}`);
        } catch (error) {
          outbox.unshift(...batch);
          diag(`sync failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          flushing = false;
        }
      };

      const shotDone = new Set();

      /** Capture the annotated element right after the page saves it. */
      const captureShot = async (webview, annotation) => {
        if (!annotation || typeof annotation.id !== 'string' || shotDone.has(annotation.id)) return;
        shotDone.add(annotation.id);
        try {
          const rect = await webview.executeJavaScript(
            `window.__dshAnnotate && window.__dshAnnotate.highlight ? window.__dshAnnotate.highlight(${JSON.stringify(annotation.id)}) : false`,
            true,
          );
          if (rect !== true || typeof webview.capturePage !== 'function') return;
          await webview.executeJavaScript('window.__dshAnnotate && window.__dshAnnotate.quiet && window.__dshAnnotate.quiet(true)');
          let image = null;
          try {
            image = await webview.capturePage();
          } finally {
            await webview.executeJavaScript('window.__dshAnnotate && window.__dshAnnotate.quiet && window.__dshAnnotate.quiet(false)');
            await webview.executeJavaScript('window.__dshAnnotate && window.__dshAnnotate.clearHighlight && window.__dshAnnotate.clearHighlight()');
          }
          const png = image && typeof image.toDataURL === 'function' ? image.toDataURL() : '';
          const base64 = typeof png === 'string' && png.indexOf(',') >= 0 ? png.slice(png.indexOf(',') + 1) : '';
          if (base64 === '') return;
          await fetchJson('/shot', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: annotation.id, data: base64 }),
          });
          diag(`shot ${annotation.id}: ${base64.length} b64`);
        } catch (error) {
          diag(`shot ${annotation.id} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      };

      const drain = async () => {
        const pendingShots = [];
        for (const webview of browserWebviews()) {
          try {
            const events = await webview.executeJavaScript(
              'window.__dshAnnotate && window.__dshAnnotate.drain ? window.__dshAnnotate.drain() : []',
              true,
            );
            if (Array.isArray(events)) {
              for (const event of events) {
                if (event && typeof event === 'object' && typeof event.type === 'string') {
                  outbox.push(event);
                  if (event.type === 'save' && event.annotation) pendingShots.push([webview, event.annotation]);
                }
              }
            }
          } catch {}
        }
        await flush();
        for (const [webview, annotation] of pendingShots) await captureShot(webview, annotation);
      };

      const refreshOrigin = async () => {
        try {
          const snapshot = await fetchJson('/state');
          if (snapshot && typeof snapshot.origin === 'string' && /^https?:\/\//.test(snapshot.origin)) {
            dshOrigin = snapshot.origin;
          }
        } catch {}
      };

      const health = async () => {
        // Remove overlays that slipped into DSH's own pages or DeepSeek Chat.
        for (const webview of document.querySelectorAll('webview')) {
          const url = safeCall(() => webview.getURL(), '') || '';
          if (!shouldSkipUrl(url)) continue;
          try {
            await webview.executeJavaScript(
              '(() => { const h = document.getElementById("__dsh_annotate_host__"); if (h) h.remove(); try { window.__dshAnnotate = undefined; } catch (error) {} return true; })()',
              true,
            );
          } catch {}
        }
        for (const webview of browserWebviews()) {
          try {
            const version = await webview.executeJavaScript('window.__dshAnnotate ? window.__dshAnnotate.version : 0', true);
            if (version !== OVERLAY_VERSION) inject(webview, 'health');
          } catch {}
        }
      };

      refreshOrigin();
      scan();
      const observer = new MutationObserver(scan);
      observer.observe(document.documentElement, { childList: true, subtree: true });
      const interval = window.setInterval(scan, 2000);
      const healthTimer = window.setInterval(health, 3000);
      const drainTimer = window.setInterval(drain, 200);
      const originTimer = window.setInterval(refreshOrigin, 10000);
      watcherInject = inject;
      console.info('[web-annotate] watching for DSH Browser webviews (v16)');
      diag('watcher v16 started');
      return () => {
        if (watcherInject === inject) watcherInject = null;
        observer.disconnect();
        window.clearInterval(interval);
        window.clearInterval(healthTimer);
        window.clearInterval(drainTimer);
        window.clearInterval(originTimer);
        if (timer) window.clearTimeout(timer);
      };
    }

    function retainWatcher() {
      watcherRefs += 1;
      if (watcherStop === null) watcherStop = startWatcher();
      return () => {
        watcherRefs = Math.max(0, watcherRefs - 1);
        if (watcherRefs === 0 && watcherStop !== null) {
          watcherStop();
          watcherStop = null;
        }
      };
    }

    // ---------- annotation attachment chips ----------

    function canonUrl(value) {
      try {
        const parsed = new URL(value);
        const path = parsed.pathname.replace(/\/index\.html?$/i, '/');
        return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}${parsed.search}`;
      } catch {
        return String(value || '');
      }
    }

    function styles() {
      return [
        '.dwa-attach{position:absolute;left:12px;right:12px;bottom:calc(100% + 8px);z-index:6;display:flex;flex-direction:column;gap:6px;width:auto;font-size:12px;color:var(--dsw-alias-label-secondary,#86909c);}',
        '.dwa-err{color:var(--dsw-alias-state-error-primary,#f53f3f);font-size:11px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid rgba(245,63,63,.35);border-radius:6px;padding:3px 8px}',
        '.dwa-note{color:var(--dsw-alias-label-secondary,#86909c);font-size:11px;padding:0 2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dwa-bar{display:flex;align-items:center;gap:6px;white-space:nowrap}',
        '.dwa-pill{flex:1;min-width:0;display:flex;align-items:center;gap:8px;height:32px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1d2129);cursor:pointer;font-family:inherit;font-size:12px;text-align:left}',
        '.dwa-pill:hover{background:var(--dsw-alias-bg-layer-2,#f7f8fa)}',
        '.dwa-pin{font-size:13px;line-height:1}',
        '.dwa-title{font-weight:600;white-space:nowrap}',
        '.dwa-hint{color:var(--dsw-alias-label-secondary,#86909c);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.dwa-chev{margin-left:auto;color:var(--dsw-alias-label-secondary,#86909c);font-size:11px}',
        '.dwa-x{flex:0 0 auto;width:26px;height:32px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#86909c);cursor:pointer;font-size:15px;line-height:1}',
        '.dwa-x:hover{background:var(--dsw-alias-bg-layer-2,#f2f3f5);color:var(--dsw-alias-label-primary,#1d2129)}',
        '.dwa-list{max-height:240px;overflow-y:auto;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.10));border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);padding:4px}',
        '.dwa-row{display:flex;align-items:center;gap:8px;min-height:32px;padding:3px 6px;border-radius:6px;cursor:pointer}',
        '.dwa-row:hover{background:var(--dsw-alias-bg-layer-2,#f7f8fa)}',
        '.dwa-num{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;background:var(--dsw-alias-brand-primary,#3b82f6);color:#fff;font-size:10px;font-weight:600}',
        '.dwa-label{flex:0 0 auto;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,Consolas,monospace;font-size:11px;color:#2f74e0}',
        '.dwa-comment{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,#4e5969)}',
        '.dwa-page{flex:0 0 auto;max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-2,#f2f3f5);color:var(--dsw-alias-label-secondary,#86909c);font-size:10px}',
        '.dwa-btn{flex:0 0 auto;width:24px;height:24px;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-secondary,#86909c);cursor:pointer;font-size:12px;line-height:1;padding:0}',
        '.dwa-btn:hover{background:var(--dsw-alias-bg-layer-2,#f2f3f5);color:var(--dsw-alias-label-primary,#1d2129)}',
        '.dwa-row-edit{background:var(--dsw-alias-bg-layer-2,#f7f8fa)}',
        '.dwa-edit{flex:1;min-width:0;height:24px;padding:0 8px;border:1px solid var(--dsw-alias-brand-primary,#3b82f6);border-radius:5px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1d2129);font-family:inherit;font-size:12px;outline:none;box-shadow:0 0 0 2px rgba(59,130,246,.14)}',
      ].join('\n');
    }

    /** Locate our quoted file block inside the composer text, if present. */
    function findQuoteBlock(text) {
      const lines = String(text || '').split('\n');
      const start = lines.findIndex((line) => line.trim().startsWith('> 📎 网页批注'));
      if (start < 0) return null;
      let end = start;
      while (end < lines.length && lines[end].trim().startsWith('>')) end += 1;
      return { start, end, block: lines.slice(start, end).join('\n') };
    }

    function AttachmentDock(props) {
      const sessionId = props.sessionId;
      const [state, setState] = React.useState(null);
      const [expanded, setExpanded] = React.useState(false);
      const [editError, setEditError] = React.useState('');
      const [editingId, setEditingId] = React.useState(null);
      const [draft, setDraft] = React.useState('');

      const refresh = React.useCallback(async () => {
        try {
          const next = await fetchJson('/state');
          setState(next);
          return next;
        } catch {
          return null;
        }
      }, []);

      React.useEffect(() => {
        let alive = true;
        const timer = setInterval(() => { if (alive) refresh(); }, 500);
        refresh();
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [refresh]);

      // Keep a quoted file reference at the top of the composer so the sent
      // message shows the file name/location without waiting for the AI reply.
      const quoteRef = React.useRef('');
      React.useEffect(() => {
        const inputActions = props.inputActions;
        if (!inputActions || typeof inputActions.setDraft !== 'function') return;
        const attached = state && Array.isArray(state.attached) && state.attached.includes(sessionId);
        const file = state && typeof state.lastExport === 'string' ? state.lastExport : '';
        const count = (state && Array.isArray(state.annotations) ? state.annotations : [])
          .filter((item) => typeof item.comment === 'string' && item.comment.trim() !== '').length;
        const block = attached && file !== '' && count > 0
          ? `> 📎 网页批注 ${count} 条\n> 文件：${file}`
          : '';
        const editor = document.querySelector('[contenteditable="true"]');
        const current = editor ? String(editor.innerText || '') : '';
        const found = findQuoteBlock(current);
        if (block === '') {
          if (found !== null) {
            const lines = current.split('\n');
            const next = [...lines.slice(0, found.start), ...lines.slice(found.end)].join('\n').replace(/\n{3,}/g, '\n\n').trim();
            try { inputActions.setDraft(next); } catch {}
          }
          quoteRef.current = '';
          return;
        }
        if (found !== null && found.block === block) return;
        if (quoteRef.current === block) return;
        try {
          if (found !== null) {
            const lines = current.split('\n');
            const next = [...lines.slice(0, found.start), ...block.split('\n'), ...lines.slice(found.end)].join('\n');
            inputActions.setDraft(next);
          } else {
            const text = current.trim();
            inputActions.setDraft(text === '' ? `${block}\n` : `${block}\n\n${text}`);
          }
          quoteRef.current = block;
          diag(`quote file block: ${block.split('\n')[1] || ''}`);
        } catch {}
      }, [state, sessionId, props.inputActions]);

      const annotations = state && Array.isArray(state.annotations) ? state.annotations : [];
      const attached = !!(state && Array.isArray(state.attached) && sessionId && state.attached.includes(sessionId));

      const startEdit = (annotation) => {
        setEditingId(annotation.id);
        setDraft(typeof annotation.comment === 'string' ? annotation.comment : '');
        setEditError('');
      };

      const cancelEdit = () => {
        setEditingId(null);
        setDraft('');
      };

      const saveEdit = async (annotation) => {
        const comment = draft.trim();
        try {
          const next = await post('/comment', { id: annotation.id, comment });
          setState(next);
          setEditingId(null);
          setDraft('');
          for (const webview of browserWebviews()) {
            try {
              await webview.executeJavaScript(
                `window.__dshAnnotate && window.__dshAnnotate.setComment && window.__dshAnnotate.setComment(${JSON.stringify(annotation.id)}, ${JSON.stringify(comment)})`,
                true,
              );
            } catch {}
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          diag(`comment ${annotation.id} FAILED: ${message}`);
          setEditError(`保存文字失败：${message}`);
        }
      };

      const removeAnnotation = async (annotation) => {
        await post('/sync', { events: [{ type: 'delete', id: annotation.id }] }).catch(() => {});
        for (const webview of browserWebviews()) {
          try {
            await webview.executeJavaScript(
              `window.__dshAnnotate && window.__dshAnnotate.removeLocal && window.__dshAnnotate.removeLocal(${JSON.stringify(annotation.id)})`,
              true,
            );
          } catch {}
        }
        await refresh();
      };

      const detach = async () => {
        if (!sessionId) return;
        await post('/detach', { sessionId }).catch(() => {});
        await refresh();
      };

      if (!attached || annotations.length === 0) return null;

      const pages = [];
      for (const annotation of annotations) {
        const page = canonUrl(annotation.url);
        if (page !== '' && !pages.includes(page)) pages.push(page);
      }
      const pageHint = pages.length > 1 ? ` · ${pages.length} 个页面` : '';

      const pageName = (url) => {
        try {
          return new URL(url).pathname || '/';
        } catch {
          return url;
        }
      };

      return h('div', { className: 'dwa-attach' }, [
        h('style', { key: 's' }, styles()),
        h('div', { className: 'dwa-bar', key: 'bar' }, [
          h('button', {
            className: 'dwa-pill',
            key: 'pill',
            type: 'button',
            title: expanded ? '收起批注列表' : '展开批注列表',
            onClick: () => setExpanded((value) => !value),
          }, [
            h('span', { className: 'dwa-pin', key: 'p' }, '📎'),
            h('span', { className: 'dwa-title', key: 't' }, `网页批注 ${annotations.length} 条${pageHint}`),
            h('span', { className: 'dwa-hint', key: 'h' }, expanded ? '' : '已附带 · 发送后自动清除'),
            h('span', { className: 'dwa-chev', key: 'c' }, expanded ? '▾' : '▸'),
          ]),
          h('button', { className: 'dwa-x', key: 'f', type: 'button', title: '打开导出文件夹', onClick: () => { post('/open-folder').catch(() => {}); } }, '📂'),
          h('button', { className: 'dwa-x', key: 'x', type: 'button', title: '取消附带', onClick: detach }, '×'),
        ]),
        (state && typeof state.lastExport === 'string' && state.lastExport !== '')
          ? h('div', { className: 'dwa-note', key: 'file', title: state.lastExport }, `已生成文件：${state.lastExport}`)
          : null,
        (editError !== '') ? h('div', { className: 'dwa-err', key: 'err' }, editError) : null,
        expanded ? h('div', { className: 'dwa-list', key: 'list' }, annotations.map((annotation, index) => {
          const label = `${annotation.tag || ''}${annotation.idAttr ? '#' + annotation.idAttr : ''}`;
          if (editingId === annotation.id) {
            return h('div', { className: 'dwa-row dwa-row-edit', key: annotation.id }, [
              h('span', { className: 'dwa-num', key: 'n' }, String(index + 1)),
              h('span', { className: 'dwa-label', key: 'l' }, label),
              h('input', {
                className: 'dwa-edit',
                key: 'i',
                value: draft,
                autoFocus: true,
                placeholder: '写一句要 AI 怎么改',
                onChange: (event) => setDraft(event.target.value),
                onClick: (event) => event.stopPropagation(),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') { event.preventDefault(); saveEdit(annotation); }
                  else if (event.key === 'Escape') { event.preventDefault(); cancelEdit(); }
                },
              }),
              h('button', { className: 'dwa-btn', key: 's', type: 'button', title: '保存文字', onClick: (event) => { event.stopPropagation(); saveEdit(annotation); } }, '✓'),
              h('button', { className: 'dwa-btn', key: 'c', type: 'button', title: '取消', onClick: (event) => { event.stopPropagation(); cancelEdit(); } }, '↩'),
            ]);
          }
          return h('div', {
            className: 'dwa-row',
            key: annotation.id,
            title: '点击编辑批注文字',
            onClick: () => startEdit(annotation),
          }, [
            h('span', { className: 'dwa-num', key: 'n' }, String(index + 1)),
            h('span', { className: 'dwa-label', key: 'l' }, label),
            h('span', { className: 'dwa-comment', key: 'c' }, annotation.comment || '（还没有文字，点 ✎ 写一句）'),
            pages.length > 1 ? h('span', { className: 'dwa-page', key: 'pg' }, pageName(annotation.url)) : null,
            h('button', {
              className: 'dwa-btn',
              key: 'e',
              type: 'button',
              title: '编辑文字',
              onClick: (event) => { event.stopPropagation(); startEdit(annotation); },
            }, '✎'),
            h('button', {
              className: 'dwa-btn',
              key: 'd',
              type: 'button',
              title: '删除',
              onClick: (event) => { event.stopPropagation(); removeAnnotation(annotation); },
            }, '×'),
          ]);
        })) : null,
      ]);
    }

    /**
     * Hidden hand-off row in the composer dock. It owns the draft hand-off
     * (claim, attach, visible quote) because this slot's input actions drive the
     * real editor; the overlay slot is only for the floating list UI.
     */
    function Handoff(props) {
      const inputActions = props.inputActions;
      const sessionId = props.sessionId;
      const sentRef = React.useRef('');
      const sessionRef = React.useRef(sessionId);
      sessionRef.current = sessionId;

      React.useEffect(() => {
        let alive = true;
        let inFlight = false;
        const tick = async () => {
          if (!alive || inFlight) return;
          inFlight = true;
          try {
            const next = await fetchJson('/state');
            const pending = next && next.pending ? next.pending : null;
            if (!pending || !pending.text || sentRef.current === pending.id) return;
            const claim = await post('/claim', { id: pending.id, owner: ownerId }).catch(() => null);
            if (!claim || claim.claimed !== true) return;
            sentRef.current = pending.id;
            const currentSession = sessionRef.current;
            const attached = currentSession
              ? await post('/attach', { sessionId: currentSession }).catch(() => null)
              : null;
            await post('/ack', { id: pending.id }).catch(() => {});
            if (!attached || attached.attached !== true) {
              // Keep the input untouched; the digest is only a last-resort copy.
              try {
                if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                  navigator.clipboard.writeText(pending.text).catch(() => {});
                }
              } catch {}
              return;
            }
            // The digest is generated as a file on the Host and shown in the bar;
            // the composer itself is left untouched.
          } catch {
            // Host may be starting; retry on the next tick.
          } finally {
            inFlight = false;
          }
        };
        tick();
        const timer = setInterval(tick, 200);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [inputActions]);

      return null;
    }

    /** Frame-wide button pinned over the Browser toolbar (never over the page). */
    function ToolbarLauncher() {
      const [box, setBox] = React.useState(null);
      const [count, setCount] = React.useState(0);
      React.useEffect(() => {
        let alive = true;
        const update = () => {
          if (!alive) return;
          let target = null;
          for (const webview of browserWebviews()) {
            const rect = safeCall(() => webview.getBoundingClientRect(), null);
            if (rect && rect.width > 120 && rect.height > 120) {
              target = rect;
              break;
            }
          }
          if (target === null || target.top < 36) {
            setBox(null);
          } else {
            setBox({
              left: Math.max(0, Math.round(target.right - 122)),
              top: Math.max(0, Math.round(target.top - 33)),
            });
          }
          fetchJson('/state').then((next) => {
            if (alive && next && Array.isArray(next.annotations)) {
              setCount(next.annotations.filter((item) => typeof item.comment === 'string' && item.comment.trim() !== '').length);
            }
          }).catch(() => {});
        };
        update();
        const timer = setInterval(update, 600);
        window.addEventListener('resize', update);
        return () => {
          alive = false;
          clearInterval(timer);
          window.removeEventListener('resize', update);
        };
      }, []);
      if (box === null) return null;
      const start = () => {
        for (const webview of browserWebviews()) {
          try {
            webview.executeJavaScript(
              'window.__dshAnnotate && window.__dshAnnotate.enter ? window.__dshAnnotate.enter() : false',
              true,
            );
          } catch {}
        }
        diag('toolbar launcher: enter');
      };
      return h('div', {
        style: {
          position: 'fixed',
          left: `${box.left}px`,
          top: `${box.top}px`,
          zIndex: 2147483000,
          pointerEvents: 'auto',
        },
      }, h('button', {
        type: 'button',
        title: '在右侧浏览器页面进入批注模式',
        onClick: start,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          height: '26px',
          padding: '0 10px',
          border: '0',
          borderRadius: '6px',
          background: '#3b82f6',
          color: '#fff',
          fontFamily: 'inherit',
          fontSize: '12px',
          fontWeight: '600',
          cursor: 'pointer',
          boxShadow: '0 2px 8px rgba(37,99,235,.35)',
        },
      }, [
        h('span', { key: 'i', style: { fontSize: '13px', lineHeight: '1' } }, '✎'),
        h('span', { key: 't' }, '批注'),
        count > 0 ? h('span', { key: 'n', style: { opacity: 0.85 } }, String(count)) : null,
      ]));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => retainWatcher(), 'web-annotate: watcher');
        try {
          ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
            name: 'conversation.composer.dock',
            id: 'web-annotate-handoff',
            order: 30,
          }, (props) => h(Handoff, props)));
        } catch {}
        try {
          ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
            name: 'conversation.input.overlay',
            id: 'web-annotate-attach',
            order: 5,
          }, (props) => h(AttachmentDock, props)));
        } catch {}
      },
    };
  },
});
