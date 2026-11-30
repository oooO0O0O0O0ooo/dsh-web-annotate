/**
 * Host half of the Web Annotate bundle.
 *
 * Annotations are collected in one session-wide list. The overlay is injected
 * into the pages shown by DSH's own Browser tab (Electron <webview> on
 * Desktop) and reports back over a token-protected loopback route with a
 * no-CORS POST, so no separate browser process is started.
 *
 * Surface:
 *   GET  /api/dsh-web-annotate/state      Client polling state (+ token)
 *   GET  /api/dsh-web-annotate/script     the overlay source the Client injects
 *   POST /api/dsh-web-annotate/inline/*   overlay -> Host events (?token=)
 *   POST /api/dsh-web-annotate/apply      queue the digest for the list
 *   POST /api/dsh-web-annotate/ack        the Client sent it
 *   POST /api/dsh-web-annotate/clear      drop every annotation
 *
 * @module @local/dsh-web-annotate
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const name = 'web-annotate';
export const inject = ['webServer', 'agents', 'systemPrompt'];

const API = '/api/dsh-web-annotate';
const STATE_PATH = `${API}/state`;
const SCRIPT_PATH = `${API}/script`;
const INLINE_PATH = `${API}/inline/event`;
const SYNC_PATH = `${API}/sync`;
const ATTACH_PATH = `${API}/attach`;
const DETACH_PATH = `${API}/detach`;
const COMMENT_PATH = `${API}/comment`;
const OPEN_PATH = `${API}/open-folder`;
const SHOT_PATH = `${API}/shot`;
const EXPORT_DIR = process.env.DSH_ANNOTATE_EXPORT_DIR
  || join(process.env.DSH_HOME || process.env.DSH_PROFILE_DIR || tmpdir(), 'work', '工具开发', '网页批注');
const APPLY_PATH = `${API}/apply`;
const CLAIM_PATH = `${API}/claim`;
const ACK_PATH = `${API}/ack`;
const CLEAR_PATH = `${API}/clear`;

const BODY_LIMIT = 1024 * 1024;

/** Loopback HTTP origin of the Host web server (the desktop app uses dsh-app://). */
function httpOrigin(req) {
  const host = req && req.headers && typeof req.headers.host === 'string' ? req.headers.host : '';
  return host === '' ? '' : `http://${host}`;
}

/** Annotations survive a Host restart: they live in the DSH home directory. */
const storeDir = join(process.env.DSH_HOME || process.env.DSH_PROFILE_DIR || tmpdir(), 'web-annotate');
const storeFile = join(storeDir, 'annotations.json');
const SHOTS_DIR = join(storeDir, 'shots');

function loadPersistedStore() {
  try {
    const data = JSON.parse(readFileSync(storeFile, 'utf8'));
    return {
      token: typeof data.token === 'string' ? data.token : '',
      annotations: Array.isArray(data.annotations) ? data.annotations : [],
    };
  } catch {
    return { token: '', annotations: [] };
  }
}

function persistStore(token, annotations) {
  try {
    mkdirSync(storeDir, { recursive: true });
    const temp = `${storeFile}.tmp`;
    writeFileSync(temp, JSON.stringify({ version: 1, token, annotations }, null, 2), 'utf8');
    renameSync(temp, storeFile);
  } catch {}
}

/** The page overlay served to the Client for injection into a Browser tab. */
const overlayUrl = new URL('./overlay.js', import.meta.url);
const overlaySource = readFileSync(overlayUrl, 'utf8');

/** Read the overlay fresh on every request so edits apply without a Host restart. */
function currentOverlaySource() {
  try {
    return readFileSync(overlayUrl, 'utf8');
  } catch {
    return overlaySource;
  }
}

/** Whether a request comes from this machine. */
function isLoopbackRequest(req) {
  const address = req.socket?.remoteAddress;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function writeJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const text = await readBody(req);
  if (text.trim() === '') return {};
  return JSON.parse(text);
}

/** Annotations that carry a written instruction; style-only notes are not sent. */
function textAnnotations(annotations) {
  return annotations.filter((item) => typeof item.comment === 'string' && item.comment.trim() !== '');
}

/** Resolve the session id of the agent that is assembling the prompt. */
function sessionIdOfAgent(agent) {
  if (!agent || typeof agent !== 'object') return '';
  const session = agent.session;
  if (session && typeof session.id === 'string' && session.id !== '') return session.id;
  if (typeof agent.sessionId === 'string' && agent.sessionId !== '') return agent.sessionId;
  if (typeof agent.id === 'string' && agent.id !== '') return agent.id;
  return '';
}

/** Build the message the agent receives when the user presses "添加到对话". */
function buildDigest(annotations) {
  const lines = [];
  const pages = [];
  const byUrl = new Map();
  for (const item of annotations) {
    const url = typeof item.url === 'string' && item.url !== '' ? item.url : '(未知页面)';
    if (!byUrl.has(url)) {
      byUrl.set(url, []);
      pages.push(url);
    }
    byUrl.get(url).push(item);
  }
  lines.push('【网页批注 · 请按批注修改代码】');
  lines.push(`共 ${annotations.length} 条文字批注，分布在 ${pages.length} 个页面，编号与页面上的数字角标一致：`);
  pages.forEach((url, pageIndex) => {
    const items = byUrl.get(url);
    const title = items[0]?.title ? `（${items[0].title}）` : '';
    lines.push('');
    lines.push(`【页面 ${pageIndex + 1}】${url}${title}`);
    items.forEach((item, index) => {
      const isShape = item.kind === 'rect' || item.kind === 'arrow';
      const identity = isShape
        ? (item.kind === 'rect' ? '框选区域' : '箭头')
        : [item.tag, item.idAttr ? `#${item.idAttr}` : '', ...(item.classes ?? []).slice(0, 3).map((c) => `.${c}`)].join('');
      const text = item.text ? `  文本「${item.text}」` : '';
      lines.push('');
      lines.push(`${index + 1}. ${identity}${text}`);
      if (isShape) {
        if (item.kind === 'rect' && item.rect) {
          lines.push(`   位置：框选区域 ${Math.round(item.rect.w)}×${Math.round(item.rect.h)}，左上角 (${Math.round(item.rect.x)}, ${Math.round(item.rect.y)})，见截图中红色框`);
        } else if (item.kind === 'arrow' && item.arrow) {
          lines.push(`   位置：箭头 (${Math.round(item.arrow.x1)}, ${Math.round(item.arrow.y1)}) → (${Math.round(item.arrow.x2)}, ${Math.round(item.arrow.y2)})，见截图中红色箭头`);
        }
        if (item.selector) lines.push(`   指向元素：${item.selector}`);
      } else {
        lines.push(`   选择器：${item.selector}`);
      }
      lines.push(`   批注：${item.comment.trim()}`);
    });
  });
  lines.push('');
  lines.push('请先在各页面的代码里定位这些元素，再按文字批注修改；改完用浏览器刷新验证，并在回复里说明改了哪些文件。');
  return lines.join('\n');
}

/** Build the invisible system-prompt context for an attached conversation. */
function buildAttachText(annotations, filePath) {
  const lines = [];
  lines.push('## 网页批注（用户附加在当前对话）');
  lines.push('用户在当前对话里附带了网页上写的文字批注。请按批注文字修改代码：用选择器定位元素；批注没有提到的样式不要擅自改动；改完用浏览器刷新验证。');
  lines.push('');
  lines.push(buildDigest(annotations));
  if (typeof filePath === 'string' && filePath !== '') {
    lines.push('');
    lines.push(`附带的详细文件：${filePath}（标注位置截图在 images/ 目录）。回复末尾请把该文件名和所在目录告诉用户。`);
  }
  return lines.join('\n');
}

/** One annotation list plus the pending digest, for one Host lifetime. */
class AnnotateStore {
  constructor(ctx) {
    this.ctx = ctx;
    const persisted = loadPersistedStore();
    // A stable token keeps already-injected pages working across Host restarts.
    this.token = persisted.token || randomBytes(16).toString('hex');
    this.annotations = persisted.annotations;
    this.pendingShots = new Map();
    this.pendingAfterShots = new Map();
    // Reconcile screenshots that were written before their annotation reached the store.
    for (const item of this.annotations) {
      if (typeof item.shot === 'string' && item.shot !== '') continue;
      if (typeof item.id !== 'string' || item.id === '') continue;
      const candidate = `shots/${item.id}.png`;
      try {
        if (existsSync(join(SHOTS_DIR, `${item.id}.png`))) item.shot = candidate;
      } catch {}
    }
    for (const item of this.annotations) {
      if (typeof item.afterShot === 'string' && item.afterShot !== '') continue;
      if (typeof item.id !== 'string' || item.id === '') continue;
      try {
        if (existsSync(join(SHOTS_DIR, `${item.id}-after.png`))) item.afterShot = `shots/${item.id}-after.png`;
      } catch {}
    }
    this.pending = undefined;
    this.persistTimer = undefined;
    this.diag = [];
    this.attached = new Map();
    this.lastExport = '';
    this.task = { notes: [], report: '', done: false };
    this.persist();
  }

  /** Mark one conversation as carrying the annotation digest in its next message. */
  attach(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return false;
    const notes = textAnnotations(this.annotations);
    if (notes.length === 0) {
      this.detach(sessionId);
      return false;
    }
    let exported = '';
    // A new task starts with before-only evidence; the after shots arrive once the turn is done.
    for (const item of this.annotations) {
      if (item && typeof item === 'object' && 'afterShot' in item) delete item.afterShot;
    }
    this.task = { notes: this.annotations.slice(), report: '', done: false };
    try { exported = this.autoExport(true, this.task.notes); } catch (error) { this.log('attach export FAILED', error instanceof Error ? error.message : String(error)); }
    this.attached.set(sessionId, { text: buildAttachText(notes, exported), count: notes.length, used: false, sawUser: false, hidden: false, at: Date.now() });
    this.log('attach', `${sessionId} (${notes.length})`);
    return true;
  }

  detach(sessionId) {
    const entry = this.attached.get(sessionId);
    if (entry === undefined) return false;
    this.attached.delete(sessionId);
    this.log('detach', sessionId);
    return true;
  }

  detachAll() {
    for (const sessionId of [...this.attached.keys()]) this.detach(sessionId);
  }

  /** Keep attached conversations on the latest list while they are attached. */
  refreshAttached() {
    const notes = textAnnotations(this.annotations);
    for (const [sessionId, entry] of [...this.attached.entries()]) {
      if (notes.length === 0) {
        this.attached.delete(sessionId);
        continue;
      }
      entry.text = buildAttachText(notes);
      entry.count = notes.length;
      entry.used = false;
      entry.sawUser = false;
      entry.hidden = false;
    }
  }

  /** Prompt text for the agent that is assembling, or '' when not attached. */
  attachedTextFor(context) {
    const id = sessionIdOfAgent(context && context.agent);
    const entry = id === '' ? undefined : this.attached.get(id);
    if (entry === undefined) return '';
    entry.used = true;
    return entry.text;
  }

  log(source, detail) {
    this.diag.push({ at: Date.now(), source: String(source).slice(0, 40), detail: String(detail).slice(0, 300) });
    if (this.diag.length > 80) this.diag.splice(0, this.diag.length - 80);
  }

  persist() {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      persistStore(this.token, this.annotations);
    }, 200);
  }

  save(annotation) {
    if (!annotation || typeof annotation.id !== 'string') return;
    if (typeof annotation.comment !== 'string') annotation.comment = '';
    const existing = this.annotations.findIndex((item) => item.id === annotation.id);
    if (existing >= 0) {
      const previous = this.annotations[existing];
      if ((typeof annotation.shot !== 'string' || annotation.shot === '') && typeof previous.shot === 'string' && previous.shot !== '') {
        annotation.shot = previous.shot;
      }
      if ((typeof annotation.afterShot !== 'string' || annotation.afterShot === '') && typeof previous.afterShot === 'string' && previous.afterShot !== '') {
        annotation.afterShot = previous.afterShot;
      }
    }
    if ((typeof annotation.shot !== 'string' || annotation.shot === '') && this.pendingShots.has(annotation.id)) {
      annotation.shot = this.pendingShots.get(annotation.id);
    }
    if ((typeof annotation.afterShot !== 'string' || annotation.afterShot === '') && this.pendingAfterShots.has(annotation.id)) {
      annotation.afterShot = this.pendingAfterShots.get(annotation.id);
    }
    this.pendingShots.delete(annotation.id);
    this.pendingAfterShots.delete(annotation.id);
    if (existing >= 0) this.annotations[existing] = annotation;
    else this.annotations.push(annotation);
    this.persist();
    this.refreshAttached();
  }

  remove(id) {
    this.annotations = this.annotations.filter((item) => item.id !== id);
    this.persist();
    this.refreshAttached();
  }

  clear() {
    this.annotations = [];
    this.pending = undefined;
    this.persist();
    this.detachAll();
  }

  /** Edit just the written comment of one annotation. */
  setComment(id, comment) {
    const item = this.annotations.find((entry) => entry.id === id);
    if (item === undefined) return false;
    item.comment = typeof comment === 'string' ? comment : '';
    this.persist();
    this.refreshAttached();
    return true;
  }

  queueApply() {
    const text = textAnnotations(this.annotations);
    if (text.length === 0) {
      this.pending = undefined;
      return;
    }
    this.pending = {
      id: `annotate-${Date.now().toString(36)}`,
      text: buildDigest(text),
      at: Date.now(),
      count: text.length,
      summary: `${text.length} 条批注`,
      claimedBy: '',
      claimedAt: 0,
    };
  }

  /**
   * Let exactly one client renderer deliver one queued digest. A claim older
   * than the lease window is reclaimable, so a closed or reloaded window cannot
   * strand the message.
   */
  claim(id, owner) {
    if (this.pending === undefined || this.pending.id !== id) return false;
    const now = Date.now();
    const holder = typeof this.pending.claimedBy === 'string' ? this.pending.claimedBy : '';
    const stale = now - (this.pending.claimedAt || 0) > 15000;
    if (holder !== '' && holder !== owner && !stale) return false;
    this.pending.claimedBy = typeof owner === 'string' ? owner : '';
    this.pending.claimedAt = now;
    return true;
  }

  ack(id) {
    if (this.pending !== undefined && this.pending.id === id) this.pending = undefined;
  }

  /** Build the detailed markdown file (shot, position, text, comment) on send. */
  autoExport(newCycle, list) {
    const notes = textAnnotations(Array.isArray(list) ? list : this.annotations);
    if (notes.length === 0) return '';
    if (newCycle === true || this.task.report === '' || typeof this.task.report !== 'string') {
      const now = new Date();
      const pad = (value) => String(value).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      this.task.report = join(EXPORT_DIR, `网页批注-${stamp}.html`);
    }
    const file = this.task.report;
    mkdirSync(EXPORT_DIR, { recursive: true });
    writeFileSync(file, this.buildHtmlReport(Array.isArray(list) ? list : this.annotations), 'utf8');
    this.lastExport = file;
    this.log('auto-export', file);
    return file;
  }

  /** Self-contained HTML report: text + full-page screenshots in one file. */
  buildHtmlReport(list) {
    const escape = (value) => String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const notes = textAnnotations(Array.isArray(list) ? list : this.annotations);
    const items = notes.map((item, index) => {
      const isShape = item.kind === 'rect' || item.kind === 'arrow';
      const label = isShape
        ? (item.kind === 'rect' ? '框选区域' : '箭头')
        : [item.tag || '', item.idAttr ? `#${item.idAttr}` : '',
          Array.isArray(item.classes) && item.classes.length > 0 ? `.${item.classes[0]}` : ''].join('');
      const readShot = (relative, alt) => {
        if (typeof relative !== 'string' || relative === '') return '<div class="noimg">（截图未生成）</div>';
        try {
          const base64 = readFileSync(join(storeDir, relative)).toString('base64');
          return `<img src="data:image/png;base64,${base64}" alt="${escape(alt)}">`;
        } catch {
          return '<div class="noimg">（截图文件缺失）</div>';
        }
      };
      let image = readShot(item.shot, `批注 ${index + 1}`);
      if (typeof item.afterShot === 'string' && item.afterShot !== '') {
        image = `<div class="compare"><figure><figcaption>修改前</figcaption>${readShot(item.shot, `批注 ${index + 1} 修改前`)}</figure><figure><figcaption>修改后</figcaption>${readShot(item.afterShot, `批注 ${index + 1} 修改后`)}</figure></div>`;
      }
      const rows = [];
      if (item.url) rows.push(`<tr><td class="k">页面</td><td><code>${escape(item.url)}</code></td></tr>`);
      if (isShape && item.kind === 'rect' && item.rect) {
        rows.push(`<tr><td class="k">区域</td><td>${Math.round(item.rect.x)}, ${Math.round(item.rect.y)} · ${Math.round(item.rect.w)}×${Math.round(item.rect.h)}</td></tr>`);
      } else if (isShape && item.arrow) {
        rows.push(`<tr><td class="k">箭头</td><td>(${Math.round(item.arrow.x1)}, ${Math.round(item.arrow.y1)}) → (${Math.round(item.arrow.x2)}, ${Math.round(item.arrow.y2)})</td></tr>`);
      }
      if (item.selector) rows.push(`<tr><td class="k">位置</td><td><code>${escape(item.selector)}</code></td></tr>`);
      if (item.rect && !isShape) rows.push(`<tr><td class="k">坐标</td><td>${Math.round(item.rect.x)}, ${Math.round(item.rect.y)} · ${Math.round(item.rect.w)}×${Math.round(item.rect.h)}</td></tr>`);
      if (item.text) rows.push(`<tr><td class="k">文本</td><td>${escape(item.text)}</td></tr>`);
      return [
        '<section class="item">',
        `<div class="head"><span class="num">${index + 1}</span><span class="el">${escape(label)}</span></div>`,
        rows.length > 0 ? `<table>${rows.join('')}</table>` : '',
        `<div class="comment">${escape(item.comment || '')}</div>`,
        image,
        '</section>',
      ].join('\n');
    }).join('\n');
    const generated = new Date().toLocaleString('zh-CN');
    return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>网页批注 ${escape(generated)}</title>
<style>
body{margin:0;background:#f5f6f8;color:#1d2129;font:14px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:980px;margin:0 auto;padding:28px 20px 60px}
h1{font-size:24px;margin:0 0 4px}
.meta{color:#86909c;font-size:12px;margin-bottom:20px}
.item{background:#fff;border:1px solid rgba(0,0,0,.08);border-radius:12px;padding:16px 18px;margin-bottom:16px}
.head{display:flex;align-items:center;gap:10px;margin-bottom:8px}
.num{width:24px;height:24px;border-radius:50%;background:#3b82f6;color:#fff;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:600}
.el{font-family:ui-monospace,Consolas,monospace;color:#2f74e0;font-size:13px;word-break:break-all}
table{border-collapse:collapse;width:100%;margin:4px 0 10px}
td{padding:3px 0;vertical-align:top;font-size:13px}
td.k{width:64px;color:#86909c;white-space:nowrap}
code{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:#4e5969;word-break:break-all}
.comment{background:#eef4ff;border-left:3px solid #3b82f6;border-radius:6px;padding:8px 10px;white-space:pre-wrap;font-size:14px;margin-bottom:10px}
img{display:block;max-width:100%;border:1px solid rgba(0,0,0,.10);border-radius:8px;margin-top:4px}
.compare{display:flex;flex-direction:column;gap:14px;margin-top:6px}
.compare figure{margin:0;min-width:0}
.compare figcaption{color:#86909c;font-size:12px;margin:0 0 4px}
.compare img{margin-top:0;width:100%}
.noimg{color:#c9cdd4;font-size:12px;padding:10px;background:#f7f8fa;border-radius:8px}
footer{color:#a9aeb8;font-size:12px;text-align:center;margin-top:24px}
</style></head><body><div class="wrap">
<h1>网页批注</h1>
<div class="meta">生成时间：${escape(generated)} · 共 ${notes.length} 条 · 截图为整页视口，红框标出标注位置</div>
${items}
<footer>由 DSH 网页批注插件生成</footer>
</div></body></html>`;
  }

  state() {
    const notes = textAnnotations(this.annotations);
    return {
      token: this.token,
      annotations: this.annotations.map((item) => ({ ...item })),
      attached: [...this.attached.keys()].filter((sessionId) => {
        const entry = this.attached.get(sessionId);
        return entry !== undefined && entry.hidden !== true;
      }),
      digest: notes.length > 0 ? buildDigest(notes) : '',
      lastExport: this.lastExport,
      task: {
        notes: this.task.notes,
        report: this.task.report,
        done: this.task.done,
      },
      pending: this.pending ? { ...this.pending } : null,
      debug: this.diag.slice(-30),
    };
  }
}

/**
 * Mount the annotation routes and the shared store.
 * @param ctx - Host plugin context carrying webServer.
 */
export function apply(ctx) {
  const store = new AnnotateStore(ctx);

  // One global section registered once; it returns the digest only for the
  // attached session, so other conversations never see it.
  ctx.effect(() => {
    const disposer = ctx.systemPrompt.section({
      name: 'web-annotate:attached',
      order: 9000,
      text: (context) => store.attachedTextFor(context),
    });
    return () => {
      try { disposer(); } catch {}
    };
  }, 'web-annotate: global prompt section');

  // Static instruction: a message carrying the one-line marker tells the agent
  // where the full notes live, independent of session attachment timing.
  ctx.effect(() => {
    const disposer = ctx.systemPrompt.section({
      name: 'web-annotate:marker',
      order: 9001,
      text: `## 网页批注\n当用户消息里出现「网页批注 N 条」标记（例如「📎 网页批注 2 条」或「【网页批注 2 条】」）时，读取 ${storeFile}（JSON 的 annotations 数组），把每条的 selector 作为定位依据、comment 作为批注文字，按批注修改源码；不要只凭标记文字猜测。`,
    });
    return () => {
      try { disposer(); } catch {}
    };
  }, 'web-annotate: marker instruction');

  const routes = [
    {
      kind: 'exact',
      path: OPEN_PATH,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        try {
          mkdirSync(EXPORT_DIR, { recursive: true });
          const child = spawn('explorer.exe', [EXPORT_DIR], { detached: true, stdio: 'ignore' });
          child.unref();
          writeJson(res, 200, { dir: EXPORT_DIR });
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    },
    {
      kind: 'exact',
      path: SHOT_PATH,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        readJsonBody(req)
          .then((body) => {
            const id = typeof body.id === 'string' ? body.id : '';
            const data = typeof body.data === 'string' ? body.data : '';
            if (id === '' || data === '') {
              writeJson(res, 400, { error: 'id and data are required' });
              return;
            }
            const after = body.after === true;
            const name = after ? `${id.replace(/[^\w-]/g, '')}-after.png` : `${id.replace(/[^\w-]/g, '')}.png`;
            mkdirSync(SHOTS_DIR, { recursive: true });
            writeFileSync(join(SHOTS_DIR, name), Buffer.from(data, 'base64'));
            const item = store.annotations.find((entry) => entry.id === id)
              || store.task.notes.find((entry) => entry.id === id);
            if (item !== undefined) {
              if (after) item.afterShot = `shots/${name}`;
              else item.shot = `shots/${name}`;
              store.persist();
            } else if (after) {
              store.pendingAfterShots.set(id, `shots/${name}`);
            } else {
              store.pendingShots.set(id, `shots/${name}`);
            }
            store.log(after ? 'after-shot' : 'shot', `${id} (${data.length} b64)`);
            writeJson(res, 200, { ok: true, shot: `shots/${name}`, after });
          })
          .catch(() => writeJson(res, 400, { error: 'bad request' }));
      },
    },
    {
      kind: 'exact',
      path: `${API}/task-clear`,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        // Keep task.notes as the archive for manual "after" shots; clear only the live list.
        store.annotations = [];
        store.task.done = false;
        store.persist();
        writeJson(res, 200, store.state());
      },
    },
    {
      kind: 'exact',
      path: `${API}/export-report`,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        try {
          const list = store.task.notes.length > 0 ? store.task.notes : store.annotations;
          writeJson(res, 200, { file: store.autoExport(false, list) });
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    },
    {
      kind: 'exact',
      path: STATE_PATH,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        writeJson(res, 200, { ...store.state(), origin: httpOrigin(req) });
      },
    },
    {
      kind: 'exact',
      path: SCRIPT_PATH,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        const source = currentOverlaySource();
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'content-length': Buffer.byteLength(source),
          'cache-control': 'no-store',
        });
        res.end(source);
      },
    },
    {
      kind: 'exact',
      path: INLINE_PATH,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (requestUrl.searchParams.get('token') !== store.token) {
          writeJson(res, 403, { error: 'forbidden: token' });
          return;
        }
        readBody(req)
          .then((text) => {
            const message = JSON.parse(text);
            if (message.type === 'save' && message.annotation) {
              store.save(message.annotation);
            } else if (message.type === 'delete' && typeof message.id === 'string') {
              store.remove(message.id);
            } else if (message.type === 'clear') {
              store.clear();
            } else if (message.type === 'apply') {
              store.queueApply();
            } else if (message.type === 'diag') {
              store.log('page', typeof message.detail === 'string' ? message.detail : JSON.stringify(message.detail));
            }
            // A no-CORS POST cannot read a response; keep it tiny and quiet.
            res.writeHead(204, { 'cache-control': 'no-store' });
            res.end();
          })
          .catch(() => {
            res.writeHead(400, { 'cache-control': 'no-store' });
            res.end();
          });
      },
    },
    {
      kind: 'exact',
      path: APPLY_PATH,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        readJsonBody(req)
          .then(() => {
            store.queueApply();
            writeJson(res, 200, store.state());
          })
          .catch(() => writeJson(res, 400, { error: 'bad request' }));
      },
    },
    {
      kind: 'exact',
      path: SYNC_PATH,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        readJsonBody(req)
          .then((body) => {
            const events = Array.isArray(body.events) ? body.events : [];
            for (const event of events) {
              if (!event || typeof event !== 'object') continue;
              if (event.type === 'save' && event.annotation) store.save(event.annotation);
              else if (event.type === 'delete' && typeof event.id === 'string') store.remove(event.id);
              else if (event.type === 'clear') store.clear();
              else if (event.type === 'apply') store.queueApply();
            }
            store.log('sync', `${events.length} event(s)`);
            writeJson(res, 200, store.state());
          })
          .catch(() => writeJson(res, 400, { error: 'bad request' }));
      },
    },
    {
      kind: 'exact',
      path: ATTACH_PATH,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        readJsonBody(req)
          .then((body) => {
            const attached = store.attach(typeof body.sessionId === 'string' ? body.sessionId : '');
            writeJson(res, 200, { attached, state: store.state() });
          })
          .catch(() => writeJson(res, 400, { error: 'bad request' }));
      },
    },
    {
      kind: 'exact',
      path: COMMENT_PATH,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        readJsonBody(req)
          .then((body) => {
            const id = typeof body.id === 'string' ? body.id : '';
            const comment = typeof body.comment === 'string' ? body.comment : '';
            const changed = store.setComment(id, comment);
            writeJson(res, changed ? 200 : 404, changed ? store.state() : { error: 'annotation not found' });
          })
          .catch(() => writeJson(res, 400, { error: 'bad request' }));
      },
    },
    {
      kind: 'exact',
      path: DETACH_PATH,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        readJsonBody(req)
          .then((body) => {
            store.detach(typeof body.sessionId === 'string' ? body.sessionId : '');
            writeJson(res, 200, store.state());
          })
          .catch(() => writeJson(res, 400, { error: 'bad request' }));
      },
    },
    {
      kind: 'exact',
      path: CLAIM_PATH,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        readJsonBody(req)
          .then((body) => {
            const id = typeof body.id === 'string' ? body.id : '';
            const owner = typeof body.owner === 'string' ? body.owner : '';
            writeJson(res, 200, { claimed: store.claim(id, owner) });
          })
          .catch(() => writeJson(res, 400, { error: 'bad request' }));
      },
    },
    {
      kind: 'exact',
      path: ACK_PATH,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        readJsonBody(req)
          .then((body) => {
            if (typeof body.id === 'string') store.ack(body.id);
            writeJson(res, 200, store.state());
          })
          .catch(() => writeJson(res, 400, { error: 'bad request' }));
      },
    },
    {
      kind: 'exact',
      path: CLEAR_PATH,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' });
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` });
          return;
        }
        readJsonBody(req)
          .then(() => {
            store.clear();
            writeJson(res, 200, store.state());
          })
          .catch(() => {
            store.clear();
            writeJson(res, 200, store.state());
          });
      },
    },
  ];

  ctx.effect(() => {
    const disposers = routes.map((route) => ctx.webServer.register(route));
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, 'web-annotate: routes');

  ctx.effect(() => ctx.on('session/event', (session, event) => {
    const entry = store.attached.get(session.id);
    if (entry === undefined) return;
    if (event.type === 'user/message') {
      store.persist();
      // The user message after attach is the carrier; a tool-result continuation
      // of the previous turn must not consume the attachment. Hide the bar at
      // once, but keep the prompt text until this turn's assembly has used it.
      entry.sawUser = true;
      entry.used = false;
      entry.hidden = true;
      return;
    }
    if (event.type === 'turn/end' && entry.used === true && entry.sawUser === true) {
      store.task.done = true;
      store.detach(session.id);
    }
  }), 'web-annotate: attached lifecycle');
}
