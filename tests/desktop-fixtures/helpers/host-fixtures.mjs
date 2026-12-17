// Minimal, FAITHFUL host-event fixtures for the correlator tests.
// Copied from the observed opencode 2.4.2 host probe
// (archive/2026-12-02-cu-session-lifecycle/host-probe/evidence, observer A):
//   summary.json + probe-events.jsonl (226 durable events, 6 sessions, no gaps).
//
// Correlator contract (src/event-correlator.ts + worker/coordinator notes):
//   * Consume ONLY { id, type, durable:{aggregateID,seq,version}, data }.
//   * `signalSnapshot` is probe LOG — never consumed.
//   * Join: a tool call's ctx.messageID == session.step.started data.assistantMessageID.
//   * One execution = session.execution.started (its `id` is the execution key)
//     through the next terminal; every step.started inside maps to that SAME key.
//   * Terminals carry ONLY data.sessionID; ownership by span, never "latest".

export const SESSIONS = {
  A: "ses_dcac8814cffeMlyoQLHAjhzCIg",
  B: "ses_dcac87d11ffezBCrtpHRb4Qiiy",
  F: "ses_dcac87c64ffeNi38NVJ7RACVqR",
  L: "ses_dcac87a61ffesaKvP9f5vEq37p",
  I: "ses_dcac871e8ffejFPHdXFLMIK3jZ",
  M: "ses_dcac86af8ffeZse9IN4KuUt7Ye",
}

const A = SESSIONS.A
const L = SESSIONS.L
const M = SESSIONS.M

// Real ids + assistantMessageIDs lifted verbatim from probe-events.jsonl.
export const A_EXEC1_KEY = "evt_2353781a5001E4ndiMo6WXwmSA" // execution key
export const A_MSG1 = "msg_2353781b9001o6ntjjpPsns3Jo" // step.started seq5
export const A_MSG1B = "msg_235378205001UM0viH01cM5pJD" // step.started seq13
export const A_EXEC2_KEY = "evt_23537824a001ghBs1EZHIbW0s7"
export const A_MSG2 = "msg_235378255001uwYfvftBN0WAVP" // step.started seq23
export const M_KEY = "evt_235379515001neNJ5dtN6e8P2Y"
export const M_MSG1 = "msg_23537951f001tK0bYAgFR8TCjJ" // seq5
export const M_MSG2 = "msg_2353796a3001mWUFzyK8NJQqVc" // seq13
export const M_MSG3 = "msg_2353796c0001xcdY8Fi5ReR0vA" // seq21
export const L1_KEY = "evt_2353785a9001sT1cVm70OZeQ8v"
export const L1_MSG = "msg_2353785b2001J2pP6hPHIlXO1i" // seq5
export const L2_KEY = "evt_235378d71001yuqldVP7Soa2kl"
export const L2_MSG = "msg_235378d7b0012GSIFZHc61jmpI" // seq17

export const started = (id, agg, seq) => ({
  id,
  type: "session.execution.started",
  durable: { aggregateID: agg, seq, version: 1 },
  data: { sessionID: agg },
})
export const stepStarted = (id, agg, seq, assistantMessageID) => ({
  id,
  type: "session.step.started",
  durable: { aggregateID: agg, seq, version: 1 },
  data: { sessionID: agg, assistantMessageID },
})
export const terminal = (id, agg, seq, kind = "succeeded", data = {}) => ({
  id,
  type: `session.execution.${kind}`,
  durable: { aggregateID: agg, seq, version: 1 },
  data: { sessionID: agg, ...data },
})
export const deleted = (id, agg, seq) => ({
  id,
  type: "session.deleted",
  durable: { aggregateID: agg, seq, version: 2 },
  data: { sessionID: agg },
})
export const filler = (agg, seq) => ({
  id: `ph-${agg}-${seq}`,
  type: "session.usage.updated",
  durable: { aggregateID: agg, seq, version: 1 },
  data: { sessionID: agg },
})

/** Contiguous seq stream from min..max, overriding selected seqs. A
 *  types-filter that drops non-lifecycle events fakes gaps, so the FULL
 *  per-aggregate stream is represented here. */
export function stream(agg, min, max, overrides = {}) {
  const out = []
  for (let s = min; s <= max; s++) out.push(overrides[s] ?? filler(agg, s))
  return out
}

// A: exec1 seq2..19 (two steps), exec2 seq21..37 (one step), deleted 38.
export const A_EXEC1 = {
  started: started(A_EXEC1_KEY, A, 2),
  step1: stepStarted("evt_a_s5", A, 5, A_MSG1),
  step2: stepStarted("evt_a_s13", A, 13, A_MSG1B),
  terminal: terminal("evt_235378219001KTAVVbjYkMU8TV", A, 19, "succeeded"),
}
export const A_EXEC2 = {
  started: started(A_EXEC2_KEY, A, 21),
  step: stepStarted("evt_a_s23", A, 23, A_MSG2),
  terminal: terminal("evt_23537828c001zVPRH0vpHWX1BA", A, 37, "succeeded"),
}
export const A_DELETE = deleted("evt_23537944f001L4gAYD8iLlOsGa", A, 38)

// M: ONE execution (seq2..27) spanning THREE steps.
export const M_EXEC = {
  started: started(M_KEY, M, 2),
  step1: stepStarted("evt_m_s5", M, 5, M_MSG1),
  step2: stepStarted("evt_m_s13", M, 13, M_MSG2),
  step3: stepStarted("evt_m_s21", M, 21, M_MSG3),
  terminal: terminal("evt_2353796d0001aauK6dyZ3OQIMK", M, 27, "succeeded"),
}

// L: L1 interrupted (seq2..13), fresh L2 (seq15..31).
export const L1_EXEC = {
  started: started(L1_KEY, L, 2),
  step: stepStarted("evt_l_s5", L, 5, L1_MSG),
  terminal: terminal("evt_2353787560020R5K96mBqYqGAf", L, 13, "interrupted", { reason: "user" }),
}
export const L2_EXEC = {
  started: started(L2_KEY, L, 15),
  step: stepStarted("evt_l_s17", L, 17, L2_MSG),
  terminal: terminal("evt_235378db00011D0DeeAwKbj8ks", L, 31, "succeeded"),
}
