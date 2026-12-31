const sources = new Map([
  ['workspace', '工作台'], ['codex', 'Codex'], ['dot', 'Dot'], ['muse', 'Muse']
])
const messages = new Map([
  ['review', ['需要你审核', '请查看原会话和任务，确认后再继续。']],
  ['blocked', ['协作阻塞', '等待已超过设定时长。请查看原任务和会话，核对原因。']],
  ['test', ['提醒测试', '这是 Bark 通知测试，无需处理。']]
])

// Only these enums enter the message. Never include task text, paths or run metadata.
export async function sendBark(env, post) {
  const { BARK_URL_AND_KEY, COLLAB_KIND: kind, COLLAB_SOURCE: source } = env
  const sender = sources.get(source)
  const message = messages.get(kind)
  if (!sender || !message || (kind === 'test' && source !== 'workspace'))
    throw new Error('请核对提醒类型和来源')
  const key = /^https:\/\/api\.day\.app\/([A-Za-z0-9_-]+)\/?$/.exec(BARK_URL_AND_KEY?.trim())?.[1]
  if (!key) throw new Error('请检查 BARK_URL_AND_KEY 配置')

  const [subject, body] = message
  try {
    // https://github.com/Finb/Bark/blob/master/docs/en-us/tutorial.md
    const response = await post('https://api.day.app/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ device_key: key, title: `Agent Collab · ${sender} · ${subject}`, body }),
      redirect: 'error',
      signal: AbortSignal.timeout(15000)
    })
    if (response.status === 200 && (await response.json())?.code === 200) return
  } catch {
    // Response bodies and network errors can contain the unmasked device key.
  }
  throw new Error('Bark 未确认接收，请先核对通知记录，避免重复发送')
}

if (import.meta.main) {
  try {
    await sendBark(process.env, fetch)
    console.log('Bark 服务已确认接收')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
