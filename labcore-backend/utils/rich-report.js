'use strict';
/* v8.9.23 rich imaging report sanitizer (server side).
   Allowlist only: structural/text tags, alignment via style text-align,
   table spans. Everything else (script/style/iframe/img/a/form, event
   handlers, MSO/Word junk, classes, ids) is stripped; text is kept
   except inside script/style/head/title/iframe/object/embed/noscript. */
const ALLOWED = new Set(['p','br','strong','b','em','i','u','s','ul','ol','li',
  'table','thead','tbody','tfoot','tr','td','th','h1','h2','h3','h4','h5','h6',
  'blockquote','div','span','hr','sup','sub']);
const DROP_CONTENT = new Set(['script','style','head','title','iframe','object','embed','noscript','form','svg','math','template','link','meta']);
const VOID = new Set(['br','hr']);

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (m, n) => { const c = Number(n); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''; })
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => { const c = parseInt(n, 16); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''; });
}
function escapeText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function sanitizeRichHtml(input, maxLen) {
  let html = String(input == null ? '' : input);
  if (html.length > (maxLen || 200000)) html = html.slice(0, maxLen || 200000);
  // Remove Word conditional comments / xml islands first.
  html = html.replace(/<!--[\s\S]*?-->/g, '');
  const out = [];
  const stack = [];
  let dropDepth = 0;
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)|</g;
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    if (m[5] !== undefined || m[0] === '<') {
      if (!dropDepth) out.push(escapeText(decodeEntities(m[5] !== undefined ? m[5] : '<')));
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrs = m[3] || '';
    const selfClose = m[4] === '/';
    if (DROP_CONTENT.has(tag)) {
      if (!closing && !selfClose) dropDepth++;
      else if (closing && dropDepth) dropDepth--;
      continue;
    }
    if (dropDepth) continue;
    if (!ALLOWED.has(tag)) continue; // unwrap: keep inner text
    if (closing) {
      const idx = stack.lastIndexOf(tag);
      if (idx === -1) continue;
      while (stack.length > idx) out.push('</' + stack.pop() + '>');
      continue;
    }
    // Implicit closes for sloppy Word HTML.
    if ((tag === 'p' || tag === 'li' || tag === 'tr') && stack[stack.length - 1] === tag) {
      out.push('</' + stack.pop() + '>');
    }
    if ((tag === 'td' || tag === 'th') && ['td', 'th'].includes(stack[stack.length - 1])) {
      out.push('</' + stack.pop() + '>');
    }
    let attrOut = '';
    if (tag === 'td' || tag === 'th') {
      const cs = /\bcolspan\s*=\s*"?(\d{1,2})"?/i.exec(attrs);
      const rs = /\browspan\s*=\s*"?(\d{1,2})"?/i.exec(attrs);
      if (cs) attrOut += ' colspan="' + cs[1] + '"';
      if (rs) attrOut += ' rowspan="' + rs[1] + '"';
    }
    const align = /\balign\s*=\s*"(left|center|right|justify)"/i.exec(attrs) ||
      /text-align\s*:\s*(left|center|right|justify)/i.exec(attrs);
    if (align && ['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th', 'li'].includes(tag)) {
      attrOut += ' style="text-align:' + align[1].toLowerCase() + '"';
    }
    out.push('<' + tag + attrOut + '>');
    if (VOID.has(tag)) { /* no close */ }
    else if (selfClose) out.push('</' + tag + '>');
    else stack.push(tag);
  }
  while (stack.length) out.push('</' + stack.pop() + '>');
  let clean = out.join('');
  // Drop empty paragraphs Word leaves behind (keep single spacing paras with text).
  clean = clean.replace(/<p[^>]*>(?:\s|&nbsp;|<br>)*<\/p>/gi, '');
  return clean.trim();
}

function richHtmlToText(html) {
  const clean = sanitizeRichHtml(html);
  return decodeEntities(clean
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h1|h2|h3|h4|h5|h6|li|tr|blockquote)>/gi, '\n')
    .replace(/<\/(td|th)>/gi, '  ')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = { sanitizeRichHtml, richHtmlToText };
