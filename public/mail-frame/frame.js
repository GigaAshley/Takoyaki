// Receives the sanitized email document from the email viewer (the parent
// page, same origin as this file) and replaces this page with it. The page's
// policy stays in force, and the email's own policy narrows it further.
(function () {
  var parentOrigin = new URL(location.href).origin;
  window.addEventListener("message", function (e) {
    if (e.source !== window.parent || e.origin !== parentOrigin) return;
    var data = e.data;
    if (!data || data.type !== "mail-frame:show" || typeof data.html !== "string") return;
    document.open();
    document.write(data.html);
    document.close();
  });
  window.parent.postMessage({ type: "mail-frame:ready" }, parentOrigin);
})();
