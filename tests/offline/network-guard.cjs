// Best-effort Node.js preload, not an OS network sandbox. It intercepts common
// Node TCP and DNS calls only. UDP, native code, non-Node subprocesses and
// preload removal can bypass it; its log is not a complete egress counter.
const fs = require('node:fs');
const net = require('node:net');
const dns = require('node:dns');
function deny(kind) {
  fs.appendFileSync(process.env.OFFLINE_NETWORK_LOG, JSON.stringify({ kind }) + '\n');
  throw new Error(`offline fixture blocked ${kind}`);
}
const allowAnyLoopback = process.env.OFFLINE_ALLOW_ANY_LOOPBACK === '1';
const loopbackHosts = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = args[0];
  const options = Array.isArray(first) ? first[0] : first;
  const port = options && typeof options === 'object' ? Number(options.port) : NaN;
  const localAllowed = options && typeof options === 'object' && port > 0 && loopbackHosts.has(options.host) && (allowAnyLoopback || port === Number(process.env.OFFLINE_LOCAL_PORT));
  if (localAllowed) {
    fs.appendFileSync(process.env.OFFLINE_NETWORK_LOG, JSON.stringify({ kind: 'allowed-loopback', port, ...(allowAnyLoopback ? { host: options.host } : {}) }) + '\n');
    return connect.apply(this, args);
  }
  return deny('socket');
};
for (const key of ['lookup', 'resolve', 'resolve4', 'resolve6', 'reverse']) {
  const original = dns[key];
  if (typeof original === 'function') dns[key] = (host, ...args) => {
    // Node calls lookup even for the literal IPv4 listen address. No DNS query is needed.
    if (key === 'lookup' && host === '127.0.0.1' && process.env.PI_INTERACTIVE_PROVIDER_PORT) {
      return original(host, ...args);
    }
    return deny(`dns.${key}`);
  };
  if (typeof dns.promises[key] === 'function') dns.promises[key] = async () => deny(`dns.promises.${key}`);
}
