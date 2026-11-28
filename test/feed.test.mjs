import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFeed } from '../tools/read-feed.mjs'

test("凭据槽已占满，签发成功与具体能力验证是不同事件", async () => {
  const input = await readFeed()
  assert.equal(input.keys.filter(row => row.at(-1) === 'active').length, input.capacity)
  assert.ok(input.instances.some(row => row[2] === 'legacy' && row[3] === 'draining'))
  assert.ok(input.events.some(row => row[1] === 'accept' && row[3] === 'refund' && row[4] === 'unknown'))
})
