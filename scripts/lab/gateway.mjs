import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

// A fake OpenAI endpoint. Keep prompts in memory only. Never persist a raw request.
export function content(message) {
  return typeof message.content === 'string' ? message.content :
    (message.content || []).map(p => p.text || '').join('\n')
}

export async function gateway() {
  const requests = []
  const errors = []
  let respond = () => ({})
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/v1/chat/completions')
      let body = ''
      req.setEncoding('utf8')
      for await (const data of req) body += data
      const { messages, tools, model, stream } = JSON.parse(body)
      assert.equal(model, 'lab-model')
      const names = (tools ?? []).map(t => t.function.name)
      const request = { ts: Date.now(), messages, tools: names, texts: messages.map(content) }
      const agent = names.length > 0
      if (agent) requests.push(request)
      const { wait = 0, tool, args, text = 'Lab reply.' } = agent ? respond(request) : {}
      const id = 'plan-lab-' + requests.length
      if (wait) await delay(wait)
      if (tool) assert.ok(names.includes(tool), 'Tool was not offered: ' + tool)
      const message = { role: 'assistant', ...tool ? { tool_calls: [{
        id: 'call_' + requests.length, type: 'function', function: { name: tool, arguments: JSON.stringify(args) },
        ...(stream ? { index: 0 } : {}),
      }] } : { content: text } }
      const finish = tool ? 'tool_calls' : 'stop'
      const envelope = { id, model, created: Math.floor(Date.now() / 1000) }
      if (stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({
          ...envelope, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }],
        }) + '\n\n'
        res.end(chunk(message, null) + chunk({}, finish) + 'data: [DONE]\n\n')
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ...envelope, object: 'chat.completion',
          choices: [{ index: 0, message, finish_reason: finish }],
          usage: { prompt_tokens: 90, completion_tokens: 5, total_tokens: 95 } }))
      }
    } catch (e) {
      errors.push(e)
      res.writeHead(400)
      res.end('invalid lab request')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    origin: 'http://127.0.0.1:' + server.address().port, requests, errors,
    set(handler) { respond = handler },
    close() { server.close(); server.closeAllConnections() },
  }
}
