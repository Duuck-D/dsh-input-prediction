// Only loaded in the Web test's temporary DSH profile. No network or credentials.
import { appendFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

const { LlmAdapter } = await import(process.env.PREDICTION_TEST_LLM)
export const name = 'prediction-test-adapter'
export const inject = ['llm']

class LocalAdapter extends LlmAdapter {
  async listModels(provider) {
    return [
      { provider, id: 'offline', name: '预测测试模型' },
      { provider, id: 'alt', name: '备用测试模型' },
    ]
  }

  async resolveModel(provider, model) {
    const info = (await this.listModels(provider)).find(item => item.id === model)
    // DSH checks context capacity before the first turn on a switched model.
    info.context = { contextWindow: 128000 }
    if (model === 'alt') {
      info.reasoning = {
        efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
        defaultEffort: 'high',
      }
    }
    return info
  }

  async *stream(options) {
    const { messages, system, signal, stop, model, reasoningEffort } = options
    const user = messages.findLast(m => m.role === 'user' && (!m.source || m.source.kind === 'user'))
    const text = user?.content.find(c => c.type === 'text')?.text ?? ''
    const kind = !system ? 'chat' : system.includes('一行一条') ? 'suggest' : 'predict'
    await appendFile(process.env.PREDICTION_TEST_LOG, JSON.stringify({ kind, model, reasoningEffort, text }) + '\n')
    // Both models reject stop sequences. Neither supports 'off'.
    if (stop !== undefined) throw new Error('Stop sequences are unsupported')
    if (kind !== 'chat' && (options.purpose !== 'input-prediction' || options.sessionId !== undefined)) {
      throw new Error('Predictions must not reuse the main conversation transport')
    }
    const response = kind === 'chat'
      ? (text.includes('给个示例') ? '这里是示例。' : '本地测试回答。')
      : kind === 'suggest' ? '给个示例\n再解释一下\n总结一下'
        : text.endsWith('窄屏换行') ? '测试用例'.repeat(15) : '测试用例'
    await delay(kind === 'predict' ? 1250 : 150, undefined, { signal })
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: response.slice(0, 2) }
    yield { type: 'text-delta', index: 0, text: response.slice(2) }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: response } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter([name], new LocalAdapter())
}
