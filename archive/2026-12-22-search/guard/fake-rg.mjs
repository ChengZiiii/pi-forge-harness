// guard/fake-rg.mjs — fault-injection stand-in substituted by instrument.mjs.
// Modes:
//   stall-empty-output : consumes stdin silently, writes no stdout, never exits.
//   fail-fast          : consumes stdin briefly, writes stderr, exits 1.
// Args after the mode are the original rg executable and argv (diagnostic only).
const mode = process.argv[2]

if (mode === "stall-empty-output") {
  process.stdin.on("error", () => {})
  process.stdin.resume()
  setInterval(() => {}, 1000)
} else if (mode === "fail-fast") {
  process.stdin.on("error", () => {})
  process.stdin.resume()
  setTimeout(() => {
    process.stderr.write("guard injected rg failure\n")
    process.exit(1)
  }, 15)
} else {
  process.stderr.write(`unknown fake-rg mode: ${mode}\n`)
  process.exit(2)
}
