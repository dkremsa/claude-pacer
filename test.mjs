#!/usr/bin/env node
// `node test.mjs` — runs `pacer status` (the no-network path) on fixtures in a scratch HOME.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

const pacer = join(dirname(fileURLToPath(import.meta.url)), 'pacer.mjs')
function statusOf(limits, accounts, acct = 'a') {
  const home = mkdtempSync(join(tmpdir(), 'pacer-test-'))
  const dir = join(home, '.claude', 'pacer')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'samples.jsonl'), JSON.stringify({ t: Date.now(), acct, limits, tokens: {} }) + '\n')
  if (accounts) writeFileSync(join(dir, 'accounts.json'), JSON.stringify(accounts))
  const run = spawnSync(process.execPath, [pacer, 'status'], { env: { ...process.env, HOME: home }, encoding: 'utf8' })
  return { run, status: JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')) }
}

// A weekly window whose reset has passed but which the server has not turned over yet: it reads as idle at 0%,
// and printing it must not crash (an idle window has no allowedPerHour to format).
{
  const now = Date.now()
  const { run, status } = statusOf([
    { kind: 'session', scope: null, percent: 40, resetsAt: now + 3600000 },
    { kind: 'weekly_all', scope: null, percent: 95, resetsAt: now - 60000 },
  ])
  assert.equal(run.status, 0, 'pacer status exited non-zero:\n' + run.stderr)
  const week = status.windows.find(w => w.key === 'weekly_all')
  assert.equal(week.percent, 0)
  assert.equal(week.idle, true)
  assert.ok(Math.abs(week.nextMinutes - (7 * 24 * 60 - 1)) < 1, 'a passed weekly reset names the next one, a week on')
  assert.equal(status.windows.find(w => w.key === 'session').nextMinutes, undefined)
  assert.match(run.stdout, /weekly_all\s+0% · idle/)
  assert.ok(status.pace < 95, 'a passed reset must not set the pace')
}
// ── a subscription that ended ───────────────────────────────────────────────────────────────────────────
// The case it exists for: a remembered account whose subscription was canceled mid-week kept its windows and read as
// a healthy standby. It must read as ended — never a level roam would run a session on — until an "active" read.
{
  const { settleEnded } = await import('./pacer.mjs')
  const now = Date.now()
  const limits = [{ kind: 'session', scope: null, percent: 24, resetsAt: now + 3600000 }, { kind: 'weekly_all', scope: null, percent: 69, resetsAt: now + 3 * 86400000 }]
  const b = { id: 'b', provider: 'claude', email: 'b@example.com', plan: 'Max 20x', limits, asOf: now - 600000, dir: null }

  settleEnded(b, { subscriptionStatus: 'canceled', bodies: ['{"error":{"type":"rate_limit_error"}}'] }, now)
  assert.deepEqual(b.ended, { status: 'canceled', at: now }, 'a non-active status word ends the subscription')
  const { run, status } = statusOf(limits, { a: { id: 'a', provider: 'claude', limits, asOf: now, dir: null }, b })
  assert.equal(run.status, 0, run.stderr)
  const row = status.accounts.find(x => x.id === 'b')
  assert.equal(row.level, 'ended', `an ended account must not carry a usable level (got ${row.level})`)
  assert.equal(row.pace, null)
  assert.match(row.advice, /^subscription canceled · since .* — re-subscribe, or it drops off /)
  const other = status.accounts.find(x => x.id === 'a')
  assert.ok(other.level !== 'ended' && !('ended' in other), 'the other account is untouched')
  const usedLast = statusOf(limits, { a: { id: 'a', provider: 'claude', limits, asOf: now - 3600000, dir: null }, b }, 'b')
  assert.equal(usedLast.status.accounts.at(-1).id, 'b', 'an ended account is the last tab, even when it is the login used last')

  settleEnded(b, { subscriptionStatus: 'canceled' }, now + 600000)
  assert.equal(b.ended.at, now, 'a later read keeps the moment it was first seen')
  settleEnded(b, { subscriptionStatus: 'active' }, now + 1200000)
  assert.equal(b.ended, undefined, 'an "active" read clears it')

  // Only a body that SAYS so ends it: an expired token answers the same 429 with nothing to say.
  settleEnded(b, { bodies: ['', undefined] }, now)
  assert.equal(b.ended, undefined, 'a bare refusal is not an ended subscription')
  settleEnded(b, { bodies: ['{"type":"error","error":{"type":"oauth_org_not_allowed","message":"Your organization has disabled Claude subscription access"}}'] }, now)
  assert.deepEqual(b.ended, { reason: 'oauth_org_not_allowed', at: now })
  settleEnded(b, { read: true }, now)
  assert.equal(b.ended, undefined, 'a usage read that answers again clears an org refusal')
}

// ── the retry policy ────────────────────────────────────────────────────────────────────────────────────
// Against a real local server, not a stubbed fetch: the thing worth testing is WHICH failures are retried,
// and a stub would only prove the stub. The waits are shortened in place — the policy under test is the
// classification, not the length of the backoff, and the real delays would make this a 20-second test.
{
  const { getWithRetry, RETRY_MS, ATTEMPT_MS, READ_BUDGET_MS, startReadBudget } = await import('./pacer.mjs')
  // Pinned before the waits are blanked below. Every attempt's timeout is clamped to what is left of this,
  // so it caps the WHOLE read phase however many providers there are — and it has to stay inside the 45 s
  // the card's click-to-poll waits for status.json to move. Without this, raising either number would pass
  // every other test in this file.
  assert.ok(RETRY_MS.reduce((a, b) => a + b, 0) <= READ_BUDGET_MS, 'the backoffs must fit one run budget')
  assert.ok(ATTEMPT_MS <= READ_BUDGET_MS, 'one attempt must not exceed the whole read budget')
  // The budget covers only reads that go through getWithRetry. The Antigravity probe runs AFTER it and
  // spends up to 4s per listening port, so the headroom under the 45s wait has to be stated with it in.
  assert.ok(READ_BUDGET_MS + 2 * 4000 <= 45000, `the read budget plus the antigravity probe must fit the 45s click-to-poll wait (is ${READ_BUDGET_MS + 8000}ms)`)
  RETRY_MS.length = 0
  RETRY_MS.push(5, 5)

  const serve = async (handler) => {
    const { createServer } = await import('node:http')
    const srv = createServer(handler)
    await new Promise(r => srv.listen(0, '127.0.0.1', r))
    return { url: `http://127.0.0.1:${srv.address().port}/`, close: () => srv.close() }
  }

  // A blip is retried and the good answer is the one returned — the case that used to leave the figure
  // stale for a whole 10-minute tick.
  {
    let hits = 0
    const s = await serve((_, res) => { hits++; if (hits <= 2) { res.writeHead(429); res.end() } else { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}') } })
    const res = await getWithRetry(s.url, {}, 'test')
    assert.equal(hits, 3, 'a 429 must be retried until it answers')
    assert.deepEqual(await res.json(), { ok: true })
    s.close()
  }

  // An auth failure is NOT retried: Pacer never refreshes a token, so the next 401 is the same 401.
  {
    let hits = 0
    const s = await serve((_, res) => { hits++; res.writeHead(401); res.end() })
    // Caught rather than awaited bare: treating 401 as retryable makes this THROW, and an unhandled
    // rejection would fail the run with a stack trace instead of the sentence naming what went wrong.
    let res = null, threw = null
    try { res = await getWithRetry(s.url, {}, 'test') } catch (e) { threw = e }
    assert.equal(hits, 1, `a 401 must not be retried (attempts: ${hits})`)
    assert.equal(threw, null, 'a non-retryable status is returned, not thrown: ' + (threw && threw.message))
    assert.equal(res.status, 401, 'the caller owns its own non-OK handling')
    s.close()
  }

  // A sustained outage gives up rather than hanging the tick, and says which read failed.
  {
    let hits = 0
    const s = await serve((_, res) => { hits++; res.writeHead(503); res.end('{"error":"busy"}') })
    await assert.rejects(() => getWithRetry(s.url, {}, 'cursor usage'), e => /cursor usage 503/.test(e.message) && e.body === '{"error":"busy"}')
    assert.equal(hits, 3, 'it must stop after the budget, not retry for ever')
    s.close()
  }
}

// ── no provider may quietly get no retry ────────────────────────────────────────────────────────────────
// The recurrence risk is not these five call sites, it is the SIXTH provider someone adds later with a bare
// fetch. Every remote read goes through getWithRetry; the two exceptions are local or have a file fallback,
// and each says so at the call site.
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'pacer.mjs'), 'utf8')
  const bare = src.split('\n')
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => /\bfetch\(/.test(line))   // not just `await fetch(` — Promise.all and a wrapped line are the same mistake
    .filter(({ line }) => !/\.\.\.opts/.test(line))                                    // inside getWithRetry itself
    .filter(({ line }) => !/127\.0\.0\.1/.test(line))                                    // local language server
    .filter(({ line }) => !/PROFILE_URL/.test(line))                                      // display name, has a file fallback
  assert.deepEqual(bare.map(b => b.n), [], 'remote read(s) bypassing getWithRetry on line(s): ' + bare.map(b => b.n).join(', '))
}

// A spent budget stops the reads dead instead of letting each one start a fresh timeout — this is what caps
// the tick as a whole, and it is the thing that cannot be seen by testing one call in isolation.
{
  const { getWithRetry, startReadBudget, READ_BUDGET_MS } = await import('./pacer.mjs')
  const { createServer } = await import('node:http')
  let hits = 0
  const srv = createServer((_, res) => { hits++ })   // accepts, never answers
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${srv.address().port}/`
  startReadBudget(Date.now() - READ_BUDGET_MS - 1000)   // a tick whose budget ran out a second ago
  const t0 = Date.now()
  await assert.rejects(() => getWithRetry(url, {}, 'late'), /read budget spent/)
  assert.ok(Date.now() - t0 < 500, 'a spent budget must fail fast, not open another 15s timeout')
  assert.equal(hits, 0, 'and it must not even reach the server')

  // ...and an attempt cannot OUTLIVE the budget either. This is the half that actually caps the tick — the
  // guard above only catches a budget already spent before the call, so without this the clamp could be
  // removed and every test here would still pass while eight hung reads went back to 47s, past the 45s wait.
  startReadBudget(Date.now() - READ_BUDGET_MS + 1500)   // a tick with 1.5s of its budget left
  const t1 = Date.now()
  await assert.rejects(() => getWithRetry(url, {}, 'tail'))
  assert.ok(Date.now() - t1 < 3000, `an attempt must be clamped to the rest of the budget (took ${Date.now() - t1}ms)`)
  srv.close()
}

// ── the reset-cycle id (Swift) ───────────────────────────────────────────────────────────────────────────
// The dup-notification bug lived in Swift, which has no test harness here — so the real `cycleId` is lifted
// out of Pacer.swift by name and compiled on its own. It checks the SOURCE, not a copy of the rule: edit the
// function and this follows; delete it and this fails to find it.
{
  const swiftSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'Pacer.swift'), 'utf8')
  const fn = /^func cycleId\(.*$/m.exec(swiftSrc)
  assert.ok(fn, 'cycleId is gone from Pacer.swift — the cycle rule must stay extractable to stay checkable')

  const driver = `import Foundation
${fn[0]}
let readEvery = 600.0, window = 7 * 24 * 3600.0
var t = 1_700_000_000_000.0                 // ms
var left = window                           // seconds remaining in this cycle
let first = cycleId(t, left / 3600)
var worst = 0
while left > readEvery {                    // walk one whole cycle at the real 10-minute tick
  t += readEvery * 1000; left -= readEvery
  worst = max(worst, abs(cycleId(t, left / 3600) - first))
}
guard worst <= 600 else { print("DRIFT \\(worst)"); exit(1) }
// and a real turnover must move it by the whole window, far beyond that tolerance
let after = cycleId(t + readEvery * 1000, window / 3600)
guard after - first >= Int(window) - 600 else { print("NO JUMP"); exit(1) }
print("OK \\(worst)")`

  const dir = mkdtempSync(join(tmpdir(), 'pacer-swift-'))
  writeFileSync(join(dir, 'main.swift'), driver)
  const built = spawnSync('swiftc', ['-O', '-o', join(dir, 'c'), join(dir, 'main.swift')], { encoding: 'utf8' })
  assert.equal(built.status, 0, 'swiftc failed (Xcode CLT is a documented requirement):\n' + built.stderr)
  const ran = spawnSync(join(dir, 'c'), { encoding: 'utf8' })
  assert.equal(ran.status, 0, 'the cycle id is not stable within a cycle: ' + ran.stdout.trim())
  assert.match(ran.stdout, /^OK 0/, 'expected zero drift across a full cycle, got: ' + ran.stdout.trim())
}

console.log('ok')

// ── API-equivalent cost (2026-12-11) ─────────────────────────────────────────────────────────────────────
// It priced every model at the previous generation's family rate (Opus $5/$25 for Opus 5.5's $4/$20), cache reads at
// 0.1× (0.05× on Opus/Sonnet 5.5, 0.025× on Fable 5.2) and every cache write at 1.25× (1-hour writes are 2×): a week
// read $1,676 where the transcripts priced at today's rates come to ~$1,099.
{
  const { requestCost, costOf, spendSince } = await import('./pacer.mjs')
  const M = 1e6
  const u = { input_tokens: M, output_tokens: M, cache_read_input_tokens: M, cache_creation_input_tokens: 2 * M, cache_creation: { ephemeral_1h_input_tokens: M, ephemeral_5m_input_tokens: M } }
  // Opus 5.5: 4 in + 20 out + 0.2 read + 4×1.25 (5m) + 4×2 (1h) = 37.2
  assert.ok(Math.abs(requestCost('claude-opus-5-5', u) - 37.2) < 1e-9, 'opus 5.5: ' + requestCost('claude-opus-5-5', u))
  // the version decides, not the family: Fable 5.1 is 10/50/0.25 → 10+50+0.25+12.5+20 = 92.75; Fable 5.2 8/40/0.2 → 74.2
  assert.ok(Math.abs(requestCost('claude-fable-5-1', u) - 92.75) < 1e-9)
  assert.ok(Math.abs(requestCost('claude-fable-5-2', u) - 74.2) < 1e-9)
  assert.ok(Math.abs(requestCost('claude-opus-5-5[1m]', u) - 37.2) < 1e-9, 'a context suffix on the id still finds its price')
  // an old sample (no usd) is priced at its family's current rate, a new one by what it stored
  const now = Date.now()
  const samples = [
    { t: now - 1000, tokens: { opus: { input: M, output: 0, cache_write: 0, cache_read: 0, requests: 1 } } },
    { t: now - 500, tokens: { opus: { input: 0, output: 0, cache_write: 0, cache_read: 0, requests: 1, usd: 1.5 } } },
    { t: now - 8 * 86400000, tokens: { opus: { input: M, output: 0, cache_write: 0, cache_read: 0, requests: 1, usd: 99 } } },
  ]
  const c = costOf(spendSince(samples, 7 * 86400000, now))
  assert.equal(c.total, 5.5, 'old opus sample $4 (Opus 5.5 input) + a stored $1.50; the 8-day-old one left out: ' + JSON.stringify(c))
}
console.log('cost ok')

// ── usage counted at another rate, and a reset used mid-week (2026-12-22) ───────────────────────────────
// Holiday 2026: Claude counts usage at half from Dec 21 11am PT to Jan 3 4pm PT, and gives one reset that empties the
// bar without moving its date. Pacer divided the bar by clock time, so both threw the speed off.
{
  const { windows, claudeMinutes, markResets } = await import('./pacer.mjs')
  const at = Date.parse, H = 3600000, near = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.01, `${msg}: ${a} vs ${b}`)
  const week = (percent, resetsAt, more) => ({ kind: 'weekly_all', scope: null, percent, resetsAt, ...more })
  const one = (l, now, minutes, samples = []) => windows([l], samples, now, minutes)[0]

  assert.equal(claudeMinutes(at('2026-12-21T18:00Z'), at('2026-12-21T20:00Z')), 90, 'an hour at full rate, an hour at half')
  assert.equal(claudeMinutes(at('2026-12-10T00:00Z'), at('2026-12-10T01:00Z')), 60, 'outside the spell it is the clock')

  // Opened Dec 19 14:00Z: 53 h at full rate, then 115 h at half. Steady work of 1 %/h lands on 110.5 whenever it is read.
  const r1 = at('2026-12-26T14:00Z')
  near(one(week(53, r1), at('2026-12-21T19:00Z'), claudeMinutes).projected, 110.5, 'as the spell begins')
  near(one(week(63, r1), at('2026-12-22T15:00Z'), claudeMinutes).projected, 110.5, 'inside it')
  // The week it ends in: 34 h at half (17 %), then full rate again. By the clock this read 84 and ran out.
  const r2 = at('2027-01-09T14:00Z')
  near(one(week(17, r2), at('2027-01-04T00:00Z'), claudeMinutes).projected, 151, 'the week the spell ends in')
  near(one(week(17, r2), at('2027-01-04T00:00Z')).projected, 84, 'another provider still goes by the clock')

  // A reset 80 h into a full-rate week, first read at 1 %, then 9 % more in 7 h: 80 h to go at that speed, not 10 / 0.52 = 19.
  const r3 = at('2026-12-19T14:00Z'), used = r3 - 88 * H, now = r3 - 80 * H
  const hist = [{ t: used - H, limits: [week(70, r3)] }, { t: used, limits: [week(90, r3 - 1000)] }, { t: used + H, limits: [week(1, r3)] }]
  const [marked] = markResets([week(10, r3)], hist, now)
  assert.deepEqual([marked.since, marked.base], [used + H, 1])
  near(one(marked, now, claudeMinutes).projected, 10 + 9 / 7 * 80, 'after a reset')
  near(one(marked, now, claudeMinutes).elapsed, 88 / 168, 'the mark stays at its place in the week after a reset')
  assert.equal(markResets([week(10, r3 + 7 * 24 * H)], hist, now)[0].since, undefined, 'the week turning over is not a mid-week reset')
  const fable = percent => ({ ...week(percent, r3), kind: 'weekly_scoped', scope: 'Fable' })
  const early = markResets([week(0, r3), fable(0)], [{ t: used, limits: [week(4, r3), fable(0)] }], now)
  assert.deepEqual(early.map(l => l.since), [now, now], 'a reset used at 4 % counts, and for the bar that was already empty')
  assert.equal(markResets([week(90, r3)], hist.slice(0, 2), now)[0].since, undefined, 'no fall, no reset')

  // 2026-12-24: the reset left 15 % behind. It was not spent in that minute, so it is no speed (it read 750).
  const left = markResets([week(15, r3)], [{ t: now - 60000, limits: [week(64, r3)] }], now)[0]
  near(one(left, now, claudeMinutes).projected, 15, 'what a reset leaves behind is not speed')

  // The five-hour session: 9 points in the last 45 min at full rate, 4 h left at half once the spell has begun.
  const t = at('2026-12-21T19:00Z'), s = p => ({ kind: 'session', scope: null, percent: p, resetsAt: t + 4 * H })
  near(windows([s(20)], [{ t: t - 45 * 60000, limits: [s(11)] }], t, claudeMinutes)[0].projected, 44, 'session')
}
console.log('rates ok')
