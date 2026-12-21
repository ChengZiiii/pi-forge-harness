import type { CallContent, CallResult } from "./mcp-client.js";
export declare const MAX_ELEMENTS = 100;
export type Element = {
    index?: number;
    element_index?: number;
    role?: string;
    label?: string;
    name?: string;
    value?: string;
    enabled?: boolean;
    frame?: {
        x?: number;
        y?: number;
        w?: number;
        h?: number;
    };
    bounds?: {
        x?: number;
        y?: number;
        width?: number;
        height?: number;
    } | number[];
    [k: string]: unknown;
};
export type CaptureMode = "som" | "vision" | "ax";
export type Attachment = {
    type: "file";
    mime: string;
    url: string;
    filename?: string;
};
export declare function renderElements(elements: Element[]): {
    text: string;
    truncated: boolean;
};
export declare function extractImages(content: CallContent[]): Array<{
    data: string;
    mimeType: string;
}>;
export declare function extractText(content: CallContent[]): string;
/**
 * Build the capture tool result. Scale metadata is mandatory with any image:
 * Anthropic's guidance names coordinate-space mismatch as the top accuracy
 * killer, and our countermeasure is element addressing + explicit mapping.
 */
export declare function buildCaptureResult(args: {
    mode: CaptureMode;
    call: CallResult;
    screen?: {
        width?: number;
        height?: number;
        scaleFactor?: number;
    };
    windowTitle?: string;
}): {
    output: string;
    attachments?: Attachment[];
    elements?: Element[];
};
