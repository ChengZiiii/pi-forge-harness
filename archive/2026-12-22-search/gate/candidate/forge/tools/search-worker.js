// jsGrep CPU isolation + serialized matcher worker (change
// fix-search-server-blocking, D5 + review round 3): ONE worker_threads
// worker serves ALL of a search's regex/matching/parse work —
//   kind "grep":   jsGrep (the JS fallback engine's regex),
//   kind "rgparse": one oversized rg --json line → result row (off-loop
//                   JSON.parse; the host mapping is mirrored EXACTLY and
//                   pinned by parity tests),
//   kind "match":  pre-compiled (src, flags) regex tests against subjects
//                   (glob/include/ignore batches — the host compiles with
//                   its own globToRegExp/strictGlobToRegExp, the worker only
//                   RUNS the compiled source, so there is no second glob
//                   implementation to drift),
// all SERIALIZED (one in-flight task at a time). A deadline therefore can
// only ever hit the task that owns the worker — queued (innocent) tasks are
// re-ordered onto the recycled fresh worker, never skipped, and a deadline
// counts from the task's OWN start (queued time is never counted).
//
// Probe P1 measured the alternative directly: the SAME pathological regex
// on-loop blocked a concurrent session create for 1.2s (health p50 543ms)
// while the worker arm kept health p50 at 1.34ms.
//
// Failure posture: for kind "grep", every unavailable/wedged/transport-dead
// path SKIPS the file WITH A DISCLOSURE (never fake success, never on-loop
// regex). For kinds "match"/"rgparse"/"rgfeed" the engine THROWS — and the
// walker/wiring treat that as "filtering unavailable" (over-inclusive,
// disclosed) or a loud query error: there is NO host-regex / host-JSON.parse
// fallback anywhere (review round 4).
//
// The worker source below is a FIXED literal (never user-code concatenation);
// only structured data crosses the port. Plain string lines (NOT a template
// literal): the grep escape regex contains `${}`, which a template would
// interpolate.
import { Worker } from "node:worker_threads";
/** Per-run deadline for the worker branch (grep kind): a wedged worker is
 * terminated and the query fails explicitly (never a silent skip). */
export const JS_GREP_WORKER_DEADLINE_MS = 10000;
/** Fixed cap on tests per postMessage (review round 4): a directory's
 * entries×rules matrix crosses to the worker in bounded messages, never as
 * one million-object payload. */
export const MATCH_BATCH_MESSAGE_TESTS = 512;
// Fixed worker source. CJS (eval workers get require). Protocol: one request
// per message; response {seq, ok, ...} | {seq, ok:false, error, name}.
const JS_WORKER_SOURCE = [
    "const { parentPort } = require('node:worker_threads')",
    "const compiled = new Map()",
    "function compiledRegex(src, flags) {",
    "  const key = src + '\\u0000' + flags",
    "  let re = compiled.get(key)",
    "  if (re === undefined) { re = new RegExp(src, flags); if (compiled.size >= 4096) compiled.clear(); compiled.set(key, re) }",
    "  return re",
    "}",
    "function jsGrepWorker(bytes, input) {",
    "  if (bytes.subarray(0, 8192).includes(0)) return []",
    "  const pattern = input.literal ? input.pattern.replace(/[.*+?^${}()|[\\]\\\\]/g, \"\\\\$&\") : input.pattern",
    "  const regex = new RegExp(pattern, input.caseSensitive === false ? 'giu' : 'gu')",
    "  let offset = 0, line = 0, retained = 0",
    "  const result = []",
    "  while (offset < bytes.length) {",
    "    const lf = bytes.indexOf(10, offset)",
    "    const end = lf < 0 ? bytes.length : lf + 1",
    "    const text = bytes.toString('utf8', offset, end)",
    "    const body = lf < 0 ? text : text.slice(0, -1)",
    "    line++",
    "    const submatches = []",
    "    for (const m of body.matchAll(regex)) {",
    "      const start = Buffer.byteLength(body.slice(0, m.index))",
    "      submatches.push({ text: m[0].slice(0, 2000), start, end: start + Buffer.byteLength(m[0]) })",
    "      if (submatches.length === 100) break",
    "    }",
    "    if (submatches.length) {",
    "      const row = { line, offset, text: text.length > 2000 ? text.slice(0, 2000) + '...' : text, submatches }",
    "      result.push(row); retained += Buffer.byteLength(JSON.stringify(row))",
    "    }",
    "    if (result.length >= (input.limit ?? 100) || retained > 262144) break",
    "    offset = end",
    "  }",
    "  return result",
    "}",
    // Mirrors the wiring's host rg --json row mapping EXACTLY (parity-pinned).
    "function rgParseLine(line) {",
    "  const event = JSON.parse(line)",
    "  if (!event || event.type !== 'match' || !event.data) return null",
    "  const d = event.data",
    "  const raw = (d.lines && d.lines.text) != null ? d.lines.text : Buffer.from((d.lines && d.lines.bytes) || '', 'base64').toString('utf8')",
    "  const subs = Array.isArray(d.submatches) ? d.submatches : []",
    "  return {",
    "    line: typeof d.line_number === 'number' ? d.line_number : 0,",
    "    offset: typeof d.absolute_offset === 'number' ? d.absolute_offset : 0,",
    "    text: raw.length > 2000 ? raw.slice(0, 2000) + '...' : raw,",
    "    submatches: subs.slice(0, 100).map(sm => ({ text: (sm.match && sm.match.text) != null ? sm.match.text : Buffer.from((sm.match && sm.match.bytes) || '', 'base64').toString('utf8'), start: sm.start, end: sm.end }))",
    "  }",
    "}",
    // --- incremental rg --json extractor (structural tokenizer) ---
    "const TEXT_KEEP = 2001",
    "const KEY_CAP = 64",
    "const TYPE_CAP = 40",
    "const SUB_KEEP = 100",
    "const B64_KEEP_BYTES = 8100",
    "const B64A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'",
    "const B64V = new Int8Array(256).fill(-1)",
    "for (let i = 0; i < B64A.length; i++) B64V[B64A.charCodeAt(i)] = i",
    "const EXTRACTS = new Map()",
    "function newExtractor() {",
    "  return { st: 0, left: Buffer.alloc(0), isMatch: false, dead: false, done: false,",
    "    line: -1, offset: -1, typeAcc: '', keyAcc: '', keyOver: false, appendMode: '', strOpen: false,",
    "    numAcc: '', numTarget: 0, text: '', trunc: false,",
    "    b64rem: '', b64parts: [], b64len: 0, b64full: false, b64field: 0, b64esc: false, b64uni: 0, b64uacc: 0,",
    "    subs: [], cur: null, curText: '',",
    "    esc: false, uni: 0, uniAcc: 0, u8need: 0, u8acc: 0, readingKey: false,",
    "    skipKind: 0, skipDepth: 0, skipRet: 0, skipEsc: false, skipUni: 0, skipInStr: false }",
    "}",
    "// One byte of a BASE64 field's JSON string (review round 5): escape",
    "// sequences (incl. \\uXXXX, chunk-split-safe) are UNESCAPED BEFORE the",
    "// base64 alphabet filter — parity with the JSON.parse-based inline path",
    "// ('\\u0051UJD' must decode like 'QUJD').",
    "function feedB64Char(st, cp) {",
    "  if (cp >= 128) return",
    "  const bv = B64V[cp]",
    "  if (bv < 0) return",
    "  st.b64rem += B64A[bv]",
    "  if (st.b64rem.length !== 4) return",
    "  const grp = Buffer.from(st.b64rem, 'base64')",
    "  st.b64rem = ''",
    "  if (st.b64len < B64_KEEP_BYTES) { st.b64parts.push(grp); st.b64len += grp.length } else st.b64full = true",
    "}",
    "function b64JsonByte(st, b) {",
    "  if (st.b64uni > 0) {",
    "    const h = b >= 48 && b <= 57 ? b - 48 : b >= 97 && b <= 102 ? b - 87 : b >= 65 && b <= 70 ? b - 55 : -1",
    "    if (h < 0) st.b64uni = 0",
    "    else { st.b64uacc = st.b64uacc * 16 + h; if (--st.b64uni === 0) feedB64Char(st, st.b64uacc) }",
    "    return",
    "  }",
    "  if (st.b64esc) {",
    "    st.b64esc = false",
    "    if (b === 117) { st.b64uni = 4; st.b64uacc = 0; return }",
    "    feedB64Char(st, b === 34 ? 34 : b === 92 ? 92 : b === 47 ? 47 : b === 98 ? 8 : b === 102 ? 12 : b === 110 ? 10 : b === 114 ? 13 : b === 116 ? 9 : b)",
    "    return",
    "  }",
    "  if (b === 92) { st.b64esc = true; return }",
    "  feedB64Char(st, b)",
    "}",
    "function appendCode(st, cp) {",
    "  const c = String.fromCodePoint(cp)",
    "  if (st.appendMode === 'type') { if (st.typeAcc.length < TYPE_CAP) st.typeAcc += c }",
    "  else if (st.appendMode === 'key') { if (st.keyAcc.length < KEY_CAP) st.keyAcc += c; else st.keyOver = true }",
    "  else if (st.appendMode === 'text') { if (st.text.length < 2001) st.text += c }",
    "  else if (st.appendMode === 'mtext' && st.curText.length < 2000) st.curText += c",
    "}",
    "// One byte of a CAPTURED string (escapes and raw UTF-8 decoded; both are",
    "// chunk-split-safe). Returns 1 when the closing quote was consumed.",
    "function strByte(st, b) {",
    "  if (st.uni > 0) {",
    "    const h = b >= 48 && b <= 57 ? b - 48 : b >= 97 && b <= 102 ? b - 87 : b >= 65 && b <= 70 ? b - 55 : -1",
    "    if (h < 0) { st.uni = 0; return strByte(st, b) }",
    "    st.uniAcc = st.uniAcc * 16 + h",
    "    if (--st.uni === 0) { appendCode(st, st.uniAcc); st.uniAcc = 0 }",
    "    return 0",
    "  }",
    "  if (st.esc) {",
    "    st.esc = false",
    "    if (b === 117) { st.uni = 4; st.uniAcc = 0; return 0 }",
    "    if (b === 34) appendCode(st, 34)",
    "    else if (b === 92) appendCode(st, 92)",
    "    else if (b === 47) appendCode(st, 47)",
    "    else if (b === 98) appendCode(st, 8)",
    "    else if (b === 102) appendCode(st, 12)",
    "    else if (b === 110) appendCode(st, 10)",
    "    else if (b === 114) appendCode(st, 13)",
    "    else if (b === 116) appendCode(st, 9)",
    "    return 0",
    "  }",
    "  if (b === 92) { st.esc = true; return 0 }",
    "  if (b === 34) return 1",
    "  if (st.u8need > 0) {",
    "    st.u8acc = (st.u8acc << 6) | (b & 63)",
    "    st.u8need--",
    "    if (st.u8need === 0) appendCode(st, st.u8acc)",
    "    return 0",
    "  }",
    "  if (b < 128) { appendCode(st, b); return 0 }",
    "  if (b >= 240) { st.u8acc = b & 7; st.u8need = 3; return 0 }",
    "  if (b >= 224) { st.u8acc = b & 15; st.u8need = 2; return 0 }",
    "  if (b >= 192) { st.u8acc = b & 31; st.u8need = 1; return 0 }",
    "  return 0",
    "}",
    "// One byte of a SKIPPED string (no capture; \\uXXXX skipped blindly).",
    "function skipStringByte(st, b) {",
    "  if (st.skipUni > 0) { st.skipUni--; return 0 }",
    "  if (st.skipEsc) { st.skipEsc = false; if (b === 117) st.skipUni = 4; return 0 }",
    "  if (b === 92) { st.skipEsc = true; return 0 }",
    "  if (b === 34) return 1",
    "  return 0",
    "}",
    "function isWs(b) { return b === 32 || b === 9 || b === 10 || b === 13 }",
    "function startString(st, mode) {",
    "  st.strOpen = true; st.esc = false; st.uni = 0; st.uniAcc = 0; st.u8need = 0; st.u8acc = 0; st.appendMode = mode",
    "}",
    "function assignNum(st) {",
    "  const v = Number.parseInt(st.numAcc || '0', 10) || 0",
    "  if (st.numTarget === 1) st.line = v",
    "  else if (st.numTarget === 2) st.offset = v",
    "  else if (st.numTarget === 3 && st.cur) st.cur.start = v",
    "  else if (st.numTarget === 4 && st.cur) st.cur.end = v",
    "}",
    "function feedExtractor(st, chunk) {",
    "  const buf = st.left.length ? Buffer.concat([st.left, chunk]) : chunk",
    "  const n = buf.length",
    "  let i = 0",
    "  while (i < n && st.st !== 255 && !st.dead) {",
    "    const b = buf[i]",
    "    switch (st.st) {",
    "      case 0:",
    "        if (isWs(b)) { i++; break }",
    "        if (b === 123) { st.st = 1; i++ } else st.dead = true",
    "        break",
    "      case 1:",
    "        if (st.readingKey) {",
    "          if (strByte(st, b) === 1) {",
    "            st.readingKey = false",
    "            st.strOpen = false",
    "            const k = st.keyOver ? '' : st.keyAcc",
    "            if (k === 'type') st.st = 2",
    "            else if (k === 'data') st.st = 4",
    "            else { st.skipRet = 3; st.skipKind = 0; st.st = 12 }",
    "          }",
    "          i++",
    "          break",
    "        }",
    "        if (isWs(b)) { i++; break }",
    "        if (b === 34) { st.keyAcc = ''; st.keyOver = false; st.readingKey = true; startString(st, 'key'); i++; break }",
    "        if (b === 125) { st.done = true; st.st = 255; i++; break }",
    "        st.dead = true",
    "        break",
    "      case 2:",
    "        if (!st.strOpen) {",
    "          if (isWs(b) || b === 58) { i++; break }",
    "          if (b === 34) { st.typeAcc = ''; startString(st, 'type'); i++; break }",
    "          st.skipRet = 3; st.skipKind = 0; st.st = 12; break",
    "        }",
    "        if (strByte(st, b) === 1) {",
    "          st.strOpen = false",
    "          st.isMatch = st.typeAcc === 'match'",
    "          if (!st.isMatch) { st.dead = true; st.st = 255 } else st.st = 3",
    "        }",
    "        i++",
    "        break",
    "      case 3:",
    "        if (isWs(b)) { i++; break }",
    "        if (b === 44) { st.st = 1; i++; break }",
    "        if (b === 125) { st.done = true; st.st = 255; i++; break }",
    "        st.dead = true",
    "        break",
    "      case 4:",
    "        if (isWs(b) || b === 58) { i++; break }",
    "        if (b === 123) { st.st = 5; i++; break }",
    "        st.dead = true",
    "        break",
    "      case 5:",
    "        if (st.readingKey) {",
    "          if (strByte(st, b) === 1) {",
    "            st.readingKey = false",
    "            st.strOpen = false",
    "            const k = st.keyOver ? '' : st.keyAcc",
    "            if (k === 'line_number') { st.numTarget = 1; st.numAcc = ''; st.st = 6 }",
    "            else if (k === 'absolute_offset') { st.numTarget = 2; st.numAcc = ''; st.st = 6 }",
    "            else if (k === 'lines') st.st = 8",
    "            else if (k === 'submatches') st.st = 13",
    "            else { st.skipRet = 7; st.skipKind = 0; st.st = 12 }",
    "          }",
    "          i++",
    "          break",
    "        }",
    "        if (isWs(b)) { i++; break }",
    "        if (b === 34) { st.keyAcc = ''; st.keyOver = false; st.readingKey = true; startString(st, 'key'); i++; break }",
    "        if (b === 125) { st.st = 3; i++; break }",
    "        st.dead = true",
    "        break",
    "      case 6:",
    "        if (st.numAcc === '' && (isWs(b) || b === 58)) { i++; break }",
    "        if ((b >= 48 && b <= 57) || b === 45 || b === 43 || b === 46 || b === 101 || b === 69) {",
    "          if (st.numAcc.length < 24) st.numAcc += String.fromCharCode(b)",
    "          i++; break",
    "        }",
    "        assignNum(st)",
    "        st.st = 7",
    "        break",
    "      case 7:",
    "        if (isWs(b)) { i++; break }",
    "        if (b === 44) { st.st = 5; i++; break }",
    "        if (b === 125) { st.st = 3; i++; break }",
    "        st.dead = true",
    "        break",
    "      case 8:",
    "        if (isWs(b) || b === 58) { i++; break }",
    "        if (b === 123) { st.st = 9; i++; break }",
    "        st.skipRet = 7; st.skipKind = 0; st.st = 12",
    "        break",
    "      case 9:",
    "        if (st.readingKey) {",
    "          if (strByte(st, b) === 1) {",
    "            st.readingKey = false",
    "            st.strOpen = false",
    "            const k = st.keyOver ? '' : st.keyAcc",
    "            if (k === 'text') { st.st = 10; st.strOpen = false }",
    "            else if (k === 'bytes') { st.st = 11; st.strOpen = false }",
    "            else { st.skipRet = 23; st.skipKind = 0; st.st = 12 }",
    "          }",
    "          i++",
    "          break",
    "        }",
    "        if (isWs(b)) { i++; break }",
    "        if (b === 34) { st.keyAcc = ''; st.keyOver = false; st.readingKey = true; startString(st, 'key'); i++; break }",
    "        if (b === 125) { st.st = 7; i++; break }",
    "        st.dead = true",
    "        break",
    "      case 10:",
    "        if (!st.strOpen) {",
    "          if (isWs(b) || b === 58) { i++; break }",
    "          if (b === 34) { st.text = ''; st.trunc = false; startString(st, 'text'); i++; break }",
    "          st.skipRet = 23; st.skipKind = 0; st.st = 12; break",
    "        }",
    "        if (st.trunc) {",
    "          if (skipStringByte(st, b) === 1) { st.strOpen = false; st.st = 23 }",
    "          i++",
    "          break",
    "        }",
    "        if (strByte(st, b) === 1) { st.strOpen = false; st.st = 23; i++; break }",
    "        if (st.text.length >= 2001 && !st.trunc) { st.trunc = true; st.skipEsc = st.esc; st.skipUni = st.uni; st.esc = false; st.uni = 0 }",
    "        i++",
    "        break",
    "      case 11:",
    "        if (!st.strOpen) {",
    "          if (isWs(b) || b === 58) { i++; break }",
    "          if (b === 34) { st.b64rem = ''; st.b64parts = []; st.b64len = 0; st.b64full = false; st.b64field = 0; st.b64esc = false; st.b64uni = 0; st.b64uacc = 0; st.strOpen = true; i++; break }",
    "          st.skipRet = 23; st.skipKind = 0; st.st = 12; break",
    "        }",
    "        if (b === 34) {",
    "          st.strOpen = false",
    "          if (st.b64rem) { st.b64parts.push(Buffer.from(st.b64rem, 'base64')); st.b64rem = '' }",
    "          st.text = Buffer.concat(st.b64parts).toString('utf8')",
    "          st.trunc = false",
    "          st.st = 23",
    "          i++",
    "          break",
    "        }",
    "        b64JsonByte(st, b)",
    "        i++",
    "        break",
    "      case 12:",
    "        if (st.skipKind === 0) {",
    "          if (isWs(b) || b === 58) { i++; break }",
    "          if (b === 34) { st.skipKind = 1; st.skipEsc = false; st.skipUni = 0; i++; break }",
    "          if (b === 123 || b === 91) { st.skipKind = 2; st.skipDepth = 1; st.skipEsc = false; st.skipUni = 0; st.skipInStr = false; i++; break }",
    "          if (b === 45 || (b >= 48 && b <= 57)) { st.skipKind = 3; i++; break }",
    "          if (b === 116 || b === 102 || b === 110) { st.skipKind = 4; i++; break }",
    "          st.dead = true",
    "          break",
    "        }",
    "        if (st.skipKind === 1) { if (skipStringByte(st, b) === 1) st.st = st.skipRet; i++; break }",
    "        if (st.skipKind === 2) {",
    "          if (st.skipInStr) { if (skipStringByte(st, b) === 1) st.skipInStr = false; i++; break }",
    "          if (b === 34) { st.skipInStr = true; i++; break }",
    "          if (b === 123 || b === 91) { st.skipDepth++; i++; break }",
    "          if (b === 125 || b === 93) { st.skipDepth--; if (st.skipDepth === 0) st.st = st.skipRet; i++; break }",
    "          i++",
    "          break",
    "        }",
    "        if (b === 44 || b === 125 || b === 93 || isWs(b)) { st.st = st.skipRet; break }",
    "        i++",
    "        break",
    "      case 13:",
    "        if (isWs(b) || b === 58) { i++; break }",
    "        if (b === 91) { st.st = 14; i++; break }",
    "        st.dead = true",
    "        break",
    "      case 14:",
    "        if (isWs(b)) { i++; break }",
    "        if (b === 123) { st.cur = { text: '', start: 0, end: 0 }; st.curText = ''; st.st = 15; i++; break }",
    "        if (b === 93) { st.st = 7; i++; break }",
    "        st.dead = true",
    "        break",
    "      case 15:",
    "        if (st.readingKey) {",
    "          if (strByte(st, b) === 1) {",
    "            st.readingKey = false",
    "            st.strOpen = false",
    "            const k = st.keyOver ? '' : st.keyAcc",
    "            if (k === 'match') st.st = 17",
    "            else if (k === 'start') { st.numTarget = 3; st.numAcc = ''; st.st = 21 }",
    "            else if (k === 'end') { st.numTarget = 4; st.numAcc = ''; st.st = 21 }",
    "            else { st.skipRet = 16; st.skipKind = 0; st.st = 12 }",
    "          }",
    "          i++",
    "          break",
    "        }",
    "        if (isWs(b)) { i++; break }",
    "        if (b === 34) { st.keyAcc = ''; st.keyOver = false; st.readingKey = true; startString(st, 'key'); i++; break }",
    "        if (b === 125) {",
    "          if (st.cur && st.subs.length < SUB_KEEP) st.subs.push(st.cur)",
    "          st.cur = null",
    "          st.st = 22",
    "          i++",
    "          break",
    "        }",
    "        st.dead = true",
    "        break",
    "      case 16:",
    "        if (isWs(b)) { i++; break }",
    "        if (b === 44) { st.st = 15; i++; break }",
    "        if (b === 125) {",
    "          if (st.cur && st.subs.length < SUB_KEEP) st.subs.push(st.cur)",
    "          st.cur = null",
    "          st.st = 22",
    "          i++",
    "          break",
    "        }",
    "        st.dead = true",
    "        break",
    "      case 17:",
    "        if (isWs(b) || b === 58) { i++; break }",
    "        if (b === 123) { st.st = 18; i++; break }",
    "        st.dead = true",
    "        break",
    "      case 18:",
    "        if (st.readingKey) {",
    "          if (strByte(st, b) === 1) {",
    "            st.readingKey = false",
    "            st.strOpen = false",
    "            const k = st.keyOver ? '' : st.keyAcc",
    "            if (k === 'text') { st.curText = ''; st.st = 19; st.strOpen = false }",
    "            else if (k === 'bytes') { st.st = 20; st.strOpen = false }",
    "            else { st.skipRet = 24; st.skipKind = 0; st.st = 12 }",
    "          }",
    "          i++",
    "          break",
    "        }",
    "        if (isWs(b)) { i++; break }",
    "        if (b === 34) { st.keyAcc = ''; st.keyOver = false; st.readingKey = true; startString(st, 'key'); i++; break }",
    "        if (b === 125) { st.st = 16; i++; break }",
    "        st.dead = true",
    "        break",
    "      case 19:",
    "        if (!st.strOpen) {",
    "          if (isWs(b) || b === 58) { i++; break }",
    "          if (b === 34) { st.curText = ''; startString(st, 'mtext'); i++; break }",
    "          st.skipRet = 24; st.skipKind = 0; st.st = 12; break",
    "        }",
    "        if (strByte(st, b) === 1) { st.strOpen = false; if (st.cur) st.cur.text = st.curText; st.st = 24 }",
    "        i++",
    "        break",
    "      case 20:",
    "        if (!st.strOpen) {",
    "          if (isWs(b) || b === 58) { i++; break }",
    "          if (b === 34) { st.b64rem = ''; st.b64parts = []; st.b64len = 0; st.b64full = false; st.b64field = 1; st.b64esc = false; st.b64uni = 0; st.b64uacc = 0; st.strOpen = true; i++; break }",
    "          st.skipRet = 24; st.skipKind = 0; st.st = 12; break",
    "        }",
    "        if (b === 34) {",
    "          st.strOpen = false",
    "          if (st.b64rem) { st.b64parts.push(Buffer.from(st.b64rem, 'base64')); st.b64rem = '' }",
    "          if (st.cur) st.cur.text = Buffer.concat(st.b64parts).toString('utf8').slice(0, 2000)",
    "          st.st = 24",
    "          i++",
    "          break",
    "        }",
    "        b64JsonByte(st, b)",
    "        i++",
    "        break",
    "      case 21:",
    "        if (st.numAcc === '' && (isWs(b) || b === 58)) { i++; break }",
    "        if ((b >= 48 && b <= 57) || b === 45 || b === 43 || b === 46 || b === 101 || b === 69) {",
    "          if (st.numAcc.length < 24) st.numAcc += String.fromCharCode(b)",
    "          i++; break",
    "        }",
    "        assignNum(st)",
    "        st.st = 16",
    "        break",
    "      case 22:",
    "        if (isWs(b)) { i++; break }",
    "        if (b === 44) { st.st = 14; i++; break }",
    "        if (b === 93) { st.st = 7; i++; break }",
    "        st.dead = true",
    "        break",
    "      case 24:",
    "        if (isWs(b)) { i++; break }",
    "        if (b === 44) { st.st = 18; i++; break }",
    "        if (b === 125) { st.st = 16; i++; break }",
    "        st.dead = true",
    "        break",
    "      case 23:",
    "        if (isWs(b)) { i++; break }",
    "        if (b === 44) { st.st = 9; i++; break }",
    "        if (b === 125) { st.st = 7; i++; break }",
    "        st.dead = true",
    "        break",
    "      default:",
    "        i++",
    "        break",
    "    }",
    "  }",
    "  st.left = i < n && st.st !== 255 && !st.dead ? Buffer.from(buf.subarray(i)) : Buffer.alloc(0)",
    "}",
    "function finishExtractor(st) {",
    "  if (!st.done || !st.isMatch) return null",
    "  const t = st.trunc || st.text.length > 2000 ? st.text.slice(0, 2000) + '...' : st.text",
    "  return { line: st.line < 0 ? 0 : st.line, offset: st.offset < 0 ? 0 : st.offset, text: t, submatches: st.subs.slice(0, SUB_KEEP) }",
    "}",
    "parentPort.on('message', m => {",
    "  try {",
    "    if (m.kind === 'grep') {",
    "      const matches = jsGrepWorker(Buffer.from(m.bytes, 0, m.byteLength), m.input)",
    "      parentPort.postMessage({ seq: m.seq, ok: true, matches })",
    "      return",
    "    }",
    "    if (m.kind === 'rgparse') {",
    "      parentPort.postMessage({ seq: m.seq, ok: true, row: rgParseLine(m.line) })",
    "      return",
    "    }",
    // Incremental extraction of ONE oversized rg --json event (review round
    // 4): the host streams the event's raw bytes here in bounded chunks. This
    // is a STRUCTURAL tokenizer (strings/numbers/containers tracked with
    // escape and \uXXXX state across chunk boundaries), never a naive string
    // search — keys are only recognized at structural positions, so text
    // content can never be mistaken for a key, and rg's field order is not
    // assumed (fields may reorder). Captures exactly what the historical row
    // mapping kept: line_number, absolute_offset, lines.text (first 2001
    // units) or lines.bytes (decoded, 8 KiB cap), and the first 100 submatch
    // objects — bounded memory regardless of event size.
    "    if (m.kind === 'rgcancel') {",
    "      EXTRACTS.delete(m.id)",
    "      parentPort.postMessage({ seq: m.seq, ok: true, ack: true })",
    "      return",
    "    }",
    "    if (m.kind === 'rgfeed') {",
    "      if (m.open) {",
    "        if (EXTRACTS.has(m.id)) { parentPort.postMessage({ seq: m.seq, ok: false, error: 'rg stream id reused', name: 'Error' }); return }",
    "        EXTRACTS.set(m.id, newExtractor())",
    "      }",
    "      const st = EXTRACTS.get(m.id)",
    "      if (!st) { parentPort.postMessage({ seq: m.seq, ok: false, error: 'rg stream lost', name: 'Error' }); return }",
    "      if (m.chunkLen > 0) feedExtractor(st, Buffer.from(m.chunk, 0, m.chunkLen))",
    "      if (m.last) { EXTRACTS.delete(m.id); parentPort.postMessage({ seq: m.seq, ok: true, row: finishExtractor(st) }) }",
    "      else parentPort.postMessage({ seq: m.seq, ok: true, ack: true })",
    "      return",
    "    }",
    "    if (m.kind === 'match') {",
    "      const rows = (m.tests || []).map(t => compiledRegex(t.src, t.flags).test(t.subject))",
    "      parentPort.postMessage({ seq: m.seq, ok: true, rows })",
    "      return",
    "    }",
    "    parentPort.postMessage({ seq: m.seq, ok: false, error: 'unknown worker op', name: 'Error' })",
    "  } catch (e) {",
    "    parentPort.postMessage({ seq: m.seq, ok: false, error: String((e && e.message) || e), name: String((e && e.name) || 'Error') })",
    "  }",
    "})",
].join("\n");
/**
 * One runner per search call: lazily starts the worker, runs its tasks
 * SERIALLY through it, and is terminated in the caller's finally (and on
 * abort) so no worker or pending task outlives the search. Serialization is
 * the collateral-isolation mechanism: a deadline can only ever hit the task
 * that owns the worker, and a deadline counts from that task's own start.
 * A deadline-wedged worker is RECYCLED (killed, respawned for the next
 * task); a terminated engine (abort, search end) never respawns.
 */
export class JsGrepEngine {
    worker = null;
    unavailable = false;
    terminated = false;
    seq = 0;
    pending = new Map();
    chain = Promise.resolve();
    /** Open oversized-line extraction streams (review round 4): ids are
     * engine-unique so concurrent greps never share worker-side state, and a
     * recycle/terminate drops every stream — feeding a dead stream fails
     * loudly instead of re-parsing mid-event on a fresh worker. */
    /** Live extraction streams: id → worker GENERATION it was opened on
     * (review round 5 rework). The task-start check is POSITIVE — a queued
     * feed runs only when its id is still registered AND the current worker
     * is the same generation the stream was opened on. */
    streams = new Map();
    /** EXPLICITLY cancelled ids (review round 5): their queued feeds skip
     * SILENTLY (dispose semantics) — and the marker SURVIVES a recycle until
     * the queued tasks are drained, so a fresh generation can never resurrect
     * them. Distinct from a LOST generation (no explicit cancel): those
     * queued feeds reject LOUDLY so a live stream can never finish as a
     * silent 0-row success. */
    cancelledStreams = new Set();
    workerGen = 0;
    streamSeq = 0;
    /** Test seam: return null to force the worker-unavailable branches. */
    workerFactory;
    constructor(workerFactory = null) {
        this.workerFactory = workerFactory;
    }
    /** Open a bounded extraction stream; the returned id travels with every
     * rgfeed chunk. The id is bound to the CURRENT worker generation. */
    openRgStream() {
        this.ensureWorker();
        const id = ++this.streamSeq;
        this.streams.set(id, this.workerGen);
        return id;
    }
    ensureWorker() {
        // A terminated engine NEVER respawns — a matchBatch/grep queued behind
        // terminate() must reject at its task-start, not resurrect a worker.
        if (this.terminated || this.unavailable || this.worker)
            return this.worker;
        let w = null;
        try {
            w = this.workerFactory
                ? this.workerFactory()
                : new Worker(JS_WORKER_SOURCE, { eval: true, execArgv: process.execArgv.filter(arg => !arg.startsWith("--input-type")) });
        }
        catch {
            w = null;
        }
        if (!w) {
            this.unavailable = true;
            return null;
        }
        this.workerGen++;
        w.unref();
        w.on("message", (m) => {
            const seq = m?.seq;
            if (typeof seq !== "number")
                return;
            const entry = this.pending.get(seq);
            if (!entry)
                return;
            this.pending.delete(seq);
            if (entry.timer)
                clearTimeout(entry.timer);
            if (!m.ok) {
                const error = new Error(String(m.error ?? "search worker task failed"));
                error.name = String(m.name ?? "Error");
                entry.reject(error);
                return;
            }
            if (m.matches !== undefined)
                entry.resolve(m.matches);
            else if (m.rows !== undefined)
                entry.resolve(m.rows);
            else
                entry.resolve(m.row === undefined ? null : m.row);
        });
        const failAll = (message) => {
            this.worker = null;
            const entries = [...this.pending.values()];
            this.pending.clear();
            for (const entry of entries) {
                if (entry.timer)
                    clearTimeout(entry.timer);
                entry.reject(new Error(message));
            }
        };
        w.on("error", error => failAll(`search worker unavailable: ${String(error)}`));
        w.on("exit", () => { if (this.worker === w)
            failAll("search worker exited"); });
        this.worker = w;
        return w;
    }
    /** Kill the worker and settle every pending task as failed, but let the
     * NEXT task respawn (deadline/transport recovery — one pathological file
     * must not blind the rest of the search). Idempotent. */
    shutdown = Promise.resolve();
    recycle() {
        const w = this.worker;
        this.worker = null;
        // The worker's extraction-stream state dies with it (review round 4);
        // the id → generation map goes with it, so queued feeds of ANY dead
        // generation skip at task start (review round 5 rework).
        this.streams.clear();
        if (w) {
            this.shutdown = w.terminate();
        }
        const entries = [...this.pending.values()];
        this.pending.clear();
        for (const entry of entries) {
            if (entry.timer)
                clearTimeout(entry.timer);
            entry.reject(new Error("search worker recycled"));
        }
    }
    /** Kill the worker permanently: no task may dispatch (or respawn) after a
     * terminate — abort and search-end own this path. Idempotent. */
    terminate() {
        this.terminated = true;
        this.recycle();
        return this.shutdown;
    }
    /** All matcher deadlines reject: no dead engine may return a false negative. */
    dispatch(kind, payload, opts = {}) {
        // Re-checked at TASK START (review round 4): a task queued behind
        // terminate() must reject here — never respawn a worker.
        if (this.terminated)
            return Promise.reject(new Error("search worker unavailable"));
        const worker = this.ensureWorker();
        if (!worker)
            return Promise.reject(new Error("search worker unavailable"));
        const seq = ++this.seq;
        let timer = null;
        const run = new Promise((resolve, reject) => {
            if (opts.deadlineMs !== undefined) {
                timer = setTimeout(() => {
                    const entry = this.pending.get(seq);
                    if (entry) {
                        if (entry.timer)
                            clearTimeout(entry.timer);
                        this.pending.delete(seq);
                    }
                    this.recycle();
                    reject(new Error(`search worker task deadline (${opts.deadlineMs}ms) exceeded`));
                }, opts.deadlineMs);
                timer.unref?.();
            }
            this.pending.set(seq, { resolve: resolve, reject, timer });
        });
        try {
            const message = { seq, kind, ...payload };
            let transfer = [];
            if (payload.bytes !== undefined) {
                const copy = Buffer.from(payload.bytes);
                const buffer = copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
                message.bytes = buffer;
                message.byteLength = copy.byteLength;
                transfer = [buffer];
            }
            else if (Buffer.isBuffer(payload.chunk)) {
                const copy = Buffer.from(payload.chunk);
                const buffer = copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
                message.chunk = buffer;
                message.chunkLen = copy.byteLength;
                transfer = [buffer];
            }
            worker.postMessage(message, transfer);
        }
        catch (error) {
            // Single rejection ownership (review round 4): pull THIS entry out
            // first, recycle rejects only the others, and the caller's rejection
            // travels on the SAME `run` promise — no orphan unhandledRejection.
            const entry = this.pending.get(seq);
            if (entry) {
                if (entry.timer)
                    clearTimeout(entry.timer);
                this.pending.delete(seq);
            }
            this.recycle();
            entry?.reject(error instanceof Error ? error : new Error(String(error)));
            return run;
        }
        return run.finally(() => {
            if (timer)
                clearTimeout(timer);
            this.pending.delete(seq);
        });
    }
    /** Run one jsGrep request on the worker. Resolves with matches; engine failures
     * reject or give the caller an explicit failure notice, never a false miss. An
     * aborted signal resolves empty — the walker observes the same signal and
     * settles the search as aborted. Invalid regex keeps the historical
     * query error. */
    async run(bytes, input, options = {}) {
        const signal = options.signal;
        if (signal?.aborted)
            return [];
        const onNotice = options.onNotice;
        // A terminated engine never dispatches again — and each skipped file is
        // DISCLOSED, so a dead engine can never silently hollow out a result.
        if (this.terminated) {
            onNotice?.("(js engine: isolated worker unavailable — file skipped to keep the server loop responsive)");
            return [];
        }
        // An abort terminates the worker IMMEDIATELY (review round 4) — never
        // only in the caller's finally: an in-flight (possibly wedged) task
        // settles the moment the signal fires instead of riding out its deadline.
        let onAbort = null;
        if (signal) {
            onAbort = () => this.terminate();
            signal.addEventListener("abort", onAbort, { once: true });
        }
        try {
            // Serialize ALL engine tasks (grep, rgparse, match): the deadline below
            // starts only when THIS task owns the worker, so it can never punish a
            // queued innocent task, and the worker never runs two tasks at once.
            const task = () => this.runGrep(bytes, input, options);
            const next = this.chain.then(task, task);
            this.chain = next.then(() => undefined, () => undefined);
            return await next;
        }
        finally {
            if (signal && onAbort)
                signal.removeEventListener("abort", onAbort);
        }
    }
    async runGrep(bytes, input, options) {
        const signal = options.signal;
        const onNotice = options.onNotice;
        if (signal?.aborted)
            return [];
        if (this.terminated) {
            onNotice?.("(js engine: isolated worker unavailable — file skipped to keep the server loop responsive)");
            return [];
        }
        if (!this.ensureWorker()) {
            onNotice?.("(js engine: isolated worker unavailable — file skipped to keep the server loop responsive)");
            return [];
        }
        const deadlineMs = options.workerDeadlineMs ?? JS_GREP_WORKER_DEADLINE_MS;
        try {
            return await this.dispatch("grep", {
                bytes,
                input: { pattern: input.pattern, literal: input.literal === true, caseSensitive: input.caseSensitive, limit: input.limit },
            }, {
                deadlineMs,
            });
        }
        catch (error) {
            if (signal?.aborted)
                return [];
            if (this.terminated) {
                onNotice?.("(js engine: isolated worker unavailable — file skipped to keep the server loop responsive)");
                return [];
            }
            throw error;
        }
    }
    /** Run pre-compiled regex tests (glob/include/ignore batches) on the
     * worker, split into FIXED-SIZE messages (review round 4: a directory's
     * entries×rules matrix may hold hundreds of thousands of tests — the
     * postMessage payload is bounded, never one giant message). THROWS when
     * the worker is unavailable/terminated or the task wedges past the worker
     * deadline — the caller treats that as filtering-unavailable (over-
     * inclusive, disclosed), never a host-regex fallback. */
    async matchBatch(tests) {
        if (this.terminated || this.unavailable || !this.ensureWorker())
            throw new Error("search worker unavailable");
        const task = async () => {
            const rows = [];
            for (let i = 0; i < tests.length; i += MATCH_BATCH_MESSAGE_TESTS) {
                const part = await this.dispatch("match", { tests: tests.slice(i, i + MATCH_BATCH_MESSAGE_TESTS) }, { deadlineMs: JS_GREP_WORKER_DEADLINE_MS });
                rows.push(...part);
            }
            return rows;
        };
        const next = this.chain.then(task, task);
        this.chain = next.then(() => undefined, () => undefined);
        return next;
    }
    /** Feed one chunk of an oversized rg --json event into the worker's
     * incremental extractor (stream id from openRgStream). The FIRST call must
     * carry open=true (creates the worker-side state); the LAST call resolves
     * with the extracted row (null for non-match events). A stream whose
     * worker was recycled/terminated is DEAD: feeding it fails loudly — a
     * fresh worker must never re-parse a half-consumed event. */
    async rgFeed(id, chunk, last, open = false) {
        if (this.terminated || this.unavailable || !this.streams.has(id) || !this.ensureWorker())
            throw new Error("rg stream lost");
        const payload = { id, open, last };
        if (chunk)
            payload.chunk = chunk;
        // The id is re-checked POSITIVELY at TASK START (review round 5
        // rework): a queued feed posts only if its stream is still registered
        // AND the current worker is the generation the stream was opened on.
        // An EXPLICIT cancel skips silently; a LOST generation (the worker was
        // recycled under a live stream) rejects LOUDLY — the caller must never
        // mistake it for an empty result.
        const task = () => {
            if (this.cancelledStreams.has(id))
                return Promise.resolve(null);
            const gen = this.streams.get(id);
            if (gen === undefined || gen !== this.workerGen || !this.worker)
                return Promise.reject(new Error("rg stream lost"));
            return this.dispatch("rgfeed", payload, { deadlineMs: JS_GREP_WORKER_DEADLINE_MS });
        };
        const next = this.chain.then(task, task);
        this.chain = next.then(() => undefined, () => undefined);
        return next;
    }
    /** Release a stream's worker-side extractor context (dispose paths): the
     * buffered partial-event state in EXTRACTS must not survive a cancelled
     * stream. The id is invalidated SYNCHRONOUSLY (queued feeds skip at task
     * start); the context cleanup is posted in the BACKGROUND on the serial
     * chain — a wedged worker's cleanup settles at its own deadline and its
     * rejection is handled here, so it can never surface or poison the chain.
     * This method never blocks the caller. */
    rgStreamCancel(id) {
        this.streams.delete(id);
        // The marker survives recycles: queued feeds of this id skip silently
        // wherever they run. It is RECLAIMED once everything queued BEFORE this
        // point has passed the serial queue — this id's old feeds (early
        // returns, skips and terminate-rejections included) have then all been
        // started, so no queued feed can be resurrected by dropping it. A feed
        // queued AFTER this point is impossible: the entry check above already
        // rejects post-cancel callers ("rg stream lost").
        this.cancelledStreams.add(id);
        const reclaimed = this.chain.then(() => { this.cancelledStreams.delete(id); });
        this.chain = reclaimed.then(() => undefined, () => undefined);
        reclaimed.catch(() => { });
        if (this.terminated || this.unavailable || !this.ensureWorker())
            return;
        const task = () => this.dispatch("rgcancel", { id }, { deadlineMs: JS_GREP_WORKER_DEADLINE_MS });
        const next = this.chain.then(task, task);
        this.chain = next.then(() => undefined, () => undefined);
        next.catch(() => { });
    }
    /** Parse ONE oversized rg --json line off-loop. Returns the result row
     * (null for non-match events). THROWS when the worker is unavailable or
     * the task wedges past the worker deadline. */
    async parseRgLine(line) {
        if (this.terminated || this.unavailable || !this.ensureWorker())
            throw new Error("search worker unavailable");
        const task = () => this.dispatch("rgparse", { line }, { deadlineMs: JS_GREP_WORKER_DEADLINE_MS });
        const next = this.chain.then(task, task);
        this.chain = next.then(() => undefined, () => undefined);
        return next;
    }
}
