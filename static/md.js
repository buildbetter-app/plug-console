// A deliberately small, safe Markdown renderer. Text is tokenised first (code
// spans, links, bare URLs, plain text); only plain text gets formatting and
// issue-reference linking, and every token is HTML-escaped exactly once.
// Links are limited to http(s), open in a new tab without a referrer, and
// nothing is ever embedded.

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const SAFE_URL = /^https?:\/\/[^\s<>"]+$/i;

// Read a URL starting at `start`, allowing balanced parentheses, and trim
// trailing punctuation that is almost always prose.
function readUrl(text, start, inParens) {
  let depth = 0, i = start;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (/\s/.test(ch) || ch === '<' || ch === '>' || ch === '"') break;
    if (ch === '(') depth++;
    else if (ch === ')') { if (depth === 0) break; depth--; }
  }
  let url = text.slice(start, i);
  if (!inParens) url = url.replace(/[.,;:!?'"]+$/, '');
  return url;
}

function tokenize(text) {
  const out = [];
  let buf = '';
  const flush = () => { if (buf) { out.push({ t: 'text', v: buf }); buf = ''; } };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1 && !text.slice(i + 1, end).includes('\n')) { flush(); out.push({ t: 'code', v: text.slice(i + 1, end) }); i = end + 1; continue; }
    }
    if (ch === '[') {
      const close = text.indexOf('](', i + 1);
      if (close > i + 1 && close - i < 300 && !text.slice(i + 1, close).includes('\n')) {
        const url = readUrl(text, close + 2, true);
        if (SAFE_URL.test(url) && text[close + 2 + url.length] === ')') {
          flush(); out.push({ t: 'link', label: text.slice(i + 1, close), href: url }); i = close + 3 + url.length; continue;
        }
      }
    }
    if ((ch === 'h' || ch === 'H') && /^https?:\/\//i.test(text.slice(i, i + 8)) && (i === 0 || /[\s(]/.test(text[i - 1]))) {
      const url = readUrl(text, i, false);
      if (SAFE_URL.test(url) && url.length > 8) { flush(); out.push({ t: 'url', href: url }); i += url.length; continue; }
    }
    buf += ch; i++;
  }
  flush();
  return out;
}

function shortUrl(url) {
  try {
    const u = new URL(url);
    const path = u.pathname.length > 30 ? u.pathname.slice(0, 28) + '…' : u.pathname;
    return u.host + (path === '/' ? '' : path);
  } catch { return url; }
}

function formatText(s, resolveRef, allowRefs) {
  let h = esc(s);
  h = h.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  h = h.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
  if (allowRefs && resolveRef) {
    h = h.replace(/(^|[\s(,;[])([a-z][a-z0-9]{1,15}-[a-z0-9]{2,40}(?:\.\d+)*)(?=[\s).,;:!?\]]|$)/g, (m, pre, id) =>
      resolveRef(id) ? `${pre}<a href="#/i/${encodeURIComponent(id)}" class="ref" data-open="${id}">${id}</a>` : m);
  }
  return h;
}

function inline(text, resolveRef) {
  return tokenize(text).map((tok) => {
    if (tok.t === 'code') return `<code>${esc(tok.v)}</code>`;
    if (tok.t === 'link') return `<a href="${esc(tok.href)}" target="_blank" rel="noopener noreferrer">${formatText(tok.label, null, false)}</a>`;
    if (tok.t === 'url') return `<a href="${esc(tok.href)}" target="_blank" rel="noopener noreferrer">${esc(shortUrl(tok.href))}</a>`;
    return formatText(tok.v, resolveRef, true);
  }).join('');
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
const QUOTE = /^\s{0,3}>/;
const LIST = /^\s*([-*+]|\d+[.)])\s+/;
const isBlockStart = (l) => FENCE.test(l) || HEADING.test(l) || QUOTE.test(l) || LIST.test(l);

export function renderMarkdown(src, resolveRef) {
  let text = String(src ?? '');
  // Some imported records store newlines as a literal backslash-n.
  if (!text.includes('\n') && (text.match(/\\n/g) || []).length >= 2) text = text.replace(/\\n/g, '\n');
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const start = i;
    const line = lines[i];
    const fence = line.match(FENCE);
    if (fence) {
      const mark = fence[1];
      const closer = new RegExp(`^\\s{0,3}${mark[0] === '`' ? '`' : '~'}{${mark.length},}\\s*$`);
      const buf = [];
      i++;
      while (i < lines.length && !closer.test(lines[i])) buf.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`);
    } else if (!line.trim()) {
      i++;
    } else if (HEADING.test(line)) {
      out.push(`<h4>${inline(line.match(HEADING)[2], resolveRef)}</h4>`);
      i++;
    } else if (QUOTE.test(line)) {
      const buf = [];
      while (i < lines.length && QUOTE.test(lines[i])) buf.push(lines[i++].replace(/^\s{0,3}>\s?/, ''));
      out.push(`<blockquote>${inline(buf.join(' '), resolveRef)}</blockquote>`);
    } else if (LIST.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items = [];
      while (i < lines.length && (LIST.test(lines[i]) || (items.length && /^\s{2,}\S/.test(lines[i])))) {
        if (LIST.test(lines[i])) items.push(lines[i].replace(LIST, ''));
        else items[items.length - 1] += ' ' + lines[i].trim();
        i++;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((t) => `<li>${inline(t, resolveRef)}</li>`).join('')}</${tag}>`);
    } else {
      const buf = [];
      while (i < lines.length && lines[i].trim() && (buf.length === 0 || !isBlockStart(lines[i]))) buf.push(lines[i++]);
      out.push(`<p>${inline(buf.join('\n'), resolveRef).replace(/\n/g, '<br>')}</p>`);
    }
    if (i === start) i++; // every pass must consume at least one line
  }
  return out.join('');
}
