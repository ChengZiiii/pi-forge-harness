/**
 * output-file.ts — Streaming JSONL output file for agent transcripts.
 *
 * Creates a per-agent output file that streams conversation turns as JSONL,
 * matching Claude Code's task output file format.
 */
import type { AgentSession } from "@earendil-works/pi-coding-agent";
/**
 * Encode a cwd path as a filesystem-safe directory name. Handles:
 *   - POSIX:   "/home/user/project"        → "home-user-project"
 *   - Windows: "C:\Users\foo\project"      → "Users-foo-project"
 *   - UNC:     "\\\\server\\share\\project"  → "server-share-project"
 */
export declare function encodeCwd(cwd: string): string;
/** Sanitize sessionId / agentId segments so they cannot escape the tasks directory.
 *
 * Sanitization is lossy: separator variants (`a/b` vs `a-b`), dropped characters,
 * and values differing only past the truncation boundary can all collapse to the
 * same string. Since these segments become session directories and agent
 * filenames, a collision would let distinct jobs write to the same location. When
 * the cleaned value no longer matches the raw input we therefore append a short
 * stable hash of the raw input, keeping distinct inputs on distinct paths while
 * leaving already-safe segments untouched and human-readable. */
export declare function sanitizeOutputPathSegment(name: string): string;
/** Create the output file path, ensuring the directory exists.
 *  Mirrors Claude Code's layout: /tmp/{prefix}-{uid}/{encoded-cwd}/{sessionId}/tasks/{agentId}.output */
export declare function createOutputFilePath(cwd: string, agentId: string, sessionId: string): string;
/** Write the initial user prompt entry. */
export declare function writeInitialEntry(path: string, agentId: string, prompt: string, cwd: string): void;
/**
 * Subscribe to session events and flush new messages to the output file on each turn_end.
 * Returns a cleanup function that does a final flush and unsubscribes.
 */
export declare function streamToOutputFile(session: AgentSession, path: string, agentId: string, cwd: string): () => void;
