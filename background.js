const RAW_SCRIPT = "https://raw.githubusercontent.com/Varnakov/edo-request-lab/main/edo-replay.user.js";

function parseVersion(text) {
  const match = String(text || "").match(/@version\s+([0-9.]+)/);
  return match ? match[1] : "";
}

function compareVersions(left, right) {
  const a = String(left || "0").split(".").map(function (part) { return parseInt(part, 10) || 0; });
  const b = String(right || "0").split(".").map(function (part) { return parseInt(part, 10) || 0; });
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff) return diff;
  }
  return 0;
}

async function checkUpdate(force) {
  const stored = await chrome.storage.local.get(["remoteVersion", "lastCheck"]);
  if (!force && stored.lastCheck && Date.now() - stored.lastCheck < 15 * 60 * 1000) return;
  await chrome.storage.local.set({ lastCheck: Date.now() });
  let text = "";
  try {
    const response = await fetch(RAW_SCRIPT, { cache: "no-store" });
    if (!response.ok) return;
    text = await response.text();
  } catch (error) {
    return;
  }
  const remoteVersion = parseVersion(text);
  const packaged = chrome.runtime.getManifest().version;
  if (!remoteVersion || compareVersions(remoteVersion, packaged) < 0) {
    await chrome.storage.local.remove(["remoteScript", "remoteVersion"]);
    return;
  }
  if (!stored.remoteVersion || compareVersions(remoteVersion, stored.remoteVersion) > 0) {
    await chrome.storage.local.set({ remoteScript: text, remoteVersion: remoteVersion });
  }
}

function inject(tabId, code) {
  const options = {
    target: { tabId: tabId },
    world: "MAIN",
    injectImmediately: true,
    args: [code],
    func: function (source) {
      if (window.__EDO_REQUEST_LAB__) return;
      window.__EDO_LAB_FORCE__ = true;
      (0, eval)(source);
    }
  };
  chrome.scripting.executeScript(options).catch(function () {
    delete options.injectImmediately;
    chrome.scripting.executeScript(options).catch(function (error) {
      console.warn("[edo-lab] inject", error);
    });
  });
}

chrome.runtime.onMessage.addListener(function (message, sender) {
  if (!message || message.type !== "inject-lab" || !sender.tab || !message.code) return;
  inject(sender.tab.id, message.code);
});

chrome.runtime.onInstalled.addListener(function () {
  chrome.alarms.create("edo-lab-update", { periodInMinutes: 60 });
  checkUpdate(true);
});

chrome.runtime.onStartup.addListener(function () {
  checkUpdate(true);
});

chrome.alarms.onAlarm.addListener(function (alarm) {
  if (alarm.name === "edo-lab-update") checkUpdate(true);
});

checkUpdate(false);
