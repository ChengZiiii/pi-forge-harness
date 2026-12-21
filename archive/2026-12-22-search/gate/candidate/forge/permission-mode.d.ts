export type PermissionMode = 'standard' | 'session' | 'readOnly' | 'yolo';
/** Never consult merged project settings for an automatic approval. */
export declare function readPermissionMode(): PermissionMode;
