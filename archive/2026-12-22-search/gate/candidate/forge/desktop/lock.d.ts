export declare class DesktopLock {
    private db;
    constructor(filename: string);
    acquire(): {
        token: string;
        epoch: number;
    };
    release(token: string): number;
    close(): void;
}
