const fs = require('node:fs'), crypto = require('node:crypto'), assert = require('node:assert/strict')
const result = { candidate: '9087ee5', baseline: 'pi-forge-harness@0.5.0', machine: 'Windows 26200 / Ryzen 5700X3D / WD Blue SN580 NVMe SSD / Node 24.14 / Pi 1.10.0 / rg 15.2', seed: 20261222, inputs: [], workloads: {} }
const round = x => x == null ? null : Math.round(x * 1000) / 1000
for (const file of process.argv.slice(2)) {
  const data = fs.readFileSync(file), x = JSON.parse(data)
  assert.equal(x.mode, 'bench')
  const input = crypto.createHash('sha256').update(data).digest('hex')
  result.inputs.push({sha256: input, generatedAt: x.generatedAt, pass: x.summary.acceptance.pass})
  for (const [id, sample] of Object.entries(x.results)) for (const [name, q] of Object.entries(sample.queries)) {
    const key = id + ':' + name, gate = x.summary.hardGates[key]
    console.log(key, gate.pass, gate.violations.slice(0,3))
    if (!gate.pass) {
      result.inputs.at(-1).failed ??= {}
      result.inputs.at(-1).failed[key] = [...new Set(gate.violations.map(v => v.replace(/round[0-9]+:/g, '')))].slice(0,10)
      continue
    }
    const item = {input, digest: sample.sample.treeDigest || sample.sample.aggregateSha256, gate, sources: {}}
    for (const [source, v] of Object.entries(q.sources)) {
      const runs = v.measured, times = runs.map(r => r.durationMs).sort((a,b)=>a-b)
      assert.equal(times.length, id === 'tree-100000' ? 3 : 10)
      assert(v.warmup)
      assert.equal(v.session?.networkEvents?.length || 0, 0)
      assert.equal(v.session?.confirms?.length || 0, 0)
      const row = r => ({ms:round(r.durationMs), status:r.result?.status, complete:r.result?.complete, hits:r.result?.matchCount, digest:r.result?.entryContentDigest || r.result?.pathDigest, reader:r.result?.details?.fastPathReader, scanned:r.result?.details?.scanned, read:r.result?.details?.read, bytes:r.result?.fastPathStats?.readBytes, nativeHandleBytes:r.probe?.workerProbe?.winRead?.bytes, nativeOpens:r.probe?.workerProbe?.winRead?.openStart, listed:r.probe?.listedEntries, processes:r.probe?.searchProcessCount, error:r.errorCode || r.isError})
      const median = round((times[Math.floor((times.length-1)/2)] + times[Math.floor(times.length/2)])/2), p95=round(times[Math.ceil(times.length*.95)-1])
      assert.equal(median, round(v.stats.medianMs)); assert.equal(p95, round(v.stats.p95Ms))
      item.sources[source] = {probe:v.session?.probeScope,median,p95,correctness:v.correctness,warmup:row(v.warmup),rounds:runs.map(row)}
      console.log(' ',source,median,p95,runs[0].result?.status,runs[0].probe?.workerProbe?.bytesRead)
    }
    result.workloads[key] = item
  }
}
assert.equal(Object.keys(result.workloads).length,12)
process.exitCode = Object.values(result.workloads).every(x=>x.gate.pass) ? 0 : 1
if (process.env.OUTPUT) fs.writeFileSync(process.env.OUTPUT, JSON.stringify(result,null,2)+String.fromCharCode(10),{flag:'wx'})