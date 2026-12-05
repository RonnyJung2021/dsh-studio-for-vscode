(function () {
  'use strict';

  var SOURCE = 'dsh-studio';
  var PACKAGE_ID = 'dsh-studio-for-jetbrains-page';
  var HELLO_TIMEOUT_MS = 15000;
  var REQUEST_TIMEOUT_MS = 10000;
  var INSERT_TIMEOUT_MS = 15000;
  var CAPABILITIES = ['session.current', 'session.create', 'session.select', 'reference.insert'];

  var seq = 0;
  var pending = new Map();
  var handlers = {};
  var clientCtx = null;
  var installed = false;
  var hostWaiter = null;


  function emit(message) {
    if (typeof window.__dshHostSend !== 'function') {
      throw { code: 'E_NOT_READY', message: 'host channel is not installed' };
    }
    window.__dshHostSend(JSON.stringify(message));
  }

  function request(method, params, timeoutMs) {
    var id = 'p-' + ++seq;
    var timeout = timeoutMs || REQUEST_TIMEOUT_MS;
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        pending.delete(id);
        reject({ code: 'E_TIMEOUT', message: 'no reply for ' + method });
      }, timeout);
      pending.set(id, {
        resolve: function (value) { clearTimeout(timer); resolve(value); },
        reject: function (error) { clearTimeout(timer); reject(error); }
      });
      emit({ k: 'req', id: id, method: method, params: params || {} });
    });
  }

  function ok(id, result) {
    emit({ k: 'res', id: id, result: result === undefined || result === null ? {} : result });
  }

  function bad(id, code, message) {
    emit({ k: 'res', id: id, error: { code: code, message: message } });
  }

  window.__dshPageReceive = function (json) {
    var message;
    try {
      message = JSON.parse(json);
    } catch (e) {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.k === 'res') {
      var entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(message.error);
      else entry.resolve(message.result);
      return;
    }
    if (message.k === 'req') {
      var handler = handlers[message.method];
      if (typeof handler !== 'function') {
        bad(message.id, 'E_UNKNOWN_METHOD', 'the page does not implement ' + message.method);
        return;
      }
      Promise.resolve()
        .then(function () { return handler(message.params || {}); })
        .then(function (result) { ok(message.id, result); })
        .catch(function (error) {
          bad(
            message.id,
            (error && error.code) || 'E_INTERNAL',
            (error && error.message) || 'the page call failed'
          );
        });
    }
  };


  function get(name) {
    if (!clientCtx || typeof clientCtx.get !== 'function') return undefined;
    try {
      return clientCtx.get(name);
    } catch (e) {
      return undefined;
    }
  }

  function currentSessionId() {
    var sessions = get('sessions');
    if (!sessions) return null;
    var list = sessions.list.getSnapshot();
    for (var i = 0; i < list.ids.length; i += 1) {
      var summary = list.byId[list.ids[i]];
      if (summary && summary.retainedBy && summary.retainedBy.mainView > 0) return list.ids[i];
    }
    return null;
  }

  function workspaceIdFor(projectPath) {
    var workspaces = get('workspaces');
    if (!workspaces || !projectPath) return null;
    var items = workspaces.list.getSnapshot().items || [];
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i];
      if (item.path === projectPath || item.cwd === projectPath) return item.workspaceId;
      if (trimSlash(item.path) === trimSlash(projectPath)) return item.workspaceId;
    }
    return null;
  }

  function normalizePath(value) {
    var path = String(value || '').replace(/\\/g, '/');
    if (/^[a-z]:\//i.test(path)) path = path.charAt(0).toUpperCase() + path.slice(1);
    return path;
  }

  function trimSlash(value) {
    return normalizePath(value).replace(/\/+$/, '');
  }


  function modelForm(target) {
    var path = normalizePath(target.path);
    if (target.kind === 'folder') return path.charAt(path.length - 1) === '/'
      ? path
      : path + '/';
    if (target.kind === 'range') {
      return path + ':' + target.startLine + '-' + target.endLine;
    }
    return path;
  }

  function labelOf(target) {
    var path = trimSlash(target.path);
    var base = path.slice(path.lastIndexOf('/') + 1);
    if (target.kind === 'range') return base + ':' + target.startLine + '-' + target.endLine;
    if (target.kind === 'folder') return base + '/';
    return base;
  }

  function chipOf(target, model) {
    return {
      source: SOURCE,
      ref: model,
      label: labelOf(target),
      appearance: target.kind === 'folder' ? 'folder' : 'file',
      clipboardText: model
    };
  }

  function isInsertionSpan(value) {
    return !!value &&
      typeof value.start === 'number' && Number.isInteger(value.start) && value.start >= 0 &&
      typeof value.end === 'number' && Number.isInteger(value.end) && value.end >= value.start &&
      typeof value.draftRev === 'number' && Number.isInteger(value.draftRev);
  }

  function capturedInsertionSpan(input) {
    var actions = input.actions;
    if (!actions || typeof actions.captureInsertion !== 'function') return null;
    try {
      var captured = actions.captureInsertion();
      if (!isInsertionSpan(captured)) return null;
      return { start: captured.end, end: captured.end, draftRev: captured.draftRev };
    } catch (e) {
      return null;
    }
  }

  function draftEndSpan(input) {
    var snapshot = input.state.getSnapshot();
    var draft = snapshot && typeof snapshot.draft === 'string' ? snapshot.draft : '';
    var at = draft.length;
    var occurrences = snapshot && Array.isArray(snapshot.occurrences) ? snapshot.occurrences : [];
    for (var i = 0; i < occurrences.length; i += 1) {
      var length = occurrences[i] && typeof occurrences[i].length === 'number' ? occurrences[i].length : 1;
      if (length > 1) at -= length - 1;
    }
    if (at < 0) at = 0;
    return { start: at, end: at, draftRev: snapshot && snapshot.draftRev };
  }

  function insertOne(sessionId, target) {
    var sessions = get('sessions');
    var conversation = get('conversation');
    if (!sessions || !conversation) {
      return Promise.reject({ code: 'E_NOT_READY', message: 'sessions or conversation is not ready' });
    }
    var model = modelForm(target);
    return sessions.using(sessionId, { source: SOURCE }, function (reference) {
      var input = conversation.input.for(reference.binding.ctx);
      var chip = chipOf(target, model);
      var captured = capturedInsertionSpan(input);
      if (captured) {
        try {
          if (input.insertReference(chip, captured)) return true;
        } catch (e) {
        }
      }
      for (var attempt = 0; attempt < 2; attempt += 1) {
        try {
          if (input.insertReference(chip, draftEndSpan(input))) return true;
        } catch (e) {
        }
      }
      return false;
    });
  }

  function registerSource() {
    var triggers = get('inputTriggers');
    if (!triggers) return false;
    try {
      var unregister = triggers.registerSource({
        trigger: '@',
        name: SOURCE,
        order: 100,
        showGroupTitle: false,
        candidates: function () { return Promise.resolve([]); },
        onPick: function () { return undefined; },
        codec: {
          clipboardText: function (ref) { return ref; },
          serialize: function (ref) { return Promise.resolve(ref); }
        }
      });
      if (clientCtx && typeof clientCtx.effect === 'function' && typeof unregister === 'function') {
        clientCtx.effect(function () { return unregister; });
      }
      return true;
    } catch (e) {
      return true;
    }
  }


  handlers['session.current'] = function () {
    return { sessionId: currentSessionId() };
  };

  handlers['session.create'] = function (params) {
    var sessions = get('sessions');
    if (!sessions) throw { code: 'E_NOT_READY', message: 'sessions is not ready' };
    var projectPath = params && typeof params.projectPath === 'string' ? params.projectPath : null;
    var workspaceId = workspaceIdFor(projectPath);
    var created = workspaceId
      ? sessions.create({ workspaceId: workspaceId })
      : projectPath
        ? sessions.create({ cwd: projectPath })
        : sessions.create({});
    return Promise.resolve(created).then(function (value) {
      var sessionId = typeof value === 'string'
        ? value
        : value && typeof value.sessionId === 'string'
          ? value.sessionId
          : null;
      if (!sessionId) throw { code: 'E_INTERNAL', message: 'the engine did not return a session id' };
      return { sessionId: sessionId };
    });
  };

  handlers['session.select'] = function (params) {
    var sessionId = params && typeof params.sessionId === 'string' ? params.sessionId : '';
    if (!sessionId) throw { code: 'E_INVALID_PARAMS', message: 'sessionId is required' };
    var uiWorkspace = get('uiWorkspace');
    if (!uiWorkspace) throw { code: 'E_NOT_READY', message: 'uiWorkspace is not ready' };
    uiWorkspace.openSession(sessionId);
    return {};
  };

  handlers['reference.insert'] = function (params) {
    var sessionId = params && typeof params.sessionId === 'string' ? params.sessionId : '';
    if (!sessionId) throw { code: 'E_INVALID_PARAMS', message: 'sessionId is required' };
    var targets = params && Array.isArray(params.targets) ? params.targets : [];
    var added = 0;
    var skipped = 0;
    return targets.reduce(function (chain, target) {
      return chain.then(function () {
        return insertOne(sessionId, target).then(
          function (inserted) {
            if (inserted) added += 1;
            else skipped += 1;
          },
          function (error) {
            skipped += 1;
            console.warn('[dsh-studio] insert skipped:', error && error.message);
          }
        );
      });
    }, Promise.resolve()).then(function () {
      return { added: added, skipped: skipped };
    });
  };


  function decodeAddress(address, options) {
    var prefix = 'dsh-resource://file/';
    if (typeof address !== 'string' || address.indexOf(prefix) !== 0) return null;
    var segments = address.slice(prefix.length).split('/');
    if (segments.length < 3 || segments[0] !== 'session') return null;
    var sessionId = decodeSegment(segments[1]);
    var path = normalizePath(segments.slice(2).map(decodeSegment).join('/'));
    if (!path || path.charAt(path.length - 1) === '/') return null;
    var absolute = path;
    if (!(path.charAt(0) === '/' || /^[A-Za-z]:\//.test(path))) {
      var sessions = get('sessions');
      var cwd = sessions && sessions.list.getSnapshot().byId[sessionId]
        ? sessions.list.getSnapshot().byId[sessionId].cwd
        : null;
      if (!cwd) return null;
      absolute = trimSlash(cwd) + '/' + path.replace(/^\/+/, '');
    }
    absolute = normalizePath(absolute);
    var line = options && options.params && typeof options.params.line === 'number' && options.params.line >= 1
      ? Math.floor(options.params.line)
      : null;
    var result = { path: absolute };
    if (line !== null) result.line = line;
    return result;
  }

  function decodeSegment(segment) {
    try {
      return decodeURIComponent(segment);
    } catch (e) {
      return segment;
    }
  }


  var pinnedWorkspaceId = null;
  var workspaceObserver = null;

  function projectPath() {
    return typeof window.__dshStudioProject === 'string' && window.__dshStudioProject !== ''
      ? window.__dshStudioProject
      : null;
  }

  function workspaceIdOfSession(sessionId) {
    var workspaces = get('workspaces');
    if (!workspaces || !sessionId) return null;
    var items = workspaces.list.getSnapshot().items || [];
    for (var i = 0; i < items.length; i += 1) {
      var owned = items[i].sessionIds || [];
      if (owned.indexOf(sessionId) >= 0) return items[i].workspaceId;
    }
    return null;
  }

  function hideForeignWorkspaceRows() {
    if (!pinnedWorkspaceId) return 0;
    var hidden = 0;
    var rows = document.querySelectorAll('[data-row-key]');
    var hide = false;
    for (var i = 0; i < rows.length; i += 1) {
      var key = rows[i].getAttribute('data-row-key') || '';
      if (key.indexOf('workspace:') === 0) {
        hide = key !== 'workspace:' + pinnedWorkspaceId;
      } else if (key.indexOf('session:') !== 0) {
        hide = false;
      }
      rows[i].style.display = hide ? 'none' : '';
      if (hide) hidden += 1;
    }
    return hidden;
  }

  function disableWorkspaceControls() {
    var applied = [];
    var header = document.querySelector('[data-sidebar-workspace-header]');
    if (header) {
      var buttons = header.querySelectorAll('button');
      var add = buttons.length ? buttons[buttons.length - 1] : null;
      if (add && !add.__dshStudioGrayed) {
        add.__dshStudioGrayed = true;
        add.style.opacity = '0.4';
        add.style.pointerEvents = 'none';
        add.style.cursor = 'default';
        add.setAttribute('aria-disabled', 'true');
        add.tabIndex = -1;
        applied.push('add');
      }
    }
    var pill = document.querySelector('button[aria-haspopup="menu"][class*="_workspace"]');
    if (pill && !pill.__dshStudioDisabled) {
      pill.__dshStudioDisabled = true;
      pill.style.opacity = '0.4';
      pill.style.pointerEvents = 'none';
      pill.style.cursor = 'default';
      pill.setAttribute('aria-disabled', 'true');
      pill.tabIndex = -1;
      applied.push('pill');
    }
    return applied.length ? applied.join('+') : 'none';
  }

  function applyWorkspaceUi() {
    try { hideForeignWorkspaceRows(); } catch (e) { }
    try { disableWorkspaceControls(); } catch (e) { }
  }

  function watchWorkspaceUi() {
    if (workspaceObserver) return;
    var scheduled = false;
    workspaceObserver = new MutationObserver(function () {
      if (scheduled) return;
      scheduled = true;
      setTimeout(function () {
        scheduled = false;
        applyWorkspaceUi();
      }, 250);
    });
    workspaceObserver.observe(document.body, { childList: true, subtree: true });
    applyWorkspaceUi();
  }

  function pinWorkspace(attempt) {
    var path = projectPath();
    if (!path) return;
    var workspaces = get('workspaces');
    var uiWorkspace = get('uiWorkspace');
    if (!workspaces || !uiWorkspace) {
      if (attempt < 40) setTimeout(function () { pinWorkspace(attempt + 1); }, 500);
      return;
    }
    workspaces.create({ path: path }).then(function (workspace) {
      pinnedWorkspaceId = workspace && workspace.workspaceId ? workspace.workspaceId : null;
      if (!pinnedWorkspaceId) return;
      console.info('[dsh-studio] workspace pinned to ' + pinnedWorkspaceId);
      watchWorkspaceUi();
      var current = currentSessionId();
      if (current && workspaceIdOfSession(current) === pinnedWorkspaceId) return;
      try {
        uiWorkspace.openWorkspace(pinnedWorkspaceId);
      } catch (e) {
        console.warn('[dsh-studio] workspace pin failed:', e);
      }
    }, function (error) {
      console.warn('[dsh-studio] workspace create failed:', error && error.message);
    });
  }

  function installFileOpen(attempt) {
    var sidebarRight = get('sidebarRight');
    if (!sidebarRight || typeof sidebarRight.openResource !== 'function') {
      if (attempt < 5) {
        setTimeout(function () { installFileOpen(attempt + 1); }, 500);
      } else {
        console.info('[dsh-studio] sidebarRight stayed unavailable; file links fall back to the page preview');
      }
      return;
    }
    if (sidebarRight.openResource.__dshStudioWrapped) return;
    var original = sidebarRight.openResource;
    var wrapped = function (address, options) {
      var params = decodeAddress(address, options);
      if (!params) {
        return original.call(this, address, options);
      }
      var self = this;
      var fallback = function () {
        try {
          original.call(self, address, options);
        } catch (e) {
          console.warn('[dsh-studio] preview fallback failed:', e);
        }
      };
      try {
        request('editor.openFile', params, REQUEST_TIMEOUT_MS).then(null, fallback);
      } catch (e) {
        fallback();
      }
      return undefined;
    };
    wrapped.__dshStudioWrapped = true;
    sidebarRight.openResource = wrapped;
    if (clientCtx && typeof clientCtx.effect === 'function') {
      clientCtx.effect(function () {
        return function () {
          if (sidebarRight.openResource === wrapped) sidebarRight.openResource = original;
        };
      });
    }
  }

  function isHttp(value) {
    return typeof value === 'string' && (value.indexOf('http://') === 0 || value.indexOf('https://') === 0);
  }

  function openExternal(url) {
    if (!isHttp(url)) return;
    request('editor.openUrl', { url: url }, REQUEST_TIMEOUT_MS).then(null, function (error) {
      if (error && error.code !== 'E_DENIED') {
        console.warn('[dsh-studio] openUrl failed:', error.code, error.message);
      }
    });
  }

  function installExternalLinks() {
    var originalOpen = window.open;
    var wrappedOpen = function (url, target, features) {
      var href = typeof url === 'string' ? url : url && url.toString ? url.toString() : '';
      if (isHttp(href)) {
        openExternal(href);
        return null;
      }
      return originalOpen.call(window, url, target, features);
    };
    window.open = wrappedOpen;

    var onClick = function (event) {
      if (!(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
      if (event.defaultPrevented || event.button !== 0) return;
      var node = event.target;
      while (node && node !== document && !(node.tagName && node.tagName.toLowerCase() === 'a')) {
        node = node.parentNode;
      }
      if (!node || !node.getAttribute) return;
      var href = node.getAttribute('href');
      if (!isHttp(href)) return;
      event.preventDefault();
      event.stopPropagation();
      openExternal(href);
    };
    document.addEventListener('click', onClick, true);

    if (clientCtx && typeof clientCtx.effect === 'function') {
      clientCtx.effect(function () {
        return function () {
          window.open = originalOpen;
          document.removeEventListener('click', onClick, true);
        };
      });
    }
  }


  function hello() {
    emit({ k: 'hello', capabilities: CAPABILITIES });
    console.info('[dsh-studio] hello capabilities=' + CAPABILITIES.length);
  }

  function tryInstall() {
    if (installed) return true;
    if (!clientCtx) return false;
    if (typeof window.__dshHostSend !== 'function') return false;
    installed = true;

    try { registerSource(); } catch (e) { console.warn('[dsh-studio] registerSource failed:', e); }
    try { installFileOpen(0); } catch (e) { console.warn('[dsh-studio] file links takeover failed:', e); }
    try { installExternalLinks(); } catch (e) { console.warn('[dsh-studio] external links takeover failed:', e); }
    try { pinWorkspace(0); } catch (e) { console.warn('[dsh-studio] workspace pin failed:', e); }
    try { hello(); } catch (e) { console.warn('[dsh-studio] hello failed:', e); }
    return true;
  }

  function waitHost() {
    var started = Date.now();
    if (hostWaiter !== null) return;
    hostWaiter = setInterval(function () {
      if (tryInstall()) {
        clearInterval(hostWaiter);
        hostWaiter = null;
        return;
      }
      if (Date.now() - started > HELLO_TIMEOUT_MS) {
        clearInterval(hostWaiter);
        hostWaiter = null;
        console.warn('[dsh-studio] host channel did not show up within 15s; the plugin stays inactive');
      }
    }, 100);
  }

  function install(ctx) {
    if (typeof window.__dshHostSend !== 'function') {
      clientCtx = ctx || null;
      waitHost();
      return;
    }
    clientCtx = ctx || null;
    tryInstall();
  }

  if (typeof window !== 'undefined' && window.__ModuleLoader__ !== undefined) {
    window.__ModuleLoader__.load({
      id: PACKAGE_ID,
      factory: function () {
        return { apply: install };
      }
    });
  }
  waitHost();
})();
