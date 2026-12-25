const assert = require('node:assert/strict')
const { test } = require('node:test')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { execFileSync } = require('node:child_process')
const out = mkdtempSync(join(tmpdir(), 'walk-just-gps-'))
execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), 'src/lib/gpsMeter.ts', 'src/lib/distance.ts', 'src/lib/gpsDiagnostics.ts', 'src/lib/gpsTestLogs.ts', '--module', 'commonjs', '--target', 'es2022', '--outDir', out, '--skipLibCheck', '--strict'], { stdio: 'inherit' })
writeFileSync(join(out, 'package.json'), '{"type":"commonjs"}')
const { GpsMeter, GpsWarmup } = require(join(out, 'lib/gpsMeter.js'))
const { EMPTY_DIAGNOSTICS, GPS_TRACE_LIMIT, recordFix, qualitySummary } = require(join(out, 'lib/gpsDiagnostics.js'))
const { gpsTraceToCsv, gpsTestLogsToCsv } = require(join(out, 'lib/gpsTestLogs.js'))
const { haversineMeters, shouldAcceptPoint, crossingElapsedMs } = require(join(out, 'lib/distance.js'))
process.on('exit', () => rmSync(out, { recursive: true, force: true }))

const epoch = 1700000000000
const R = 6371000
function fix(x, y, s, accuracy = 5) {
  return { lat: y / R * 180 / Math.PI, lng: x / R * 180 / Math.PI, timestamp: epoch + s * 1000, accuracy }
}
function random(seed) {
  return () => { seed = (Math.imul(1664525, seed) + 1013904223) >>> 0; return seed / 2 ** 32 }
}
function route(vertices, seconds, interval = 1, noise = 0, accuracy = 5, seed = 17) {
  const legs = vertices.slice(1).map((v, i) => Math.hypot(v[0] - vertices[i][0], v[1] - vertices[i][1]))
  const distance = legs.reduce((a,b) => a+b, 0)
  const rand = random(seed)
  const points = [fix(...vertices[0], 0, accuracy)]
  for (let s = interval; s <= seconds + 1e-9; s += interval) {
    let d = distance * s / seconds, j = 0
    while (j < legs.length - 1 && d > legs[j]) { d -= legs[j]; j++ }
    const f = legs[j] ? d / legs[j] : 0
    const x = vertices[j][0] + f * (vertices[j+1][0] - vertices[j][0])
    const y = vertices[j][1] + f * (vertices[j+1][1] - vertices[j][1])
    points.push(fix(x + (rand()*2-1)*noise, y + (rand()*2-1)*noise, s, accuracy))
  }
  return { points, distance }
}
function legacy(points) {
  let total = 0, prior = points[0]
  for (const p of points.slice(1)) if (shouldAcceptPoint(prior,p)) {
    total += haversineMeters(prior,p)
    prior = p
  }
  return total
}
// Comparison candidate: conventional exponential moving average then the
// original segment filter. Alpha depends on reported accuracy.
function ema(points) {
  let prior = points[0], smoothed = prior, total = 0
  for (const p of points.slice(1)) {
    if (p.accuracy > 35) continue
    const a = Math.max(.15, Math.min(.85, 3 / Math.max(1, p.accuracy)))
    smoothed = { ...p, lat: smoothed.lat + a*(p.lat-smoothed.lat), lng: smoothed.lng + a*(p.lng-smoothed.lng) }
    if (shouldAcceptPoint(prior, smoothed)) { total += haversineMeters(prior, smoothed); prior = smoothed }
  }
  return total
}
function measure(points) {
  const meter = new GpsMeter(points[0])
  let total = 0
  const updates = points.slice(1).map(p => {
    const u = meter.push(p)
    total += u.segment?.meters ?? 0
    return u
  })
  return { total, updates, meter }
}
const cases = [
  ['stationary / alternating 3m', { points: Array.from({length:101},(_,i)=>fix(i%2*3,0,i*3,5)), distance:0 }],
  ['stationary / 5min random +/-3m', route([[0,0],[0,0]],300,1,3,5)],
  ['slow 100m / 0.5m/s', route([[0,0],[100,0]],200,1,0,3)],
  ['straight 100m / 1.25m/s', route([[0,0],[100,0]],80,1,0,5)],
  ['straight 100m noisy', route([[0,0],[100,0]],80,1,1.5,5)],
  ['straight 1km noisy', route([[0,0],[1000,0]],800,1,1.5,5)],
  ['right angle 100m', route([[0,0],[50,0],[50,50]],80,1,1,5)],
  ['return 100m', route([[0,0],[50,0],[0,0]],80,1,1,5)],
  ['curve 100m approx', route(Array.from({length:21},(_,i)=>[32*Math.sin(i*Math.PI/20),32*(1-Math.cos(i*Math.PI/20))]),80,1,1,5)],
  ['gap 110m / then 100m', {points:[fix(0,0,0),fix(110,0,80),...Array.from({length:20},(_,i)=>fix(110+(i+1)*5,0,84+i*4))],distance:100}],
]
console.table(cases.map(([name,c]) => ({scenario:name, reference:c.distance.toFixed(1), legacy:legacy(c.points).toFixed(1), ema:ema(c.points).toFixed(1), adaptive:measure(c.points).total.toFixed(1)})))
test('stationary alternating and random 5min stay <=10m', () => {
  for (const [, c] of cases.slice(0,2)) assert.ok(measure(c.points).total <= 10)
})
test('clean slow and straight 100m within 5m', () => {
  for (const [, c] of cases.slice(2,4)) assert.ok(Math.abs(measure(c.points).total - c.distance) <= 5)
})
test('long gap skips unknown path and recovers', () => {
  const result = measure(cases.at(-1)[1].points)
  assert.ok(result.total >= 90 && result.total <= 100)
  assert.ok(result.updates.some(u=>u.reason==='reanchored' && u.omittedDisplacementM>100))
})

test('open-sky sensitivity across 12 deterministic noise seeds', () => {
  const errors = []
  for (let seed = 1; seed <= 12; seed++) {
    const stationary = route([[0,0],[0,0]],300,1,3,5,seed)
    const short = route([[0,0],[100,0]],80,1,1.5,5,seed)
    const long = route([[0,0],[1000,0]],800,1,1.5,5,seed)
    const values = [measure(stationary.points).total, measure(short.points).total - 100, measure(long.points).total - 1000]
    errors.push(values)
    assert.ok(values[0] <= 10, `stationary seed ${seed}: ${values[0]}`)
    assert.ok(Math.abs(values[1]) <= 5, `100m seed ${seed}: ${values[1]}`)
    assert.ok(Math.abs(values[2]) <= 30, `1km seed ${seed}: ${values[2]}`)
  }
  console.log('12-seed ranges: ', [0,1,2].map(i => [Math.min(...errors.map(e=>e[i])).toFixed(2),Math.max(...errors.map(e=>e[i])).toFixed(2)]))
})
test('curves and reversals retain most of traversed path', () => {
  for (const [,c] of cases.slice(6,9)) assert.ok(Math.abs(measure(c.points).total - c.distance) <= 8)
})
test('walking then stationary 5min does not continue drifting significantly', () => {
  const walk = route([[0,0],[100,0]],80,1,1.5,5)
  const rand = random(42)
  const still = Array.from({length:300},(_,i)=>fix(100+(rand()*2-1)*3,(rand()*2-1)*3,81+i,5))
  const result = measure([...walk.points, ...still])
  const after = result.total - measure(walk.points).total
  console.log('distance after stopping at reference 100m:', after.toFixed(2))
  assert.ok(after <= 10)
})
test('variable 1–7s intervals preserve progress', () => {
  const points = [fix(0,0,0)]
  let t = 0
  for (let i=0; t<80; i++) {
    t = Math.min(80,t+[1,4,2,7,3][i%5])
    points.push(fix(t*1.25,0,t))
  }
  assert.ok(Math.abs(measure(points).total-100) <= 5)
})
test('poor accuracy >35m and stale/duplicate/invalid points never counted', () => {
  const m = new GpsMeter(fix(0,0,0))
  assert.equal(m.push(fix(40,0,1,60)).reason, 'poor-accuracy')
  assert.equal(m.push(fix(40,0,1,5)).reason, 'stale')
  assert.equal(m.push(fix(2,0,2,5),epoch+30000).reason,'stale')
  assert.equal(m.push({...fix(0,0,3),lat:NaN}).reason,'invalid')
})
test('single jump and subsequent valid positions reacquire, not permanently frozen', () => {
  const m = new GpsMeter(fix(0,0,0))
  assert.equal(m.push(fix(150,0,2)).reason,'jump')
  assert.equal(m.push(fix(5,0,4)).reason,'reacquiring')
  const recovered = m.push(fix(8,0,6))
  assert.equal(recovered.reason,'reanchored')
  assert.equal(recovered.segment,null)
  assert.ok(!m.resuming)
  assert.ok(m.push(fix(25,0,14)).segment)
})
test('long gap crossing would not trigger goal; subsequent measured path can', () => {
  const m = new GpsMeter(fix(0,0,0))
  let total = 0
  const gap = m.push(fix(200,0,100))
  assert.equal(gap.segment,null)
  assert.equal(gap.reason,'gap')
  assert.equal(m.push(fix(206,0,105)).segment,null)
  for (let t=110; t<=200; t+=5) total += m.push(fix(206+(t-105)*1.4,0,t)).segment?.meters ?? 0
  assert.ok(total >=100 && total <150)
})
test('background recovery at reported 25m accuracy is possible; stale callbacks rejected', () => {
  const m = new GpsMeter(fix(0,0,0))
  m.resume(epoch+60000,epoch+1000)
  assert.ok(m.resuming)
  assert.equal(m.push(fix(50,0,59-2,25),epoch+60000).reason,'stale')
  assert.equal(m.push(fix(80,0,60,25)).reason,'reacquiring')
  assert.equal(m.push(fix(83,0,62,25)).reason,'reanchored')
  assert.ok(!m.resuming)
  let total=0
  for (let s=64; s<=160; s+=2) total += m.push(fix(83+(s-62)*1.0,0,s,25)).segment?.meters??0
  assert.ok(total>50 && total<115)
})
test('background while GPS continued preserves the measured path', () => {
  const m = new GpsMeter(fix(0,0,0))
  m.push(fix(10,0,7))
  m.push(fix(20,0,14))
  m.resume(epoch+15000,epoch+5000)
  assert.equal(m.resuming,false)
  assert.ok(m.push(fix(30,0,21)).segment)
})
test('short explicit background outage has no invented bridge', () => {
  const m = new GpsMeter(fix(0,0,0))
  m.resume(epoch+9000,epoch+1000)
  assert.ok(m.resuming)
  assert.equal(m.push(fix(10,0,9)).segment,null)
  assert.equal(m.push(fix(12,0,11)).reason,'reanchored')
})
test('poor accuracy during recovery invalidates confirmation', () => {
  const m = new GpsMeter(fix(0,0,0))
  assert.equal(m.push(fix(100,0,80)).reason,'gap')
  assert.equal(m.push(fix(100,0,81,80)).reason,'poor-accuracy')
  assert.equal(m.push(fix(102,0,82)).reason,'reacquiring')
  assert.equal(m.push(fix(104,0,84)).reason,'reanchored')
})
test('sustained vehicle-like speed is not accepted as walking', () => {
  const m = new GpsMeter(fix(0,0,0))
  for (let s=1; s<=40; s++) assert.equal(m.push(fix(s*12,0,s)).segment,null)
})
test('short clean segment crossing interpolates close to expected goal time', () => {
  const m = new GpsMeter(fix(0,0,0))
  let total=0, crossing=null
  for (let i=1;i<=13;i++) {
    const u=m.push(fix(i*10,0,i*7))
    if (u.segment && crossing===null) {
      if (total+u.segment.meters>=100) {
        assert.ok(u.segment.interpolate)
        crossing=crossingElapsedMs(epoch,u.segment.from,u.segment.to,total,100,u.segment.meters)
      }
      total+=u.segment.meters
    }
  }
  assert.ok(Math.abs(crossing-70000)<500, String(crossing))
})
test('warm-up readiness requires 3 distinct fresh stable fixes, expires and recovers', () => {
  const warmup=new GpsWarmup(epoch)
  for(let i=1;i<=3;i++) warmup.push(fix(0,0,i),epoch+i*1000)
  assert.ok(warmup.state(epoch+3000).ready)
  assert.equal(warmup.state(epoch+9000).ready,false)
  assert.equal(warmup.state(epoch+9000).canStart,false)
  warmup.push(fix(0,0,10,40),epoch+10000)
  assert.equal(warmup.state(epoch+10000).ready,false)
  assert.equal(warmup.state(epoch+10000).canStart,false)
  for(let i=11;i<=14;i++) warmup.push(fix(0,0,i),epoch+i*1000)
  assert.ok(warmup.state(epoch+14000).ready)
  warmup.push(fix(100,0,15),epoch+15000)
  assert.equal(warmup.state(epoch+15000).ready,false)
  warmup.invalidate()
  assert.equal(warmup.state(epoch+15000).canStart,false)
})
test('warm-up duplicate/cached fixes cannot produce readiness', () => {
  const warmup=new GpsWarmup(epoch)
  for(let i=0;i<3;i++) warmup.push(fix(0,0,-10),epoch)
  assert.equal(warmup.state(epoch).ready,false)
  for(let i=0;i<3;i++) warmup.push(fix(0,0,1),epoch+1000)
  assert.equal(warmup.state(epoch+1000).ready,false)
})
test('stationary noisy fixes with radius comparable to reported accuracy', () => {
  for (let seed=1; seed<=12; seed++) {
    const c=route([[0,0],[0,0]],300,1,5,5,seed)
    const total=measure(c.points).total
    assert.ok(total<=10, `seed ${seed}: ${total}`)
  }
})

test('long interval of uncertain but continuous observations is not interpolated', () => {
  const m = new GpsMeter(fix(0,0,0,15))
  const segments = []
  for (let i=1;i<=100;i++) {
    const u=m.push(fix(i*.5,0,i,15))
    if(u.segment) segments.push(u.segment)
  }
  assert.ok(segments.length>0)
  assert.equal(segments[0].interpolate,false)
})
test('debug trace retains latest 4000 fixes and keeps accurate summary counts', () => {
  const m = new GpsMeter(fix(0,0,0))
  let quality = EMPTY_DIAGNOSTICS
  for(let i=1;i<=GPS_TRACE_LIMIT+5;i++){
    const p=fix(0,0,i)
    quality=recordFix(quality,m.push(p),p.timestamp,p.accuracy,0)
  }
  assert.equal(quality.trace.length,GPS_TRACE_LIMIT)
  assert.equal(quality.traceDropped,5)
  assert.equal(quality.reasonCounts['uncertain-motion'],GPS_TRACE_LIMIT+5)
  assert.equal(quality.maxConsecutiveRejected,GPS_TRACE_LIMIT+5)
  assert.equal(quality.averageIntervalMs,1000)
  assert.ok(!('trace' in qualitySummary(quality)))
  const csv=gpsTraceToCsv(quality.trace,'test-build',quality.traceDropped)
  assert.ok(csv.startsWith('\uFEFF'))
  assert.ok(csv.includes('interval_ms') && csv.includes('uncertain-motion'))
  assert.ok(!csv.includes('latitude') && !csv.includes('longitude'))
  assert.equal(csv.split('\r\n').length,GPS_TRACE_LIMIT+2)
})
test('legacy summary CSV columns remain and new fields are appended', () => {
  const csv=gpsTestLogsToCsv([{
    id:'1',challengeMode:'time',targetDistanceM:100,measuredDistanceM:100,elapsedMs:70000,
    gpsAccuracyM:5,acceptedGpsPoints:10,rejectedGpsPoints:0,latestSegmentDistanceM:10,averageAccuracyM:5,maximumAccuracyM:5,minimumAccuracyM:5,
    testDateTime:'2026-12-25T00:00:00Z',userAgent:'test',displayMode:'browser',visibilityChangesCount:0,
    referenceDistanceM:null,goalErrorM:null,deviceMemo:'=test',screenLockUsed:false,comment:''
  }])
  assert.ok(csv.startsWith('\uFEFF'))
  assert.ok(csv.includes('soft_error_count","build_id","gps_algorithm'))
  assert.ok(csv.includes("'=test"))
  assert.equal(csv.split('\r\n').length,3)
})
