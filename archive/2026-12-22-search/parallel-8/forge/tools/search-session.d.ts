import type { SearchInput, SearchMatch } from "./search-types.js";
import type { JsGrepEngine } from "./search-worker.js";
export declare class SearchSession {
    private readonly child;
    private readonly events;
    private readonly closed;
    private readonly marker;
    private offset;
    private lines;
    private stderr;
    private failure?;
    private exited;
    constructor(binary: string, input: SearchInput, js: JsGrepEngine);
    scan(files: Buffer[], emit: (index: number, row: SearchMatch) => void, complete: () => void): Promise<void>;
    finish(): Promise<void>;
    stop(): Promise<void>;
}
