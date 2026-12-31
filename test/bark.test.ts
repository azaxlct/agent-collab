import assert from 'node:assert/strict'
import test from 'node:test'

type Post = (url: string, options: RequestInit) => Promise<Response>
const { sendBark }: {
  sendBark: (env: Record<string, string>, post: Post) => Promise<void>
} = await import(new URL('../scripts/bark.mjs', import.meta.url).href)

const config = {
  BARK_URL_AND_KEY: 'https://api.day.app/offline_key-123/',
  COLLAB_KIND: 'review',
  COLLAB_SOURCE: 'codex',
  TASK_BODY: 'never-forward-this'
}

test('审核、阻塞与测试只向固定地址提交一次，通知仅包含预设文案', async () => {
  const cases = [
    ['review', 'codex', 'Codex', '需要你审核'],
    ['review', 'muse', 'Muse', '需要你审核'],
    ['blocked', 'dot', 'Dot', '协作阻塞'],
    ['blocked', 'workspace', '工作台', '协作阻塞'],
    ['test', 'workspace', '工作台', '提醒测试']
  ]
  for (const [kind, source, label, subject] of cases) {
    const requests: { url: string; options: RequestInit }[] = []
    await sendBark({ ...config, COLLAB_KIND: kind, COLLAB_SOURCE: source }, async (url, options) => {
      requests.push({ url, options })
      return Response.json({ code: 200 })
    })
    assert.equal(requests.length, 1)
    const [{ url, options }] = requests
    assert.equal(url, 'https://api.day.app/push')
    assert.equal(options.method, 'POST')
    assert.equal(options.redirect, 'error')
    assert.ok(options.signal instanceof AbortSignal)
    assert.match(new Headers(options.headers).get('Content-Type') ?? '', /^application\/json/)
    const payload = JSON.parse(String(options.body))
    assert.deepEqual(Object.keys(payload).sort(), ['body', 'device_key', 'title'])
    assert.equal(payload.device_key, 'offline_key-123')
    assert.equal(payload.title, 'Agent Collab · ' + label + ' · ' + subject)
    assert.doesNotMatch(payload.body, /never-forward-this|offline_key/)
    if (kind === 'test') assert.match(payload.body, /无需处理/)
  }
})

test('无法识别的来源、类别、测试组合或密钥格式在请求前停止', async () => {
  let calls = 0
  const fake: Post = async () => { calls++; return Response.json({ code: 200 }) }
  for (const override of [
    { COLLAB_SOURCE: 'constructor' }, { COLLAB_KIND: '自定义正文' }, { COLLAB_KIND: 'test' }
  ]) {
    await assert.rejects(sendBark({ ...config, ...override }, fake), /提醒类型和来源/)
  }
  for (const url of [
    '', 'https://api.day.app/', 'http://api.day.app/offline_key',
    'https://api.day.app.fake.invalid/offline_key', 'https://api.day.app@fake.invalid/offline_key',
    'https://api.day.app/offline_key?token=x', 'https://api.day.app/offline_key/extra'
  ]) {
    await assert.rejects(sendBark({ ...config, BARK_URL_AND_KEY: url }, fake), /请检查 BARK_URL_AND_KEY 配置/)
  }
  assert.equal(calls, 0)
})

test('仅 HTTP 200 且响应码 200 算服务确认，失败不重试或回显请求与响应', async () => {
  for (const response of [
    Response.json({ code: 200 }, { status: 503 }),
    Response.json({ code: 400, message: 'offline_key-123' }),
    Response.json({ code: '200' }), new Response('offline_key-123'), null
  ]) {
    let calls = 0
    await assert.rejects(sendBark(config, async () => {
      calls++
      if (!response) throw new Error(config.BARK_URL_AND_KEY)
      return response
    }), { message: 'Bark 未确认接收，请先核对通知记录，避免重复发送' })
    assert.equal(calls, 1)
  }
})
