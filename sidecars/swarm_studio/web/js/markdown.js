/**
 * XSS-safe Markdown renderer with lightweight syntax highlighting, copyable
 * fenced code blocks, clickable @mention chips, and clickable #seq jump pills.
 */
(() => {
  const SS = window.SwarmStudio;
  const { esc } = SS;

  const KW_RE = /\b(async|await|break|case|catch|class|const|continue|def|default|else|enum|export|false|fn|for|from|function|if|impl|import|in|let|match|mod|mut|new|null|pub|return|self|static|struct|switch|throw|trait|true|try|type|undefined|use|var|where|while)\b/g;
  const MD_CACHE_MAX = 800;
  const mdCache = new Map();

  function clearMarkdownCache() {
    mdCache.clear();
  }

  function highlightCode(code, lang = '') {
    const safe = esc(code);
    const l = lang.toLowerCase();
    const isJson = l === 'json' || (!l && /^\s*[{[]/.test(code));

    const tokens = [];
    const stash = (html) => {
      const idx = tokens.push(html) - 1;
      return `\u0000T${idx}\u0000`;
    };

    let out = safe;
    if (!isJson) {
      out = out.replace(/(\/\/[^\n]*)/g, (m) => stash(`<span class="tok-cmt">${m}</span>`));
      if (/^(?:sh|bash|ps1|powershell|py|python|yaml|yml|toml)$/.test(l)) {
        out = out.replace(/(^|\n)(\s*#[^\n]*)/g, (_, p, c) => `${p}${stash(`<span class="tok-cmt">${c}</span>`)}`);
      }
    }
    if (isJson) {
      out = out.replace(/(&quot;(?:\\.|[^&\\])*?&quot;)(\s*:)/g, (_, k, col) => `${stash(`<span class="tok-key">${k}</span>`)}${col}`);
    }
    out = out.replace(/(&quot;(?:\\.|[^&\\])*?&quot;|&#39;(?:\\.|[^&\\])*?&#39;|`(?:\\.|[^`\\])*?`)/g, (m) =>
      stash(`<span class="tok-str">${m}</span>`)
    );
    if (!isJson) {
      out = out.replace(KW_RE, '<span class="tok-kw">$1</span>');
    }
    out = out.replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="tok-num">$1</span>');
    out = out.replace(/\u0000T(\d+)\u0000/g, (_, i) => tokens[Number(i)]);
    return out;
  }

  function extractLineBadge(fileUri) {
    const hashIdx = String(fileUri || '').indexOf('#');
    if (hashIdx < 0) return '';
    const m = /^L(\d+)(?:-L?(\d+))?$/i.exec(String(fileUri).slice(hashIdx + 1).trim());
    if (!m) return '';
    const s = Number(m[1]);
    const e = m[2] ? Number(m[2]) : s;
    if (!s) return '';
    return e > s ? `L${s}-${e}` : `L${s}`;
  }

  function renderInline(text, knownNamesSet, knownNamesList, maxSeq) {
    let out = esc(text);
    const codeTokens = [];
    out = out.replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codeTokens.push(`<code class="inline">${code}</code>`) - 1;
      return `\u0000C${idx}\u0000`;
    });

    const linkTokens = [];
    const stashLink = (html) => {
      const idx = linkTokens.push(html) - 1;
      return `\u0000L${idx}\u0000`;
    };

    // File links: [label](file:///c:/path/to/file.php#L10-L25)
    // Note: allow spaces inside path if not ending with ')', keep balancedparens simple.
    out = out.replace(/\[([^\]]+)\]\((file:\/\/[^\s)]+)\)/gi, (_, label, url) => {
      const lineBadge = extractLineBadge(url);
      const badgeHtml = lineBadge ? `<span class="md-line-badge">${esc(lineBadge)}</span>` : '';
      return stashLink(
        `<button type="button" class="md-file-link" data-file-uri="${url}" title="${url}">` +
        `<svg class="md-link-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h5.2l2.8 2.8V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1Z"/><path d="M9 2.6V5.5h2.9"/></svg>` +
        `<span>${label}</span>${badgeHtml}</button>`
      );
    });

    // Conversation links: [label](conversation://<id>)
    out = out.replace(/\[([^\]]+)\]\((conversation:\/\/[A-Za-z0-9._-]+)\)/gi, (_, label, url) => {
      const convId = url.replace(/^conversation:\/\//i, '');
      return stashLink(
        `<button type="button" class="md-conv-link" data-conv-link="${convId}" title="Open conversation ${convId}">` +
        `<svg class="md-link-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h11v7.5H6.8L3.6 13.5V11H2.5Z"/></svg>` +
        `<span>${label}</span></button>`
      );
    });

    // Explicit external HTTP/HTTPS links
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, (_, label, url) =>
      stashLink(
        `<a class="md-ext-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
      )
    );

    // Bare HTTP/HTTPS URLs (stash avoids double-linking attributes)
    out = out.replace(/(^|[\s(])(https?:\/\/[^\s<>"')]+)/gi, (full, pre, url) => {
      const trailMatch = /[.,;:!?]+$/.exec(url);
      const trail = trailMatch ? trailMatch[0] : '';
      const cleanUrl = trail ? url.slice(0, -trail.length) : url;
      if (!cleanUrl) return full;
      return `${pre}${stashLink(`<a class="md-ext-link" href="${cleanUrl}" target="_blank" rel="noopener noreferrer">${cleanUrl}</a>`)}${trail}`;
    });

    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');

    out = out.replace(/(^|[\s(>\[,;])@([A-Za-z0-9][A-Za-z0-9_-]{0,40})\b/g, (full, pre, name) => {
      const low = name.toLowerCase();
      if (low === 'all' || knownNamesSet.has(low) || knownNamesList.some((k) => k.startsWith(`${low}-`))) {
        return `${pre}<button type="button" class="mention-chip" data-mention="${name}">@${name}</button>`;
      }
      return full;
    });

    out = out.replace(/(^|[\s(>\[,;])#(\d{1,6})\b/g, (full, pre, numStr) => {
      const n = Number(numStr);
      if (n > 0 && (!maxSeq || n <= maxSeq)) {
        return `${pre}<button type="button" class="seq-pill" data-jump-seq="${n}">#${n}</button>`;
      }
      return full;
    });

    // Restore link HTML first, then inline code placeholders (so backticks inside link labels work!)
    out = out.replace(/\u0000L(\d+)\u0000/g, (_, i) => linkTokens[Number(i)]);
    out = out.replace(/\u0000C(\d+)\u0000/g, (_, i) => codeTokens[Number(i)]);
    return out;
  }

  function renderMarkdown(rawText, { members = [], knownNamesSet = null, knownNamesList = null, maxSeq = 0, cacheKey = '' } = {}) {
    if (cacheKey && mdCache.has(cacheKey)) {
      const hit = mdCache.get(cacheKey);
      mdCache.delete(cacheKey);
      mdCache.set(cacheKey, hit);
      return hit;
    }

    const text = String(rawText || '');
    const namesSet = knownNamesSet || new Set(members.map((m) => String(m.name || '').toLowerCase()));
    const namesList = knownNamesList || Array.from(namesSet);

    const blocks = [];
    const withPlaceholders = text.replace(/```([A-Za-z0-9_+-]*)\r?\n([\s\S]*?)```/g, (_, lang, code) => {
      const cleanCode = code.replace(/\r?\n$/, '');
      const id = `cb-${blocks.length}`;
      const html =
        `<div class="code-wrap">` +
        `<div class="code-head"><span>${esc(lang || 'text')}</span><button type="button" class="code-copy" data-copy-code="${id}">Copy</button></div>` +
        `<pre id="${id}"><code>${highlightCode(cleanCode, lang)}</code></pre>` +
        `</div>`;
      blocks.push(html);
      return `\n\u0000B${blocks.length - 1}\u0000\n`;
    });

    const lines = withPlaceholders.split(/\r?\n/);
    const out = [];
    let inList = null;
    let inTable = false;

    const closeList = () => {
      if (inList) {
        out.push(`</${inList}>`);
        inList = null;
      }
    };
    const closeTable = () => {
      if (inTable) {
        out.push('</tbody></table>');
        inTable = false;
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        closeList();
        closeTable();
        continue;
      }

      const blockMatch = /^\u0000B(\d+)\u0000$/.exec(trimmed);
      if (blockMatch) {
        closeList();
        closeTable();
        out.push(blocks[Number(blockMatch[1])]);
        continue;
      }

      const hMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
      if (hMatch) {
        closeList();
        closeTable();
        const lvl = hMatch[1].length;
        out.push(`<h${lvl}>${renderInline(hMatch[2], namesSet, namesList, maxSeq)}</h${lvl}>`);
        continue;
      }

      if (trimmed.startsWith('>')) {
        closeList();
        closeTable();
        out.push(`<blockquote>${renderInline(trimmed.replace(/^>\s?/, ''), namesSet, namesList, maxSeq)}</blockquote>`);
        continue;
      }

      if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.length > 2) {
        closeList();
        const cells = trimmed.slice(1, -1).split('|').map((c) => c.trim());
        if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
        if (!inTable) {
          out.push('<table><thead><tr>' + cells.map((c) => `<th>${renderInline(c, namesSet, namesList, maxSeq)}</th>`).join('') + '</tr></thead><tbody>');
          inTable = true;
        } else {
          out.push('<tr>' + cells.map((c) => `<td>${renderInline(c, namesSet, namesList, maxSeq)}</td>`).join('') + '</tr>');
        }
        continue;
      } else {
        closeTable();
      }

      const chkMatch = /^[-*]\s+\[([ xX])\]\s+(.+)$/.exec(trimmed);
      if (chkMatch) {
        if (inList !== 'ul') {
          closeList();
          out.push('<ul style="list-style:none;padding-left:4px">');
          inList = 'ul';
        }
        const checked = chkMatch[1].toLowerCase() === 'x';
        out.push(`<li>${checked ? '☑' : '☐'} ${renderInline(chkMatch[2], namesSet, namesList, maxSeq)}</li>`);
        continue;
      }

      const ulMatch = /^[-*]\s+(.+)$/.exec(trimmed);
      if (ulMatch) {
        if (inList !== 'ul') {
          closeList();
          out.push('<ul>');
          inList = 'ul';
        }
        out.push(`<li>${renderInline(ulMatch[1], namesSet, namesList, maxSeq)}</li>`);
        continue;
      }

      const olMatch = /^\d+\.\s+(.+)$/.exec(trimmed);
      if (olMatch) {
        if (inList !== 'ol') {
          closeList();
          out.push('<ol>');
          inList = 'ol';
        }
        out.push(`<li>${renderInline(olMatch[1], namesSet, namesList, maxSeq)}</li>`);
        continue;
      }

      closeList();
      out.push(`<p>${renderInline(line, namesSet, namesList, maxSeq)}</p>`);
    }

    closeList();
    closeTable();
    const result = out.join('');
    if (cacheKey) {
      mdCache.set(cacheKey, result);
      if (mdCache.size > MD_CACHE_MAX) {
        mdCache.delete(mdCache.keys().next().value);
      }
    }
    return result;
  }

  function copyCodeBlock(btn, container) {
    const id = btn.dataset.copyCode;
    const el =
      btn.closest('.code-wrap')?.querySelector('pre') ||
      (id ? container.querySelector(`#${CSS.escape(id)}`) : null);
    if (!el) return;
    navigator.clipboard?.writeText(el.innerText || el.textContent || '').then(() => {
      const prev = btn.textContent;
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = prev; }, 1400);
    });
  }

  Object.assign(SS, { renderMarkdown, highlightCode, copyCodeBlock, clearMarkdownCache });
})();
