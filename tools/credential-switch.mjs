#!/usr/bin/env node
import { pathToFileURL } from 'node:url'
import { readFeed, sampleUrl } from './lib/feed.mjs'
import { buildReport } from './lib/lifecycle.mjs'

const USAGE = `用法：node tools/credential-switch.mjs [观测文件] [--json | --mermaid | --summary]

  观测文件      省略时读取 fixtures/observations.json
  --json        输出完整状态报告（默认）
  --summary     输出管理员摘要
  --mermaid     输出状态流转示意图（只有标识与范围）

本工具只读取本地合成资料，按时间解释凭据与回执；不向任何合作端提交操作。`

function parseArgs(argv) {
  const options = { location: sampleUrl, format: 'json', file: null, help: false }
  for (const arg of argv) {
    if (arg === '--json') options.format = 'json'
    else if (arg === '--summary') options.format = 'summary'
    else if (arg === '--mermaid') options.format = 'mermaid'
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg.startsWith('--')) throw new UsageError(`未知选项：${arg}`)
    else if (options.file !== null) throw new UsageError(`只能给出一个观测文件：${arg}`)
    else options.file = arg
  }
  if (options.file !== null) options.location = options.file
  return options
}

class UsageError extends Error {}

function formatSummary(report) {
  const lines = []
  lines.push(`凭据名额：${report.capacity.occupancy}/${report.capacity.limit}（${report.capacity.occupying.join('、') || '无'}）`)
  lines.push('')
  lines.push('凭据：')
  for (const key of report.keys) {
    const accepted = key.acceptedFor.length > 0 ? key.acceptedFor.join('、') : '无'
    lines.push(`  ${key.credential}  允许：${key.allowed.join('、') || '无'}  接受：${accepted}  状态：${key.stateLabel}`)
    if (key.revocations.length > 0) {
      const last = key.revocations.at(-1)
      lines.push(`    撤回：${last.outcome === 'confirmed' ? '已确认' : '未确认'}（事件 ${last.seq}）`)
    }
  }
  lines.push('')
  lines.push('作业：')
  for (const job of report.jobs) {
    lines.push(`  ${job.job}（${job.owner} / ${job.capability}）→ ${job.actionLabel}`)
    lines.push(`    凭据：${job.assignedCredential ?? '未分配（无被接受凭据）'}；常驻：${job.residency === 'resident' ? '是' : '否'}`)
    if (job.queuedInstances.length > 0) lines.push(`    按当前范围取凭：${job.queuedInstances.join('、')}`)
    if (job.handoverOnlyInstances.length > 0) lines.push(`    仅交接证据：${job.handoverOnlyInstances.join('、')}`)
    if (job.unconfirmedInstances.length > 0) lines.push(`    未确认尝试：${job.unconfirmedInstances.join('、')}（不得盲目补发）`)
    if (job.resumableInstances.length > 0) lines.push(`    可恢复实例：${job.resumableInstances.join('、')}`)
    if (job.pausedInstances.length > 0) lines.push(`    暂停实例：${job.pausedInstances.join('、')}`)
  }
  lines.push('')
  lines.push('每条未确认尝试：')
  if (report.unconfirmedAttempts.length === 0) lines.push('  无')
  for (const attempt of report.unconfirmedAttempts) {
    lines.push(`  ${attempt.instance}（${attempt.job}）凭据 ${attempt.credentialAtAttempt ?? '未分配'}；处置：${attempt.resendLabel}`)
  }
  lines.push('')
  lines.push('撤回与替代：')
  for (const entry of report.revocation.confirmed) lines.push(`  ${entry.credential} 撤回已落实（事件 ${entry.seq}）`)
  for (const entry of report.revocation.pending) lines.push(`  ${entry.credential} 撤回未落实，仍占名额`)
  if (report.closedPathJobs.length > 0) {
    lines.push('  已撤场用途：')
    for (const job of report.closedPathJobs) {
      lines.push(`    ${job.job}（${job.capability}）→ ${job.actionLabel}；交接：${job.handoverOnlyInstances.join('、') || '无'}`)
    }
  }
  if (report.preempted.length > 0) {
    lines.push('  被关闭凭据波及：')
    for (const item of report.preempted) {
      lines.push(`    ${item.instance}（${item.job}，${item.residency === 'resident' ? '常驻' : '在途'}）合作端${item.receivedByPartner ? '已接收' : '未接收'}；${item.resendLabel ?? item.resendPolicy}`)
    }
  }
  if (report.warnings.length > 0) {
    lines.push('')
    lines.push('资料告警：')
    for (const warning of report.warnings) lines.push(`  [${warning.code}] ${warning.message}`)
  }
  return lines.join('\n') + '\n'
}

function formatMermaid(report) {
  const lines = ['flowchart LR']
  const node = (id, label) => `${id}["${label.replaceAll('"', "'")}"]`
  lines.push(`  subgraph keys["凭据（只有标识与范围）"]`)
  for (const key of report.keys) {
    const scope = key.allowed.join(' / ') || '无'
    const accepted = key.acceptedFor.length > 0 ? '已接受' : '未被接受'
    lines.push(`    ${node(`key_${key.credential}`, `${key.credential}｜${scope}｜${accepted}｜${key.stateLabel}`)}`)
  }
  lines.push('  end')
  lines.push(`  subgraph jobs["作业处置"]`)
  for (const job of report.jobs) {
    lines.push(`    ${node(`job_${job.job}`, `${job.job}｜${job.actionLabel}`)}`)
    if (job.assignedCredential) {
      lines.push(`    key_${job.assignedCredential} -- "${job.capability}" --> job_${job.job}`)
    }
  }
  lines.push('  end')
  for (const attempt of report.unconfirmedAttempts) {
    const credential = attempt.credentialAtAttempt ?? 'none'
    lines.push(`  ${node(`inst_${attempt.instance}`, `${attempt.instance}｜${attempt.resendLabel}`)}`)
    if (attempt.credentialAtAttempt && report.keys.some(key => key.credential === attempt.credentialAtAttempt)) {
      lines.push(`  key_${credential} -. "未确认" .-> inst_${attempt.instance}`)
    }
    lines.push(`  inst_${attempt.instance} -. "待核对" .-> job_${attempt.job}`)
  }
  return lines.join('\n') + '\n'
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    process.stderr.write(`${error.message}\n\n${USAGE}\n`)
    process.exitCode = 2
    return
  }
  if (options.help) {
    process.stdout.write(USAGE + '\n')
    return
  }
  try {
    const input = await readFeed(options.location)
    const report = buildReport(input, { location: String(options.location) })
    const body = options.format === 'summary'
      ? formatSummary(report)
      : options.format === 'mermaid'
        ? formatMermaid(report)
        : JSON.stringify(report, null, 2) + '\n'
    process.stdout.write(body)
  } catch (error) {
    process.stderr.write(`无法生成凭据报告：${error.message}\n`)
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
