;(function () {
  'use strict'
  if (typeof acquireVsCodeApi !== 'function') return
  var api = acquireVsCodeApi()
  document.addEventListener('click', function (event) {
    var target = event.target
    if (!target || typeof target.closest !== 'function') return
    var button = target.closest('button[data-action]')
    if (!button || button.disabled) return
    var message = { kind: button.getAttribute('data-action') }
    var command = button.getAttribute('data-command')
    if (command) message.command = command
    api.postMessage(message)
  })
})()
