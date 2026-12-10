(function () {
  "use strict";

  var modeNew = document.getElementById("modeNew");
  var modeReplace = document.getElementById("modeReplace");
  var modeState = document.getElementById("modeState");
  var hostsBox = document.getElementById("hosts");
  var save = document.getElementById("save");
  var msg = document.getElementById("msg");
  var runMode = "new";
  var sectionIds = { query: "secQuery", headers: "secHeaders", body: "secBody", response: "secResponse" };

  function readSections() {
    var sections = { query: true, headers: true, body: true, response: true };
    Object.keys(sectionIds).forEach(function (key) {
      sections[key] = document.getElementById(sectionIds[key]).checked;
    });
    return sections;
  }

  function writeSections(sections) {
    var value = sections && typeof sections === "object" ? sections : {};
    Object.keys(sectionIds).forEach(function (key) {
      document.getElementById(sectionIds[key]).checked = value[key] !== false;
    });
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

  function parseLines(text) {
    var hosts = [];
    var skipped = [];
    String(text || "").split(/\r?\n/).forEach(function (line) {
      if (!line.trim()) return;
      var host = normalizeHost(line);
      if (!host) skipped.push(line.trim());
      else if (hosts.indexOf(host) < 0) hosts.push(host);
    });
    return { hosts: hosts.slice(0, 40), skipped: skipped };
  }

  function paintMode() {
    var replace = runMode === "replace";
    modeNew.classList.toggle("on", !replace);
    modeReplace.classList.toggle("on", replace);
    modeNew.setAttribute("aria-pressed", replace ? "false" : "true");
    modeReplace.setAttribute("aria-pressed", replace ? "true" : "false");
    modeState.textContent = replace
      ? "Включена подмена. Запрос страницы ждёт правку."
      : "Включены новые запросы. Страница получает свой, из панели уходит отдельный.";
  }

  function setMode(next) {
    runMode = next === "replace" ? "replace" : "new";
    paintMode();
    chrome.storage.local.set({ runMode: runMode });
  }

  chrome.storage.local.get(["hosts", "runMode", "sections"], function (data) {
    runMode = data.runMode === "replace" ? "replace" : "new";
    hostsBox.value = Array.isArray(data.hosts) ? data.hosts.join("\n") : "";
    writeSections(data.sections);
    paintMode();
  });

  Object.keys(sectionIds).forEach(function (key) {
    document.getElementById(sectionIds[key]).addEventListener("change", function () {
      chrome.storage.local.set({ sections: readSections() });
    });
  });

  modeNew.addEventListener("click", function () { setMode("new"); });
  modeReplace.addEventListener("click", function () { setMode("replace"); });
  save.addEventListener("click", function () {
    var parsed = parseLines(hostsBox.value);
    if (!parsed.hosts.length && parsed.skipped.length) {
      msg.textContent = "Ни один адрес не сохранён. Нужен домен на roseltorg.tech.";
      return;
    }
    chrome.storage.local.set({ hosts: parsed.hosts }, function () {
      hostsBox.value = parsed.hosts.join("\n");
      msg.textContent = parsed.skipped.length
        ? "Сохранено. Пропущены: " + parsed.skipped.join(", ") + "."
        : "Сохранено. Обновите страницу сайта.";
    });
  });
})();
