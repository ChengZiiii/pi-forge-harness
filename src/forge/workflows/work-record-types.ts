export type WorkReference = { kind: "plan" | "file" | "openspec"; id: string; task?: string; entry?: string; revision?: number | string; digest?: string };
export type WorkRecord = { agreement?: string; tentative?: string[]; feedback?: string[]; reason?: string; stopPoint?: string; sources?: WorkReference[] };
