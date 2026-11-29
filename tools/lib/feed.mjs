import { readFile } from 'node:fs/promises'

export const sampleUrl = new URL('../../fixtures/observations.json', import.meta.url)

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function expectObject(value, name) {
  if (!isObject(value)) throw new TypeError(`${name} 必须是 JSON 对象`)
  return value
}

function expectArray(value, name) {
  if (!Array.isArray(value)) throw new TypeError(`${name} 必须是数组`)
  return value
}

function expectString(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${name} 必须是非空字符串`)
  return value
}

function expectStrings(value, name) {
  expectArray(value, name)
  return value.map((item, index) => expectString(item, `${name}[${index}]`))
}

export async function readFeed(location = sampleUrl) {
  const data = JSON.parse(await readFile(location, 'utf8'))
  if (!isObject(data)) throw new TypeError('观测资料必须是 JSON 对象')
  return data
}

/**
 * 把观测资料规范成引擎使用的形状。这里只接受标识、能力和范围，不读取任何秘密值。
 * 结构错误会被拒绝；跨资料引用问题留给生命周期引擎记为告警。
 */
export function normalizeFeed(input) {
  expectObject(input, '观测资料')

  const jobs = expectArray(input.jobs, 'jobs').map((row, index) => {
    expectArray(row, `jobs[${index}]`)
    if (row.length < 3) throw new TypeError(`jobs[${index}] 至少需要 作业、归属、能力 三项`)
    return {
      name: expectString(row[0], `jobs[${index}][0]`),
      owner: expectString(row[1], `jobs[${index}][1]`),
      capability: expectString(row[2], `jobs[${index}][2]`),
      declaredResidency: typeof row[3] === 'string' ? row[3] : null,
    }
  })

  const keyIds = new Set()
  const keys = expectArray(input.keys, 'keys').map((row, index) => {
    expectArray(row, `keys[${index}]`)
    if (row.length < 3) throw new TypeError(`keys[${index}] 至少需要 标识、能力、状态 三项`)
    const id = expectString(row[0], `keys[${index}][0]`)
    if (keyIds.has(id)) throw new TypeError(`keys 中出现重复标识：${id}`)
    keyIds.add(id)
    return {
      id,
      capabilities: expectStrings(row[1], `keys[${index}][1]`),
      status: expectString(row[2], `keys[${index}][2]`),
    }
  })

  if (!Number.isInteger(input.capacity) || input.capacity < 1) {
    throw new TypeError('capacity 必须是正整数')
  }

  const instanceIds = new Set()
  const instances = expectArray(input.instances, 'instances').map((row, index) => {
    expectArray(row, `instances[${index}]`)
    if (row.length < 4) throw new TypeError(`instances[${index}] 至少需要 实例、作业、凭据、提交态 四项`)
    const id = expectString(row[0], `instances[${index}][0]`)
    if (instanceIds.has(id)) throw new TypeError(`instances 中出现重复标识：${id}`)
    instanceIds.add(id)
    if (row[2] !== null && typeof row[2] !== 'string') {
      throw new TypeError(`instances[${index}][2] 必须是凭据标识或 null`)
    }
    return {
      id,
      job: expectString(row[1], `instances[${index}][1]`),
      credential: row[2],
      submitState: expectString(row[3], `instances[${index}][3]`),
    }
  })

  const events = expectArray(input.events, 'events').map((row, index) => {
    expectArray(row, `events[${index}]`)
    if (row.length < 2) throw new TypeError(`events[${index}] 至少需要 序号、类型 两项`)
    if (!Number.isInteger(row[0]) || row[0] < 0) throw new TypeError(`events[${index}][0] 必须是非负整数序号`)
    const type = expectString(row[1], `events[${index}][1]`)
    const event = { seq: row[0], type, sourceIndex: index, raw: row }
    switch (type) {
      case 'issue':
        event.key = expectString(row[2], `events[${index}][2]`)
        event.capabilities = expectStrings(row[3], `events[${index}][3]`)
        event.outcome = expectString(row[4], `events[${index}][4]`)
        break
      case 'accept':
        event.key = expectString(row[2], `events[${index}][2]`)
        event.capability = expectString(row[3], `events[${index}][3]`)
        event.outcome = expectString(row[4], `events[${index}][4]`)
        break
      case 'revoke':
        event.key = expectString(row[2], `events[${index}][2]`)
        event.outcome = expectString(row[3], `events[${index}][3]`)
        break
      case 'complete':
        event.instance = expectString(row[2], `events[${index}][2]`)
        if (row.length > 3) event.key = expectString(row[3], `events[${index}][3]`)
        break
      case 'rollback':
        event.instance = expectString(row[2], `events[${index}][2]`)
        if (row.length > 3) event.key = expectString(row[3], `events[${index}][3]`)
        break
      case 'deauthorize':
        event.owner = expectString(row[2], `events[${index}][2]`)
        break
      case 'partner-result':
        event.instance = expectString(row[2], `events[${index}][2]`)
        event.key = expectString(row[3], `events[${index}][3]`)
        event.status = expectString(row[4], `events[${index}][4]`)
        break
      default:
        throw new TypeError(`events[${index}] 含未知类型：${type}`)
    }
    return event
  })
  // 同一序号按资料中的书写顺序处理，避免相同序号的事件顺序漂移。
  events.sort((a, b) => a.seq - b.seq || a.sourceIndex - b.sourceIndex)

  const endpoints = {}
  for (const [capability, target] of Object.entries(expectObject(input.endpoints, 'endpoints'))) {
    expectString(capability, `endpoints 的键`)
    endpoints[capability] = expectString(target, `endpoints.${capability}`)
  }

  const scopes = {}
  for (const [owner, capabilities] of Object.entries(expectObject(input.scopes, 'scopes'))) {
    scopes[owner] = expectStrings(capabilities, `scopes.${owner}`)
  }

  const declaredResidency = isObject(input.residency)
    ? Object.fromEntries(Object.entries(input.residency).map(([name, value]) => [
        expectString(name, 'residency 的键'),
        expectString(value, `residency.${name}`),
      ]))
    : {}

  return {
    jobs: jobs.map(job => ({
      ...job,
      residency: job.declaredResidency || declaredResidency[job.name] || 'unclassified',
    })),
    keys,
    capacity: input.capacity,
    instances,
    events,
    endpoints,
    scopes,
    warnings: [],
  }
}
