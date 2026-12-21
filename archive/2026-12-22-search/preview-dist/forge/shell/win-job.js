import { createRequire } from "node:module";
// Resolve from the installed extension, not from the user's project. No FFI
// package or native binary is loaded on non-Windows hosts.
function kernel() {
    const koffi = createRequire(import.meta.url)("koffi");
    const dll = koffi.load("kernel32.dll");
    return {
        create: dll.func("void * __stdcall CreateJobObjectW(void *, void *)"),
        configure: dll.func("int __stdcall SetInformationJobObject(void *, int, void *, uint32_t)"),
        open: dll.func("void * __stdcall OpenProcess(uint32_t, int, uint32_t)"),
        assign: dll.func("int __stdcall AssignProcessToJobObject(void *, void *)"),
        terminate: dll.func("int __stdcall TerminateJobObject(void *, uint32_t)"),
        query: dll.func("int __stdcall QueryInformationJobObject(void *, int, void *, uint32_t, void *)"),
        close: dll.func("int __stdcall CloseHandle(void *)"),
    };
}
let api;
export function windowsJob() {
    try {
        api ??= kernel();
    }
    catch {
        throw new Error("Cannot supervise Windows Bash: install the optional koffi dependency.");
    }
    const k = api;
    const handle = k.create(null, null);
    if (!handle)
        throw new Error("Cannot create Windows shell job");
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags
    const limits = Buffer.alloc(process.arch === "ia32" ? 112 : 144);
    limits.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!k.configure(handle, 9, limits, limits.length)) {
        k.close(handle);
        throw new Error("Cannot configure Windows shell job");
    }
    const accounting = Buffer.alloc(48);
    return {
        assign(pid) {
            const processHandle = k.open(0x101, 0, pid); // PROCESS_SET_QUOTA | PROCESS_TERMINATE
            if (!processHandle)
                throw new Error("Cannot open Windows shell bootstrap");
            try {
                if (!k.assign(handle, processHandle))
                    throw new Error("Cannot supervise Windows shell process");
            }
            finally {
                k.close(processHandle);
            }
        },
        empty() {
            // JobObjectBasicAccountingInformation.ActiveProcesses, not TotalProcesses.
            return Boolean(k.query(handle, 1, accounting, accounting.length, null)) && accounting.readUInt32LE(40) === 0;
        },
        terminate() { k.terminate(handle, 1); },
        close() { k.close(handle); },
    };
}
