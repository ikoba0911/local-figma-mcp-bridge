// Model an unfinished close handshake inside the isolated server process.
const WebSocket = require("ws");
const originalClose = WebSocket.prototype.close;
let heldCloses = 0;

WebSocket.prototype.close = function (code, reason) {
  if (code === 1008) {
    heldCloses += 1;
    if (heldCloses === 4) process.stderr.write("Four policy closes held\n");
    return;
  }
  return originalClose.call(this, code, reason);
};
