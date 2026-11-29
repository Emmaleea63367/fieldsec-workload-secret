import { normalizeFeed } from './feed.mjs'

const OCCUPYING = new Set(['active', 'issued', 'revoking'])
const SUCCESS = new Set(['accepted', 'completed', 'succeeded', 'ok'])
const FAILURE = new Set(['rejected', 'declined', 'failed', 'denied'])

const lower = value => (typeof value === 'string' ? value.toLowerCase() : '')
const isSuccess = value => SUCCESS.has(lower(value))
const isFailure = value => FAILURE.has(lower(value))

function residencyOf(job, ownerDeauthorized) {
  if (job.residency === 'resident') return 'resident'
  if (job.residency === 'seasonal' || job.residency === 'temporary') return 'seasonal'
  return ownerDeauthorized ? 'seasonal' : 'resident'
}

const KEY_STATE_LABELS = {
  active: '起始有效（以合作端真实现状为准）',
  verified: '已签发且被目标能力实际接受',
  'issued-unverified': '已签发，尚未被目标能力接受',
  revoking: '撤回请求未确认',
  revoked: '已撤回',
  'not-issued': '未签发',
}

const RESEND_LABELS = {
  'assign-current-scope': '按当前范围重新取凭后派发',
  'allowed-new-attempt': '可作为新尝试补发',
  'requires-reconciliation': '需先与合作端核对，不得盲目补发',
  prohibited: '合作端已接收，禁止补发',
}

const RECOVERY_LABELS = {
  'dispatch-now-with-current-scope': '可用当前范围凭据派发',
  'may-retry': '可重新安排',
  finished: '已结束，无需处置',
  'handover-evidence-only': '只留交接证据',
  'cannot-blindly-resend': '等待核对结果',
  'await-partner-result': '等待合作端结果',
  'paused-no-accepted-credential': '暂停，缺少被目标能力接受的凭据',
}

const RESUME_LABELS = {
  finished: '已结束',
  'handover-evidence-only': '已结束，只留交接证据',
  'resident-continue-on-current-credential': '可在当前有效授权内继续常驻作业',
  'blocked-by-scope': '用途已禁止，不得继续',
  'waiting-for-accepted-credential': '暂停，等待可用的已接受凭据',
  'waiting-for-current-scope': '排队，等待按当前范围重新取凭',
  waiting: '排队，等待按当前范围重新取凭',
  'not-applicable': '不适用',
}

/**
 * 把观测轨迹解释成凭据轮替、名额占用、撤回、未确认调用和作业处置。
 * 输入中的秘密值不会被读取或复制；输出只有标识、能力、范围和状态。
 */
export function buildReport(rawInput, meta = {}) {
  const feed = normalizeFeed(rawInput)
  const warnings = []
  const warn = (code, message, refs = {}) => warnings.push({ code, message, ...refs })

  const jobs = new Map(feed.jobs.map(job => [job.name, { ...job }]))
  const scopes = new Map(Object.entries(feed.scopes))
  const deauthorizedAt = new Map()
  const keys = new Map()
  const instances = new Map()
  const capacityAudit = []
  const orphanReceipts = []

  const occupies = key => OCCUPYING.has(key.status)
  const occupancy = () => [...keys.values()].filter(occupies).length
  const occupyingIds = () => [...keys.values()].filter(occupies).map(key => key.id).sort()

  for (const key of feed.keys) {
    if (key.status === 'active' && key.capabilities.length === 0) {
      warn('active-without-capability', `有效凭据 ${key.id} 未登记任何能力`, { credential: key.id })
    }
    keys.set(key.id, {
      id: key.id,
      allowed: [...key.capabilities],
      status: key.status,
      initialActive: key.status === 'active',
      issuedSeq: null,
      issueAttempts: [],
      acceptances: [],
      verifiedSeq: new Map(),
      revokeRequests: [],
      revokedSeq: null,
      displaced: [],
    })
  }

  if (occupancy() > feed.capacity) {
    warn('initial-over-capacity', `起始占用 ${occupancy()} 个凭据，超过名额 ${feed.capacity}`, {
      occupancy: occupancy(),
      limit: feed.capacity,
    })
  }

  const ensureKey = (id, seq, { registeredByIssue = false } = {}) => {
    if (!keys.has(id)) {
      if (!registeredByIssue) {
        warn('unregistered-credential', `事件 ${seq} 引用了未登记凭据 ${id}`, { credential: id, seq })
      }
      keys.set(id, {
        id,
        allowed: [],
        status: 'unissued',
        initialActive: false,
        issuedSeq: null,
        issueAttempts: [],
        acceptances: [],
        verifiedSeq: new Map(),
        revokeRequests: [],
        revokedSeq: null,
        displaced: [],
      })
    }
    return keys.get(id)
  }

  for (const instance of feed.instances) {
    if (!jobs.has(instance.job)) {
      warn('unknown-job', `实例 ${instance.id} 引用了未登记作业 ${instance.job}`, { instance: instance.id })
    }
    if (instance.credential && !keys.has(instance.credential)) {
      warn('unknown-credential', `实例 ${instance.id} 引用了未登记凭据 ${instance.credential}`, { instance: instance.id })
    }
    const submitState = { queued: 'queued', accepted: 'accepted', unknown: 'unknown', draining: 'draining' }[instance.submitState]
    if (!submitState) {
      warn('unknown-submit-state', `实例 ${instance.id} 的提交态 ${instance.submitState} 无法识别`, { instance: instance.id })
    }
    if (submitState === 'queued' && instance.credential) {
      warn('queued-with-credential', `排队实例 ${instance.id} 已关联凭据 ${instance.credential}；换季后应按当前范围重新取凭`, { instance: instance.id })
    }
    instances.set(instance.id, {
      id: instance.id,
      job: instance.job,
      credential: instance.credential,
      submitState: submitState ?? instance.submitState,
      receipts: [],
      completion: null,
      rollback: null,
      preemptedAt: null,
    })
  }

  // ---- 事件流：严格按序号解释事实 ----
  for (const event of feed.events) {
    switch (event.type) {
      case 'deauthorize': {
        if (!scopes.has(event.owner)) {
          warn('unknown-owner', `停用事件 ${event.seq} 引用了未登记归属 ${event.owner}`, { owner: event.owner, seq: event.seq })
        }
        const previous = deauthorizedAt.get(event.owner)
        deauthorizedAt.set(event.owner, previous === undefined ? event.seq : Math.min(previous, event.seq))
        break
      }
      case 'issue': {
        const key = ensureKey(event.key, event.seq, { registeredByIssue: true })
        const before = occupancy()
        key.issueAttempts.push({ seq: event.seq, outcome: event.outcome, capabilities: [...event.capabilities] })
        if (event.outcome === 'capacity-denied') {
          capacityAudit.push({
            seq: event.seq, event: 'issue-denied', credential: event.key, outcome: event.outcome,
            occupancy: before, limit: feed.capacity, occupying: occupyingIds(),
            note: '名额已满；只有撤回确认后的凭据才真正释放名额',
          })
        } else if (event.outcome === 'issued' || event.outcome === 'active') {
          key.status = 'issued'
          key.issuedSeq = event.seq
          key.allowed = [...event.capabilities]
          key.revokedSeq = null
          capacityAudit.push({
            seq: event.seq, event: 'issued', credential: event.key,
            occupancy: occupancy(), limit: feed.capacity, occupying: occupyingIds(),
            note: '签发只表示凭据存在，不表示目标能力已接受',
          })
          if (occupancy() > feed.capacity) {
            warn('issued-over-capacity', `凭据 ${event.key} 签发后占用 ${occupancy()} 个，超过名额 ${feed.capacity}`, {
              credential: event.key, seq: event.seq,
            })
          }
        } else {
          warn('issue-outcome-unknown', `签发事件 ${event.seq} 的结果 ${event.outcome} 未识别`, { credential: event.key, seq: event.seq })
          capacityAudit.push({ seq: event.seq, event: 'issue-unrecognized', credential: event.key, outcome: event.outcome })
        }
        break
      }
      case 'accept': {
        const key = ensureKey(event.key, event.seq)
        const declared = key.allowed.includes(event.capability)
        const afterRevocation = key.revokedSeq !== null && key.revokedSeq <= event.seq
        const valid = declared && !afterRevocation && event.outcome === 'confirmed'
        key.acceptances.push({ seq: event.seq, capability: event.capability, outcome: event.outcome, valid, afterRevocation, declared })
        if (event.outcome === 'confirmed' && valid && !key.verifiedSeq.has(event.capability)) {
          key.verifiedSeq.set(event.capability, event.seq)
        }
        if (event.outcome === 'confirmed' && afterRevocation) {
          warn('accept-after-revocation', `事件 ${event.seq} 的接受发生在凭据 ${event.key} 撤回确认之后，不能作为替代路径`, {
            credential: event.key, capability: event.capability, seq: event.seq,
          })
        } else if (event.outcome === 'confirmed' && !declared) {
          warn('accept-outside-scope', `凭据 ${event.key} 未登记能力 ${event.capability}，该接受不进入切换判断`, {
            credential: event.key, capability: event.capability, seq: event.seq,
          })
        }
        break
      }
      case 'revoke': {
        const key = ensureKey(event.key, event.seq)
        key.revokeRequests.push({ seq: event.seq, outcome: event.outcome })
        if (event.outcome === 'confirmed') {
          key.revokedSeq = key.revokedSeq === null ? event.seq : Math.min(key.revokedSeq, event.seq)
          key.status = 'revoked'
          for (const instance of instances.values()) {
            if (instance.credential !== event.key) continue
            if (instance.completion && instance.completion.seq <= event.seq) continue
            if (instance.receipts.some(receipt => receipt.seq <= event.seq && isSuccess(receipt.status))) continue
            const job = jobs.get(instance.job)
            const resident = job ? residencyOf(job, deauthorizedAt.has(job.owner)) : true
            key.displaced.push({
              seq: event.seq,
              credential: event.key,
              instance: instance.id,
              job: instance.job,
              residency: resident ? 'resident' : 'seasonal',
              reason: resident ? 'closing-stale-credential-preempts-resident-work' : 'in-flight-at-revocation',
            })
            if (instance.preemptedAt === null || event.seq < instance.preemptedAt) instance.preemptedAt = event.seq
          }
          capacityAudit.push({
            seq: event.seq, event: 'revoke-confirmed', credential: event.key,
            occupancy: occupancy(), limit: feed.capacity, occupying: occupyingIds(),
            note: '撤回确认后名额才真正释放',
          })
        } else if (key.status !== 'revoked') {
          key.status = 'revoking'
          capacityAudit.push({
            seq: event.seq, event: 'revoke-requested', credential: event.key, outcome: event.outcome,
            occupancy: occupancy(), limit: feed.capacity,
            note: '撤回未确认，仍占名额，不能用于新签发',
          })
        }
        break
      }
      case 'complete': {
        const instance = instances.get(event.instance)
        if (!instance) {
          warn('completion-unknown-instance', `完成事件 ${event.seq} 引用了未登记实例 ${event.instance}`, { instance: event.instance, seq: event.seq })
          break
        }
        const used = event.key ?? instance.credential
        if (event.key && instance.credential && event.key !== instance.credential) {
          warn('completion-credential-mismatch', `实例 ${instance.id} 的完成回执使用 ${used}，与登记凭据 ${instance.credential} 不同`, {
            instance: instance.id, seq: event.seq,
          })
        }
        if (instance.completion === null || event.seq < instance.completion.seq) {
          instance.completion = { seq: event.seq, credential: used }
        }
        break
      }
      case 'rollback': {
        const instance = instances.get(event.instance)
        if (!instance) {
          warn('rollback-unknown-instance', `恢复信号 ${event.seq} 引用了未登记实例 ${event.instance}`, {
            instance: event.instance, seq: event.seq,
          })
        } else {
          instance.rollback = { seq: event.seq, credential: event.key ?? null }
        }
        break
      }
      case 'partner-result': {
        const instance = instances.get(event.instance)
        if (!instance) {
          orphanReceipts.push({ seq: event.seq, instance: event.instance, credential: event.key, status: event.status })
          warn('result-unknown-instance', `合作端回执 ${event.seq} 引用了未登记实例 ${event.instance}`, {
            instance: event.instance, seq: event.seq,
          })
          break
        }
        if (!keys.has(event.key)) {
          warn('result-unknown-credential', `合作端回执 ${event.seq} 引用了未登记凭据 ${event.key}`, {
            credential: event.key, seq: event.seq,
          })
        }
        if (instance.credential && event.key !== instance.credential) {
          warn('result-credential-mismatch', `实例 ${instance.id} 的晚到回执按当时使用的 ${event.key} 解释，不改记到 ${instance.credential}`, {
            instance: instance.id, seq: event.seq, credential: event.key,
          })
        }
        instance.receipts.push({ seq: event.seq, credential: event.key, status: event.status })
        break
      }
      default:
        break
    }
  }

  // ---- 期初回填：补全缺少事件时间的起始事实 ----
  for (const instance of instances.values()) {
    if (instance.receipts.length > 0 || instance.completion !== null || instance.submitState !== 'accepted') continue
    if (!instance.credential) continue
    if (!keys.has(instance.credential)) continue
    if (keys.get(instance.credential).revokedSeq !== null) continue
    // 起始提交态 accepted 表示合作端此前已收下这次尝试；序号 0 只作事实，不冒充新回执。
    instance.receipts.unshift({ seq: 0, credential: instance.credential, status: 'accepted', initial: true })
  }

  // ---- 凭据视图 ----
  const keyViews = [...keys.values()].map(key => {
    let state
    if (key.status === 'revoked') state = 'revoked'
    else if (key.status === 'revoking') state = 'revoking'
    else if (key.status === 'rejected' || key.status === 'unissued') state = 'not-issued'
    else if (key.status === 'issued') state = key.verifiedSeq.size > 0 ? 'verified' : 'issued-unverified'
    else state = 'active'

    const acceptedFor = state === 'active'
      ? [...key.allowed]
      : state === 'verified'
        ? [...key.verifiedSeq.keys()].filter(capability => key.allowed.includes(capability))
        : []

    return {
      credential: key.id,
      allowed: [...key.allowed],
      acceptedFor,
      unacceptedFor: [...key.allowed].filter(capability => !acceptedFor.includes(capability)),
      state,
      stateLabel: KEY_STATE_LABELS[state] ?? state,
      occupiesSlot: occupies(key),
      usable: (state === 'active' || state === 'verified') && key.revokedSeq === null,
      issuedSeq: key.issuedSeq,
      issueAttempts: key.issueAttempts.map(attempt => ({ ...attempt })),
      acceptances: key.acceptances.map(acceptance => ({ ...acceptance })),
      revocations: key.revokeRequests.map(request => ({ ...request })),
      revokedSeq: key.revokedSeq,
      displaced: key.displaced.map(entry => ({ ...entry })),
    }
  })

  const usableKeys = keyViews.filter(key => key.usable)
  const keyById = id => keys.get(id) ?? null

  // ---- 每条实例尝试 ----
  const attempts = []
  for (const instance of instances.values()) {
    const job = jobs.get(instance.job) ?? null
    const owner = job?.owner ?? null
    const capability = job?.capability ?? null
    const resident = job ? residencyOf(job, deauthorizedAt.has(job.owner)) === 'resident' : true

    const successReceipts = instance.receipts.filter(receipt => isSuccess(receipt.status))
    const failureReceipts = instance.receipts.filter(receipt => isFailure(receipt.status))
    const lastReceipt = instance.receipts.at(-1) ?? null
    const evidenceReceipt = successReceipts.at(-1) ?? lastReceipt
    const evidenceSeq = instance.completion?.seq ?? evidenceReceipt?.seq ?? null
    // 晚到回执按当时使用的凭据解释；完成事件自带凭据优先，其后才是回执凭据。
    const attribution = instance.completion?.credential ?? evidenceReceipt?.credential ?? instance.credential
    const attributionKey = attribution ? keyById(attribution) : null
    const receiptCredentialMismatch = Boolean(attribution && instance.credential && attribution !== instance.credential)

    const afterRevocation = Boolean(
      attributionKey && attributionKey.revokedSeq !== null && evidenceSeq !== null && evidenceSeq > attributionKey.revokedSeq,
    )
    const deauthAt = owner ? deauthorizedAt.get(owner) : undefined
    const postDeauthorization = Boolean(deauthAt !== undefined && evidenceSeq !== null && evidenceSeq > deauthAt)
    const scopeAllows = Boolean(owner && capability && scopes.get(owner)?.includes(capability))
    const authorizedAtEvidence = scopeAllows && !postDeauthorization
    const authorizedNow = scopeAllows && !(owner && deauthorizedAt.has(owner))

    const received = successReceipts.length > 0 || instance.submitState === 'accepted' || instance.completion !== null
    const receivedLate = successReceipts.some(receipt => receipt.seq > (deauthAt ?? Infinity) || (keyById(receipt.credential)?.revokedSeq !== null && receipt.seq > keyById(receipt.credential).revokedSeq))
    const definitivelyFailed = failureReceipts.length > 0 && successReceipts.length === 0
    const queued = instance.submitState === 'queued'
    // draining 表示起始已在收尾，不按未确认解释；unknown 才算未确认。
    const unconfirmedState = instance.submitState === 'unknown'
    const settled = received || definitivelyFailed
    const currentKey = usableKeys.find(key => key.acceptedFor.includes(capability))

    let classification
    let resendPolicy
    let credited
    let recovery
    let resume

    if (queued) {
      classification = 'queued'
      resendPolicy = 'assign-current-scope'
      credited = false
      recovery = currentKey ? 'dispatch-now-with-current-scope' : 'paused-no-accepted-credential'
      resume = 'waiting'
    } else if (definitivelyFailed) {
      classification = 'failed'
      resendPolicy = 'allowed-new-attempt'
      credited = false
      recovery = 'may-retry'
      resume = 'not-applicable'
    } else if (received) {
      const stale = afterRevocation || postDeauthorization || receivedLate
      classification = stale ? 'stale-success' : 'received'
      resendPolicy = 'prohibited'
      credited = !stale && authorizedAtEvidence
      if (credited) {
        recovery = 'finished'
        resume = 'finished'
      } else {
        recovery = 'handover-evidence-only'
        resume = authorizedNow && resident ? 'resident-continue-on-current-credential' : 'blocked-by-scope'
      }
    } else if (unconfirmedState && !settled) {
      classification = 'unconfirmed'
      resendPolicy = 'requires-reconciliation'
      credited = false
      recovery = 'cannot-blindly-resend'
      resume = !authorizedNow
        ? 'blocked-by-scope'
        : resident && currentKey
          ? 'resident-continue-on-current-credential'
          : 'waiting-for-accepted-credential'
    } else {
      classification = 'in-flight'
      resendPolicy = 'prohibited'
      credited = false
      recovery = 'await-partner-result'
      resume = !authorizedNow
        ? 'blocked-by-scope'
        : resident && currentKey
          ? 'resident-continue-on-current-credential'
          : 'waiting-for-accepted-credential'
    }

    attempts.push({
      instance: instance.id,
      job: instance.job,
      owner,
      capability,
      endpoint: capability ? feed.endpoints[capability] ?? null : null,
      residency: resident ? 'resident' : 'seasonal',
      submitState: instance.submitState,
      registeredCredential: instance.credential,
      credentialAtAttempt: attribution,
      evidenceSeq,
      receiptCredentialMismatch,
      classification,
      credited,
      receivedByPartner: received,
      terminal: settled,
      resendPolicy,
      resendLabel: RESEND_LABELS[resendPolicy] ?? resendPolicy,
      resendAllowed: resendPolicy === 'allowed-new-attempt' || resendPolicy === 'assign-current-scope',
      recovery,
      recoveryLabel: RECOVERY_LABELS[recovery] ?? recovery,
      resume,
      resumeLabel: RESUME_LABELS[resume] ?? resume,
      handoverOnly: received && !credited,
      staleSuccess: received && (afterRevocation || postDeauthorization || receivedLate),
      revokedCredentialSuccess: afterRevocation,
      postDeauthorization,
      authorizedAtEvidence,
      authorizedNow,
      preemptedAt: instance.preemptedAt,
      displacedReason: instance.preemptedAt !== null
        ? (resident ? 'stale-credential-closed-while-resident-was-finishing' : 'closed-while-in-flight')
        : null,
      currentCredential: currentKey?.credential ?? null,
      queueCredential: (queued || classification === 'unconfirmed') ? currentKey?.credential ?? null : null,
      rollbackSignal: instance.rollback,
      receipts: instance.receipts.map(receipt => {
        const key = keyById(receipt.credential)
        const after = Boolean(key && key.revokedSeq !== null && receipt.seq > key.revokedSeq)
        return {
          seq: receipt.seq,
          credential: receipt.credential,
          status: receipt.status,
          afterRevocation: after,
          countsAsSuccess: isSuccess(receipt.status) && !after,
        }
      }),
      completion: instance.completion,
    })
  }

  // ---- 作业处置 ----
  const jobViews = []
  for (const job of jobs.values()) {
    const deauthAt = deauthorizedAt.get(job.owner)
    const residency = residencyOf(job, deauthAt !== undefined)
    const ownerAuthorized = deauthAt === undefined
    const scopeAllows = scopes.get(job.owner)?.includes(job.capability) ?? false
    const candidates = usableKeys.filter(key => key.acceptedFor.includes(job.capability))
    const assigned = ownerAuthorized && scopeAllows && candidates.length > 0 ? candidates[0].credential : null
    const jobAttempts = attempts.filter(attempt => attempt.job === job.name)
    const blockedByScope = jobAttempts.filter(attempt =>
      attempt.resume === 'blocked-by-scope' && !attempt.terminal)
    const blockedByCredential = jobAttempts.filter(attempt =>
      !attempt.terminal &&
      (attempt.classification === 'unconfirmed' || attempt.classification === 'in-flight') &&
      attempt.resume === 'waiting-for-accepted-credential')
    const blockedQueued = jobAttempts.filter(attempt =>
      !attempt.terminal &&
      attempt.classification === 'queued' &&
      attempt.recovery === 'paused-no-accepted-credential')
    const resumable = jobAttempts.filter(attempt => attempt.resume === 'resident-continue-on-current-credential')
    const unconfirmed = jobAttempts.filter(attempt => attempt.classification === 'unconfirmed')
    const queued = jobAttempts.filter(attempt => attempt.classification === 'queued')
    const jobHandover = jobAttempts.filter(attempt => attempt.handoverOnly)
    const pausedInstances = [...blockedByScope, ...blockedByCredential, ...blockedQueued].map(attempt => attempt.instance)
    const canDispatch = assigned !== null && (queued.length === 0 || queued.every(attempt => attempt.currentCredential !== null))

    let action
    let actionLabel
    if (!ownerAuthorized) {
      action = 'withdraw'
      actionLabel = '撤场：归属已停用，只留交接证据'
    } else if (!scopeAllows) {
      action = 'withdraw'
      actionLabel = '撤场：用途已不在授权范围，只留交接证据'
    } else if (!canDispatch) {
      action = 'pause'
      actionLabel = '暂停：缺少被目标能力接受的替代凭据'
    } else if (unconfirmed.length > 0) {
      action = 'hold'
      actionLabel = '待核对：存在未确认尝试，不得盲目补发'
    } else if (resumable.length > 0) {
      action = 'resume'
      actionLabel = '恢复：在当前有效授权内继续未结束的常驻作业'
    } else {
      action = 'dispatch'
      actionLabel = '可分派'
    }

    jobViews.push({
      job: job.name,
      owner: job.owner,
      capability: job.capability,
      endpoint: feed.endpoints[job.capability] ?? null,
      residency,
      ownerAuthorized,
      scopeAllowsCapability: scopeAllows,
      authorizedCapabilities: [...(scopes.get(job.owner) ?? [])],
      assignedCredential: assigned,
      assignmentBasis: assigned
        ? 'verified-by-target-capability'
        : ownerAuthorized && scopeAllows
          ? 'no-accepted-credential'
          : 'authorization-closed',
      action,
      actionLabel,
      instances: jobAttempts.map(attempt => attempt.instance),
      queuedInstances: queued.map(attempt => attempt.instance),
      unconfirmedInstances: unconfirmed.map(attempt => attempt.instance),
      receivedInstances: jobAttempts.filter(attempt => attempt.receivedByPartner).map(attempt => attempt.instance),
      handoverOnlyInstances: jobHandover.map(attempt => attempt.instance),
      resumableInstances: resumable.map(attempt => attempt.instance),
      pausedInstances,
      unresolvedInstances: jobAttempts.filter(attempt => !attempt.terminal).map(attempt => attempt.instance),
    })
  }

  const preempted = attempts
    .filter(attempt => attempt.preemptedAt !== null)
    .map(attempt => ({
      instance: attempt.instance,
      job: attempt.job,
      credentialAtAttempt: attempt.credentialAtAttempt,
      preemptedAt: attempt.preemptedAt,
      residency: attempt.residency,
      reason: attempt.displacedReason,
      receivedByPartner: attempt.receivedByPartner,
      resendPolicy: attempt.resendPolicy,
      resendLabel: attempt.resendLabel,
      resume: attempt.resume,
    }))

  const unconfirmedAttempts = attempts.filter(attempt => attempt.classification === 'unconfirmed' || attempt.classification === 'in-flight')

  const report = {
    generatedFrom: meta.location ? { source: 'local-fixture', location: meta.location } : { source: 'local-fixture' },
    meta: {
      clock: 'observation',
      exchangeMode: meta.exchangeMode ?? 'dry-run',
      containsSecrets: false,
      note: '所有输出只含标识、能力和范围；不向任何合作端提交操作',
    },
    capacity: {
      limit: feed.capacity,
      occupancy: occupancy(),
      occupying: occupyingIds(),
      audit: capacityAudit,
    },
    keys: keyViews,
    jobs: jobViews,
    attempts,
    receipts: {
      attributed: [...instances.values()]
        .filter(instance => instance.receipts.length > 0)
        .map(instance => ({
          instance: instance.id,
          job: instance.job,
          registeredCredential: instance.credential,
          receipts: instance.receipts.map(receipt => {
            const key = keyById(receipt.credential)
            const after = Boolean(key && key.revokedSeq !== null && receipt.seq > key.revokedSeq)
            return {
              seq: receipt.seq,
              credential: receipt.credential,
              status: receipt.status,
              afterRevocation: after,
              countsAsSuccess: isSuccess(receipt.status) && !after,
            }
          }),
        })),
      orphan: orphanReceipts,
    },
    revocation: {
      confirmed: keyViews
        .filter(key => key.state === 'revoked')
        .map(key => ({ credential: key.credential, seq: key.revokedSeq, implemented: true })),
      pending: keyViews
        .filter(key => key.state === 'revoking')
        .map(key => ({
          credential: key.credential,
          requests: key.revocations,
          implemented: false,
          note: '撤回请求未获确认，仍占名额',
        })),
      displacedWork: [...keys.values()].flatMap(key => key.displaced.map(entry => ({ ...entry }))),
    },
    preempted,
    unconfirmedAttempts,
    closedPathJobs: jobViews.filter(job => job.action === 'withdraw'),
    counts: {
      jobs: jobViews.length,
      dispatchableJobs: jobViews.filter(job => job.action === 'dispatch').length,
      pausableJobs: jobViews.filter(job => job.action === 'pause' || job.action === 'withdraw').length,
      resumableJobs: jobViews.filter(job => job.action === 'resume' || job.action === 'hold').length,
      acceptedCredentials: usableKeys.length,
      unconfirmedAttempts: unconfirmedAttempts.length,
      pendingRevocations: keyViews.filter(key => key.state === 'revoking').length,
    },
    warnings,
  }

  return report
}
