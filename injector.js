(function () {
  "use strict";

  function deliver(code) {
    if (!code) return;
    chrome.runtime.sendMessage({ type: "inject-lab", code });
  }

  chrome.storage.local.get("remoteScript", function (data) {
    if (data.remoteScript) {
      deliver(data.remoteScript);
      return;
    }
    fetch(chrome.runtime.getURL("edo-replay.user.js"))
      .then(function (response) { return response.text(); })
      .then(deliver)
      .catch(function (error) { console.warn("[edo-lab] bundle", error); });
  });
})();
