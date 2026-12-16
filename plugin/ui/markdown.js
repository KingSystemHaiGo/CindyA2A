'use strict';
// Shared safe Markdown renderer v5.0 (R4 hard gate).
// Pipeline: text -> deterministic token/AST whitelist -> DOM nodes created with
// createElement/textContent. Raw HTML is never parsed and innerHTML is never used.
// Links: http/https/mailto only. External images are blocked (placeholder only).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GuildMarkdown = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const ALLOWED_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
  const BIDI_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/g;
  const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

  function stripUnsafeChars(s) {
    return String(s == null ? '' : s).replace(CONTROL_RE, '').replace(BIDI_RE, '');
  }

  function sanitizeUrl(raw) {
    const s = stripUnsafeChars(String(raw == null ? '' : raw)).trim();
    if (!s) return null;
    if (/[\s<>"'`]/.test(s)) return null;
    if (s.startsWith('//') || s.startsWith('/') || s.startsWith('\\')) return null;
    let u;
    try { u = new URL(s); } catch { return null; }
    if (!ALLOWED_LINK_PROTOCOLS.has(u.protocol)) return null;
    if (u.protocol === 'mailto:' && !u.pathname) return null;
    return u.href;
  }

  function parseInline(input) {
    const text = stripUnsafeChars(input);
    const tokens = [];
    let i = 0;
    let buf = '';
    const flush = () => { if (buf) { tokens.push({ type: 'text', text: buf }); buf = ''; } };
    while (i < text.length) {
      const rest = text.slice(i);
      // Image syntax: always blocked (never loads external resources).
      let m = rest.match(/^!\[([^\]]*)\]\(([^)]*)\)/);
      if (m) {
        flush();
        tokens.push({ type: 'image_blocked', alt: m[1], url: m[2] });
        i += m[0].length;
        continue;
      }
      // Inline code first so emphasis inside code is literal.
      m = rest.match(/^`([^`\n]+)`/);
      if (m) {
        flush();
        tokens.push({ type: 'code', text: m[1] });
        i += m[0].length;
        continue;
      }
      // Link [text](url)
      m = rest.match(/^\[([^\]]+)\]\(([^)\s]+)\)/);
      if (m) {
        flush();
        tokens.push({ type: 'link', text: m[1], url: m[2] });
        i += m[0].length;
        continue;
      }
      // Bold ** / __
      m = rest.match(/^(\*\*|__)([\s\S]+?)\1/);
      if (m && m[2]) {
        flush();
        tokens.push({ type: 'bold', children: parseInline(m[2]) });
        i += m[0].length;
        continue;
      }
      // Italic * / _
      m = rest.match(/^(\*|_)([^*_\n]{1,400}?)\1/);
      if (m && m[2]) {
        flush();
        tokens.push({ type: 'italic', children: parseInline(m[2]) });
        i += m[0].length;
        continue;
      }
      buf += text[i];
      i += 1;
    }
    flush();
    return tokens;
  }

  function splitTableRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    const cells = [];
    let cur = '';
    let inCode = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '`') inCode = !inCode;
      if (ch === '|' && !inCode) { cells.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function isTableSeparator(line) {
    const s = line.trim();
    if (!s.includes('-') || !s.includes('|')) return false;
    const cells = splitTableRow(s);
    return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c.trim()));
  }

  function isBlockStart(line) {
    return /^(#{1,6})\s+/.test(line) || /^```/.test(line) || /^>\s?/.test(line) || /^(-|\*|\+)\s+/.test(line) || /^\d+\.\s+/.test(line) || /^(-{3,}|\*{3,}|_{3,})\s*$/.test(line);
  }

  function parseBlocks(source) {
    const text = String(source == null ? '' : source).replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      let m = line.match(/^(#{1,6})\s+(.*)$/);
      if (m) {
        blocks.push({ type: 'heading', level: m[1].length, raw: m[2] });
        i++; continue;
      }
      m = line.match(/^```\s*([A-Za-z0-9_+-]*)\s*$/);
      if (m) {
        const lang = m[1] || '';
        const body = [];
        i++;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) { body.push(lines[i]); i++; }
        if (i < lines.length) i++;
        blocks.push({ type: 'code', lang, text: body.join('\n') });
        continue;
      }
      if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        blocks.push({ type: 'hr' });
        i++; continue;
      }
      if (/^>\s?/.test(line)) {
        const quote = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) { quote.push(lines[i].replace(/^>\s?/, '')); i++; }
        blocks.push({ type: 'blockquote', children: parseBlocks(quote.join('\n')) });
        continue;
      }
      if (/^(-|\*|\+)\s+/.test(line)) {
        const items = [];
        const re = /^(-|\*|\+)\s+(.*)$/;
        while (i < lines.length && re.test(lines[i])) {
          items.push(lines[i].match(re)[2]);
          i++;
        }
        blocks.push({ type: 'list', ordered: false, items });
        continue;
      }
      if (/^\d+\.\s+/.test(line)) {
        const items = [];
        const re = /^\d+\.\s+(.*)$/;
        while (i < lines.length && re.test(lines[i])) {
          items.push(lines[i].match(re)[1]);
          i++;
        }
        blocks.push({ type: 'list', ordered: true, items });
        continue;
      }
      // Table: header + separator row.
      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        const headers = splitTableRow(line);
        const aligns = splitTableRow(lines[i + 1]).map((c) => c.startsWith(':') && c.endsWith(':') ? 'center' : (c.endsWith(':') ? 'right' : (c.startsWith(':') ? 'left' : null)));
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !isBlockStart(lines[i])) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        blocks.push({ type: 'table', headers, aligns, rows });
        continue;
      }
      // Paragraph
      const para = [];
      while (i < lines.length && lines[i].trim() && (para.length === 0 || !isBlockStart(lines[i]))) {
        // stop before table header start
        if (para.length > 0 && lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) break;
        para.push(lines[i]);
        i++;
      }
      blocks.push({ type: 'paragraph', raw: para.join('\n') });
    }
    return blocks;
  }

  function parseDiff(source) {
    const lines = String(source == null ? '' : source).replace(/\r\n?/g, '\n').split('\n');
    return lines.map((raw) => {
      const line = stripUnsafeChars(raw);
      let kind = 'context';
      if (line.startsWith('+++') || line.startsWith('---')) kind = 'meta';
      else if (line.startsWith('@@')) kind = 'hunk';
      else if (line.startsWith('diff --git')) kind = 'meta';
      else if (line.startsWith('+')) kind = 'add';
      else if (line.startsWith('-')) kind = 'del';
      return { kind, text: line };
    });
  }

  function defaultLabels() {
    return { copy: '复制', copied: '已复制', collapse: '折叠', expand: '展开', imageBlocked: '外部图片已禁用（防跟踪）' };
  }

  function makeEl(doc, tag, className, text) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function appendInline(doc, parent, tokens) {
    for (const tok of tokens || []) {
      if (tok.type === 'text') parent.appendChild(doc.createTextNode(tok.text));
      else if (tok.type === 'code') parent.appendChild(makeEl(doc, 'code', 'md-inline-code', tok.text));
      else if (tok.type === 'bold') {
        const strong = doc.createElement('strong');
        appendInline(doc, strong, tok.children);
        parent.appendChild(strong);
      } else if (tok.type === 'italic') {
        const em = doc.createElement('em');
        appendInline(doc, em, tok.children);
        parent.appendChild(em);
      } else if (tok.type === 'link') {
        const href = sanitizeUrl(tok.url);
        if (!href) {
          const span = makeEl(doc, 'span', 'md-link-blocked');
          appendInline(doc, span, parseInline(tok.text));
          parent.appendChild(span);
        } else {
          const a = doc.createElement('a');
          a.setAttribute('href', href);
          a.setAttribute('target', '_blank');
          a.setAttribute('rel', 'noopener noreferrer nofollow');
          appendInline(doc, a, parseInline(tok.text));
          parent.appendChild(a);
        }
      } else if (tok.type === 'image_blocked') {
        const ph = makeEl(doc, 'span', 'md-image-blocked', (defaultLabels().imageBlocked) + (tok.alt ? ' · ' + tok.alt : ''));
        ph.setAttribute('data-blocked-src', 'blocked');
        parent.appendChild(ph);
      }
    }
  }

  function copyToClipboard(text, btn, labels) {
    const done = () => {
      if (!btn) return;
      const old = btn.textContent;
      btn.textContent = labels.copied || '已复制';
      if (btn._mdCopyTimer) clearTimeout(btn._mdCopyTimer);
      btn._mdCopyTimer = setTimeout(() => { btn.textContent = old; btn._mdCopyTimer = null; }, 1200);
    };
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(String(text)).then(done).catch(done);
        return;
      }
    } catch { /* fallback below */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = String(text);
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch { /* ignore */ }
      document.body.removeChild(ta);
    } catch { /* ignore */ }
    done();
  }

  function makeCodeBlock(doc, codeText, lang, labels, opts) {
    const wrap = makeEl(doc, 'div', 'md-code-block');
    const head = makeEl(doc, 'div', 'md-code-head');
    head.appendChild(makeEl(doc, 'span', 'md-code-lang', lang || 'text'));
    const btn = makeEl(doc, 'button', 'md-copy-btn', labels.copy || '复制');
    btn.type = 'button';
    btn.addEventListener('click', function () { copyToClipboard(codeText, btn, labels); });
    head.appendChild(btn);
    wrap.appendChild(head);
    const pre = makeEl(doc, 'pre', 'md-code-body');
    const code = makeEl(doc, 'code', null, codeText);
    pre.appendChild(code);
    const maxLines = opts.maxCodeLines || 36;
    const lines = String(codeText).split('\n');
    if (lines.length > maxLines) {
      pre.classList.add('collapsed');
      const tog = makeEl(doc, 'button', 'md-collapse-btn md-expand-btn', labels.expand || '展开');
      tog.type = 'button';
      tog.addEventListener('click', function () {
        const collapsed = pre.classList.toggle('collapsed');
        tog.textContent = collapsed ? (labels.expand || '展开') : (labels.collapse || '折叠');
      });
      wrap.appendChild(tog);
    }
    wrap.appendChild(pre);
    return wrap;
  }

  function makeDiffBlock(doc, text, labels, opts) {
    const wrap = makeEl(doc, 'div', 'md-diff-block');
    const head = makeEl(doc, 'div', 'md-code-head');
    head.appendChild(makeEl(doc, 'span', 'md-code-lang', 'diff'));
    const btn = makeEl(doc, 'button', 'md-copy-btn', labels.copy || '复制');
    btn.type = 'button';
    btn.addEventListener('click', function () { copyToClipboard(text, btn, labels); });
    head.appendChild(btn);
    wrap.appendChild(head);
    const body = makeEl(doc, 'div', 'md-diff-body');
    const lines = parseDiff(text);
    const maxLines = opts.maxCodeLines || 36;
    for (const ln of lines) body.appendChild(makeEl(doc, 'div', 'md-diff-line md-diff-' + ln.kind, ln.text || ' '));
    if (lines.length > maxLines) {
      body.classList.add('collapsed');
      const tog = makeEl(doc, 'button', 'md-collapse-btn md-expand-btn', labels.expand || '展开');
      tog.type = 'button';
      tog.addEventListener('click', function () {
        const collapsed = body.classList.toggle('collapsed');
        tog.textContent = collapsed ? (labels.expand || '展开') : (labels.collapse || '折叠');
      });
      wrap.appendChild(tog);
    }
    wrap.appendChild(body);
    return wrap;
  }

  function renderBlocks(doc, parent, blocks, labels, opts) {
    for (const b of blocks) {
      if (b.type === 'heading') {
        const lvl = Math.min(4, Math.max(1, b.level));
        const h = doc.createElement('h' + lvl);
        h.className = 'md-heading md-h' + lvl;
        appendInline(doc, h, parseInline(b.raw));
        parent.appendChild(h);
      } else if (b.type === 'paragraph') {
        const p = doc.createElement('p');
        p.className = 'md-paragraph';
        appendInline(doc, p, parseInline(b.raw));
        parent.appendChild(p);
      } else if (b.type === 'hr') {
        parent.appendChild(makeEl(doc, 'hr', 'md-hr'));
      } else if (b.type === 'blockquote') {
        const q = doc.createElement('blockquote');
        q.className = 'md-quote';
        renderBlocks(doc, q, b.children, labels, opts);
        parent.appendChild(q);
      } else if (b.type === 'list') {
        const list = doc.createElement(b.ordered ? 'ol' : 'ul');
        list.className = 'md-list';
        for (const item of b.items) {
          const li = doc.createElement('li');
          appendInline(doc, li, parseInline(item));
          list.appendChild(li);
        }
        parent.appendChild(list);
      } else if (b.type === 'code') {
        if (b.lang === 'diff') parent.appendChild(makeDiffBlock(doc, b.text, labels, opts));
        else parent.appendChild(makeCodeBlock(doc, b.text, b.lang, labels, opts));
      } else if (b.type === 'table') {
        const wrap = makeEl(doc, 'div', 'md-table-wrap');
        const table = makeEl(doc, 'table', 'md-table');
        const thead = doc.createElement('thead');
        const trh = doc.createElement('tr');
        b.headers.forEach((cell, idx) => {
          const th = doc.createElement('th');
          if (b.aligns[idx]) th.style.textAlign = b.aligns[idx];
          appendInline(doc, th, parseInline(cell));
          trh.appendChild(th);
        });
        thead.appendChild(trh); table.appendChild(thead);
        const tbody = doc.createElement('tbody');
        for (const row of b.rows) {
          const tr = doc.createElement('tr');
          for (let c = 0; c < b.headers.length; c++) {
            const td = doc.createElement('td');
            if (b.aligns[c]) td.style.textAlign = b.aligns[c];
            appendInline(doc, td, parseInline(row[c] || ''));
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        wrap.appendChild(table);
        parent.appendChild(wrap);
      }
    }
  }

  function render(container, text, opts = {}) {
    if (!container || typeof container.ownerDocument === 'undefined') return false;
    const doc = container.ownerDocument;
    const source = text == null ? '' : String(text);
    const kind = opts.kind || 'markdown';
    if (container.__mdLastText === source && container.__mdLastKind === kind && container.__mdLastLabels === JSON.stringify(opts.labels || {})) return false;
    const labels = Object.assign(defaultLabels(), opts.labels || {});
    const frag = doc.createDocumentFragment();
    if (kind === 'diff') {
      frag.appendChild(makeDiffBlock(doc, source, labels, opts));
    } else {
      renderBlocks(doc, frag, parseBlocks(source), labels, opts);
    }
    while (container.firstChild) container.removeChild(container.firstChild);
    container.appendChild(frag);
    container.__mdLastText = source;
    container.__mdLastKind = kind;
    container.__mdLastLabels = JSON.stringify(opts.labels || {});
    return true;
  }

  return { parseBlocks, parseInline, parseDiff, sanitizeUrl, stripUnsafeChars, render, defaultLabels };
});
