// Self-contained serializer injected into ego-browser page.evaluate via .toString().
// Keep body free of external helpers and TypeScript-only expressions.
export function serializeGeminiMessageElement(root: any): string {
  if (!root) return ''
  var skippedAny = false
  function isSkippedElement(el: any) {
    var tag = (el.tagName || '').toUpperCase()
    if (
      tag === 'BUTTON' ||
      tag === 'SVG' ||
      tag === 'MAT-ICON' ||
      tag === 'SCRIPT' ||
      tag === 'STYLE' ||
      tag === 'NOSCRIPT'
    ) {
      return true
    }
    if (typeof el.getAttribute === 'function') {
      var role = String(el.getAttribute('role') || '').toLowerCase()
      if (
        role === 'toolbar' ||
        role === 'button' ||
        role === 'menu' ||
        role === 'menubar' ||
        role === 'tablist'
      ) {
        return true
      }
      var dtid = String(el.getAttribute('data-testid') || el.getAttribute('data-test-id') || '')
      if (
        dtid &&
        /(?:turn-actions|action-bar|copy-button|edit-button|actions-menu|user-query)$/i.test(dtid)
      ) {
        return true
      }
    }
    var cls = typeof el.className === 'string' ? el.className : ''
    if (
      cls &&
      /(?:^|\s)(?:code-block-decoration|table-footer|export-sheets-button|copy-button|buttons|action-buttons|response-container-footer)(?:\s|$)/i.test(
        cls,
      )
    ) {
      return true
    }
    return false
  }

  function makeFence(text: any) {
    var longest = 2
    var matches = String(text || '').match(/`+/g)
    if (matches) {
      for (var i = 0; i < matches.length; i += 1) {
        if (matches[i].length > longest) longest = matches[i].length
      }
    }
    var fence = ''
    for (var j = 0; j < longest + 1; j += 1) fence += '`'
    return fence
  }

  function renderCodeBlock(el: any) {
    var codeEl = el.querySelector ? el.querySelector('pre code') || el.querySelector('code') : null
    var preEl = el.querySelector ? el.querySelector('pre') : null
    var lang = ''
    var codeCls = codeEl && typeof codeEl.className === 'string' ? codeEl.className : ''
    var langMatch = codeCls.match(/language-([a-z0-9_+#.-]+)/i)
    if (langMatch && langMatch[1]) {
      lang = langMatch[1].toLowerCase()
    } else if (el.querySelector) {
      var labelEl = el.querySelector('.code-block-decoration span, .code-block-decoration')
      if (labelEl && labelEl.textContent) {
        var firstWord = String(labelEl.textContent).trim().split(/\s+/)[0] || ''
        lang = firstWord.toLowerCase().replace(/[^a-z0-9_+#.-]/g, '')
      }
    }
    var rawCode = String((codeEl || preEl || el).textContent || '').replace(/\r\n/g, '\n')
    if (rawCode.endsWith('\n')) rawCode = rawCode.slice(0, -1)
    var fence = makeFence(rawCode)
    return '\n\n' + fence + lang + '\n' + rawCode + '\n' + fence + '\n\n'
  }

  function escapeCell(text: any) {
    return String(text || '')
      .trim()
      .replace(/\r?\n+/g, '<br>')
      .replace(/\|/g, '\\|')
  }

  function renderTableBlock(el: any) {
    var tag = (el.tagName || '').toUpperCase()
    var table = tag === 'TABLE' ? el : el.querySelector ? el.querySelector('table') : null
    if (!table) return renderChildren(el, 0)
    var rows: any[] = []
    var theadRows = table.querySelectorAll ? Array.from(table.querySelectorAll('thead tr')) : []
    var tbodyRows = table.querySelectorAll ? Array.from(table.querySelectorAll('tbody tr')) : []
    var allTr =
      theadRows.length > 0 || tbodyRows.length > 0
        ? theadRows.concat(tbodyRows)
        : table.querySelectorAll
          ? Array.from(table.querySelectorAll('tr'))
          : []
    var maxCols = 0
    for (var r = 0; r < allTr.length; r += 1) {
      var tr: any = allTr[r]
      var cellEls = tr.querySelectorAll ? Array.from(tr.querySelectorAll('th, td')) : []
      var cells: string[] = []
      for (var c = 0; c < cellEls.length; c += 1) {
        cells.push(escapeCell(renderChildren(cellEls[c], 0)))
      }
      if (cells.length > maxCols) maxCols = cells.length
      if (cells.length > 0) rows.push(cells)
    }
    if (rows.length === 0 || maxCols === 0) return ''
    for (var i = 0; i < rows.length; i += 1) {
      while (rows[i].length < maxCols) rows[i].push('')
    }
    var lines = []
    lines.push('| ' + rows[0].join(' | ') + ' |')
    var sep = []
    for (var s = 0; s < maxCols; s += 1) sep.push('---')
    lines.push('| ' + sep.join(' | ') + ' |')
    for (var b = 1; b < rows.length; b += 1) {
      lines.push('| ' + rows[b].join(' | ') + ' |')
    }
    return '\n\n' + lines.join('\n') + '\n\n'
  }

  function renderInlineCode(text: any) {
    var content = String(text || '')
    var longest = 0
    var matches = content.match(/`+/g)
    if (matches) {
      for (var i = 0; i < matches.length; i += 1) {
        if (matches[i].length > longest) longest = matches[i].length
      }
    }
    var tick = ''
    for (var j = 0; j < longest + 1; j += 1) tick += '`'
    var padded =
      content.startsWith('`') || content.endsWith('`') ? ' ' + content + ' ' : content
    return tick + padded + tick
  }

  function renderList(el: any, ordered: any, depth: any): string {
    var items: string[] = []
    var children = el.childNodes ? Array.from(el.childNodes) : []
    var idx = 1
    var indent = ''
    for (var d = 0; d < depth; d += 1) indent += '  '
    for (var i = 0; i < children.length; i += 1) {
      var child: any = children[i]
      if (!child || child.nodeType !== 1) continue
      var cTag = (child.tagName || '').toUpperCase()
      if (cTag !== 'LI') continue
      var marker = ordered ? idx + '. ' : '- '
      idx += 1
      var body: string = renderListItem(child, depth + 1)
      if (body.length > 0) {
        items.push(indent + marker + body)
      }
    }
    if (items.length === 0) return ''
    return (depth === 0 ? '\n\n' : '\n') + items.join('\n') + (depth === 0 ? '\n\n' : '')
  }

  function renderListItem(li: any, nextDepth: any): string {
    var inlineParts = []
    var subBlocks = []
    var children = li.childNodes ? Array.from(li.childNodes) : []
    for (var i = 0; i < children.length; i += 1) {
      var child: any = children[i]
      if (!child) continue
      if (child.nodeType === 1) {
        var cTag = (child.tagName || '').toUpperCase()
        if (cTag === 'UL' || cTag === 'OL') {
          subBlocks.push(renderList(child, cTag === 'OL', nextDepth).replace(/^\n+|\n+$/g, ''))
          continue
        }
        if (cTag === 'CODE-BLOCK' || cTag === 'PRE' || cTag === 'TABLE-BLOCK' || cTag === 'TABLE') {
          subBlocks.push(renderNode(child, nextDepth).trim())
          continue
        }
      }
      inlineParts.push(renderNode(child, nextDepth))
    }
    var head = inlineParts
      .join('')
      .replace(/[ \t]*\n+[ \t]*/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
    if (subBlocks.length === 0) return head
    return head + '\n' + subBlocks.join('\n')
  }

  function renderChildren(el: any, depth: any) {
    var children = el.childNodes ? Array.from(el.childNodes) : []
    var hasContent = false
    for (var j = 0; j < children.length; j += 1) {
      var ch: any = children[j]
      if (!ch) continue
      if (ch.nodeType === 1 || (ch.nodeType === 3 && String(ch.nodeValue || '').trim().length > 0)) {
        hasContent = true
        break
      }
    }
    if (!hasContent && el.shadowRoot && el.shadowRoot.childNodes) {
      children = Array.from(el.shadowRoot.childNodes)
    }
    var out = ''
    for (var i = 0; i < children.length; i += 1) {
      out += renderNode(children[i], depth)
    }
    return out
  }

  function renderNode(node: any, depth: any): string {
    if (!node) return ''
    if (node.nodeType === 3) {
      return String(node.nodeValue || '').replace(/\r\n/g, '\n')
    }
    if (node.nodeType !== 1) return ''
    if (isSkippedElement(node)) {
      skippedAny = true
      return ''
    }
    var tag = (node.tagName || '').toUpperCase()
    if (tag === 'CODE-BLOCK' || tag === 'PRE') {
      return renderCodeBlock(node)
    }
    if (tag === 'TABLE-BLOCK' || tag === 'TABLE') {
      return renderTableBlock(node)
    }
    if (tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4' || tag === 'H5' || tag === 'H6') {
      var level = Number(tag.slice(1))
      var hashes = ''
      for (var h = 0; h < level; h += 1) hashes += '#'
      var headingText = renderChildren(node, depth).trim()
      return headingText ? '\n\n' + hashes + ' ' + headingText + '\n\n' : ''
    }
    if (tag === 'P') {
      var pText = renderChildren(node, depth).trim()
      return pText ? '\n\n' + pText + '\n\n' : ''
    }
    if (tag === 'BR') return '\n'
    if (tag === 'HR') return '\n\n---\n\n'
    if (tag === 'BLOCKQUOTE') {
      var qText = renderChildren(node, depth).trim()
      if (!qText) return ''
      return (
        '\n\n' +
        qText
          .split('\n')
          .map(function (line) {
            return line.trim().length > 0 ? '> ' + line : '>'
          })
          .join('\n') +
        '\n\n'
      )
    }
    if (tag === 'UL') return renderList(node, false, depth)
    if (tag === 'OL') return renderList(node, true, depth)
    if (tag === 'STRONG' || tag === 'B') {
      var bText = renderChildren(node, depth)
      return bText.trim() ? '**' + bText.trim() + '**' : bText
    }
    if (tag === 'EM' || tag === 'I') {
      var iText = renderChildren(node, depth)
      return iText.trim() ? '*' + iText.trim() + '*' : iText
    }
    if (tag === 'DEL' || tag === 'S') {
      var sText = renderChildren(node, depth)
      return sText.trim() ? '~~' + sText.trim() + '~~' : sText
    }
    if (tag === 'CODE') {
      return renderInlineCode(node.textContent || '')
    }
    if (tag === 'A') {
      var aText = renderChildren(node, depth).trim()
      var href = node.getAttribute ? String(node.getAttribute('href') || '').trim() : ''
      if (href && /^https?:\/\//i.test(href) && aText && aText !== href) {
        return '[' + aText + '](' + href + ')'
      }
      return aText || href
    }
    return renderChildren(node, depth)
  }

  var raw = renderNode(root, 0).replace(/\r\n/g, '\n')
  var lines = raw.split('\n')
  var cleaned: string[] = []
  var inFence = false
  var fenceMark = ''
  var blankCount = 0
  for (var k = 0; k < lines.length; k += 1) {
    var line = lines[k]
    var trimmed = line.trim()
    if (!inFence) {
      var openMatch = trimmed.match(/^(`{3,})/)
      if (openMatch) {
        inFence = true
        fenceMark = openMatch[1]
        blankCount = 0
        cleaned.push(line)
        continue
      }
      if (trimmed.length === 0) {
        blankCount += 1
        if (blankCount <= 1) cleaned.push('')
      } else {
        blankCount = 0
        cleaned.push(line.replace(/[ \t]+$/, ''))
      }
    } else {
      cleaned.push(line)
      if (trimmed.startsWith(fenceMark) && trimmed.replace(/`/g, '').length === 0) {
        inFence = false
        fenceMark = ''
      }
    }
  }
  var result = cleaned.join('\n').trim()
  if (!result && !skippedAny) {
    return String(root.innerText || root.textContent || '').trim()
  }
  return result
}
