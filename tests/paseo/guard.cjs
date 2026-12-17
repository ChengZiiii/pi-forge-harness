'use strict';
// Fail closed for JS networking and process creation. This is not an OS firewall.
const fs = require('node:fs');
const net = require('node:net');
const dns = require('node:dns');
const dgram = require('node:dgram');
const cp = require('node:child_process');
const workers = require('node:worker_threads');
const ports = new Set((process.env.PASEO_TEST_PORTS || '').split(',').filter(Boolean).map(Number));
const log = process.env.PASEO_TEST_GUARD_LOG;
if (!log || !ports.size || [...ports].some(p => !Number.isInteger(p) || p < 1 || p > 65535)) throw Error('guard configuration missing');
function record(kind, detail) { fs.appendFileSync(log, JSON.stringify({ pid: process.pid, kind, detail }) + '\n'); }
function deny(kind, detail) { record('deny-' + kind, detail); throw Error('paseo guard denied ' + kind); }
function endpoint(args) {
  let a = args[0]; if (Array.isArray(a)) a = a[0];
  if (typeof a === 'object' && a !== null) return {host: a.host ?? a.hostname, port: Number(a.port), path: a.path};
  if (typeof a === 'number') return {port: a, host: typeof args[1] === 'string' ? args[1] : undefined};
  return {path: a};
}
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const e = endpoint(args);
  if (e.path || e.host !== '127.0.0.1' || !ports.has(e.port)) return deny('connect', e);
  record('connect', e); return connect.apply(this, args);
};
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const e = endpoint(args);
  if (e.path || e.host !== '127.0.0.1' || !ports.has(e.port)) return deny('listen', e);
  record('listen', e); return listen.apply(this, args);
};
for (const key of Object.keys(dns)) if (/^(lookup|resolve|reverse)/.test(key) && typeof dns[key] === 'function') { const original = dns[key]; dns[key] = (...args) => key === 'lookup' && args[0] === '127.0.0.1' ? original(...args) : deny('dns', key); }
for (const key of Object.keys(dns.promises)) if (/^(lookup|resolve|reverse)/.test(key) && typeof dns.promises[key] === 'function') dns.promises[key] = async () => deny('dns', key);
dgram.createSocket = () => deny('udp', 'createSocket');
for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) cp[key] = (...args) => deny('process', { method: key, command: String(args[0]) });
workers.Worker = class { constructor() { deny('worker', 'Worker'); } };
record('loaded', { ports: [...ports] });
