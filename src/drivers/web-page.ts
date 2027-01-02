import type { WebTab } from '../core/types.ts'
import { buildTaskSpaceAcquireJs, RESULT_MARKER } from './ego-browser.ts'
import { serializeGeminiMessageElement } from './web-markdown.ts'
import type { WebBaselineState } from './web-round-files.ts'

// Self-contained structural page inspector injected into ego-browser page.evaluate via .toString().
// Keep body free of external helpers and non-erasable TypeScript syntax.
export function inspectGeminiWebPage(doc: any, options?: any): any {
  var opts = options || {}
  var markTargets = Boolean(opts.markTargets)
  // An open dialog marks the page behind it as hidden, but only for screen readers. With this, what is there counts.
  var behindDialog = Boolean(opts.behindDialog)
  var skipTags: any = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 }

  function getAttr(el: any, name: any): string {
    if (!el || typeof el.getAttribute !== 'function') return ''
    var val = el.getAttribute(name)
    return val == null ? '' : String(val)
  }

  function getTag(el: any): string {
    return el && el.tagName ? String(el.tagName).toUpperCase() : ''
  }

  function getParent(el: any): any {
    if (!el) return null
    if (el.parentElement) return el.parentElement
    if (el.parentNode && el.parentNode.nodeType === 1) return el.parentNode
    if (typeof el.getRootNode === 'function') {
      var root = el.getRootNode()
      if (root && root.host) return root.host
    }
    return null
  }

  function isInShadow(el: any): boolean {
    var cur = el
    while (cur) {
      if (typeof cur.getRootNode === 'function') {
        var root = cur.getRootNode()
        if (root && root.host) return true
      }
      cur = cur.parentElement || (cur.parentNode && cur.parentNode.nodeType === 1 ? cur.parentNode : null)
    }
    return false
  }

  function getChildren(node: any): any[] {
    if (!node) return []
    if (node.children) return Array.from(node.children)
    if (node.childNodes) {
      var list = Array.from(node.childNodes)
      var out: any[] = []
      for (var i = 0; i < list.length; i += 1) {
        var ch: any = list[i]
        if (ch && ch.nodeType === 1) out.push(ch)
      }
      return out
    }
    return []
  }

  function deepElements(root: any): any[] {
    var out: any[] = []
    if (!root) return out
    var stack: any[] = [root]
    var visited: any[] = []
    while (stack.length > 0) {
      var cur = stack.pop()
      if (!cur) continue
      if (visited.indexOf(cur) !== -1) continue
      visited.push(cur)
      var isElem = cur.nodeType === 1 || Boolean(cur.tagName)
      if (isElem) {
        if (skipTags[getTag(cur)]) continue
        out.push(cur)
      }
      var kids: any[] = []
      if (cur.shadowRoot) {
        var sk = getChildren(cur.shadowRoot)
        for (var s = 0; s < sk.length; s += 1) kids.push(sk[s])
      }
      var lk = getChildren(cur)
      for (var k = 0; k < lk.length; k += 1) kids.push(lk[k])
      for (var r = kids.length - 1; r >= 0; r -= 1) stack.push(kids[r])
    }
    return out
  }

  function containsDeep(container: any, target: any): boolean {
    if (!container || !target) return false
    var cur = target
    var guard = 0
    while (cur && guard < 80) {
      if (cur === container) return true
      cur = getParent(cur)
      guard += 1
    }
    return false
  }

  function hasAncestorMatch(el: any, fn: any): boolean {
    var cur = getParent(el)
    var guard = 0
    while (cur && guard < 60) {
      if (fn(cur)) return true
      cur = getParent(cur)
      guard += 1
    }
    return false
  }

  function isVisible(el: any, minW: any, minH: any): boolean {
    if (!el) return false
    var cur = el
    var guard = 0
    var view = doc && doc.defaultView ? doc.defaultView : null
    while (cur && guard < 60) {
      if (cur.hidden) return false
      if (getAttr(cur, 'aria-hidden') === 'true' && !(behindDialog && getParent(cur) === rootNode)) return false
      if (cur.style && (cur.style.display === 'none' || cur.style.visibility === 'hidden')) return false
      if (view && typeof view.getComputedStyle === 'function') {
        try {
          var cs = view.getComputedStyle(cur)
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false
        } catch (err) {
          // ignore computed style errors
        }
      }
      cur = getParent(cur)
      guard += 1
    }
    if (typeof el.getBoundingClientRect === 'function') {
      try {
        var rect = el.getBoundingClientRect()
        if (rect && typeof rect.width === 'number' && typeof rect.height === 'number') {
          if (rect.width < minW || rect.height < minH) return false
        }
      } catch (err) {
        // ignore rect errors
      }
    }
    return true
  }

  function getLabel(el: any): string {
    var parts = [
      getAttr(el, 'aria-label'),
      getAttr(el, 'placeholder'),
      getAttr(el, 'data-placeholder'),
      getAttr(el, 'title'),
    ]
    var joined = parts.join(' ').replace(/\s+/g, ' ').trim()
    return joined
  }

  function getText(el: any): string {
    if (!el) return ''
    return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
  }

  function isDisabled(el: any): boolean {
    if (!el) return true
    if (el.disabled) return true
    if (getAttr(el, 'aria-disabled') === 'true') return true
    return false
  }

  function isButtonLike(el: any): boolean {
    var tag = getTag(el)
    var role = getAttr(el, 'role').toLowerCase()
    return tag === 'BUTTON' || role === 'button'
  }

  function isMainOrBody(el: any): boolean {
    var tag = getTag(el)
    var role = getAttr(el, 'role').toLowerCase()
    return !el || tag === 'MAIN' || tag === 'BODY' || tag === 'HTML' || role === 'main'
  }

  function isSidebarNode(el: any): boolean {
    if (!el) return false
    var t = getTag(el)
    if (t === 'BARD-SIDENAV' || t === 'SIDE-NAVIGATION' || t === 'NAV' || t === 'ASIDE') return true
    var r = getAttr(el, 'role').toLowerCase()
    if (r === 'navigation' || r === 'complementary') return true
    var dt = (getAttr(el, 'data-test-id') || getAttr(el, 'data-testid')).toLowerCase()
    if (
      dt === 'side-nav' ||
      dt === 'bard-sidenav' ||
      dt === 'chat-history' ||
      dt === 'conversation' ||
      dt === 'side-nav-close-button' ||
      dt === 'side-nav-sparkle-button' ||
      dt === 'new-chat-button' ||
      dt === 'actions-menu-button'
    ) {
      return true
    }
    return false
  }

  var rootNode = doc && doc.body ? doc.body : doc
  var allEls = deepElements(rootNode)

  if (markTargets) {
    var markAttrs = ['data-gb-composer', 'data-gb-send', 'data-gb-picker', 'data-gb-task', 'data-gb-stop']
    for (var mi = 0; mi < allEls.length; mi += 1) {
      var mEl = allEls[mi]
      if (typeof mEl.removeAttribute === 'function') {
        for (var ma = 0; ma < markAttrs.length; ma += 1) {
          if (getAttr(mEl, markAttrs[ma])) mEl.removeAttribute(markAttrs[ma])
        }
      }
    }
  }

  var mainEl: any = null
  for (var i = 0; i < allEls.length; i += 1) {
    var tag0 = getTag(allEls[i])
    var role0 = getAttr(allEls[i], 'role').toLowerCase()
    if (tag0 === 'MAIN' || role0 === 'main') {
      mainEl = allEls[i]
      break
    }
  }
  var mainScope = mainEl || rootNode
  var innerHeight = doc && doc.defaultView && doc.defaultView.innerHeight ? doc.defaultView.innerHeight : 0

  var promptLabelRe = /为\s*Gemini\s*输入提示|請輸入\s*Gemini\s*提示詞|问问\s*Gemini|問問\s*Gemini|描述任务|描述任務|接下来做什么|Enter a prompt|Ask Gemini|Describe a task|Message Gemini/i
  var searchOnlyRe = /^(?:search|搜索|查找)(?:\s|$)/i
  var composer: any = null
  var bestScore = -1

  for (var ci = 0; ci < allEls.length; ci += 1) {
    var cand = allEls[ci]
    var cTag = getTag(cand)
    var cRole = getAttr(cand, 'role').toLowerCase()
    var ce = getAttr(cand, 'contenteditable')
    var hasCe = typeof cand.hasAttribute === 'function' ? cand.hasAttribute('contenteditable') : ce !== ''
    var isEditable =
      cTag === 'TEXTAREA' ||
      cRole === 'textbox' ||
      (hasCe && (ce === '' || ce.toLowerCase() === 'true' || ce.toLowerCase() === 'plaintext-only'))
    if (!isEditable) continue
    if (ce && ce.toLowerCase() === 'false') continue
    if (cand.disabled || cand.readOnly || getAttr(cand, 'aria-disabled') === 'true' || getAttr(cand, 'aria-readonly') === 'true') continue
    if (getAttr(cand, 'type').toLowerCase() === 'search' || cRole === 'searchbox') continue
    var candLabel = getLabel(cand)
    if (candLabel && searchOnlyRe.test(candLabel) && !promptLabelRe.test(candLabel)) continue
    if (
      hasAncestorMatch(cand, function (a: any) {
        var at = getTag(a)
        var ar = getAttr(a, 'role').toLowerCase()
        return isSidebarNode(a) || at === 'HEADER' || ar === 'banner' || ar === 'dialog' || ar === 'menu' || ar === 'listbox' || ar === 'search'
      }) ||
      isSidebarNode(cand)
    ) {
      continue
    }
    if (!isVisible(cand, 40, 16)) continue

    var score = 10
    if (
      (mainEl && containsDeep(mainEl, cand)) ||
      hasAncestorMatch(cand, function (a: any) {
        return getTag(a) === 'FORM' || getTag(a) === 'MAIN' || getAttr(a, 'role').toLowerCase() === 'main'
      })
    ) {
      score += 30
    }
    if (typeof cand.getBoundingClientRect === 'function') {
      try {
        var r = cand.getBoundingClientRect()
        if (r && typeof r.width === 'number' && typeof r.height === 'number') {
          if (innerHeight > 0 && r.top + r.height / 2 >= innerHeight * 0.45) score += 20
          score += Math.min(20, Math.floor((r.width * r.height) / 2500))
        }
      } catch (err) {
        // ignore rect errors
      }
    }
    if (candLabel && promptLabelRe.test(candLabel)) score += 25
    var candDtid = (getAttr(cand, 'data-test-id') || getAttr(cand, 'data-testid')).toLowerCase()
    if (candDtid === 'prompt-input') score += 25
    if (score > bestScore) {
      bestScore = score
      composer = cand
    }
  }

  var composerRoot: any = null
  if (composer) {
    var compTextLen = getText(composer).length
    var curRoot = composer
    for (var depth = 0; depth < 5; depth += 1) {
      var parent = getParent(curRoot)
      if (!parent || isMainOrBody(parent)) break
      var pTextLen = getText(parent).length
      var pEls = deepElements(parent)
      var hasRichBlocks = 0
      var hasBtn = false
      for (var pe = 0; pe < pEls.length; pe += 1) {
        var pt = getTag(pEls[pe])
        if (pt === 'P' || pt === 'H1' || pt === 'H2' || pt === 'H3' || pt === 'PRE' || pt === 'TABLE') hasRichBlocks += 1
        if (isButtonLike(pEls[pe])) hasBtn = true
      }
      if (pTextLen > compTextLen + 1200 && hasRichBlocks >= 2) break
      curRoot = parent
      composerRoot = parent
      if (hasBtn && getTag(parent) === 'FORM') break
    }
    if (!composerRoot) composerRoot = getParent(composer) || composer
  }

  var href = doc && doc.location && doc.location.href ? String(doc.location.href) : ''
  var loading = Boolean(doc && doc.readyState && doc.readyState !== 'complete')
  var needsLogin = false
  if (href.indexOf('accounts.google.com') !== -1) {
    needsLogin = true
  } else if (!composer) {
    var signInTextRe = /^(?:登录|立即登录|Sign in|Log in)$/i
    for (var li = 0; li < allEls.length; li += 1) {
      var lEl = allEls[li]
      var lTag = getTag(lEl)
      if (lTag !== 'A' && !isButtonLike(lEl)) continue
      if (!isVisible(lEl, 10, 10)) continue
      var lHref = getAttr(lEl, 'href')
      var lText = getText(lEl)
      var lLabel = getAttr(lEl, 'aria-label').trim()
      // The account picture of somebody who is signed in leads there as well, to sign out, and may come before the input box.
      var leadsToAccounts =
        !loading && lTag === 'A' && lHref.indexOf('accounts.google.com') !== -1 && !/^[^?#]*\/SignOutOptions/.test(lHref)
      if (leadsToAccounts || signInTextRe.test(lText) || signInTextRe.test(lLabel)) {
        needsLogin = true
        break
      }
    }
  }

  var sendBtn: any = null
  var sendLabelRe = /发送|發送|提交|Send|Submit/i
  var sendDtidRe = /(?:send|submit)/i
  var sendExcludeRe = /停止|Stop|取消|Cancel|麦克风|麥克風|Mic|语音|語音|Voice|上传|上傳|Upload|Attach|附加|添加|Add|^(?:mic|plus|search|side_nav|more_vert|more_horiz|settings|filter_alt|gemini_chat_temp|keyboard_arrow_down)$/i
  if (composerRoot) {
    var rootEls = deepElements(composerRoot)
    var sendFallback: any = null
    var sendFallbackX = -1
    for (var si = 0; si < rootEls.length; si += 1) {
      var sEl = rootEls[si]
      if (!isButtonLike(sEl) || isDisabled(sEl) || !isVisible(sEl, 8, 8)) continue
      var sInfo = (getLabel(sEl) + ' ' + getText(sEl)).trim()
      var sDtid = (getAttr(sEl, 'data-testid') || getAttr(sEl, 'data-test-id')).toLowerCase()
      if (sendExcludeRe.test(sInfo) || sendExcludeRe.test(getText(sEl))) continue
      if ((sInfo && sendLabelRe.test(sInfo)) || (sDtid && sendDtidRe.test(sDtid) && !/stop|cancel/i.test(sDtid))) {
        sendBtn = sEl
        break
      }
      var hasPopup = getAttr(sEl, 'aria-haspopup')
      var hasExp = getAttr(sEl, 'aria-expanded')
      var sType = getAttr(sEl, 'type').toLowerCase()
      if (sType === 'submit') {
        sendFallback = sEl
        sendFallbackX = Number.MAX_SAFE_INTEGER
      } else if (!hasPopup && !hasExp && !/模式|Mode|对话|對話|Chat|任务|任務|Task|自动|自動|Auto|Fast|Flash|Pro|Thinking|思考|Helium|Neon|Carbon/i.test(sInfo)) {
        var rightX = si
        if (typeof sEl.getBoundingClientRect === 'function') {
          try {
            var sr = sEl.getBoundingClientRect()
            if (sr && typeof sr.right === 'number') rightX = sr.right
          } catch (err) {
            // keep index order fallback
          }
        }
        if (rightX >= sendFallbackX) {
          sendFallback = sEl
          sendFallbackX = rightX
        }
      }
    }
    if (!sendBtn) sendBtn = sendFallback
  }
  if (!sendBtn) {
    var mainSendEls = deepElements(mainScope)
    for (var msi = 0; msi < mainSendEls.length; msi += 1) {
      var msEl = mainSendEls[msi]
      if (!isButtonLike(msEl) || isDisabled(msEl) || !isVisible(msEl, 8, 8)) continue
      if (isSidebarNode(msEl) || hasAncestorMatch(msEl, isSidebarNode)) continue
      var msDtid = (getAttr(msEl, 'data-test-id') || getAttr(msEl, 'data-testid')).toLowerCase()
      if (msDtid === 'send-button') {
        sendBtn = msEl
        break
      }
    }
  }

  var pickerBtn: any = null
  var pickerExactRe = /^(?:打开模式选择器|開啟模式挑選器|Open mode picker|已选模型|已選模型|Selected model)/i
  var pickerHintRe = /Gemini|Helium|Neon|Carbon|自动|自動|Auto|Fast|Flash|Thinking|Pro|快速|思考|模式|模型/i
  var profileExcludeRe = /Google\s*账号|Google\s*Account|Google\s*帳戶|头像|avatar|profile|个人资料|设置|Settings/i
  for (var pi0 = 0; pi0 < allEls.length; pi0 += 1) {
    var pEl0 = allEls[pi0]
    if (!isButtonLike(pEl0) || isDisabled(pEl0) || !isVisible(pEl0, 8, 8)) continue
    var pDtid = (getAttr(pEl0, 'data-test-id') || getAttr(pEl0, 'data-testid')).toLowerCase()
    if (isSidebarNode(pEl0) || hasAncestorMatch(pEl0, isSidebarNode)) continue
    if (pDtid === 'bard-mode-menu-button') {
      pickerBtn = pEl0
      break
    }
  }
  if (!pickerBtn) {
    for (var pi = 0; pi < allEls.length; pi += 1) {
      var pEl = allEls[pi]
      if (!isButtonLike(pEl) || isDisabled(pEl) || !isVisible(pEl, 8, 8)) continue
      var pAria = getAttr(pEl, 'aria-label').trim()
      if (pickerExactRe.test(pAria)) {
        pickerBtn = pEl
        break
      }
    }
  }
  if (!pickerBtn) {
    for (var pi2 = 0; pi2 < allEls.length; pi2 += 1) {
      var pEl2 = allEls[pi2]
      if (!isButtonLike(pEl2) || isDisabled(pEl2) || !isVisible(pEl2, 8, 8)) continue
      var pHp = getAttr(pEl2, 'aria-haspopup').toLowerCase()
      if (pHp !== 'menu' && pHp !== 'listbox' && pHp !== 'true') continue
      if (
        isSidebarNode(pEl2) ||
        hasAncestorMatch(pEl2, isSidebarNode)
      ) {
        continue
      }
      var pInfo = (getLabel(pEl2) + ' ' + getText(pEl2)).trim()
      if (!pInfo || profileExcludeRe.test(pInfo)) continue
      if (pickerHintRe.test(pInfo)) {
        pickerBtn = pEl2
        break
      }
    }
  }

  var taskBtn: any = null
  var taskSelected = false
  var taskNameRe = /^(?:任务|Task|Tasks)$/i
  var taskScopes = composerRoot ? [composerRoot, mainScope] : [mainScope]
  for (var tsi = 0; tsi < taskScopes.length && !taskBtn; tsi += 1) {
    var tEls = deepElements(taskScopes[tsi])
    for (var ti = 0; ti < tEls.length; ti += 1) {
      var tEl = tEls[ti]
      var tRole = getAttr(tEl, 'role').toLowerCase()
      if (!isButtonLike(tEl) && tRole !== 'tab' && tRole !== 'radio') continue
      if (!isVisible(tEl, 8, 8)) continue
      if (
        isSidebarNode(tEl) ||
        hasAncestorMatch(tEl, isSidebarNode)
      ) {
        continue
      }
      var tText = getText(tEl)
      var tAria = getAttr(tEl, 'aria-label').trim()
      if (taskNameRe.test(tText) || taskNameRe.test(tAria)) {
        taskBtn = tEl
        taskSelected =
          getAttr(tEl, 'aria-selected') === 'true' ||
          getAttr(tEl, 'aria-pressed') === 'true' ||
          getAttr(tEl, 'aria-checked') === 'true'
        break
      }
    }
  }

  var stopBtn: any = null
  var stopExactRe = /^(?:停止|停止回答|停止生成|Stop|Stop generating|Stop response|Cancel generation|Interrupt)$/i
  var stopAriaRe = /停止回答|停止生成|Stop generating|Stop response|Cancel generation|Interrupt/i
  var stopDtidRe = /(?:^|[-_])(stop|cancel-generation)(?:$|[-_])/i
  var stopLooseRe = /停止|Stop/i
  var stopScopeEls = composerRoot ? deepElements(composerRoot) : []
  for (var sti = 0; sti < stopScopeEls.length; sti += 1) {
    var stEl = stopScopeEls[sti]
    if (!isButtonLike(stEl) || isDisabled(stEl) || !isVisible(stEl, 8, 8)) continue
    var stAria = getAttr(stEl, 'aria-label').trim()
    var stText = getText(stEl)
    var stDtid = (getAttr(stEl, 'data-testid') || getAttr(stEl, 'data-test-id')).toLowerCase()
    if (stopLooseRe.test(stAria) || stopLooseRe.test(stText) || (stDtid && stopDtidRe.test(stDtid))) {
      stopBtn = stEl
      break
    }
  }
  if (!stopBtn) {
    var mainStopEls = deepElements(mainScope)
    for (var sti2 = 0; sti2 < mainStopEls.length; sti2 += 1) {
      var stEl2 = mainStopEls[sti2]
      if (!isButtonLike(stEl2) || isDisabled(stEl2) || !isVisible(stEl2, 8, 8)) continue
      if (
        isSidebarNode(stEl2) ||
        hasAncestorMatch(stEl2, function (a: any) {
          var at = getTag(a)
          return at === 'PRE' || at === 'CODE' || isSidebarNode(a)
        })
      ) {
        continue
      }
      var stAria2 = getAttr(stEl2, 'aria-label').trim()
      var stText2 = getText(stEl2)
      var stDtid2 = (getAttr(stEl2, 'data-testid') || getAttr(stEl2, 'data-test-id')).toLowerCase()
      if (stopAriaRe.test(stAria2) || stopExactRe.test(stAria2) || stopExactRe.test(stText2) || (stDtid2 && stopDtidRe.test(stDtid2))) {
        stopBtn = stEl2
        break
      }
    }
  }

  var busy = Boolean(stopBtn)
  if (!busy) {
    var busyEls = deepElements(mainScope)
    for (var bi = 0; bi < busyEls.length; bi += 1) {
      var bEl = busyEls[bi]
      var bRole = getAttr(bEl, 'role').toLowerCase()
      if ((bRole === 'progressbar' || getAttr(bEl, 'aria-busy') === 'true') && isVisible(bEl, 4, 4)) {
        busy = true
        break
      }
    }
  }

  if (markTargets) {
    if (composer && typeof composer.setAttribute === 'function') composer.setAttribute('data-gb-composer', '1')
    if (sendBtn && typeof sendBtn.setAttribute === 'function') sendBtn.setAttribute('data-gb-send', '1')
    if (pickerBtn && typeof pickerBtn.setAttribute === 'function') pickerBtn.setAttribute('data-gb-picker', '1')
    if (taskBtn && typeof taskBtn.setAttribute === 'function') taskBtn.setAttribute('data-gb-task', '1')
    if (stopBtn && typeof stopBtn.setAttribute === 'function') stopBtn.setAttribute('data-gb-stop', '1')
  }

  var composerText = ''
  if (composer) {
    composerText = String(typeof composer.value === 'string' ? composer.value : composer.innerText || composer.textContent || '').trim()
  }

  return {
    loading: loading,
    needsLogin: needsLogin,
    composerFound: Boolean(composer),
    composerInShadow: composer ? isInShadow(composer) : false,
    composerLabel: composer ? getLabel(composer) : '',
    composerText: composerText,
    sendFound: Boolean(sendBtn),
    sendInShadow: sendBtn ? isInShadow(sendBtn) : false,
    pickerFound: Boolean(pickerBtn),
    pickerInShadow: pickerBtn ? isInShadow(pickerBtn) : false,
    pickerLabel: pickerBtn ? (getText(pickerBtn) || getAttr(pickerBtn, 'aria-label')) : '',
    taskFound: Boolean(taskBtn),
    taskInShadow: taskBtn ? isInShadow(taskBtn) : false,
    taskSelected: taskSelected,
    stopFound: Boolean(stopBtn),
    busy: busy,
    url: href,
  }
}

// Self-contained baseline snapshotter injected into ego-browser page.evaluate via .toString().
export function captureGeminiWebBaseline(doc: any, serializeFn?: any): any {
  var skipTags: any = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, BUTTON: 1, SVG: 1 }
  var excludedTags: any = { NAV: 1, ASIDE: 1, HEADER: 1, FOOTER: 1, FORM: 1, SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, BUTTON: 1, SVG: 1 }
  var excludedRoles: any = { navigation: 1, banner: 1, complementary: 1, dialog: 1, menu: 1, listbox: 1, tablist: 1, toolbar: 1 }

  function getAttr(el: any, name: any): string {
    if (!el || typeof el.getAttribute !== 'function') return ''
    var val = el.getAttribute(name)
    return val == null ? '' : String(val)
  }

  function getTag(el: any): string {
    return el && el.tagName ? String(el.tagName).toUpperCase() : ''
  }

  function getParent(el: any): any {
    if (!el) return null
    if (el.parentElement) return el.parentElement
    if (el.parentNode && el.parentNode.nodeType === 1) return el.parentNode
    if (typeof el.getRootNode === 'function') {
      var root = el.getRootNode()
      if (root && root.host) return root.host
    }
    return null
  }

  function getChildren(node: any): any[] {
    if (!node) return []
    if (node.children) return Array.from(node.children)
    if (node.childNodes) {
      var list = Array.from(node.childNodes)
      var out: any[] = []
      for (var i = 0; i < list.length; i += 1) {
        var ch: any = list[i]
        if (ch && ch.nodeType === 1) out.push(ch)
      }
      return out
    }
    return []
  }

  function deepElements(root: any): any[] {
    var out: any[] = []
    if (!root) return out
    var stack: any[] = [root]
    var visited: any[] = []
    while (stack.length > 0) {
      var cur = stack.pop()
      if (!cur || visited.indexOf(cur) !== -1) continue
      visited.push(cur)
      var isElem = cur.nodeType === 1 || Boolean(cur.tagName)
      if (isElem) {
        if (skipTags[getTag(cur)]) continue
        out.push(cur)
      }
      var kids: any[] = []
      if (cur.shadowRoot) {
        var sk = getChildren(cur.shadowRoot)
        for (var s = 0; s < sk.length; s += 1) kids.push(sk[s])
      }
      var lk = getChildren(cur)
      for (var k = 0; k < lk.length; k += 1) kids.push(lk[k])
      for (var r = kids.length - 1; r >= 0; r -= 1) stack.push(kids[r])
    }
    return out
  }

  function containsDeep(container: any, target: any): boolean {
    if (!container || !target) return false
    var cur = target
    var guard = 0
    while (cur && guard < 80) {
      if (cur === container) return true
      cur = getParent(cur)
      guard += 1
    }
    return false
  }

  function normText(s: any): string {
    return String(s || '').replace(/\s+/g, ' ').trim()
  }

  function toMd(el: any): string {
    if (!el) return ''
    if (typeof serializeFn === 'function') return String(serializeFn(el) || '').trim()
    return String(el.innerText || el.textContent || '').trim()
  }

  function isSidebarNode(el: any): boolean {
    if (!el) return false
    var t = getTag(el)
    if (t === 'BARD-SIDENAV' || t === 'SIDE-NAVIGATION' || t === 'NAV' || t === 'ASIDE') return true
    var r = getAttr(el, 'role').toLowerCase()
    if (r === 'navigation' || r === 'complementary') return true
    var dt = (getAttr(el, 'data-test-id') || getAttr(el, 'data-testid')).toLowerCase()
    if (
      dt === 'side-nav' ||
      dt === 'bard-sidenav' ||
      dt === 'chat-history' ||
      dt === 'conversation' ||
      dt === 'side-nav-close-button' ||
      dt === 'side-nav-sparkle-button' ||
      dt === 'new-chat-button' ||
      dt === 'actions-menu-button'
    ) {
      return true
    }
    return false
  }

  function isActionNode(el: any): boolean {
    if (!el) return false
    var t = getTag(el)
    var r = getAttr(el, 'role').toLowerCase()
    if (t === 'BUTTON' || r === 'button' || r === 'toolbar') return true
    var dt = getAttr(el, 'data-testid') || getAttr(el, 'data-test-id')
    if (dt && /(?:turn-actions|action-bar|copy-button|edit-button|actions-menu)$/i.test(dt)) return true
    return false
  }

  function isExcluded(el: any, comp: any, compRoot: any): boolean {
    if (!el) return true
    if (excludedTags[getTag(el)]) return true
    if (isActionNode(el) || isSidebarNode(el)) return true
    if (el.hidden || getAttr(el, 'aria-hidden') === 'true') return true
    var role = getAttr(el, 'role').toLowerCase()
    if (excludedRoles[role]) return true
    var anc = getParent(el)
    var ag = 0
    while (anc && ag < 30) {
      if (excludedTags[getTag(anc)] || isActionNode(anc) || isSidebarNode(anc) || excludedRoles[getAttr(anc, 'role').toLowerCase()]) return true
      anc = getParent(anc)
      ag += 1
    }
    if (comp && (el === comp || containsDeep(el, comp) || containsDeep(comp, el))) return true
    if (compRoot && (el === compRoot || containsDeep(el, compRoot) || containsDeep(compRoot, el))) return true
    return false
  }

  function matchSelectorList(els: any[], matcher: any): any[] {
    var out: any[] = []
    for (var i = 0; i < els.length; i += 1) {
      if (matcher(els[i])) out.push(els[i])
    }
    return out
  }

  var rootNode = doc && doc.body ? doc.body : doc
  var allEls = deepElements(rootNode)

  var mainEl: any = null
  var comp: any = null
  for (var i = 0; i < allEls.length; i += 1) {
    var el = allEls[i]
    var tag = getTag(el)
    var role = getAttr(el, 'role').toLowerCase()
    if (!mainEl && (tag === 'MAIN' || role === 'main')) mainEl = el
    if (!comp && getAttr(el, 'data-gb-composer') === '1') comp = el
  }
  if (!comp) {
    for (var ci = 0; ci < allEls.length; ci += 1) {
      var cEl = allEls[ci]
      var ct = getTag(cEl)
      var cr = getAttr(cEl, 'role').toLowerCase()
      var hasCe = typeof cEl.hasAttribute === 'function'
        ? cEl.hasAttribute('contenteditable')
        : typeof cEl.getAttribute === 'function' && cEl.getAttribute('contenteditable') != null
      var ce = hasCe ? getAttr(cEl, 'contenteditable').toLowerCase() : 'false'
      if (ct === 'TEXTAREA' || cr === 'textbox' || (hasCe && (ce === '' || ce === 'true' || ce === 'plaintext-only'))) {
        var cParent = getParent(cEl)
        var inChrome = false
        var pg = 0
        while (cParent && pg < 30) {
          var cpg = getTag(cParent)
          if (cpg === 'NAV' || cpg === 'ASIDE' || cpg === 'HEADER') {
            inChrome = true
            break
          }
          cParent = getParent(cParent)
          pg += 1
        }
        if (!inChrome) {
          comp = cEl
          break
        }
      }
    }
  }
  var compRoot: any = null
  if (comp) {
    var curRoot = comp
    var compLen = normText(comp.innerText || comp.textContent || '').length
    for (var d = 0; d < 5; d += 1) {
      var p = getParent(curRoot)
      var pt = getTag(p)
      var pr = getAttr(p, 'role').toLowerCase()
      if (!p || pt === 'MAIN' || pt === 'BODY' || pt === 'HTML' || pr === 'main') break
      if (normText(p.innerText || p.textContent || '').length > compLen + 1200) break
      curRoot = p
      compRoot = p
    }
  }

  var group1 = matchSelectorList(allEls, function (e: any) {
    return getTag(e) === 'MESSAGE-CONTENT'
  })
  var group2 = matchSelectorList(allEls, function (e: any) {
    return getAttr(e, 'data-test-id') === 'model-response' || getAttr(e, 'data-testid') === 'model-response'
  })
  var group3 = matchSelectorList(allEls, function (e: any) {
    var cls = typeof e.className === 'string' ? e.className : ''
    if (/(?:^|\s)(?:model-response-text|response-content)(?:\s|$)/.test(cls)) return true
    if (/(?:^|\s)markdown(?:\s|$)/.test(cls)) {
      var cur = getParent(e)
      var g = 0
      while (cur && g < 10) {
        if (getTag(cur) === 'MODEL-RESPONSE') return true
        cur = getParent(cur)
        g += 1
      }
    }
    return false
  })
  var group4 = matchSelectorList(allEls, function (e: any) {
    var roleAttr = getAttr(e, 'data-message-author-role').toLowerCase()
    var turnRole = getAttr(e, 'data-turn-role').toLowerCase()
    return roleAttr === 'model' || roleAttr === 'assistant' || turnRole === 'model'
  })
  var tier1 = group1.length > 0 ? group1 : group2.length > 0 ? group2 : group3.length > 0 ? group3 : group4
  var last = tier1.length > 0 ? tier1[tier1.length - 1] : null

  var mainScope = mainEl || rootNode
  var mainEls = deepElements(mainScope)
  var sigs: string[] = []
  var sigSet: any = {}
  for (var bi = 0; bi < mainEls.length; bi += 1) {
    var bEl = mainEls[bi]
    if (bEl === mainScope) continue
    if (isExcluded(bEl, comp, compRoot)) continue
    var bt = normText(bEl.innerText || bEl.textContent || '')
    if (!bt) continue
    var sig = bt.slice(0, 120)
    if (sigSet[sig]) continue
    sigSet[sig] = 1
    sigs.push(sig)
  }
  if (sigs.length > 60) {
    sigs = sigs.slice(sigs.length - 60)
  }

  return {
    prevCount: tier1.length,
    prevLastText: last ? toMd(last) : '',
    prevBlockSignatures: sigs,
  }
}

/**
 * Self-contained structural response extractor injected into ego-browser page.evaluate via .toString(). `ending` says how
 * the round has ended, if the page says that it has: see WebEnding. `behindDialog` is that of inspectGeminiWebPage.
 */
export function extractGeminiWebState(doc: any, baseline?: any, serializeFn?: any, behindDialog?: boolean): any {
  var base = baseline || null
  var skipTags: any = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 }
  var excludedTags: any = { NAV: 1, ASIDE: 1, HEADER: 1, FOOTER: 1, FORM: 1, SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, BUTTON: 1, SVG: 1 }
  var excludedRoles: any = { navigation: 1, banner: 1, complementary: 1, dialog: 1, menu: 1, listbox: 1, tablist: 1, toolbar: 1 }

  function getAttr(el: any, name: any): string {
    if (!el || typeof el.getAttribute !== 'function') return ''
    var val = el.getAttribute(name)
    return val == null ? '' : String(val)
  }

  function getTag(el: any): string {
    return el && el.tagName ? String(el.tagName).toUpperCase() : ''
  }

  function getParent(el: any): any {
    if (!el) return null
    if (el.parentElement) return el.parentElement
    if (el.parentNode && el.parentNode.nodeType === 1) return el.parentNode
    if (typeof el.getRootNode === 'function') {
      var root = el.getRootNode()
      if (root && root.host) return root.host
    }
    return null
  }

  function getChildren(node: any): any[] {
    if (!node) return []
    if (node.children) return Array.from(node.children)
    if (node.childNodes) {
      var list = Array.from(node.childNodes)
      var out: any[] = []
      for (var i = 0; i < list.length; i += 1) {
        var ch: any = list[i]
        if (ch && ch.nodeType === 1) out.push(ch)
      }
      return out
    }
    return []
  }

  function getElementChildren(el: any): any[] {
    if (!el) return []
    var kids = getChildren(el)
    if (kids.length === 0 && el.shadowRoot) {
      kids = getChildren(el.shadowRoot)
    }
    return kids
  }

  function deepElements(root: any): any[] {
    var out: any[] = []
    if (!root) return out
    var stack: any[] = [root]
    var visited: any[] = []
    while (stack.length > 0) {
      var cur = stack.pop()
      if (!cur || visited.indexOf(cur) !== -1) continue
      visited.push(cur)
      var isElem = cur.nodeType === 1 || Boolean(cur.tagName)
      if (isElem) {
        if (skipTags[getTag(cur)]) continue
        out.push(cur)
      }
      var kids: any[] = []
      if (cur.shadowRoot) {
        var sk = getChildren(cur.shadowRoot)
        for (var s = 0; s < sk.length; s += 1) kids.push(sk[s])
      }
      var lk = getChildren(cur)
      for (var k = 0; k < lk.length; k += 1) kids.push(lk[k])
      for (var r = kids.length - 1; r >= 0; r -= 1) stack.push(kids[r])
    }
    return out
  }

  function containsDeep(container: any, target: any): boolean {
    if (!container || !target) return false
    var cur = target
    var guard = 0
    while (cur && guard < 80) {
      if (cur === container) return true
      cur = getParent(cur)
      guard += 1
    }
    return false
  }

  function hasAncestorMatch(el: any, fn: any): boolean {
    var cur = getParent(el)
    var guard = 0
    while (cur && guard < 60) {
      if (fn(cur)) return true
      cur = getParent(cur)
      guard += 1
    }
    return false
  }

  function isVisible(el: any): boolean {
    if (!el) return false
    var cur = el
    var guard = 0
    var view = doc && doc.defaultView ? doc.defaultView : null
    while (cur && guard < 60) {
      if (cur.hidden) return false
      if (getAttr(cur, 'aria-hidden') === 'true' && !(behindDialog && getParent(cur) === rootNode)) return false
      if (cur.style && (cur.style.display === 'none' || cur.style.visibility === 'hidden')) return false
      if (view && typeof view.getComputedStyle === 'function') {
        try {
          var cs = view.getComputedStyle(cur)
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false
        } catch (err) {
          // ignore computed style errors
        }
      }
      cur = getParent(cur)
      guard += 1
    }
    return true
  }

  function isButtonLike(el: any): boolean {
    var tag = getTag(el)
    var role = getAttr(el, 'role').toLowerCase()
    return tag === 'BUTTON' || role === 'button'
  }

  function normText(s: any): string {
    return String(s || '').replace(/\s+/g, ' ').trim()
  }

  function getText(el: any): string {
    if (!el) return ''
    return normText(el.innerText || el.textContent || '')
  }

  /**
   * A reply that was stopped has a line about that in a chat, and a message in Task mode. Once the page is loaded again,
   * Task mode has the state of the whole task instead: that of one step or sub-agent is no reason to stop looking. Without
   * a word it says nothing, as the page keeps some such lines empty.
   */
  function saysStopped(el: any): boolean {
    var classes = getAttr(el, 'class').split(/\s+/)
    var isNote =
      getTag(el) === 'RESPONSE-INFO-LINE' ||
      classes.indexOf('stopped-task-message') >= 0 ||
      (classes.indexOf('status-cancelled') >= 0 && getTag(getParent(el)) === 'REMY-GOAL-STATUS-FOOTER')
    return isNote && getText(el) !== ''
  }

  function toMd(el: any): string {
    if (!el) return ''
    if (typeof serializeFn === 'function') return String(serializeFn(el) || '').trim()
    return String(el.innerText || el.textContent || '').trim()
  }

  var rootNode = doc && doc.body ? doc.body : doc
  var allEls = deepElements(rootNode)
  var mainEl: any = null
  var comp: any = null
  for (var i = 0; i < allEls.length; i += 1) {
    var el = allEls[i]
    var tag = getTag(el)
    var role = getAttr(el, 'role').toLowerCase()
    if (!mainEl && (tag === 'MAIN' || role === 'main')) mainEl = el
    if (!comp && getAttr(el, 'data-gb-composer') === '1') comp = el
  }
  if (!comp) {
    for (var ci = 0; ci < allEls.length; ci += 1) {
      var cEl = allEls[ci]
      var ct = getTag(cEl)
      var cr = getAttr(cEl, 'role').toLowerCase()
      var hasCe = typeof cEl.hasAttribute === 'function'
        ? cEl.hasAttribute('contenteditable')
        : typeof cEl.getAttribute === 'function' && cEl.getAttribute('contenteditable') != null
      var ce = hasCe ? getAttr(cEl, 'contenteditable').toLowerCase() : 'false'
      if (ct === 'TEXTAREA' || cr === 'textbox' || (hasCe && (ce === '' || ce === 'true' || ce === 'plaintext-only'))) {
        if (
          !hasAncestorMatch(cEl, function (a: any) {
            var at = getTag(a)
            return at === 'NAV' || at === 'ASIDE' || at === 'HEADER'
          }) &&
          isVisible(cEl)
        ) {
          comp = cEl
          break
        }
      }
    }
  }
  var compRoot: any = null
  if (comp) {
    var curRoot = comp
    var compLen = getText(comp).length
    for (var cd = 0; cd < 5; cd += 1) {
      var cp = getParent(curRoot)
      var cpt = getTag(cp)
      var cpr = getAttr(cp, 'role').toLowerCase()
      if (!cp || cpt === 'MAIN' || cpt === 'BODY' || cpt === 'HTML' || cpr === 'main') break
      if (getText(cp).length > compLen + 1200) break
      curRoot = cp
      compRoot = cp
    }
  }

  var mainScope = mainEl || rootNode
  var mainEls = deepElements(mainScope)

  var stopExactRe = /^(?:停止|停止回答|停止生成|Stop|Stop generating|Stop response|Cancel generation|Interrupt)$/i
  var stopAriaRe = /停止回答|停止生成|Stop generating|Stop response|Cancel generation|Interrupt/i
  var stopLooseRe = /停止|Stop/i
  var busy = false
  var compScopeEls = compRoot ? deepElements(compRoot) : []
  for (var sb = 0; sb < compScopeEls.length; sb += 1) {
    var sbEl = compScopeEls[sb]
    if (!isButtonLike(sbEl) || sbEl.disabled || getAttr(sbEl, 'aria-disabled') === 'true' || !isVisible(sbEl)) continue
    if (stopLooseRe.test(getAttr(sbEl, 'aria-label')) || stopLooseRe.test(getText(sbEl))) {
      busy = true
      break
    }
  }
  if (!busy) {
    for (var bi = 0; bi < mainEls.length; bi += 1) {
      var bEl = mainEls[bi]
      var bRole = getAttr(bEl, 'role').toLowerCase()
      if ((bRole === 'progressbar' || getAttr(bEl, 'aria-busy') === 'true') && isVisible(bEl)) {
        busy = true
        break
      }
      if (!isButtonLike(bEl) || bEl.disabled || getAttr(bEl, 'aria-disabled') === 'true' || !isVisible(bEl)) continue
      if (
        hasAncestorMatch(bEl, function (a: any) {
          var at = getTag(a)
          return at === 'PRE' || at === 'CODE'
        })
      ) {
        continue
      }
      var bAria = getAttr(bEl, 'aria-label').trim()
      var bText = getText(bEl)
      if (stopAriaRe.test(bAria) || stopExactRe.test(bAria) || stopExactRe.test(bText)) {
        busy = true
        break
      }
    }
  }

  function filterEls(els: any[], matcher: any): any[] {
    var out: any[] = []
    for (var i = 0; i < els.length; i += 1) {
      if (matcher(els[i])) out.push(els[i])
    }
    return out
  }

  var g1 = filterEls(allEls, function (e: any) {
    return getTag(e) === 'MESSAGE-CONTENT'
  })
  var g2 = filterEls(allEls, function (e: any) {
    return getAttr(e, 'data-test-id') === 'model-response' || getAttr(e, 'data-testid') === 'model-response'
  })
  var g3 = filterEls(allEls, function (e: any) {
    var cls = typeof e.className === 'string' ? e.className : ''
    if (/(?:^|\s)(?:model-response-text|response-content)(?:\s|$)/.test(cls)) return true
    if (/(?:^|\s)markdown(?:\s|$)/.test(cls)) {
      return hasAncestorMatch(e, function (a: any) {
        return getTag(a) === 'MODEL-RESPONSE'
      })
    }
    return false
  })
  var g4 = filterEls(allEls, function (e: any) {
    var roleAttr = getAttr(e, 'data-message-author-role').toLowerCase()
    var turnRole = getAttr(e, 'data-turn-role').toLowerCase()
    return roleAttr === 'model' || roleAttr === 'assistant' || turnRole === 'model'
  })
  var tier1 = g1.length > 0 ? g1 : g2.length > 0 ? g2 : g3.length > 0 ? g3 : g4
  if (tier1.length > 0) {
    var last = tier1[tier1.length - 1]
    var turn: any = last
    for (var mrAnc = last; mrAnc; mrAnc = getParent(mrAnc)) {
      var md = getAttr(mrAnc, 'data-test-id') || getAttr(mrAnc, 'data-testid')
      if (getTag(mrAnc) === 'MODEL-RESPONSE' || md === 'model-response') {
        turn = mrAnc
        break
      }
    }
    // The toolbar comes when a turn is written to its end. A turn that hands the work to sub-agents gets its toolbar as
    // well, but also a row that says how they are doing. Its text is no more than an opening: once they are done the page
    // begins another turn by itself, and the report is in there. A reply that was stopped says so and has no toolbar. A
    // turn that Gemini gives up gets a notice that says so, and may have a toolbar as well, and words.
    var handedOver = false
    var says: any = {}
    var partEls = deepElements(turn)
    for (var pai = 0; pai < partEls.length; pai += 1) {
      var partEl = partEls[pai]
      var partTag = getTag(partEl)
      var partDt = (getAttr(partEl, 'data-testid') || getAttr(partEl, 'data-test-id')).toLowerCase()
      if (partTag === 'REMY-SUBAGENTS-STATUS-ROW') handedOver = true
      var sign = ''
      if (partTag === 'RESPONSE-FAILURE-NOTICE') sign = 'gave_up'
      else if (saysStopped(partEl)) sign = 'stopped'
      else if (
        partTag === 'MESSAGE-ACTIONS' ||
        getAttr(partEl, 'role').toLowerCase() === 'toolbar' ||
        partDt === 'chat-response-action-bar' ||
        partDt === 'response-copy-button'
      ) {
        sign = 'written'
      }
      if (sign && isVisible(partEl)) says[sign] = true
    }
    var lastText = toMd(last)
    var ending: any = null
    if (!busy) {
      if (says.gave_up) ending = 'gave_up'
      else if (handedOver) ending = null
      else if (says.stopped) ending = 'stopped'
      // Without the notice an empty turn says nothing. One was seen in a research whose report came in the turn after it.
      else if (says.written && lastText) ending = 'written'
    }
    // In a turn without a word, what there is of the answer is in the one before.
    var text = lastText
    for (var ti = tier1.length - 2; ti >= 0 && !text; ti -= 1) text = toMd(tier1[ti])
    return {
      busy: busy,
      handedOver: handedOver,
      ending: ending,
      responseCount: tier1.length,
      text: text,
      source: 'selector',
    }
  }

  function isSidebarNode(el: any): boolean {
    if (!el) return false
    var t = getTag(el)
    if (t === 'BARD-SIDENAV' || t === 'SIDE-NAVIGATION' || t === 'NAV' || t === 'ASIDE') return true
    var r = getAttr(el, 'role').toLowerCase()
    if (r === 'navigation' || r === 'complementary') return true
    var dt = (getAttr(el, 'data-test-id') || getAttr(el, 'data-testid')).toLowerCase()
    if (
      dt === 'side-nav' ||
      dt === 'bard-sidenav' ||
      dt === 'chat-history' ||
      dt === 'conversation' ||
      dt === 'side-nav-close-button' ||
      dt === 'side-nav-sparkle-button' ||
      dt === 'new-chat-button' ||
      dt === 'actions-menu-button'
    ) {
      return true
    }
    return false
  }

  function isActionNode(el: any): boolean {
    if (!el) return false
    var t = getTag(el)
    var r = getAttr(el, 'role').toLowerCase()
    if (t === 'BUTTON' || r === 'button' || r === 'toolbar') return true
    var dt = getAttr(el, 'data-testid') || getAttr(el, 'data-test-id')
    if (dt && /(?:turn-actions|action-bar|copy-button|edit-button|actions-menu)$/i.test(dt)) return true
    return false
  }

  function isUserQueryNode(el: any): boolean {
    if (!el) return false
    return getAttr(el, 'data-test-id') === 'user-query' || getAttr(el, 'data-testid') === 'user-query'
  }

  function isExcluded(el: any): boolean {
    if (!el || el === mainScope) return true
    if (excludedTags[getTag(el)]) return true
    if (isActionNode(el) || isSidebarNode(el)) return true
    if (!isVisible(el)) return true
    var r = getAttr(el, 'role').toLowerCase()
    if (excludedRoles[r]) return true
    if (
      hasAncestorMatch(el, function (a: any) {
        var at = getTag(a)
        var ar = getAttr(a, 'role').toLowerCase()
        return Boolean(excludedTags[at] || excludedRoles[ar] || isActionNode(a) || isSidebarNode(a))
      })
    ) {
      return true
    }
    if (comp && (el === comp || containsDeep(el, comp) || containsDeep(comp, el))) return true
    if (compRoot && (el === compRoot || containsDeep(el, compRoot) || containsDeep(compRoot, el))) return true
    return false
  }

  function isResponseExcluded(el: any): boolean {
    if (isExcluded(el)) return true
    if (isUserQueryNode(el) || hasAncestorMatch(el, isUserQueryNode)) return true
    return false
  }

  var baseSigs = base && Array.isArray(base.prevBlockSignatures) ? base.prevBlockSignatures : []
  var baseSigMap: any = {}
  for (var bs = 0; bs < baseSigs.length; bs += 1) {
    baseSigMap[String(baseSigs[bs])] = 1
  }
  var promptNorm = base && typeof base.promptNorm === 'string' ? normText(base.promptNorm) : ''
  var promptFirst = base && typeof base.promptFirstLine === 'string' ? normText(base.promptFirstLine) : ''
  var promptLast = base && typeof base.promptLastLine === 'string' ? normText(base.promptLastLine) : ''
  var promptSnippet = base && typeof base.promptSnippet === 'string' ? normText(base.promptSnippet) : ''

  function matchesBaseSig(textNorm: any): boolean {
    if (!textNorm || baseSigs.length === 0) return false
    var sig = textNorm.slice(0, 120)
    return Boolean(baseSigMap[sig])
  }

  function isPromptEcho(textNorm: any): boolean {
    if (!promptNorm || !textNorm) return false
    if (textNorm === promptNorm) return true
    if (textNorm.length >= 12 && promptNorm.indexOf(textNorm) !== -1) return true
    return false
  }

  function containsPromptAnchor(textNorm: any): boolean {
    if (!textNorm) return false
    if (promptFirst && promptFirst.length >= 6 && textNorm.indexOf(promptFirst) !== -1) return true
    if (promptSnippet && promptSnippet.length >= 6 && textNorm.indexOf(promptSnippet) !== -1) return true
    if (promptNorm && textNorm === promptNorm) return true
    return false
  }

  var promptEl: any = null
  if (promptFirst || promptSnippet || promptNorm) {
    var bestBoth: any = null
    var bestSingle: any = null
    for (var pi = 0; pi < mainEls.length; pi += 1) {
      var pEl = mainEls[pi]
      if (isExcluded(pEl)) continue
      var pt = getText(pEl)
      if (!pt) continue
      if (promptNorm && promptNorm.length < 6) {
        if (pt === promptNorm) bestBoth = pEl
        continue
      }
      var hasFirst = Boolean(promptFirst && pt.indexOf(promptFirst) !== -1)
      var hasLast = Boolean(promptLast && pt.indexOf(promptLast) !== -1)
      var hasSnip = Boolean(promptSnippet && pt.indexOf(promptSnippet) !== -1)
      if (hasFirst && hasLast && promptFirst !== promptLast) {
        if (!bestBoth || containsDeep(bestBoth, pEl) || (!containsDeep(pEl, bestBoth) && pi > 0)) {
          bestBoth = pEl
        }
      } else if (hasFirst || hasSnip) {
        if (!bestSingle || containsDeep(bestSingle, pEl) || (!containsDeep(pEl, bestSingle) && pi > 0)) {
          bestSingle = pEl
        }
      }
    }
    promptEl = bestBoth || bestSingle
  }

  var extracted = ''
  if (promptEl) {
    var cur: any = promptEl
    var levels = 0
    while (cur && cur !== mainScope && levels < 20) {
      var parts: string[] = []
      var sib = cur.nextElementSibling || null
      while (sib) {
        if (!isResponseExcluded(sib)) {
          var sibNorm = getText(sib)
          if (sibNorm && !isPromptEcho(sibNorm) && !matchesBaseSig(sibNorm)) {
            var sibMd = toMd(sib)
            if (sibMd) parts.push(sibMd)
          }
        }
        sib = sib.nextElementSibling || null
      }
      if (parts.length > 0) {
        extracted = parts.join('\n\n').trim()
        break
      }
      cur = getParent(cur)
      levels += 1
    }
  }

  if (!extracted) {
    var newBlocks: any[] = []
    function collectNew(node: any): void {
      if (!node) return
      var kids = getElementChildren(node)
      for (var k = 0; k < kids.length; k += 1) {
        var ch = kids[k]
        if (!ch || excludedTags[getTag(ch)] || isActionNode(ch) || isUserQueryNode(ch) || isSidebarNode(ch)) continue
        if (!isVisible(ch)) continue
        var cr = getAttr(ch, 'role').toLowerCase()
        if (excludedRoles[cr]) continue
        var chText = getText(ch)
        if (!chText) continue
        var hasCompInside = Boolean((comp && (ch === comp || containsDeep(ch, comp))) || (compRoot && (ch === compRoot || containsDeep(ch, compRoot))))
        if (hasCompInside) {
          collectNew(ch)
          continue
        }
        if (matchesBaseSig(chText) || isPromptEcho(chText)) continue

        var chKids = getElementChildren(ch)
        var hasMixedChild = false
        for (var ck = 0; ck < chKids.length; ck += 1) {
          var sub = chKids[ck]
          var subText = getText(sub)
          if (!subText) continue
          if (matchesBaseSig(subText) || isPromptEcho(subText) || containsPromptAnchor(subText)) {
            hasMixedChild = true
            break
          }
        }
        if (hasMixedChild || containsPromptAnchor(chText)) {
          if (chKids.length > 0) collectNew(ch)
          continue
        }
        var hasExcludedDesc = false
        var chDesc = deepElements(ch)
        for (var cd2 = 0; cd2 < chDesc.length; cd2 += 1) {
          var dEl = chDesc[cd2]
          if (dEl === ch) continue
          var dTag = getTag(dEl)
          var dRole = getAttr(dEl, 'role').toLowerCase()
          if (dTag === 'NAV' || dTag === 'ASIDE' || dTag === 'HEADER' || dTag === 'FORM' || excludedRoles[dRole] || isSidebarNode(dEl)) {
            hasExcludedDesc = true
            break
          }
        }
        if (hasExcludedDesc && chKids.length > 0) {
          collectNew(ch)
          continue
        }
        newBlocks.push(ch)
      }
    }
    collectNew(mainScope)
    if (newBlocks.length > 0) {
      var mdParts: string[] = []
      for (var nb = 0; nb < newBlocks.length; nb += 1) {
        var md = toMd(newBlocks[nb])
        if (md) mdParts.push(md)
      }
      extracted = mdParts.join('\n\n').trim()
    }
  }

  var thinkingOnlyRe = /^(?:正在思考|思考中|思考过程|显示思路|正在生成|Thinking|Show thinking|Generating|Searching|Loading)[\s.…·]*$/i
  if (extracted && thinkingOnlyRe.test(normText(extracted))) {
    return {
      busy: true,
      responseCount: 0,
      text: '',
      source: 'structural',
    }
  }

  return {
    busy: busy,
    responseCount: extracted ? 1 : 0,
    text: extracted,
    source: 'structural',
  }
}

// Injected into the scripts via .toString(). Which conversation is open at this address: its number, '' at a new chat,
// and null at any other page.
export function readConversationNumber(href: string): string | null {
  const match = /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app(?:\/([^/?#]*))?(?:[?#]|$)/.exec(href)
  return match ? match[1] || '' : null
}

/**
 * Injected into the scripts via .toString(). Whether the page shows the conversation of this round: nothing else is read,
 * and nothing else is stopped. Its number tells, as soon as that is known. Until then its question has to be there.
 * Without `base` there is no sign yet that the round was sent, so it has no conversation.
 */
export function isOwnConversation(doc: any, conversation: string | null, base: any): boolean {
  if (!base) return false
  if (base.conversation) return conversation === base.conversation
  // The page shows a question line by line, and cuts a long one short, but not before the end of the snippet.
  const letters = (text: any) => String(text || '').replace(/[^\p{L}\p{N}]+/gu, '')
  const asked = letters(base.promptSnippet)
  const questions = Array.from(doc.querySelectorAll('user-query, [data-test-id="user-query"], [data-testid="user-query"]'))
  const places = questions.length > 0 ? questions : [doc.querySelector('main, [role="main"]') || doc.body]
  return asked !== '' && places.some((place: any) => letters(place.textContent).includes(asked))
}

export function buildWebPollScript(
  taskSpaceName: string,
  marker = RESULT_MARKER,
  baseline?: WebBaselineState | null,
  tab: WebTab = baseline ?? {},
): string {
  return `
const NAME = ${JSON.stringify(taskSpaceName)};
const MARKER = ${JSON.stringify(marker)};
const BASELINE = ${JSON.stringify(baseline ?? null)};

function emit(obj) {
  console.log(MARKER + JSON.stringify(obj));
}

try {
  const spaces = await listTaskSpaces();
  const entry = spaces.find((s) => s.name === NAME);
  if (!entry) {
    emit({ reachable: false, spaceMissing: true });
  } else {
    const task = ${buildTaskSpaceAcquireJs(false)};
    const page = task.page(${JSON.stringify(tab.pageLabel ?? 'p1')});
    const url = await page.evaluate(() => location.href);
    if (url.includes("accounts.google.com")) {
      emit({ reachable: true, needsLogin: true });
    } else {
      const state = await page.evaluate((base) => {
        const readNumber = ${readConversationNumber.toString()};
        const isOwn = ${isOwnConversation.toString()};
        // What another conversation says is no reply to this round, which goes on until its own can be seen again.
        if (!isOwn(document, readNumber(location.href), base)) return {};
        const extractFn = ${extractGeminiWebState.toString()};
        const serFn = ${serializeGeminiMessageElement.toString()};
        const { ending, text, responseCount, source } = extractFn(document, base, serFn);
        return { ending, responseText: text, responseCount, source, convUrl: location.href };
      }, BASELINE);
      emit({ reachable: true, ...state });
    }
  }
} catch (err) {
  emit({ reachable: false, error: err instanceof Error ? err.message : String(err) });
}
`.trim()
}
