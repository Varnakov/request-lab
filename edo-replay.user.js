// ==UserScript==
// @name         Лаборатория запросов
// @namespace    roseltorg.tech
// @version      1.4.4
// @description  Перехват GraphQL и API и повтор с изменёнными параметрами в текущей сессии
// @match        https://*.roseltorg.tech/*
// @updateURL    https://raw.githubusercontent.com/Varnakov/request-lab/main/edo-replay.user.js
// @downloadURL  https://raw.githubusercontent.com/Varnakov/request-lab/main/edo-replay.user.js
// @run-at       document-start
// @inject-into  page
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  "use strict";

  var forceRemote = window.__EDO_LAB_FORCE__;
  try {
    if (!forceRemote && localStorage.getItem("edo-lab-skip-packaged") === "1") return;
  } catch (e) {}

  if (window.__EDO_REQUEST_LAB__) return;
  window.__EDO_REQUEST_LAB__ = "1.4.4";

  var STORE_KEY = "edo-request-lab-v1";
  var HOST_STORE = "edo-request-lab-hosts";
  var HOST_COOKIE = "edo_lab_hosts";
  var PREF_STORE = "edo-request-lab-prefs";
  var MAX_ITEMS = 40;
  var PAGE_TEXT_CAP = 150000;
  var REPLAY_BYTE_CAP = 8 * 1024 * 1024;
  var SKIP_HEADERS = {
    "accept-encoding": 1,
    connection: 1,
    "content-length": 1,
    cookie: 1,
    host: 1,
    origin: 1,
    referer: 1,
    "user-agent": 1,
    "sec-fetch-dest": 1,
    "sec-fetch-mode": 1,
    "sec-fetch-site": 1,
    "sec-ch-ua": 1,
    "sec-ch-ua-mobile": 1,
    "sec-ch-ua-platform": 1,
    "sec-ch-ua-full-version-list": 1,
    priority: 1,
    dnt: 1,
    "upgrade-insecure-requests": 1
  };

  var origFetch = window.fetch ? window.fetch.bind(window) : null;
  var origOpen = XMLHttpRequest.prototype.open;
  var origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  var origSend = XMLHttpRequest.prototype.send;

  var seq = Date.now();
  var state = {
    items: [],
    selectedId: null,
    capture: true,
    sitesOn: true,
    hosts: [],
    hostsKnown: false,
    hostsDirty: false,
    settingsOpen: false,
    acceptHostPush: true,
    open: false,
    runMode: "new",
    respTab: "replay",
    sending: false,
    ui: null
  };

  function nextId() {
    seq += 1;
    return String(seq);
  }

  function clip(text, max) {
    text = text == null ? "" : String(text);
    if (text.length <= max) return text;
    return text.slice(0, max) + "\n\n... обрезано, дальше " + (text.length - max) + " символов";
  }

  function tryParse(text) {
    if (!text || typeof text !== "string") return null;
    try {
      var value = JSON.parse(text);
      if (!value || typeof value !== "object") return null;
      return value;
    } catch (e) {
      return null;
    }
  }

  function isGraphql(payload) {
    return !!(
      payload &&
      !Array.isArray(payload) &&
      typeof payload.query === "string" &&
      payload.variables &&
      typeof payload.variables === "object" &&
      !Array.isArray(payload.variables)
    );
  }

  function cloneJson(value) {
    if (value == null) return value;
    return JSON.parse(JSON.stringify(value));
  }

  function ruCount(n, one, few, many) {
    var n10 = n % 10;
    var n100 = n % 100;
    if (n10 === 1 && n100 !== 11) return n + " " + one;
    if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return n + " " + few;
    return n + " " + many;
  }

  function summarizePayload(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "";
    var src = payload.variables && typeof payload.variables === "object" && !Array.isArray(payload.variables)
      ? payload.variables
      : payload;
    var bits = [];
    if (Array.isArray(src.status)) {
      if (src.status.length > 3) bits.push(ruCount(src.status.length, "статус", "статуса", "статусов"));
      else if (src.status.length) bits.push(src.status.join(", "));
    }
    if (Array.isArray(src.filters)) {
      var fields = src.filters.map(function (f) { return f && f.field; }).filter(Boolean);
      if (fields.length) bits.push(fields.join(", "));
    }
    if (src.paginationLimit != null) bits.push("limit " + src.paginationLimit);
    else if (src.pagination && src.pagination.limit != null) bits.push("limit " + src.pagination.limit);
    return bits.join(" · ");
  }

  function pathOf(url) {
    try {
      return new URL(url, location.href).pathname;
    } catch (e) {
      return String(url || "");
    }
  }

  function titleOf(item) {
    var payload = item.capturedPayload || item.payload;
    if (payload && payload.operationName) return String(payload.operationName);
    try {
      var parts = new URL(item.url, location.href).pathname.split("/").filter(Boolean);
      return parts.slice(-2).join("/") || item.method;
    } catch (e2) {
      return item.method || "запрос";
    }
  }

  function interesting(rawUrl) {
    var url;
    try {
      url = new URL(rawUrl, location.href);
    } catch (e) {
      return false;
    }
    if (url.origin !== location.origin) return false;
    var path = url.pathname;
    return path === "/graphql" || path === "/graphql/" || path.indexOf("/api/") === 0;
  }

function skippedHeader(name) {
  return !!SKIP_HEADERS[String(name || "").toLowerCase()];
}

function publicHeaders(headers) {
  var out = {};
  Object.keys(headers || {}).forEach(function (name) {
    if (!skippedHeader(name)) out[name] = headers[name];
  });
  return out;
}

  function headersToText(headers) {
    var lines = [];
    Object.keys(headers || {}).forEach(function (name) {
      if (skippedHeader(name)) return;
      lines.push(name + ": " + headers[name]);
    });
    return lines.join("\n");
  }

  function textToHeaders(text) {
    var out = {};
    String(text || "").split(/\r?\n/).forEach(function (line) {
      var trimmed = line.trim();
      if (!trimmed) return;
      var index = trimmed.indexOf(":");
      if (index < 1) return;
      var name = trimmed.slice(0, index).trim();
      var value = trimmed.slice(index + 1).trim();
      if (!name || skippedHeader(name)) return;
      out[name] = value;
    });
    return out;
  }

  function headerRecord(source) {
    var out = {};
    if (!source) return out;
    var takePair = function (name, value) {
      if (name == null) return;
      out[String(name).toLowerCase()] = value == null ? "" : String(value);
    };
    try {
      if (typeof Headers !== "undefined" && source instanceof Headers) {
        source.forEach(function (value, name) { takePair(name, value); });
        return out;
      }
    } catch (e) { /* Headers may be cross-realm */ }
    if (Array.isArray(source)) {
      source.forEach(function (pair) {
        if (pair && pair.length >= 2) takePair(pair[0], pair[1]);
      });
      return out;
    }
    if (typeof source === "object") {
      Object.keys(source).forEach(function (name) { takePair(name, source[name]); });
    }
    return out;
  }

  function collectHeaders(input, init) {
    var out = {};
    if (typeof Request !== "undefined" && input instanceof Request) {
      Object.assign(out, headerRecord(input.headers));
    }
    if (init && init.headers) Object.assign(out, headerRecord(init.headers));
    return out;
  }

  function fileNameFromDisposition(disposition, fallback) {
    if (!disposition) return fallback;
    var star = /filename\*\s*=\s*[^']*''([^;]+)/i.exec(disposition);
    if (star) {
      try { return decodeURIComponent(star[1].trim()); } catch (e) { return star[1].trim(); }
    }
    var plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i.exec(disposition);
    if (plain) return (plain[1] || plain[2] || fallback).trim();
    return fallback;
  }

  function safeName(name) {
    return String(name || "response.txt").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 120);
  }

  function prettyIfJson(text) {
    var parsed = tryParse(text);
    if (!parsed) return text == null ? "" : String(text);
    try { return JSON.stringify(parsed, null, 2); } catch (e) { return String(text); }
  }

  function findListShape(node, depth) {
    if (!node || typeof node !== "object" || depth > 6) return null;
    if (!Array.isArray(node) && typeof node.total === "number" && Array.isArray(node.items)) {
      return { total: node.total, shown: node.items.length };
    }
    if (Array.isArray(node)) return null;
    var keys = Object.keys(node);
    for (var i = 0; i < keys.length; i += 1) {
      var found = findListShape(node[keys[i]], depth + 1);
      if (found) return found;
    }
    return null;
  }

  function csvRowCount(text) {
    var cleaned = String(text || "").replace(/^\uFEFF/, "");
    var lines = cleaned.split(/\r?\n/).filter(function (line) { return line.trim() !== ""; });
    if (lines.length <= 1) return 0;
    return lines.length - 1;
  }

  function shortenText(text, max) {
    var value = String(text || "").replace(/\s+/g, " ").trim();
    if (value.length <= max) return value;
    return value.slice(0, max - 3) + "...";
  }

  function summarizeAnswer(text, headers, ms) {
    var contentType = "";
    if (headers) contentType = headers["content-type"] || headers["Content-Type"] || "";
    var bits = [];
    var time = ms == null ? "" : ms + " мс";
    var parsed = null;
    var jsonLike = /json|graphql/i.test(contentType) || /^\s*[\[{]/.test(text || "");
    if (jsonLike) {
      try { parsed = JSON.parse(text); } catch (e) { parsed = null; }
    }
    if (parsed && typeof parsed === "object") {
      var errors = Array.isArray(parsed.errors) ? parsed.errors : [];
      if (errors.length) {
        var message = errors[0] && (errors[0].message || errors[0]);
        bits.push(errors.length === 1
          ? "Ошибка GraphQL: " + shortenText(message, 140)
          : ruCount(errors.length, "ошибка GraphQL", "ошибки GraphQL", "ошибок GraphQL") + ": " + shortenText(message, 100));
      } else if (parsed.error && parsed.error.message) {
        bits.push("Ошибка: " + shortenText(parsed.error.message, 140));
      }
      var list = findListShape(parsed, 0);
      if (list) {
        bits.push("всего " + list.total);
        bits.push("в ответе " + list.shown);
      }
    } else if (/csv/i.test(contentType) || (!jsonLike && /\n/.test(text || "") && /,|;/.test(text || ""))) {
      bits.push("CSV");
      bits.push(ruCount(csvRowCount(text), "строка", "строки", "строк"));
    }
    if (time) bits.push(time);
    return bits.join(" · ");
  }

  function displayBody(text, contentType) {
    if (!text) return "";
    var asJson = /json|graphql/i.test(contentType || "") || /^\s*[\[{]/.test(text);
    if (asJson) {
      try { return JSON.stringify(JSON.parse(text), null, 2); } catch (e) { /* show raw */ }
    }
    if (text.length > 100000) {
      return text.slice(0, 100000) + "\n\n... в окне обрезано. Файл скачивается целиком.";
    }
    return text;
  }

  function findItem(id) {
    for (var i = 0; i < state.items.length; i += 1) {
      if (state.items[i].id === id) return state.items[i];
    }
    return null;
  }

  function currentItem() {
    return findItem(state.selectedId);
  }

  function persist() {
    try {
      var data = state.items.map(function (item) {
        return {
          id: item.id,
          method: item.method,
          url: item.url,
          headers: item.headers,
          capturedBody: item.capturedBody,
          status: item.status,
          ms: item.ms,
          view: item.view,
          dirty: item.dirty,
          draft: item.draft
        };
      });
      sessionStorage.setItem(STORE_KEY, JSON.stringify(data));
    } catch (e) { /* private mode or quota */ }
  }

  function statusClass(status) {
    if (status == null) return "wait";
    if (status >= 200 && status < 300) return "ok";
    if (status === 0) return "err";
    return "err";
  }

function addItem(item) {
  state.items.unshift(item);
  if (state.items.length > MAX_ITEMS) state.items.length = MAX_ITEMS;
  var selected = currentItem();
  var follow = !selected || (!state.open && !selected.dirty);
  if (follow) state.selectedId = item.id;
    if (state.ui) {
      state.ui.count.textContent = String(state.items.length);
      renderList();
      if (follow) loadEditor(item);
    }
    persist();
  }

function applyCapturedBody(item, text, silent) {
  item.capturedBody = text || "";
  item.capturedPayload = tryParse(item.capturedBody);
  item.payload = item.capturedPayload ? cloneJson(item.capturedPayload) : null;
  item.view = isGraphql(item.capturedPayload) ? "vars" : "full";
  item.summary = summarizePayload(item.capturedPayload);
  item.bodyReady = true;
  if (silent) return;
  persist();
    if (!state.ui) return;
    renderList();
    if (state.selectedId === item.id && !item.dirty) loadEditor(item);
  }

  function makeItem(method, url, headers) {
    return {
      id: nextId(),
      method: method,
      url: url,
      headers: publicHeaders(headers),
      capturedBody: null,
      capturedPayload: null,
      payload: null,
      view: "full",
      summary: "",
      bodyReady: false,
      dirty: false,
      draft: null,
      status: null,
      ms: null,
      pageText: "",
      pageHeaders: {},
      pageError: "",
      replay: null
    };
  }

  function readBody(body) {
    if (body == null) return Promise.resolve("");
    if (typeof body === "string") return Promise.resolve(body);
    if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
      return Promise.resolve(body.toString());
    }
    if (typeof Blob !== "undefined" && body instanceof Blob) return body.text();
    if (body instanceof ArrayBuffer) return Promise.resolve(new TextDecoder("utf-8").decode(body));
    if (ArrayBuffer.isView(body)) return Promise.resolve(new TextDecoder("utf-8").decode(body.buffer));
    if (typeof FormData !== "undefined" && body instanceof FormData) {
      var lines = [];
      body.forEach(function (value, key) {
        lines.push(key + "=" + (typeof value === "string" ? value : "[файл]"));
      });
      return Promise.resolve(lines.join("\n"));
    }
    if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
      return Promise.resolve("[поток, тело не скопировано]");
    }
    try { return Promise.resolve(String(body)); } catch (e) { return Promise.resolve(""); }
  }

  function takeBody(input, init) {
    if (init && init.body != null) return readBody(init.body);
    if (typeof Request !== "undefined" && input instanceof Request) {
      try { return input.clone().text(); } catch (e) { return Promise.resolve(""); }
    }
    return Promise.resolve("");
  }

  function cookieValue(name) {
    var parts = document.cookie ? document.cookie.split(/; */) : [];
    var prefix = name + "=";
    for (var i = 0; i < parts.length; i += 1) {
      if (parts[i].indexOf(prefix) === 0) return parts[i].slice(prefix.length);
    }
    return null;
  }

  function classifyHost(line) {
    var text = String(line || "").trim().toLowerCase();
    if (!text) return { empty: true };
    text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
    text = text.split(/[/?#]/)[0];
    if (text.indexOf("@") !== -1) text = text.split("@").pop();
    if (text.indexOf(":") !== -1) text = text.split(":")[0];
    text = text.replace(/\.$/, "");
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(text)) {
      return { invalid: String(line).trim() };
    }
    if (text !== "roseltorg.tech" && text.slice(-15) !== ".roseltorg.tech") return { foreign: text };
    return { host: text };
  }

  function uniqueHosts(lines) {
    var hosts = [];
    var invalid = [];
    var foreign = [];
    lines.forEach(function (line) {
      var item = classifyHost(line);
      if (item.empty) return;
      if (item.invalid) { invalid.push(item.invalid); return; }
      if (item.foreign) { foreign.push(item.foreign); return; }
      if (hosts.indexOf(item.host) === -1) hosts.push(item.host);
    });
    return { hosts: hosts, invalid: invalid, foreign: foreign };
  }

  function parseHostBlob(raw) {
    if (raw == null) return [];
    var text = String(raw);
    try { text = decodeURIComponent(text); } catch (e) {}
    if (!text.trim()) return [];
    return uniqueHosts(text.split(/[\n|]+/)).hosts;
  }

  function readSyncHosts() {
    var sawLocal = false;
    var local = null;
    try {
      var raw = localStorage.getItem(HOST_STORE);
      if (raw !== null) {
        sawLocal = true;
        if (String(raw).trim() !== "") local = parseHostBlob(raw);
      }
    } catch (e) {}
    if (local && local.length) return local;
    var cookie = cookieValue(HOST_COOKIE);
    if (cookie !== null && String(cookie).trim() !== "") return parseHostBlob(cookie);
    if (sawLocal || cookie === "") return [];
    return null;
  }

  function readPrefs() {
    try {
      var raw = localStorage.getItem(PREF_STORE);
      if (!raw) return { capture: true, runMode: "new" };
      var data = JSON.parse(raw);
      return {
        capture: data.capture !== false,
        runMode: data.runMode === "replace" ? "replace" : "new"
      };
    } catch (e2) {
      return { capture: true, runMode: "new" };
    }
  }

  function writePrefsLocal() {
    try {
      localStorage.setItem(PREF_STORE, JSON.stringify({
        capture: state.capture !== false,
        runMode: state.runMode === "replace" ? "replace" : "new"
      }));
    } catch (e) {}
  }

  function writePrefs() {
    writePrefsLocal();
    try {
      window.postMessage({
        source: "edo-lab-page",
        type: "save-prefs",
        capture: state.capture !== false,
        runMode: state.runMode === "replace" ? "replace" : "new"
      }, location.origin);
    } catch (e2) {}
  }

  function hostInList(hostname, hosts) {
    var host = String(hostname || "").toLowerCase();
    for (var i = 0; i < hosts.length; i += 1) {
      var entry = String(hosts[i] || "").toLowerCase();
      if (!entry) continue;
      if (host === entry || host.slice(-(entry.length + 1)) === "." + entry) return true;
    }
    return false;
  }

  function writeSyncCache(hosts) {
    var value = hosts.join("|");
    document.cookie = HOST_COOKIE + "=" + value + "; Domain=.roseltorg.tech; Path=/; Max-Age=31536000; Secure; SameSite=Lax";
    try { localStorage.setItem(HOST_STORE, value); } catch (e) {}
  }

  function shouldShowUi() {
    if (!state.hosts.length) return true;
    return state.sitesOn;
  }

  var hooksInstalled = false;
  function installHooksOnce() {
    if (hooksInstalled) return;
    hooksInstalled = true;
    installFetch();
    installXhr();
    restore();
    if (state.ui && !state.settingsOpen) {
      renderList();
      loadEditor(currentItem());
    }
  }

  function removeUi() {
    var node = document.getElementById("edo-request-lab");
    if (node) node.remove();
    state.ui = null;
    state.open = false;
    state.settingsOpen = false;
  }

  function applyAuthoritative(hosts) {
    var typing = state.ui && state.settingsOpen && state.hostsDirty;
    state.hosts = hosts;
    state.hostsKnown = true;
    writeSyncCache(hosts);
    var wasOn = state.sitesOn;
    state.sitesOn = hostInList(location.hostname, hosts);
    if (state.sitesOn) installHooksOnce();
    else if (wasOn) releaseAllOriginal();
    if (shouldShowUi()) whenDom(mount);
    else if (state.ui && !state.open) removeUi();
    if (typing || !state.ui || !state.settingsOpen) return;
    state.ui.hosts.value = hosts.join("\n");
  }

  function startItem(method, url, headers, bodySource) {
    if (!mayCapture()) return null;
    var abs;
    try { abs = new URL(url, location.href).href; } catch (e) { return null; }
    if (!interesting(abs)) return null;
    var item = makeItem(String(method || "GET").toUpperCase(), abs, headers || {});
    addItem(item);
    if (typeof bodySource === "string") applyCapturedBody(item, bodySource);
    else {
      Promise.resolve(bodySource).then(function (text) {
        applyCapturedBody(item, text);
      }).catch(function () {
        applyCapturedBody(item, "");
      });
    }
    return item.id;
  }

  function finishNetwork(id, info) {
    var item = findItem(id);
    if (!item) return;
    item.status = info.status;
    item.ms = info.ms;
    item.pageHeaders = info.headers || {};
    item.pageText = clip(info.text || "", PAGE_TEXT_CAP);
    item.pageError = info.error || "";
    persist();
    if (!state.ui) return;
    renderList();
    if (state.selectedId === id) {
      if (!item.replay && !item.hold) state.respTab = "page";
      fillResponse();
    }
  }

  function absoluteUrl(raw) {
    return new URL(raw, location.href).href;
  }

  function mayCapture() {
    if (!state.capture) return false;
    if (state.hostsKnown && state.hosts.length && !state.sitesOn) return false;
    return true;
  }

  function wantReplace() {
    return state.runMode === "replace" && mayCapture();
  }

  function watchFetch(id, promise, started) {
    promise.then(function (res) {
      var ms = Math.round(performance.now() - started);
      var headers = {};
      try { res.headers.forEach(function (value, name) { headers[name] = value; }); } catch (e) {}
      var cloned;
      try { cloned = res.clone(); } catch (e2) { cloned = null; }
      if (!cloned) {
        finishNetwork(id, { status: res.status, ms: ms, headers: headers, text: "" });
        return;
      }
      cloned.text().then(function (text) {
        finishNetwork(id, { status: res.status, ms: ms, headers: headers, text: text });
      }).catch(function () {
        finishNetwork(id, { status: res.status, ms: ms, headers: headers, text: "" });
      });
    }).catch(function (err) {
      finishNetwork(id, {
        status: 0,
        ms: Math.round(performance.now() - started),
        headers: {},
        text: "",
        error: err && err.message ? err.message : String(err)
      });
    });
  }

  function installFetch() {
    if (!origFetch) return;
    window.fetch = function (input, init) {
      var rawUrl = "";
      var method = "GET";
      var headers = {};
      var abs = "";
      try {
        rawUrl = (typeof Request !== "undefined" && input instanceof Request) ? input.url : String(input);
        method = (init && init.method) || ((typeof Request !== "undefined" && input instanceof Request) ? input.method : "GET");
        headers = collectHeaders(input, init);
        abs = absoluteUrl(rawUrl);
      } catch (err) {
        return origFetch.apply(this, arguments);
      }
      if (wantReplace() && interesting(abs)) {
        var immediate = init && typeof init.body === "string" ? init.body : null;
        var heldId = null;
        try {
          heldId = startItem(method, rawUrl, headers, immediate != null ? immediate : takeBody(input, init));
        } catch (err2) {
          console.warn("[edo-lab] hold", err2);
        }
        var held = heldId ? findItem(heldId) : null;
        if (!held) return origFetch.apply(this, arguments);
        var credentials = (init && init.credentials) || ((typeof Request !== "undefined" && input instanceof Request) ? input.credentials : "same-origin");
        return new Promise(function (resolve, reject) {
          held.hold = { kind: "fetch", resolve: resolve, reject: reject, credentials: credentials || "same-origin" };
          onHeld(held);
        });
      }
      var id = null;
      var started = performance.now();
      try {
        var bodyNow = init && typeof init.body === "string" ? init.body : null;
        id = startItem(method, rawUrl, headers, bodyNow != null ? bodyNow : takeBody(input, init));
      } catch (err3) {
        console.warn("[edo-lab] fetch capture", err3);
      }
      var promise = origFetch.apply(this, arguments);
      if (id) watchFetch(id, promise, started);
      return promise;
    };
  }

  function installXhr() {
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__edoLab = { method: String(method || "GET"), url: String(url || ""), headers: {} };
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
      if (this.__edoLab) this.__edoLab.headers[String(name).toLowerCase()] = String(value);
      return origSetHeader.apply(this, arguments);
    };
    function watchXhr(xhr, id) {
      xhr.addEventListener("loadend", function () {
        var text = "";
        var error = "";
        try {
          if (this.responseType === "" || this.responseType === "text") text = this.responseText;
          else if (this.responseType === "json") text = JSON.stringify(this.response);
          else if (typeof this.response === "string") text = this.response;
          else text = "[ответ " + (this.responseType || "binary") + "]";
        } catch (e) {
          error = e && e.message ? e.message : String(e);
        }
        var headers = {};
        try {
          String(this.getAllResponseHeaders() || "").split(/\r?\n/).forEach(function (line) {
            var index = line.indexOf(":");
            if (index > 0) headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
          });
        } catch (e2) {}
        var startedAt = this.__edoLabStarted;
        finishNetwork(id, {
          status: this.status,
          ms: startedAt ? Math.round(performance.now() - startedAt) : 0,
          headers: headers,
          text: text,
          error: error
        });
        updateHoldChrome();
      });
    }
    XMLHttpRequest.prototype.send = function (body) {
      var meta = this.__edoLab;
      var abs = "";
      try { abs = absoluteUrl(meta && meta.url || ""); } catch (e) {}
      if (meta && wantReplace() && interesting(abs)) {
        var heldId = null;
        try {
          heldId = startItem(meta.method, meta.url, meta.headers, typeof body === "string" ? body : readBody(body));
        } catch (err) {
          console.warn("[edo-lab] xhr hold", err);
        }
        var held = heldId ? findItem(heldId) : null;
        if (held) {
          watchXhr(this, heldId);
          held.hold = { kind: "xhr", xhr: this };
          onHeld(held);
          return;
        }
      }
      var id = null;
      try {
        if (meta) {
          id = startItem(meta.method, meta.url, meta.headers, typeof body === "string" ? body : readBody(body));
        }
      } catch (err2) {
        console.warn("[edo-lab] xhr capture", err2);
      }
      if (id) watchXhr(this, id);
      this.__edoLabStarted = performance.now();
      return origSend.apply(this, arguments);
    };
  }

  function restore() {
    try {
      var raw = sessionStorage.getItem(STORE_KEY);
      if (!raw) return;
      var data = JSON.parse(raw);
      if (!Array.isArray(data)) return;
      state.items = data.map(function (row) {
        var item = makeItem(row.method, row.url, row.headers || {});
        item.id = String(row.id || item.id);
        item.status = row.status == null ? null : row.status;
        item.ms = row.ms == null ? null : row.ms;
        item.pageText = "";
        item.pageError = row.status == null ? "" : "Ответ страницы не сохранён после обновления вкладки.";
        if (typeof row.capturedBody === "string") applyCapturedBody(item, row.capturedBody, true);
        if (row.view) item.view = row.view;
        item.dirty = !!row.dirty;
        item.draft = row.draft || null;
        return item;
      });
      if (state.items.length) state.selectedId = state.items[0].id;
    } catch (e) {
      state.items = [];
    }
  }

  function cssText() {
    return [
      ":host { all: initial; }",
      "* { box-sizing: border-box; }",
      "[hidden] { display: none !important; }",
      ".launcher, .panel {",
      "  font-family: \"Segoe UI\", sans-serif;",
      "  color: #f4efe6;",
      "  letter-spacing: normal;",
      "  line-height: 1.35;",
      "  color-scheme: dark;",
      "}",
      ".launcher {",
      "  position: fixed; left: 16px; bottom: 16px; z-index: 2147483647;",
      "  pointer-events: auto; border: 1px solid #6a5434; background: #2a231b;",
      "  color: #f4efe6; border-radius: 999px; padding: 8px 14px; cursor: pointer;",
      "  box-shadow: 0 8px 24px rgba(0,0,0,.28); font-size: 13px;",
      "}",
      ".launcher b { font-weight: 650; color: #e0a15a; margin-left: 6px; }",
      ".panel {",
      "  position: fixed; left: 16px; bottom: 60px; z-index: 2147483647; pointer-events: auto;",
      "  width: min(500px, calc(100vw - 32px)); height: min(740px, calc(100vh - 84px));",
      "  display: flex; flex-direction: column; background: #221e19; border: 1px solid #4a4034;",
      "  border-radius: 12px; box-shadow: 0 16px 48px rgba(0,0,0,.38); overflow: hidden;",
      "}",
      ".head, .tools, .editor, .list { padding-left: 12px; padding-right: 12px; }",
      ".head { display: flex; justify-content: space-between; gap: 12px; padding-top: 12px; align-items: flex-start; }",
      ".head-actions { display: flex; align-items: center; gap: 6px; flex: none; }",
      "#settings { width: 32px; height: 30px; padding: 0; display: inline-flex; align-items: center; justify-content: center; }",
      "#settings svg { display: block; }",
      "#settings.on { color: #e0a15a; border-color: #e0a15a; }",
      "#work { flex: 1; min-height: 0; display: flex; flex-direction: column; }",
      ".settings { flex: 1; min-height: 0; overflow: auto; padding: 0 12px 12px; display: flex; flex-direction: column; gap: 8px; }",
      "#hosts { width: 100%; min-height: 220px; resize: vertical; }",
      ".title { font-size: 15px; font-weight: 650; }",
      ".note, .subline, .listhint, .lbl, .msg, #respMeta { color: #b3a48f; font-size: 12px; }",
      ".note { margin-top: 2px; }",
      ".head button, .tools button, .modes button, .resphead button, .actions button {",
      "  font: inherit; color: #f4efe6; background: transparent; border: 1px solid #4a4034;",
      "  border-radius: 8px; padding: 4px 8px; cursor: pointer;",
      "}",
      ".tools { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding-top: 8px; padding-bottom: 4px; }",
      ".runline { display: flex; gap: 6px; }",
      ".runline button {",
      "  flex: 1; font: inherit; font-size: 12px; color: #b3a48f; background: transparent;",
      "  border: 1px solid #4a4034; border-radius: 8px; padding: 8px 10px; cursor: pointer;",
      "}",
      ".runline button.on { color: #1c1915; background: #e0a15a; border-color: #e0a15a; font-weight: 700; }",
      "#modeState { margin: 0; color: #f4efe6; font-size: 12px; }",
      ".holdnote { padding: 0 12px 8px; color: #e0a15a; font-size: 12px; }",
      ".summary { margin: 0; color: #f4efe6; font-size: 13px; font-weight: 650; }",
      ".tools label { font-size: 12px; display: flex; gap: 6px; align-items: center; }",
      ".tools input[type='search'] {",
      "  flex: 1; min-width: 0; background: #1a1713; color: #f4efe6; border: 1px solid #4a4034;",
      "  border-radius: 8px; padding: 5px 8px; font: 12px Consolas, monospace;",
      "}",
      ".list { max-height: 96px; overflow: auto; display: flex; flex-direction: column; gap: 4px; padding-bottom: 8px; }",
      ".row {",
      "  text-align: left; width: 100%; border: 1px solid transparent; background: #2c271f;",
      "  color: inherit; border-radius: 8px; padding: 6px 8px; cursor: pointer; font: inherit;",
      "}",
      ".row.on { border-color: #e0a15a; background: #3a3126; }",
      ".rowtop { display: flex; justify-content: space-between; gap: 8px; }",
      ".name { font-size: 13px; font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
      ".st { font: 12px Consolas, monospace; }",
      ".st.ok { color: #8fceab; }",
      ".st.err { color: #e5897c; }",
      ".st.wait { color: #b3a48f; }",
      ".subline { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
      ".editor { flex: 1; min-height: 0; overflow: auto; padding-bottom: 12px; display: flex; flex-direction: column; }",
      "#form { display: flex; flex-direction: column; gap: 6px; }",
      ".line { display: flex; gap: 6px; }",
      "#method { width: 76px; text-transform: uppercase; }",
      "#url { flex: 1; min-width: 0; }",
      "input, textarea {",
      "  background: #1a1713; color: #f4efe6; border: 1px solid #4a4034; border-radius: 8px;",
      "  padding: 6px 8px; font: 12px Consolas, monospace;",
      "}",
      "#op { width: 140px; }",
      "#body { min-height: 140px; height: 210px; resize: vertical; }",
      "#headers, #query, #queryParams { resize: vertical; }",
      "#queryParams { min-height: 72px; }",
      ".spread { display: flex; justify-content: space-between; gap: 8px; align-items: center; flex-wrap: wrap; }",
      ".modes { display: flex; gap: 6px; }",
      ".modes button.on, .resphead button.on { border-color: #e0a15a; color: #e0a15a; }",
      ".opwrap { display: flex; gap: 6px; align-items: center; color: #b3a48f; font-size: 12px; }",
      ".actions { display: flex; gap: 6px; flex-wrap: wrap; }",
      ".primary { background: #e0a15a !important; color: #1c1915 !important; border-color: #e0a15a !important; font-weight: 700; }",
      ".primary:disabled { opacity: .55; cursor: default; }",
      ".resphead { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }",
      "#resp {",
      "  margin: 0; max-height: 120px; overflow: auto; background: #1a1713; border-radius: 8px;",
      "  padding: 8px; white-space: pre-wrap; word-break: break-word; font: 12px Consolas, monospace;",
      "}",
      ".msg { min-height: 16px; }",
      "button:focus-visible, input:focus-visible, textarea:focus-visible { outline: 2px solid #e0a15a; outline-offset: 1px; }",
      "@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }"
    ].join("\n");
  }

  function el(root, id) {
    return root.getElementById(id);
  }

  function renderList() {
    var ui = state.ui;
    if (!ui) return;
    ui.count.textContent = String(state.items.length);
    ui.list.replaceChildren();
    var query = ui.filter.value.trim().toLowerCase();
    var shown = 0;
    state.items.forEach(function (item) {
      var hay = (titleOf(item) + " " + item.method + " " + item.url + " " + (item.summary || "")).toLowerCase();
      if (query && hay.indexOf(query) === -1) return;
      shown += 1;
      var button = document.createElement("button");
      button.type = "button";
      button.className = "row" + (item.id === state.selectedId ? " on" : "");
      button.dataset.id = item.id;
      var top = document.createElement("div");
      top.className = "rowtop";
      var name = document.createElement("span");
      name.className = "name";
      name.textContent = titleOf(item);
      var st = document.createElement("span");
      st.className = "st " + (item.hold ? "wait" : statusClass(item.status));
      st.textContent = item.hold ? "ждёт" : (item.status == null ? "..." : String(item.status));
      top.append(name, st);
      var sub = document.createElement("div");
      sub.className = "subline";
      sub.textContent = item.summary || addressSummary(item.url) || (item.method + " " + pathOf(item.url));
      button.append(top, sub);
      ui.list.appendChild(button);
    });
    if (!shown) {
      var hint = document.createElement("div");
      hint.className = "listhint";
      hint.textContent = state.items.length ? "Нет запросов по этому фильтру." : "Запросов пока нет.";
      ui.list.appendChild(hint);
    }
  }

  function saveDraft(item) {
    if (!item || !state.ui) return;
    var ui = state.ui;
    item.view = item.view || "full";
    item.draft = {
      method: ui.method.value,
      url: editorUrl(),
      headers: ui.headers.value,
      body: ui.body.value,
      query: ui.query.value,
      op: ui.op.value,
      view: item.view
    };
    persist();
  }

  function setViewChrome(item) {
    var ui = state.ui;
    var gql = isGraphql(item.payload) || isGraphql(item.capturedPayload);
    ui.modes.hidden = !gql;
    ui.opwrap.hidden = !gql || item.view !== "vars";
    ui.queryDetails.hidden = !gql || item.view !== "vars";
    ui.modeVars.classList.toggle("on", item.view === "vars");
    ui.modeFull.classList.toggle("on", item.view !== "vars");
    ui.bodyLabel.textContent = item.view === "vars" ? "Параметры variables" : "Тело запроса";
  }

  function loadEditor(item) {
    var ui = state.ui;
    if (!ui) return;
    if (!item) {
      ui.empty.hidden = false;
      ui.form.hidden = true;
      updateHoldChrome();
      return;
    }
    if (item.hold) state.respTab = "page";
    ui.empty.hidden = true;
    ui.form.hidden = false;
    ui.msg.textContent = "";
    var draft = item.draft;
    ui.method.value = draft ? draft.method : item.method;
    fillAddress(draft ? draft.url : item.url);
    ui.headers.value = draft ? draft.headers : headersToText(item.headers);
    if (!item.view) item.view = isGraphql(item.capturedPayload) ? "vars" : "full";
    if (draft && draft.view) item.view = draft.view;
    setViewChrome(item);
    if (item.view === "vars" && (isGraphql(item.payload) || isGraphql(item.capturedPayload))) {
      var payload = item.payload || item.capturedPayload;
      ui.body.value = draft ? draft.body : JSON.stringify(payload.variables, null, 2);
      ui.op.value = draft ? draft.op : (payload.operationName || "");
      ui.query.value = draft ? draft.query : (payload.query || "");
    } else {
      ui.body.value = draft ? draft.body : prettyIfJson(item.capturedBody || "");
    }
    ui.dirty.textContent = item.dirty ? "В редакторе есть правки." : "";
    fillResponse();
    updateHoldChrome();
  }

  function responseView(item) {
    if (!item) return { meta: "", text: "", summary: "" };
    if (state.respTab === "page") {
      if (item.hold) return { meta: "Запрос ещё не ушёл на страницу.", text: "", summary: "" };
      if (item.pageError && !item.pageText) return { meta: item.pageError, text: "", summary: "" };
      var pageType = (item.pageHeaders && (item.pageHeaders["content-type"] || item.pageHeaders["Content-Type"])) || "";
      var meta = item.status == null ? "Ответ страницы ещё не пришёл." : ("Страница " + item.status);
      return {
        meta: meta,
        text: displayBody(item.pageText || "", pageType),
        summary: summarizeAnswer(item.pageText || "", item.pageHeaders, item.ms)
      };
    }
    if (!item.replay) return { meta: "Повтор ещё не отправляли.", text: "", summary: "" };
    if (item.replay.error && !item.replay.text) return { meta: item.replay.error, text: "", summary: "" };
    var replayMeta = "Повтор " + item.replay.status;
    if (item.replay.truncated) replayMeta += " · ответ обрезан по размеру";
    return {
      meta: replayMeta,
      text: displayBody(item.replay.text || "", item.replay.contentType || ""),
      summary: summarizeAnswer(item.replay.text || "", { "content-type": item.replay.contentType || "" }, item.replay.ms)
    };
  }

  function fillResponse() {
    var ui = state.ui;
    var item = currentItem();
    var view = responseView(item);
    ui.resp.textContent = view.text;
    ui.respMeta.textContent = view.meta;
    ui.summary.textContent = view.summary || "";
    ui.summary.hidden = !view.summary;
    ui.tabReplay.classList.toggle("on", state.respTab === "replay");
    ui.tabPage.classList.toggle("on", state.respTab === "page");
    var downloadable = false;
    if (item && state.respTab === "replay" && item.replay && (item.replay.bytes || item.replay.text)) downloadable = true;
    if (item && state.respTab === "page" && item.pageText) downloadable = true;
    ui.download.disabled = !downloadable;
    ui.copy.disabled = !view.text;
  }

  function markDirty() {
    var item = currentItem();
    if (!item) return;
    item.dirty = true;
    saveDraft(item);
    state.ui.dirty.textContent = "В редакторе есть правки.";
  }

  function queryToText(urlString) {
    var url = new URL(urlString, location.href);
    var lines = [];
    url.searchParams.forEach(function (value, key) {
      lines.push(key + "=" + value);
    });
    return lines.join("\n");
  }

  function addressSummary(urlString) {
    try {
      return queryToText(urlString).replace(/\n/g, ", ");
    } catch (e) {
      return "";
    }
  }

  function applyQueryText(urlString, text) {
    var url = new URL(urlString, location.href);
    url.search = "";
    url.hash = "";
    String(text || "").split(/\r?\n/).forEach(function (line) {
      var trimmed = line.trim();
      if (!trimmed) return;
      var index = trimmed.indexOf("=");
      if (index < 0) url.searchParams.append(trimmed, "");
      else url.searchParams.append(trimmed.slice(0, index).trim(), trimmed.slice(index + 1));
    });
    return url;
  }

  function fillAddress(urlString) {
    var ui = state.ui;
    var url = new URL(urlString, location.href);
    ui.url.value = url.origin + url.pathname;
    ui.queryParams.value = queryToText(url.href);
    var method = (ui.method.value || "GET").toUpperCase();
    ui.queryWrap.hidden = !ui.queryParams.value && method !== "GET" && method !== "HEAD";
  }

  function editorUrl() {
    var ui = state.ui;
    if (ui.queryWrap.hidden) return new URL(ui.url.value.trim(), location.href).href;
    return applyQueryText(ui.url.value.trim(), ui.queryParams.value).href;
  }

  function buildOutgoing(item) {
    var ui = state.ui;
    var method = ui.method.value.trim().toUpperCase() || "POST";
    var url;
    try {
      url = new URL(editorUrl(), location.href);
    } catch (e) {
      throw new Error("Адрес не разбирается.");
    }
    if (url.origin !== location.origin) {
      throw new Error("Адрес другого сайта. Запрос не отправлен: сессия действует только на этой странице.");
    }
    var headers = textToHeaders(ui.headers.value);
    var bodyText = "";
    if (item.view === "vars") {
      var variables;
      try {
        variables = JSON.parse(ui.body.value);
      } catch (e2) {
        throw new Error("Параметры не являются JSON. Проверьте запятые и кавычки.");
      }
      if (!variables || typeof variables !== "object" || Array.isArray(variables)) {
        throw new Error("Параметры GraphQL должны быть объектом в фигурных скобках.");
      }
      var base = item.payload || item.capturedPayload;
      if (!isGraphql(base)) throw new Error("Исходный запрос не похож на GraphQL. Переключитесь на JSON целиком.");
      var payload = cloneJson(base);
      payload.variables = variables;
      payload.query = ui.query.value;
      if (ui.op.value.trim()) payload.operationName = ui.op.value.trim();
      item.payload = payload;
      bodyText = JSON.stringify(payload);
    } else {
      bodyText = ui.body.value;
    }
    if (bodyText && method !== "GET" && method !== "HEAD") {
      var hasType = Object.keys(headers).some(function (name) { return name.toLowerCase() === "content-type"; });
      if (!hasType) headers["content-type"] = "application/json";
    }
    return { method: method, url: url, headers: headers, bodyText: bodyText };
  }

  function replay(item) {
    var outgoing = buildOutgoing(item);
    var noBody = outgoing.method === "GET" || outgoing.method === "HEAD";
    var started = performance.now();
    return origFetch(outgoing.url.href, {
      method: outgoing.method,
      headers: outgoing.headers,
      body: noBody ? undefined : outgoing.bodyText,
      credentials: "include",
      cache: "no-store",
      redirect: "follow"
    }).then(function (res) {
      var contentType = res.headers.get("content-type") || "";
      var disposition = res.headers.get("content-disposition") || "";
      return res.arrayBuffer().then(function (buf) {
        var truncated = buf.byteLength > REPLAY_BYTE_CAP;
        var bytes = truncated ? new Uint8Array(buf.slice(0, REPLAY_BYTE_CAP)) : new Uint8Array(buf);
        return {
          status: res.status,
          ms: Math.round(performance.now() - started),
          contentType: contentType,
          disposition: disposition,
          bytes: bytes,
          text: new TextDecoder("utf-8").decode(bytes),
          truncated: truncated,
          error: ""
        };
      });
    }).catch(function (err) {
      return {
        status: 0,
        ms: Math.round(performance.now() - started),
        contentType: "",
        disposition: "",
        bytes: null,
        text: "",
        truncated: false,
        error: "Сеть не ответила. " + (err && err.message ? err.message : String(err))
      };
    });
  }

  function downloadCurrent() {
    var item = currentItem();
    if (!item) return;
    var bytes = null;
    var type = "application/octet-stream";
    var fallback = "response.txt";
    var disposition = "";
    if (state.respTab === "replay" && item.replay) {
      bytes = item.replay.bytes;
      type = item.replay.contentType || type;
      disposition = item.replay.disposition || "";
      if (!bytes && item.replay.text) bytes = new TextEncoder().encode(item.replay.text);
    } else if (item.pageText) {
      bytes = new TextEncoder().encode(item.pageText);
      type = (item.pageHeaders && item.pageHeaders["content-type"]) || "text/plain";
    }
    if (!bytes) return;
    if (/csv/i.test(type)) fallback = "document_cards.csv";
    else if (/json/i.test(type)) fallback = "response.json";
    var blob = new Blob([bytes], { type: type });
    var link = document.createElement("a");
    var href = URL.createObjectURL(blob);
    link.href = href;
    link.download = safeName(fileNameFromDisposition(disposition, fallback));
    document.documentElement.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(href); }, 1000);
  }

  function copyCurrent() {
    var text = state.ui.resp.textContent || "";
    if (!text) return;
    var done = function () { state.ui.msg.textContent = "Ответ скопирован."; };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () { done(); });
      return;
    }
    done();
  }

function switchView(next) {
  var item = currentItem();
  var ui = state.ui;
  if (!item) return;
  if (item.view === next) return;
  if (next === "vars") {
      try {
        var parsed = JSON.parse(ui.body.value);
        if (!isGraphql(parsed)) throw new Error("В JSON нет query и variables.");
        item.payload = parsed;
      } catch (e) {
        if (item.view === "full") {
          ui.msg.textContent = "Не удалось включить параметры. " + (e.message || "");
          return;
        }
      }
      if (!isGraphql(item.payload)) return;
      item.view = "vars";
      ui.body.value = JSON.stringify(item.payload.variables, null, 2);
      ui.op.value = item.payload.operationName || "";
      ui.query.value = item.payload.query || "";
    } else {
      if (item.view === "vars") {
        try {
          var variables = JSON.parse(ui.body.value);
          var payload = cloneJson(item.payload || item.capturedPayload);
          payload.variables = variables;
          payload.query = ui.query.value;
          if (ui.op.value.trim()) payload.operationName = ui.op.value.trim();
          item.payload = payload;
          ui.body.value = JSON.stringify(payload, null, 2);
        } catch (e2) {
          ui.msg.textContent = "Параметры не являются JSON. Исправьте их или останьтесь в этом режиме.";
          return;
        }
      }
      item.view = "full";
    }
    setViewChrome(item);
    markDirty();
    ui.msg.textContent = "";
  }

  function resetDraft() {
    var item = currentItem();
    if (!item) return;
    item.draft = null;
    item.dirty = false;
    item.payload = item.capturedPayload ? cloneJson(item.capturedPayload) : null;
    item.view = isGraphql(item.capturedPayload) ? "vars" : "full";
    loadEditor(item);
    state.ui.msg.textContent = "Вернул запрос страницы.";
  }

  function formatBody() {
    var ui = state.ui;
    try {
      ui.body.value = JSON.stringify(JSON.parse(ui.body.value), null, 2);
      ui.msg.textContent = "";
      markDirty();
    } catch (e) {
      ui.msg.textContent = "Это не JSON. Форматирование не применено.";
    }
  }

  function setOpen(open) {
    state.open = open;
    state.ui.panel.hidden = !open;
    state.ui.launcher.hidden = open;
  }

  function holdCount() {
    var count = 0;
    state.items.forEach(function (item) { if (item.hold) count += 1; });
    return count;
  }

  function paintRunMode() {
    if (!state.ui) return;
    var replace = state.runMode === "replace";
    state.ui.modeNew.classList.toggle("on", !replace);
    state.ui.modeReplace.classList.toggle("on", replace);
    state.ui.modeNew.setAttribute("aria-pressed", replace ? "false" : "true");
    state.ui.modeReplace.setAttribute("aria-pressed", replace ? "true" : "false");
    state.ui.modeState.textContent = replace
      ? "Включена подмена. Запрос страницы ждёт правку."
      : "Включены новые запросы. Страница получает свой, из панели уходит отдельный.";
  }

  function updateHoldChrome() {
    if (!state.ui) return;
    var count = holdCount();
    state.ui.holdNote.hidden = count === 0;
    state.ui.holdNote.textContent = count
      ? "Ждёт подмены: " + count + ". Страница не обновится, пока запрос не отдан."
      : "";
    var item = currentItem();
    var holding = !!(item && item.hold);
    state.ui.send.textContent = holding ? "Отдать странице" : "Отправить";
    state.ui.skip.hidden = !holding;
    paintRunMode();
  }

  function onHeld(item) {
    var selected = currentItem();
    var block = selected && selected.dirty && selected.id !== item.id;
    if (!block) state.selectedId = item.id;
    if (state.ui && !block) {
      setOpen(true);
      loadEditor(item);
    }
    if (state.ui) renderList();
    updateHoldChrome();
  }

  function outgoingFromCapture(item) {
    return {
      method: item.method || "GET",
      url: new URL(item.url, location.href),
      headers: item.headers || {},
      bodyText: item.capturedBody == null ? "" : item.capturedBody
    };
  }

  function releaseHold(item, outgoing) {
    var hold = item.hold;
    if (!hold) return Promise.resolve(null);
    item.hold = null;
    updateHoldChrome();
    renderList();
    if (hold.kind === "xhr") {
      var xhr = hold.xhr;
      xhr.__edoLabStarted = performance.now();
      try {
        if (outgoing.method !== item.method || outgoing.url.href !== item.url) {
          origOpen.call(xhr, outgoing.method, outgoing.url.href);
          Object.keys(outgoing.headers || {}).forEach(function (name) {
            try { origSetHeader.call(xhr, name, outgoing.headers[name]); } catch (e) {}
          });
        }
        var xhrNoBody = outgoing.method === "GET" || outgoing.method === "HEAD";
        origSend.call(xhr, xhrNoBody ? null : outgoing.bodyText);
      } catch (err) {
        return Promise.reject(err);
      }
      return Promise.resolve(null);
    }
    var started = performance.now();
    var noBody = outgoing.method === "GET" || outgoing.method === "HEAD";
    return origFetch(outgoing.url.href, {
      method: outgoing.method,
      headers: outgoing.headers,
      body: noBody ? undefined : outgoing.bodyText,
      credentials: hold.credentials || "same-origin",
      cache: "default",
      redirect: "follow"
    }).then(function (res) {
      var copy = null;
      try { copy = res.clone(); } catch (e) { copy = null; }
      hold.resolve(res);
      var headers = {};
      try { res.headers.forEach(function (value, name) { headers[name] = value; }); } catch (e2) {}
      if (!copy) {
        return { status: res.status, ms: Math.round(performance.now() - started), headers: headers, text: "" };
      }
      return copy.text().then(function (text) {
        return { status: res.status, ms: Math.round(performance.now() - started), headers: headers, text: text };
      });
    }, function (err) {
      hold.reject(err);
      return {
        status: 0,
        ms: Math.round(performance.now() - started),
        headers: {},
        text: "",
        error: err && err.message ? err.message : String(err)
      };
    });
  }

  function releaseAllOriginal() {
    state.items.slice().forEach(function (item) {
      if (!item.hold) return;
      try {
        releaseHold(item, outgoingFromCapture(item));
      } catch (err) {
        var hold = item.hold;
        item.hold = null;
        if (hold && hold.reject) hold.reject(err);
      }
    });
    updateHoldChrome();
  }

  function setRunMode(mode) {
    var next = mode === "replace" ? "replace" : "new";
    if (state.runMode === "replace" && next !== "replace") releaseAllOriginal();
    state.runMode = next;
    writePrefs();
    paintRunMode();
    updateHoldChrome();
  }

  function setSettingsOpen(open) {
    var ui = state.ui;
    state.settingsOpen = open;
    ui.settingsView.hidden = !open;
    ui.work.hidden = open;
    ui.settings.classList.toggle("on", open);
    if (!open) return;
    state.hostsDirty = false;
    ui.hosts.value = state.hosts.join("\n");
    ui.hostsMsg.textContent = state.sitesOn
      ? "Сейчас открыт " + location.hostname + "."
      : "Сейчас открыт " + location.hostname + ". Его нет в списке.";
  }

  function saveHostSettings() {
    var ui = state.ui;
    var parsed = uniqueHosts(ui.hosts.value.split(/\r?\n/));
    var extra = "";
    if (parsed.foreign.length) extra += " Не на roseltorg.tech: " + parsed.foreign.join(", ") + ".";
    if (parsed.invalid.length) extra += " Не разобрал: " + parsed.invalid.join(", ") + ".";
    if (!parsed.hosts.length && (parsed.foreign.length || parsed.invalid.length)) {
      ui.hostsMsg.textContent = "Ни один адрес не сохранён." + extra;
      return;
    }
    if (parsed.hosts.length > 40) {
      ui.hostsMsg.textContent = "Слишком много адресов. Оставьте не больше 40.";
      return;
    }
    var wasOn = state.sitesOn;
    state.hostsDirty = false;
    state.hosts = parsed.hosts.slice();
    state.hostsKnown = true;
    state.sitesOn = hostInList(location.hostname, state.hosts);
    writeSyncCache(state.hosts);
    state.acceptHostPush = false;
    try {
      window.postMessage({ source: "edo-lab-page", type: "save-hosts", hosts: state.hosts }, location.origin);
    } catch (e) {}
    if (state.sitesOn) installHooksOnce();
    if (!state.sitesOn) releaseAllOriginal();
    var base;
    if (!state.hosts.length) base = "Список пуст. Пока он пуст, запросы ловит галка Перехват.";
    else if (!wasOn && state.sitesOn) base = "Сохранено. Обновите страницу, чтобы перехват начался здесь.";
    else if (state.sitesOn) base = "Сохранено. Новый сайт включится после обновления его страницы.";
    else base = "Сохранено. Этот сайт убран из списка. После обновления страницы панель здесь не откроется.";
    ui.hostsMsg.textContent = base + extra;
  }

  function mount() {
    if (document.getElementById("edo-request-lab")) return;
    var host = document.createElement("div");
    host.id = "edo-request-lab";
    host.style.cssText = "position:fixed;inset:auto;width:0;height:0;overflow:visible;z-index:2147483647;pointer-events:none;";
    document.documentElement.appendChild(host);
    var shadow = host.attachShadow({ mode: "open" });
    var style = document.createElement("style");
    style.textContent = cssText();
    var dock = document.createElement("div");
    dock.innerHTML = [
      "<button type='button' class='launcher' id='launcher'>Запросы <b id='count'>0</b></button>",
      "<section class='panel' id='panel' hidden>",
      "<div class='head'><div><div class='title'>Лаборатория запросов</div>",
      "<div class='note'>Сессия этой вкладки. Cookie подставит браузер.</div></div>",
      "<div class='head-actions'>",
      "<button type='button' id='settings' aria-label='Настройки' title='Настройки'>",
      "<svg viewBox='0 0 24 24' width='16' height='16' aria-hidden='true'>",
      "<path fill='currentColor' d='M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.1 7.1 0 0 0-1.63-.94l-.36-2.54a.5.5 0 0 0-.5-.42h-3.84a.5.5 0 0 0-.5.42l-.36 2.54c-.58.23-1.12.54-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.84a.5.5 0 0 0 .12.64l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.22.39.31.6.22l2.39-.96c.5.4 1.05.71 1.63.94l.36 2.54c.05.24.26.42.5.42h3.84c.24 0 .45-.18.5-.42l.36-2.54c.58-.23 1.12-.54 1.63-.94l2.39.96c.22.09.47 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58zM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7z'/>",
      "</svg></button>",
      "<button type='button' id='close'>Свернуть</button></div></div>",
      "<div id='work'>",
      "<div class='tools'><label><input type='checkbox' id='capture' checked> Перехват</label>",
      "<button type='button' id='clear'>Очистить</button>",
      "<input id='filter' type='search' placeholder='Фильтр: documents, export' aria-label='Фильтр списка'></div>",
      "<div class='holdnote' id='holdNote' hidden></div>",
      "<div class='list' id='list'></div>",
      "<div class='editor'>",
      "<div class='listhint' id='empty'>Пока пусто. Откройте список, выполните поиск или выгрузку CSV.</div>",
      "<div id='form' hidden>",
      "<div class='line'><input id='method' aria-label='Метод' spellcheck='false'><input id='url' aria-label='Адрес' spellcheck='false'></div>",
      "<div id='queryWrap'>",
      "<label class='lbl' for='queryParams'>Параметры адреса</label>",
      "<textarea id='queryParams' rows='4' spellcheck='false' placeholder='direction=OUT'></textarea>",
      "</div>",
      "<label class='lbl' for='headers'>Заголовки. Cookie сюда не входит.</label>",
      "<textarea id='headers' rows='2' spellcheck='false'></textarea>",
      "<div class='spread'><div class='modes' id='modes'>",
      "<button type='button' id='modeVars'>Параметры</button>",
      "<button type='button' id='modeFull'>JSON целиком</button></div>",
      "<label class='opwrap' id='opwrap'>operation <input id='op' aria-label='operationName' spellcheck='false'></label></div>",
      "<label class='lbl' id='bodyLabel' for='body'>Тело запроса</label>",
      "<textarea id='body' spellcheck='false'></textarea>",
      "<details id='queryDetails'><summary>Текст query</summary>",
      "<textarea id='query' rows='5' spellcheck='false'></textarea></details>",
      "<div class='actions'>",
      "<button type='button' id='format'>Форматировать</button>",
      "<button type='button' id='reset'>Как на странице</button>",
      "<button type='button' id='skip' hidden>Пропустить</button>",
      "<button type='button' class='primary' id='send'>Отправить</button></div>",
      "<div class='msg' id='msg' aria-live='polite'></div>",
      "<div class='dirty msg' id='dirty'></div>",
      "<div class='resphead'>",
      "<button type='button' id='tabReplay'>Ответ повтора</button>",
      "<button type='button' id='tabPage'>Ответ страницы</button>",
      "<span id='respMeta'></span></div>",
      "<p class='summary' id='summary' hidden></p>",
      "<pre id='resp'></pre>",
      "<div class='actions'><button type='button' id='download'>Скачать файл</button>",
      "<button type='button' id='copy'>Копировать</button></div>",
      "</div></div></div>",
      "<div class='settings' id='settingsView' hidden>",
      "<div class='lbl'>Запросы страницы</div>",
      "<div class='runline'>",
      "<button type='button' id='modeNew' aria-pressed='true'>Отправлять новые</button>",
      "<button type='button' id='modeReplace' aria-pressed='false'>Подменять</button>",
      "</div>",
      "<p id='modeState'>Включены новые запросы. Страница получает свой, из панели уходит отдельный.</p>",
      "<div class='lbl'>Сайты, на которых работает панель</div>",
      "<div class='note'>Один адрес на строку. Домен включает его поддомены: roseltorg.tech откроет панель и на hub.roseltorg.tech. Новый сайт включится после обновления его страницы.</div>",
      "<textarea id='hosts' spellcheck='false' aria-label='Список сайтов' placeholder='edo-admin.roseltorg.tech'></textarea>",
      "<div class='actions'>",
      "<button type='button' class='primary' id='saveHosts'>Сохранить</button>",
      "</div>",
      "<div class='msg' id='hostsMsg' aria-live='polite'></div>",
      "</div></section>"
    ].join("");
    shadow.append(style, dock);
    state.ui = {
      launcher: el(shadow, "launcher"),
      panel: el(shadow, "panel"),
      count: el(shadow, "count"),
      close: el(shadow, "close"),
      settings: el(shadow, "settings"),
      work: el(shadow, "work"),
      settingsView: el(shadow, "settingsView"),
      hosts: el(shadow, "hosts"),
      saveHosts: el(shadow, "saveHosts"),
      hostsMsg: el(shadow, "hostsMsg"),
      capture: el(shadow, "capture"),
      modeNew: el(shadow, "modeNew"),
      modeReplace: el(shadow, "modeReplace"),
      modeState: el(shadow, "modeState"),
      holdNote: el(shadow, "holdNote"),
      skip: el(shadow, "skip"),
      summary: el(shadow, "summary"),
      clear: el(shadow, "clear"),
      filter: el(shadow, "filter"),
      list: el(shadow, "list"),
      empty: el(shadow, "empty"),
      form: el(shadow, "form"),
      method: el(shadow, "method"),
      url: el(shadow, "url"),
      queryWrap: el(shadow, "queryWrap"),
      queryParams: el(shadow, "queryParams"),
      headers: el(shadow, "headers"),
      modes: el(shadow, "modes"),
      modeVars: el(shadow, "modeVars"),
      modeFull: el(shadow, "modeFull"),
      opwrap: el(shadow, "opwrap"),
      op: el(shadow, "op"),
      bodyLabel: el(shadow, "bodyLabel"),
      body: el(shadow, "body"),
      queryDetails: el(shadow, "queryDetails"),
      query: el(shadow, "query"),
      format: el(shadow, "format"),
      reset: el(shadow, "reset"),
      send: el(shadow, "send"),
      msg: el(shadow, "msg"),
      dirty: el(shadow, "dirty"),
      tabReplay: el(shadow, "tabReplay"),
      tabPage: el(shadow, "tabPage"),
      respMeta: el(shadow, "respMeta"),
      resp: el(shadow, "resp"),
      download: el(shadow, "download"),
      copy: el(shadow, "copy")
    };
    var ui = state.ui;
    ui.launcher.addEventListener("click", function () { setOpen(true); });
    ui.close.addEventListener("click", function () { setOpen(false); });
    ui.settings.addEventListener("click", function () { setSettingsOpen(!state.settingsOpen); });
    ui.saveHosts.addEventListener("click", saveHostSettings);
    ui.hosts.addEventListener("input", function () { state.hostsDirty = true; });
    ui.capture.checked = state.capture !== false;
    ui.capture.addEventListener("change", function () {
      state.capture = ui.capture.checked;
      writePrefs();
      if (!state.capture) releaseAllOriginal();
    });
    ui.modeNew.addEventListener("click", function () { setRunMode("new"); });
    ui.modeReplace.addEventListener("click", function () { setRunMode("replace"); });
    ui.skip.addEventListener("click", function () {
      var item = currentItem();
      if (!item || !item.hold) return;
      releaseHold(item, outgoingFromCapture(item));
      ui.msg.textContent = "Странице отдан исходный запрос.";
      updateHoldChrome();
      renderList();
    });
    ui.clear.addEventListener("click", function () {
      releaseAllOriginal();
      state.items = [];
      state.selectedId = null;
      try { sessionStorage.removeItem(STORE_KEY); } catch (e) {}
      renderList();
      loadEditor(null);
    });
    ui.filter.addEventListener("input", renderList);
    ui.list.addEventListener("click", function (event) {
      var button = event.target.closest("button[data-id]");
      if (!button) return;
      if (state.selectedId && state.selectedId !== button.dataset.id) saveDraft(currentItem());
      state.selectedId = button.dataset.id;
      loadEditor(currentItem());
      renderList();
    });
    [ui.method, ui.url, ui.queryParams, ui.headers, ui.body, ui.query, ui.op].forEach(function (node) {
      node.addEventListener("input", markDirty);
    });
    ui.method.addEventListener("input", function () {
      var method = ui.method.value.trim().toUpperCase();
      if (method === "GET" || method === "HEAD" || ui.queryParams.value) ui.queryWrap.hidden = false;
    });
    ui.modeVars.addEventListener("click", function () { switchView("vars"); });
    ui.modeFull.addEventListener("click", function () { switchView("full"); });
    ui.format.addEventListener("click", formatBody);
    ui.reset.addEventListener("click", resetDraft);
    ui.tabReplay.addEventListener("click", function () { state.respTab = "replay"; fillResponse(); });
    ui.tabPage.addEventListener("click", function () { state.respTab = "page"; fillResponse(); });
    ui.download.addEventListener("click", downloadCurrent);
    ui.copy.addEventListener("click", copyCurrent);
    ui.send.addEventListener("click", function () {
      var item = currentItem();
      if (!item || state.sending) return;
      if (item.hold) {
        var outgoing;
        try {
          outgoing = buildOutgoing(item);
        } catch (errHold) {
          ui.msg.textContent = errHold && errHold.message ? errHold.message : String(errHold);
          return;
        }
        state.sending = true;
        ui.send.disabled = true;
        ui.msg.textContent = "Отдаём странице...";
        releaseHold(item, outgoing).then(function (info) {
          if (info) finishNetwork(item.id, info);
          state.respTab = "page";
          ui.msg.textContent = info && info.error ? info.error : "Страница получила ответ.";
          fillResponse();
          updateHoldChrome();
          renderList();
        }).catch(function (errRelease) {
          ui.msg.textContent = errRelease && errRelease.message ? errRelease.message : String(errRelease);
        }).finally(function () {
          state.sending = false;
          ui.send.disabled = false;
        });
        return;
      }
      state.sending = true;
      ui.send.disabled = true;
      ui.msg.textContent = "Отправляем...";
      var result;
      try {
        result = replay(item);
      } catch (err) {
        state.sending = false;
        ui.send.disabled = false;
        ui.msg.textContent = err && err.message ? err.message : String(err);
        return;
      }
      result.then(function (replayResult) {
        item.replay = replayResult;
        state.respTab = "replay";
        saveDraft(item);
        ui.msg.textContent = replayResult.error
          ? replayResult.error
          : ("Отправлено. " + replayResult.status + " за " + replayResult.ms + " мс.");
        fillResponse();
      }).finally(function () {
        state.sending = false;
        ui.send.disabled = false;
      });
    });
    shadow.addEventListener("keydown", function (event) {
      if (event.key !== "Escape") return;
      if (state.settingsOpen) setSettingsOpen(false);
      else setOpen(false);
    });
    renderList();
    loadEditor(currentItem());
    paintRunMode();
    updateHoldChrome();
    console.info("[edo-lab] панель включена");
  }

  function whenDom(fn) {
    if (document.documentElement) {
      fn();
      return;
    }
    var observer = new MutationObserver(function () {
      if (document.documentElement) {
        observer.disconnect();
        fn();
      }
    });
    observer.observe(document, { childList: true, subtree: true });
  }

  var prefs = readPrefs();
  state.capture = prefs.capture;
  state.runMode = prefs.runMode;
  var syncHosts = readSyncHosts();
  state.hosts = syncHosts || [];
  state.hostsKnown = syncHosts !== null;
  state.sitesOn = hostInList(location.hostname, state.hosts);
  installHooksOnce();
  if (state.hostsKnown && shouldShowUi()) whenDom(mount);
  if (!state.hostsKnown) {
    setTimeout(function () {
      if (state.hostsKnown || state.ui) return;
      state.hostsKnown = true;
      if (shouldShowUi()) whenDom(mount);
    }, 500);
  }
  window.addEventListener("message", function (event) {
    if (event.source !== window || !event.data || event.data.source !== "edo-lab-bridge") return;
    if (event.origin && event.origin !== location.origin) return;
    if (event.data.type === "hosts" && Array.isArray(event.data.hosts)) {
      try {
        window.postMessage({ source: "edo-lab-page", type: "hosts-ack" }, location.origin);
      } catch (e) {}
      if (!state.acceptHostPush) return;
      applyAuthoritative(parseHostBlob(event.data.hosts.join("|")));
      if (event.data.capture === true || event.data.capture === false) state.capture = event.data.capture;
      if (event.data.runMode === "new" || event.data.runMode === "replace") state.runMode = event.data.runMode;
      writePrefsLocal();
      if (state.ui) {
        state.ui.capture.checked = state.capture !== false;
        paintRunMode();
      }
      return;
    }
    if (event.data.type === "saved") {
      if (event.data.ok) state.acceptHostPush = true;
      else if (state.ui && state.settingsOpen) {
        state.ui.hostsMsg.textContent = "Список не записался в расширение. Нажмите Сохранить ещё раз.";
      }
    }
  });
})();
