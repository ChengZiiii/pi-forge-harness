import { randomUUID } from "node:crypto";

export const ASK_COORDINATOR_TOOL_NAME = "ask_coordinator";
export const ANSWER_WORKER_QUESTION_TOOL_NAME = "answer_worker_question";
export const WORKER_QUESTION_LIMIT_PER_ATTEMPT = 3;

export interface WorkerQuestionScope {
  sessionId: string;
  runId: string;
  generation: number;
  agentId: string;
  attempt: number;
  childSessionId: string;
}

export interface WorkerQuestionInput {
  question: string;
  context?: string;
}

export interface PendingWorkerQuestion extends WorkerQuestionScope {
  questionId: string;
  question: string;
  context?: string;
  createdAt: number;
}

export interface WorkerQuestionAnswer {
  questionId: string;
  answer: string;
}

interface QuestionCall {
  fingerprint: string;
  promise: Promise<WorkerQuestionAnswer>;
  questionId: string;
}

interface PendingEntry {
  question: PendingWorkerQuestion;
  resolve: (value: WorkerQuestionAnswer) => void;
  reject: (reason: Error) => void;
  signal?: AbortSignal;
  abort?: () => void;
  settled: boolean;
  authorizeAnswer: () => boolean;
}

function scopeKey(scope: Pick<WorkerQuestionScope, "agentId" | "attempt">): string {
  return `${scope.agentId}\u0000${scope.attempt}`;
}

function codePointLength(value: string): number | undefined {
  let count = 0;
  for (let index = 0; index < value.length; index++, count++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return undefined;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) return undefined;
  }
  return count;
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/** In-memory, attempt-bound request/reply rendezvous. No question is restored after restart. */
export class WorkerQuestionBroker {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly calls = new Map<string, Map<string, QuestionCall>>();

  ask(
    scope: WorkerQuestionScope,
    toolCallId: string,
    input: WorkerQuestionInput,
    signal: AbortSignal | undefined,
    notify: (question: PendingWorkerQuestion) => void | Promise<void>,
    authorizeAnswer: () => boolean = () => true,
  ): Promise<WorkerQuestionAnswer> {
    const questionLength = codePointLength(input.question);
    const contextLength = input.context === undefined ? 0 : codePointLength(input.context);
    if (questionLength === undefined || questionLength < 1 || questionLength > 4_000 || !input.question.trim()) {
      return Promise.reject(new Error("Worker question must be 1-4000 valid Unicode code points"));
    }
    if (input.context !== undefined && (contextLength === undefined || contextLength > 8_000)) {
      return Promise.reject(new Error("Worker question context must be at most 8000 valid Unicode code points"));
    }
    if (typeof toolCallId !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$/.test(toolCallId)) {
      return Promise.reject(new Error("Worker question call identity is unavailable"));
    }
    if (signal?.aborted) return Promise.reject(new Error("Worker question cancelled"));

    const key = scopeKey(scope);
    let attemptCalls = this.calls.get(key);
    if (!attemptCalls) {
      attemptCalls = new Map();
      this.calls.set(key, attemptCalls);
    }
    const fingerprint = JSON.stringify([input.question, input.context ?? null]);
    const existing = attemptCalls.get(toolCallId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return Promise.reject(new Error("Worker question call ID was reused with different content"));
      const pending = this.pending.get(existing.questionId);
      if (!pending) return Promise.reject(new Error("Worker question call has already settled"));
      if (signal?.aborted) return Promise.reject(new Error("Worker question cancelled"));
      if (!authorizeAnswer()) {
        this.cancel(pending.question.questionId, "Worker question authorization is no longer active");
        return Promise.reject(new Error("Worker question authorization is no longer active"));
      }
      if (signal && !pending.signal) {
        pending.signal = signal;
        pending.abort = () => this.cancel(pending.question.questionId, "Worker question cancelled");
        signal.addEventListener("abort", pending.abort, { once: true });
      }
      return existing.promise;
    }
    if (attemptCalls.size >= WORKER_QUESTION_LIMIT_PER_ATTEMPT) {
      return Promise.reject(new Error(`Worker question limit reached (${WORKER_QUESTION_LIMIT_PER_ATTEMPT} per attempt)`));
    }

    const question: PendingWorkerQuestion = {
      ...scope,
      questionId: randomUUID(),
      question: input.question,
      ...(input.context !== undefined ? { context: input.context } : {}),
      createdAt: Date.now(),
    };
    let resolve!: (value: WorkerQuestionAnswer) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<WorkerQuestionAnswer>((res, rej) => { resolve = res; reject = rej; });
    const entry: PendingEntry = { question, resolve, reject, signal, settled: false, authorizeAnswer };
    this.pending.set(question.questionId, entry);
    attemptCalls.set(toolCallId, { fingerprint, promise, questionId: question.questionId });
    void promise.catch(() => undefined);

    if (signal) {
      entry.abort = () => this.cancel(question.questionId, "Worker question cancelled");
      signal.addEventListener("abort", entry.abort, { once: true });
    }
    void Promise.resolve().then(() => notify(question)).catch((error) => {
      this.cancel(question.questionId, `Coordinator question delivery failed: ${errorText(error)}`);
    });
    return promise;
  }

  answer(questionId: string, answer: string, canAnswer: () => boolean = () => true): boolean {
    const entry = this.pending.get(questionId);
    if (!entry || entry.settled) return false;
    if (!entry.authorizeAnswer() || !canAnswer()) {
      this.cancel(questionId, "Worker question authorization is no longer active");
      return false;
    }
    entry.settled = true;
    this.pending.delete(questionId);
    this.cleanupSignal(entry);
    entry.resolve({ questionId, answer });
    return true;
  }

  cancel(questionId: string, reason: string): boolean {
    const entry = this.pending.get(questionId);
    if (!entry || entry.settled) return false;
    entry.settled = true;
    this.pending.delete(questionId);
    this.cleanupSignal(entry);
    entry.reject(new Error(reason));
    return true;
  }

  cancelAttempt(agentId: string, attempt: number | undefined, reason: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.question.agentId === agentId && (attempt === undefined || entry.question.attempt === attempt)) {
        this.cancel(entry.question.questionId, reason);
      }
    }
  }

  cancelAll(reason: string): void {
    for (const entry of [...this.pending.values()]) this.cancel(entry.question.questionId, reason);
    this.calls.clear();
  }

  list(sessionId: string, runId: string, generation: number): PendingWorkerQuestion[] {
    return [...this.pending.values()]
      .map(entry => entry.question)
      .filter(question => question.sessionId === sessionId && question.runId === runId && question.generation === generation)
      .map(question => ({ ...question }));
  }

  has(questionId: string): boolean {
    return this.pending.has(questionId);
  }

  isAuthorized(questionId: string): boolean {
    const entry = this.pending.get(questionId);
    return Boolean(entry && !entry.settled && entry.authorizeAnswer());
  }

  private cleanupSignal(entry: PendingEntry): void {
    if (entry.signal && entry.abort) entry.signal.removeEventListener("abort", entry.abort);
    entry.abort = undefined;
  }
}
