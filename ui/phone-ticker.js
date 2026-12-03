'use strict';
// A worker's timers keep their pace while HQ's window is hidden or minimized, unlike the page's own
// (which a hidden window slows to once a minute), so the phone app's board stays live (phone.js).
setInterval(() => postMessage(0), 1000);
