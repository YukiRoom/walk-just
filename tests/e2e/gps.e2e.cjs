// Browser-level regressions for v2 GPS. The same local test server as events.e2e.cjs.
const assert = require('node:assert/strict')
const { chromium } = require('playwright')
const fs = require('node:fs/promises')
const APP = process.env.E2E_APP_URL ?? 'http://127.0.0.1:4180/'
const M = 180 / Math.PI / 6371000
let checks = 0
const check = async (name, condition) => {
  assert.ok(await condition, name)
  console.log('PASS  ' + name)
  checks++
}
const mock = `(() => {
  let time = Date.now(), nextId = 1
  const watchers = new Map()
  Date.now = () => time
  window.__advance = ms => { time += ms }
  window.__emit = (lat, lng, acc, dt) => {
    time += dt
    for (const cb of watchers.values()) cb({coords:{latitude:lat,longitude:lng,accuracy:acc,speed:null},timestamp:time})
  }
  window.__watchStarts = 0
  navigator.geolocation.watchPosition = ok => { window.__watchStarts++; const id=nextId++; watchers.set(id,ok); return id }
  navigator.geolocation.clearWatch = id => watchers.delete(id)
  let vis='visible'
  Object.defineProperty(document,'visibilityState',{get:()=>vis})
  Object.defineProperty(document,'hidden',{get:()=>vis==='hidden'})
  window.__visibility = v=>{vis=v;document.dispatchEvent(new Event('visibilitychange'))}
  let releases=0, requests=0
  Object.defineProperty(navigator,'wakeLock',{value:{request:async()=>{
    requests++; const lock=new EventTarget();lock.released=false
    lock.release=async()=>{if(!lock.released){lock.released=true;releases++;lock.dispatchEvent(new Event('release'))}};return lock
  }}})
  window.__wake = ()=>({requests,releases})
  localStorage.setItem('walk-just-nickname','GPS regression')
  localStorage.setItem('walk-just-anonymous-user-id','a0000000-0000-4000-8000-0000000000f1')
})()`
;(async()=>{
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH})
  try {
    const ctx = await browser.newContext({ viewport:{width:390,height:844}, serviceWorkers:'block', acceptDownloads:true })
    await ctx.addInitScript(mock)
    const page=await ctx.newPage()
    const errors=[]
    page.on('pageerror',e=>errors.push(String(e)))
    const emit=(m,acc=5,dt=1000)=>page.evaluate(([lat,acc,dt])=>window.__emit(lat,139.7,acc,dt),[35+m*M,acc,dt])
    const begin=page.getByRole('button',{name:'計測スタート'})
    const setup=async(debug)=>{
      await page.goto(APP+(debug?'?debug=1':''))
      await page.getByRole('button',{name:/TIME CHALLENGE/}).click()
      await page.getByLabel('目標距離（km）').fill('0.1')
      await page.getByRole('button',{name:'START'}).click()
      await page.getByRole('heading',{name:'GPS準備中…'}).waitFor()
    }
    await setup(true)
    for(let i=0;i<3;i++) await emit(0)
    await check('ready after three distinct fixes', begin.isEnabled())
    await emit(0,60)
    await check('accuracy loss disables the start button', begin.isDisabled())
    for(let i=0;i<4;i++) await emit(0)
    await check('readiness returns with fresh fixes', begin.isEnabled())
    await page.evaluate(()=>window.__advance(6000))
    await page.waitForTimeout(700)
    await check('readiness expires without callbacks', begin.isDisabled())
    for(let i=0;i<4;i++) await emit(0)
    await begin.click()
    await page.getByText('チャレンジ中').waitFor()
    await check('screen wake lock is requested', page.evaluate(()=>window.__wake().requests>0))
    for(let i=0;i<12;i++) await emit(i%2*3,5,3000)
    const distance=()=>page.locator('.gps-debug dl div',{hasText:'累積距離'}).locator('dd').innerText()
    await check('stationary jitter not added', (await distance())==='0.00 m')
    await emit(0,60)
    await check('poor accuracy warning shown despite fresh callback', page.locator('.gps-signal').innerText().then(t=>t.includes('精度が低下')))
    await page.evaluate(()=>{window.__visibility('hidden');window.__advance(80000);window.__visibility('visible')})
    await emit(200,25,1000)
    await emit(202,25,1000)
    await check('background reanchor cannot finish a 100m challenge', page.getByText('チャレンジ中').isVisible())
    await check('missing path not added', (await distance())==='0.00 m')
    await check('persistent missing path warning', page.getByText(/一部のGPS区間を計測できませんでした/).isVisible())
    // After recovery, use accurate continuous positions to walk a fresh 130m.
    for(let i=1;i<=15;i++) await emit(202+i*10,5,7000)
    await page.getByText('チャレンジ結果').waitFor()
    await check('goal reached from new path', page.getByText(/一部のGPS区間を計測できなかったため/).isVisible())
    await check('wake lock released at goal', page.evaluate(()=>window.__wake().releases>0))
    const dlPromise=page.waitForEvent('download')
    await page.getByRole('button',{name:'受信詳細CSV（今回）'}).click()
    const dl=await dlPromise
    const csv=await fs.readFile(await dl.path(),'utf8')
    await check('trace CSV contains interval/accuracy/reasons/recovery and no coordinates', ['interval_ms','accuracy_m','reason','reanchored','omitted_displacement_m'].every(t=>csv.includes(t)) && !csv.includes('latitude') && !csv.includes('longitude'))
    await page.getByRole('button',{name:'テストログ保存'}).click()
    await page.getByRole('button',{name:'この内容で保存'}).click()
    const href=await page.getByRole('link',{name:'CSV出力'}).getAttribute('href')
    await check('summary CSV includes v2 stats', decodeURIComponent(href).includes('gps_algorithm') && decodeURIComponent(href).includes('adaptive-v2'))
    await check('390px debug result fits viewport',page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    await setup(false)
    for(let i=0;i<3;i++) await emit(0)
    await begin.click()
    await page.getByText('チャレンジ中').waitFor()
    await check('normal challenge has no debug progress or trace', (await page.getByText('GPS DEBUG').count())===0 && (await page.getByRole('button',{name:'受信詳細CSV（今回）'}).count())===0)
    const initialWatches=await page.evaluate(()=>window.__watchStarts)
    await page.evaluate(()=>window.__advance(21000))
    await page.waitForTimeout(500)
    await check('silent foreground watcher restarts',page.evaluate(n=>window.__watchStarts>n,initialWatches))
    await page.getByRole('button',{name:'チャレンジを中止'}).click()
    await check('normal challenge cancels',page.getByRole('button',{name:/TIME CHALLENGE/}).isVisible())
    await check('no page errors',errors.length===0)
    console.log(`${checks} passed`)
  } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
