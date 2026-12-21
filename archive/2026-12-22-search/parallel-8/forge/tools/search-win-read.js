// Evaluated only in the bounded I/O workers. Never reopen a pathname to
// resolve a handle: both identity checks and the reads use the same handle.
export const WINDOWS_READ_SOURCE = String.raw `
function createWindowsReader(koffi) {
  const kernel = koffi.load('kernel32.dll');
  const openFile = kernel.func('intptr_t __stdcall CreateFileW(str16 path, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *templateFile)');
  const closeFile = kernel.func('int __stdcall CloseHandle(intptr_t handle)');
  const getInfo = kernel.func('int __stdcall GetFileInformationByHandle(intptr_t handle, void *info)');
  const getPath = kernel.func('uint32_t __stdcall GetFinalPathNameByHandleW(intptr_t handle, void *buf, uint32_t size, uint32_t flags)');
  const readFile = kernel.func('int __stdcall ReadFile(intptr_t handle, void *buf, uint32_t size, void *count, void *overlapped)');
  const audit = require('node:diagnostics_channel').channel('pi-forge:win-read');
  const info = Buffer.alloc(52), name = Buffer.alloc(65536), count = Buffer.alloc(4);
  const namespaced = require('node:path').toNamespacedPath;
  // BY_HANDLE_FILE_INFORMATION stores file index and size high DWORD first.
  function pair(offset) {
    return (BigInt(info.readUInt32LE(offset)) << 32n) | BigInt(info.readUInt32LE(offset + 4));
  }
  function verify(handle, expected, item) {
    const n = getPath(handle, name, name.length / 2, 0);
    if (!n || n >= name.length / 2 || name.toString('utf16le', 0, n * 2) !== expected ||
        !getInfo(handle, info) || (info.readUInt32LE(0) & 0x450) ||
        String(info.readUInt32LE(28)) !== String(item.dev) ||
        !pair(44) || String(pair(44)) !== String(item.ino)) {
      throw new Error('Search target changed or handle identity unavailable');
    }
    return pair(32);
  }
  return function readWindows(item, maxBytes, cancel) {
    const path = item.path;
    const event = (type, ok, bytes) => {
      if (audit.hasSubscribers) audit.publish({ type, path, ok, bytes });
    };
    try {
      const expected = namespaced(path);
      if (isCancelled(cancel)) return { cancelled: true };
      event('open-start');
      // OPEN_EXISTING, share read/write/delete, never follow a replaced leaf.
      const handle = openFile(expected, 0x80000000, 7, null, 3, 0x00200000, null);
      if (handle === -1 || handle === -1n) {
        event('open-end', false);
        throw new Error('Cannot open Windows search target');
      }
      try {
        event('open-end', true);
        if (isCancelled(cancel)) return { cancelled: true };
        const size = verify(handle, expected, item);
        if (size > maxBytes) return { oversized: true };
        const bytes = Buffer.allocUnsafeSlow(Number(size) + 1);
        let total = 0;
        while (total < bytes.length) {
          if (isCancelled(cancel)) return { cancelled: true };
          event('read-start');
          if (isCancelled(cancel)) return { cancelled: true };
          const ok = readFile(handle, bytes.subarray(total), bytes.length - total, count, null);
          const n = ok ? count.readUInt32LE(0) : 0;
          event('read-end', !!ok, n);
          if (!ok) throw new Error('Windows search read failed');
          if (!n) break;
          total += n;
        }
        if (total !== Number(size) || verify(handle, expected, item) !== size) throw new Error('Search target changed');
        bytes[total] = 0;
        return { ok: true, buffer: bytes.buffer, length: total };
      } finally {
        const closed = closeFile(handle);
        event('close', !!closed);
        if (!closed) throw new Error('Windows search handle close failed');
      }
    } catch (error) { return { ok: false, error: errorInfo(error) }; }
  };
}
`;
