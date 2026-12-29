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

  function renderInline(text, knownNamesSet, knownNamesList, maxSeq) {
    let out = esc(text);
    const codeTokens = [];
    out = out.replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codeTokens.push(`<code class="inline">${code}</code>`) - 1;
      return `\u0000C${idx}\u0000`;
    });

    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
      `<a href="${url}" target="_blank" rel="noopener noreferrer" style="color:var(--ss-accent)">${label}</a>`
    );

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

  Object.assign(SS, { renderMarkdown, copyCodeBlock, clearMarkdownCache });
})();
