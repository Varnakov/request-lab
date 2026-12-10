(function () {
  "use strict";

  var HOST_COOKIE = "edo_lab_hosts";
  var HOST_STORE = "edo-request-lab-hosts";

  function cookieValue(name) {
    var parts = document.cookie ? document.cookie.split(/; */) : [];
    var prefix = name + "=";
    for (var i = 0; i < parts.length; i += 1) {
      if (parts[i].indexOf(prefix) === 0) return parts[i].slice(prefix.length);
    }
    return null;
  }

  function normalizeHost(line) {
    var text = String(line || "").trim().toLowerCase();
    if (!text) return "";
    text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
    text = text.split(/[/?#]/)[0];
    if (text.indexOf("@") !== -1) text = text.split("@").pop();
    if (text.indexOf(":") !== -1) text = text.split(":")[0];
    text = text.replace(/\.$/, "");
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(text)) return "";
    if (text !== "roseltorg.tech" && text.slice(-15) !== ".roseltorg.tech") return "";
    return text;
  }

  function parseList(raw) {
    if (raw == null) return [];
    var text = String(raw);
    try { text = decodeURIComponent(text); } catch (e) {}
    var hosts = [];
    text.split(/[\n|]+/).forEach(function (part) {
      var host = normalizeHost(part);
      if (host && hosts.indexOf(host) < 0) hosts.push(host);
    });
    return hosts.slice(0, 40);
  }

  function readCache() {
    var cookie = cookieValue(HOST_COOKIE);
    if (cookie !== null) return parseList(cookie);
    try {
      var local = localStorage.getItem(HOST_STORE);
      if (local !== null) return parseList(local);
    } catch (e) {}
    return null;
  }

  function publish(hosts, prefs) {
    var tries = 0;
    var timer = setInterval(function () {
      window.postMessage({
        source: "edo-lab-bridge",
        type: "hosts",
        hosts: hosts,
        capture: prefs && (prefs.capture === true || prefs.capture === false) ? prefs.capture : null,
        runMode: prefs && (prefs.runMode === "new" || prefs.runMode === "replace") ? prefs.runMode : null,
        sections: prefs && prefs.sections ? prefs.sections : null
      }, location.origin);
      tries += 1;
      if (tries > 25) clearInterval(timer);
    }, 20);
    function onAck(event) {
      if (event.source !== window || !event.data) return;
      if (event.data.source !== "edo-lab-page" || event.data.type !== "hosts-ack") return;
      window.removeEventListener("message", onAck);
      clearInterval(timer);
    }
    window.addEventListener("message", onAck);
  }

  function prefsFrom(data) {
    return {
      capture: data && (data.capture === true || data.capture === false) ? data.capture : null,
      runMode: data && (data.runMode === "new" || data.runMode === "replace") ? data.runMode : null,
      sections: data && data.sections ? data.sections : null
    };
  }

  chrome.storage.local.get(["hosts", "capture", "runMode"], function (data) {
    var prefs = prefsFrom(data);
    if (chrome.runtime.lastError || !Array.isArray(data.hosts)) {
      var cached = readCache();
      if (cached && cached.length) {
        chrome.storage.local.set({ hosts: cached });
        publish(cached, prefs);
        return;
      }
      publish([], prefs);
      return;
    }
    publish(parseList(data.hosts.join("|")), prefs);
  });

  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== "local") return;
    if (!changes.hosts && !changes.runMode && !changes.capture && !changes.sections) return;
    chrome.storage.local.get(["hosts", "capture", "runMode"], function (data) {
      var hosts = Array.isArray(data.hosts) ? parseList(data.hosts.join("|")) : [];
      publish(hosts, prefsFrom(data));
    });
  });

  window.addEventListener("message", function (event) {
    if (event.source !== window || event.origin !== location.origin || !event.data) return;
    if (event.data.source !== "edo-lab-page") return;
    if (event.data.type === "save-prefs") {
      var patch = {};
      if (event.data.capture === true || event.data.capture === false) patch.capture = event.data.capture;
      if (event.data.runMode === "new" || event.data.runMode === "replace") patch.runMode = event.data.runMode;
      if (event.data.sections && typeof event.data.sections === "object") patch.sections = event.data.sections;
      if (Object.keys(patch).length) chrome.storage.local.set(patch);
      return;
    }
    if (event.data.type !== "save-hosts") return;
    var hosts = parseList(Array.isArray(event.data.hosts) ? event.data.hosts.join("|") : "");
    chrome.storage.local.set({ hosts: hosts }, function () {
      window.postMessage({
        source: "edo-lab-bridge",
        type: "saved",
        ok: !chrome.runtime.lastError,
        hosts: hosts
      }, location.origin);
    });
  });
})();
