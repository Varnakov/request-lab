function compareVersions(left, right) {
  var a = String(left || "0").split(".").map(function (part) { return parseInt(part, 10) || 0; });
  var b = String(right || "0").split(".").map(function (part) { return parseInt(part, 10) || 0; });
  var length = Math.max(a.length, b.length);
  for (var index = 0; index < length; index += 1) {
    var diff = (a[index] || 0) - (b[index] || 0);
    if (diff) return diff;
  }
  return 0;
}

(function () {
  "use strict";

  function deliver(code, remote) {
    if (!code) return;
    chrome.runtime.sendMessage({ type: "inject-lab", code }, function () {
      if (chrome.runtime.lastError || !remote) return;
      try { localStorage.setItem("edo-lab-skip-packaged", "1"); } catch (error) {}
    });
  }

  chrome.storage.local.get(["remoteScript", "remoteVersion"], function (data) {
    var packaged = chrome.runtime.getManifest().version;
    var remoteNewer = data.remoteVersion && compareVersions(data.remoteVersion, packaged) > 0;
    if (data.remoteScript && remoteNewer) {
      deliver(data.remoteScript, true);
      return;
    }
    try { localStorage.removeItem("edo-lab-skip-packaged"); } catch (error) {}
    fetch(chrome.runtime.getURL("edo-replay.user.js"))
      .then(function (response) { return response.text(); })
      .then(function (code) { deliver(code, false); })
      .catch(function (error) { console.warn("[edo-lab] bundle", error); });
  });
})();
