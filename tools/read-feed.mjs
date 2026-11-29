import { pathToFileURL } from 'node:url'
import { readFeed, sampleUrl } from './lib/feed.mjs'

export { readFeed, sampleUrl }

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const data = await readFeed(process.argv[2] || sampleUrl)
    const counts = Object.fromEntries(Object.entries(data).map(([key, value]) => [
      key, Array.isArray(value) ? value.length : value && typeof value === 'object' ? Object.keys(value).length : 1,
    ]))
    process.stdout.write(JSON.stringify(counts) + '\n')
  } catch (error) {
    process.stderr.write(`无法读取观测资料：${error.message}\n`)
    process.exitCode = 1
  }
}
