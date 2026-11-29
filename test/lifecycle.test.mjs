import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFeed } from '../tools/read-feed.mjs'
import { buildReport } from '../tools/lib/lifecycle.mjs'

const attempt = (report, id) => report.attempts.find(row => row.instance === id)
const job = (report, name) => report.jobs.find(row => row.job === name)

function baseInput(overrides = {}) {
  return {
    jobs: [['refund', 'staff', 'refund']],
    keys: [['k1', ['refund'], 'active']],
    capacity: 1,
    instances: [['i1', 'refund', 'k1', 'draining']],
    events: [],
    endpoints: { refund: 'partner-pay' },
    scopes: { staff: ['refund'] },
    ...overrides,
  }
}

test('名额满时签发被拒，签发通知本身不构成切换成功', async () => {
  const report = buildReport(await readFeed())
  assert.equal(report.capacity.limit, 2)
  assert.equal(report.capacity.audit[0].event, 'issue-denied')
  assert.equal(report.capacity.audit[0].occupancy, 2)
  const denied = report.keys.find(key => key.credential === 'new').issueAttempts[0]
  assert.equal(denied.outcome, 'capacity-denied')
  // 事件 17 只给出 unknown，事件 20 与 24 才对具体能力确认。
  const newKey = report.keys.find(key => key.credential === 'new')
  assert.deepEqual(newKey.acceptedFor.sort(), ['list', 'refund'])
  assert.ok(newKey.acceptances.some(row => row.seq === 17 && row.outcome === 'unknown' && row.valid === false))
})

test('只收到签发通知、未被目标能力接受的凭据不能让常驻作业切换成功', () => {
  const report = buildReport(baseInput({
    instances: [['i1', 'refund', 'k1', 'draining']],
    keys: [['k1', ['refund'], 'active'], ['k2', ['refund'], 'unissued']],
    capacity: 2,
    events: [
      [10, 'issue', 'k2', ['refund'], 'issued'],
      [12, 'revoke', 'k1', 'confirmed'],
    ],
  }))
  const k2 = report.keys.find(key => key.credential === 'k2')
  assert.equal(k2.state, 'issued-unverified')
  assert.equal(k2.usable, false)
  const refund = job(report, 'refund')
  assert.equal(refund.assignedCredential, null)
  assert.equal(refund.action, 'pause')
  assert.equal(attempt(report, 'i1').resume, 'waiting-for-accepted-credential')
  assert.deepEqual(refund.pausedInstances, ['i1'])
})

test('撤回确认后才到达的接受不算作替代路径', () => {
  const report = buildReport(baseInput({
    keys: [['k1', ['refund'], 'active'], ['k2', ['refund'], 'unissued']],
    capacity: 2,
    events: [
      [5, 'issue', 'k2', ['refund'], 'issued'],
      [8, 'revoke', 'k2', 'confirmed'],
      [9, 'accept', 'k2', 'refund', 'confirmed'],
    ],
  }))
  const k2 = report.keys.find(key => key.credential === 'k2')
  assert.equal(k2.state, 'revoked')
  assert.deepEqual(k2.acceptedFor, [])
  // k2 被撤回后不能作为替代；仍在起始有效的 k1 才是当前可用凭据。
  assert.equal(attempt(report, 'i1').currentCredential, 'k1')
  assert.ok(report.warnings.some(warning => warning.code === 'accept-after-revocation'))
})

test('撤回请求未确认时仍占名额，不能拿它腾挪', () => {
  const report = buildReport(baseInput({
    keys: [['k1', ['refund'], 'active'], ['k2', ['refund'], 'unissued']],
    capacity: 2,
    events: [
      [5, 'issue', 'k2', ['refund'], 'issued'],
      [7, 'revoke', 'k2', 'unknown'],
    ],
  }))
  const k2 = report.keys.find(key => key.credential === 'k2')
  assert.equal(k2.state, 'revoking')
  assert.equal(k2.occupiesSlot, true)
  assert.equal(report.revocation.pending.length, 1)
  assert.equal(report.revocation.pending[0].implemented, false)
})

test('晚到回执按当时使用的凭据解释，不给已撤场岗位记新成功', async () => {
  const report = buildReport(await readFeed())
  const s1 = attempt(report, 's1')
  assert.equal(s1.credentialAtAttempt, 'old')
  assert.equal(s1.registeredCredential, 'old')
  assert.equal(s1.classification, 'stale-success')
  assert.equal(s1.credited, false)
  assert.equal(s1.receivedByPartner, true)
  assert.equal(s1.handoverOnly, true)
  assert.equal(s1.resendPolicy, 'prohibited')
  assert.equal(s1.receipts[0].afterRevocation, true)
  assert.equal(s1.receipts[0].countsAsSuccess, false)
  assert.equal(report.receipts.attributed[0].registeredCredential, 'old')
})

test('撤场岗位只留交接证据，常驻未结束作业可在当前授权内恢复', async () => {
  const report = buildReport(await readFeed())
  const close = job(report, 'close')
  assert.equal(close.ownerAuthorized, false)
  assert.equal(close.action, 'withdraw')
  assert.deepEqual(close.handoverOnlyInstances, ['t1'])
  assert.equal(attempt(report, 't1').resume, 'blocked-by-scope')

  const refund = job(report, 'refund')
  assert.equal(refund.action, 'resume')
  assert.deepEqual(refund.resumableInstances, ['s1'])
  assert.equal(attempt(report, 's1').resume, 'resident-continue-on-current-credential')
  assert.equal(attempt(report, 's1').authorizedNow, true)
})

test('已接收的调用禁止补发，未确认的调用需先核对', async () => {
  const report = buildReport(await readFeed())
  const s1 = attempt(report, 's1')
  assert.equal(s1.resendAllowed, false)
  assert.equal(s1.resendPolicy, 'prohibited')
  const s3 = attempt(report, 's3')
  assert.equal(s3.classification, 'queued')
  assert.equal(s3.resendPolicy, 'assign-current-scope')
  assert.equal(s3.queueCredential, 'new')

  const synthetic = buildReport(baseInput({
    instances: [['i1', 'refund', 'k1', 'unknown']],
    keys: [['k1', ['refund'], 'active']],
    capacity: 1,
    events: [],
  }))
  assert.equal(attempt(synthetic, 'i1').classification, 'unconfirmed')
  assert.equal(attempt(synthetic, 'i1').resendPolicy, 'requires-reconciliation')
  assert.equal(attempt(synthetic, 'i1').resendAllowed, false)
})

test('关闭过时凭据会抢占仍在收尾的常驻任务', async () => {
  const report = buildReport(await readFeed())
  assert.equal(report.preempted.length, 1)
  const item = report.preempted[0]
  assert.equal(item.instance, 's1')
  assert.equal(item.residency, 'resident')
  assert.equal(item.preemptedAt, 26)
  assert.equal(item.receivedByPartner, true)
  assert.equal(item.resendPolicy, 'prohibited')
  assert.ok(report.revocation.displacedWork.some(entry => entry.instance === 's1' && entry.residency === 'resident'))
})

test('管理员可查明可分派作业、可用凭据、未确认尝试与撤回落实', async () => {
  const report = buildReport(await readFeed())
  assert.equal(report.counts.dispatchableJobs, 1)
  assert.deepEqual(job(report, 'balance').assignedCredential, 'new')
  assert.equal(report.counts.acceptedCredentials, 1)
  assert.deepEqual(report.revocation.confirmed, [
    { credential: 'old', seq: 26, implemented: true },
    { credential: 'legacy', seq: 12, implemented: true },
  ])
  assert.equal(report.counts.pendingRevocations, 0)
  assert.equal(report.unconfirmedAttempts.length, 0)
})

test('报告只含标识、能力和范围，不复制输入中的其它字段', () => {
  const input = baseInput({
    keys: [['k1', ['refund'], 'active', 'do-not-copy-this-secret']],
    events: [[1, 'issue', 'k2', ['refund'], 'issued', 'do-not-copy-this-either']],
    instances: [['i1', 'refund', 'k1', 'draining', 'extra']],
  })
  const report = buildReport(input)
  const serialized = JSON.stringify(report)
  assert.ok(!serialized.includes('do-not-copy'))
  assert.ok(!serialized.includes('extra'))
  assert.equal(report.meta.containsSecrets, false)
})

test('重复或未知引用只产生告警，不中断其它作业判断', () => {
  const report = buildReport(baseInput({
    instances: [['i1', 'refund', 'ghost', 'unknown'], ['i2', 'missing', 'k1', 'accepted']],
    events: [[3, 'partner-result', 'i9', 'k1', 'accepted']],
  }))
  const codes = report.warnings.map(warning => warning.code)
  assert.ok(codes.includes('unknown-credential'))
  assert.ok(codes.includes('unknown-job'))
  assert.ok(codes.includes('result-unknown-instance'))
  assert.equal(report.receipts.orphan.length, 1)
})
