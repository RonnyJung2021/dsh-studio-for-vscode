(function () {
  'use strict'

  var api = acquireVsCodeApi()
  var frame = document.getElementById('frame')
  var placeholder = document.getElementById('placeholder')
  var placeholderText = document.getElementById('placeholder-text')
  var toolbar = document.querySelector('.toolbar')
  var status = document.getElementById('status')
  var statusText = document.getElementById('status-text')

  var frameOrigin = null

  // Toolbar actions per phase: idle=start+logs, starting/stopping=stop+logs, ready=all, failed=restart+browser+logs.
  var VISIBLE = {
    idle: ['start', 'logs'],
    starting: ['stop', 'logs'],
    ready: ['reload', 'browser', 'restart', 'stop', 'logs'],
    failed: ['restart', 'browser', 'logs'],
    stopping: ['stop', 'logs'],
  }

  var buttons = Array.prototype.slice.call(document.querySelectorAll('.toolbar [data-action]'))

  buttons.forEach(function (button) {
    button.addEventListener('click', function () {
      var action = button.getAttribute('data-action')
      if (!action) return
      api.postMessage({ kind: 'action', action: action })
    })
  })

  function applyPhase(phase) {
    if (!toolbar || typeof phase !== 'string') return
    var visible = VISIBLE[phase] || []
    toolbar.setAttribute('data-phase', phase)
    buttons.forEach(function (button) {
      var action = button.getAttribute('data-action')
      button.hidden = visible.indexOf(action) < 0
      if (action === 'stop') button.disabled = phase === 'stopping'
      if (action === 'restart') button.disabled = phase === 'stopping'
    })
    // On failure hide the iframe so the placeholder card with its restart button is the only visible content.
    if (phase === 'failed' && frame && placeholder) {
      frame.classList.add('hidden')
      placeholder.classList.remove('hidden')
    }
  }

  function setStatus(text, tone, phase) {
    if (statusText && typeof text === 'string') statusText.textContent = text
    if (status && typeof tone === 'string') status.setAttribute('data-tone', tone)
    if (status && typeof text === 'string') status.setAttribute('title', 'DSH · ' + text)
    applyPhase(phase)
  }

  function setFrame(url) {
    if (typeof url !== 'string' || url === '') return
    var parsed
    try {
      parsed = new URL(url)
    } catch (error) {
      console.warn('[dsh-studio-for-vscode] iframe 地址无效：', url)
      return
    }
    frameOrigin = parsed.origin
    placeholder.classList.add('hidden')
    frame.classList.remove('hidden')
    frame.src = url
  }

  function setProgress(text) {
    if (!placeholderText) return
    if (typeof text === 'string' && text !== '') placeholderText.textContent = text
    if (frame.classList.contains('hidden')) placeholder.classList.remove('hidden')
  }

  function forwardToGuest(message) {
    if (frameOrigin === null) return
    var target = frame.contentWindow
    if (!target) return
    target.postMessage({ __dshStudioForVSCode: 1, dir: 'to-guest', m: message }, frameOrigin)
  }

  if (frame) {
    frame.addEventListener('load', function () {
      api.postMessage({ kind: 'frame-loaded' })
    })
  }

  // Page to shell: accept only iframe messages with the envelope; the shell does not parse m.
  window.addEventListener('message', function (event) {
    if (!frame || event.source !== frame.contentWindow) return
    var data = event.data
    if (!data || data.__dshStudioForVSCode !== 1) return
    api.postMessage({ kind: 'page', m: data.m })
  })

  // Extension to shell: frame, page, status and progress messages.
  window.addEventListener('message', function (event) {
    if (frame && event.source === frame.contentWindow) return
    var data = event.data
    if (!data || typeof data !== 'object' || data.__dshStudioForVSCode === 1) return
    switch (data.kind) {
      case 'frame':
        setFrame(data.url)
        break
      case 'page':
        forwardToGuest(data.m)
        break
      case 'status':
        setStatus(data.text, data.tone, data.phase)
        break
      case 'progress':
        setProgress(data.text)
        break
      default:
        break
    }
  })

  // Top-level paste (dispatched by the menu) goes through the host to a synthesized page paste.
  window.addEventListener('paste', function (event) {
    if (!frameOrigin) return
    var data = event.clipboardData
    if (!data) return
    var text = data.getData('text/plain') || ''
    var files = []
    var list = data.files || []
    for (var index = 0; index < list.length && index < 8; index += 1) {
      var file = list[index]
      if (file && file.size <= 12 * 1024 * 1024) files.push(file)
    }
    if (text === '' && files.length === 0) return
    event.preventDefault()
    readFiles(files, function (images) {
      api.postMessage({ kind: 'paste', text: text, images: images })
    })
  })

  function readFiles(files, done) {
    if (files.length === 0) {
      done([])
      return
    }
    var images = []
    var pending = files.length
    function finish() {
      pending -= 1
      if (pending === 0) done(images)
    }
    files.forEach(function (file) {
      var reader = new FileReader()
      reader.onload = function () {
        var result = String(reader.result || '')
        var comma = result.indexOf(',')
        var base64 = comma >= 0 ? result.slice(comma + 1) : ''
        if (base64 !== '') images.push({ mime: file.type || 'application/octet-stream', base64: base64 })
        finish()
      }
      reader.onerror = finish
      reader.readAsDataURL(file)
    })
  }

  applyPhase('idle')
  api.postMessage({ kind: 'ready' })
})()
