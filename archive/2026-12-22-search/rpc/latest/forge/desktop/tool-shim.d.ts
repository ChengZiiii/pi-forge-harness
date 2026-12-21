import { type TSchema } from "@sinclair/typebox";
export type ToolContext = {
    sessionID?: string;
    messageID?: string;
    abort?: AbortSignal;
    valid?: () => boolean;
    ask: (request: {
        permission: string;
        patterns: string[];
        always: string[];
        metadata: Record<string, unknown>;
    }) => Promise<void>;
};
type Schema = TSchema & {
    describe(text: string): Schema;
    optional(): Schema;
};
type Definition = {
    description: string;
    args: Record<string, Schema>;
    execute(args: Record<string, any>, ctx: ToolContext): Promise<any>;
};
export declare const tool: ((definition: Definition) => Definition) & {
    schema: {
        string: () => Schema;
        number: () => Schema;
        boolean: () => Schema;
        unknown: () => Schema;
        enum: (values: readonly string[]) => Schema;
        array: (value: TSchema) => Schema;
        record: (_key: TSchema, value: TSchema) => Schema;
    };
};
export {};
