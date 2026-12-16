// Keep policy closes pending in the isolated server until the test closes its clients.
const WebSocket = require("ws");
const originalClose = WebSocket.prototype.close;
const originalTerminate = WebSocket.prototype.terminate;
const held = new Set();

WebSocket.prototype.close = function (code, reason) {
  if (code === 1008) {
    held.add(this);
    this.once("close", () => held.delete(this));
    if (held.size === 4) process.stderr.write("Four policy closes held\n");
    return;
  }
  return originalClose.call(this, code, reason);
};

WebSocket.prototype.terminate = function () {
  if (!held.has(this)) return originalTerminate.call(this);
};
