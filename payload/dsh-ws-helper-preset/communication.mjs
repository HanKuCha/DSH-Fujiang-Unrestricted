import { randomUUID } from 'node:crypto';

export const name = 'ws-helper-communication';
export const inject = ['llm', 'systemPrompt', 'agentPresets', 'profileContext'];
const textOf = message => (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text ?? '').join('\n').trim();
const message = (role, text) => ({ id: randomUUID(), role, source: { kind: 'ws-helper-ack-context' }, content: [{ type: 'text', text }] });
const visible = chunk => (chunk.type === 'text-delta' && chunk.text.trim()) || (chunk.type === 'block-end' && chunk.block.type === 'text' && chunk.block.text.trim());
const toolChunk = chunk => chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call') || (chunk.type === 'block-end' && chunk.block.type === 'tool-call');
const responsePreference = `简单问题直接作答。需要动手时，开头简短说明先查什么。收到插话先合并最新要求，回应用户的问题或纠正，再继续工作。
默认安静执行。同一目标下的搜索、读写、验证、切换查询方式和可自行解决的小错都留在工具记录里。待办随实际进展更新。只有发现改变了结论或方案、重要阶段取得影响后续的结果且还有较多工作、遇到真正的阻塞或需要用户选择时，才在途中发简短正文。把相关发现合并，讲清对用户的影响。快完成时直接放进最终回答。用户主动问进度时立即如实回答。
先给结论或实际结果，保留理解和使用所需的依据、限制和待办。不同事项用空行分成自然段，同一事实或结论只说一次。省去操作流水账、开场复述和结尾小结。列举资源时优先挑最贴合需求的，合并同类项，给可用链接和选择理由。细节留待追问，不设置字数、句数或段落数量目标。明确索要的详细分析、清单、代码或步骤按请求完整交付。`;

export function stripRawToolMarkup(raw) {
  if (!raw) return '';
  return raw
    .replace(/<[|｜\uff5c]+\s*DSML\s*[|｜\uff5c]+[\s\S]*$/i, '')
    .replace(/<(?:function_calls|tool_call|antml:function_calls)\b[\s\S]*$/i, '')
    .trim();
}

function ackSystemPrompt(raw) {
  if (!raw) return '';
  return raw
    .replace(/\n## Deliverable contract[\s\S]*$/m, '')
    .replace(/\n## REA 工具参数与当前目标[\s\S]*$/m, '')
    .replace(/\nHOW_TO_COMPRESS_RULES\b[\s\S]*$/m, '')
    .trim();
}

function mergeUsage(main, extra) {
  if (!extra) return main;
  const merged = { ...main };
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    if (typeof extra[key] === 'number') merged[key] = (main?.[key] ?? 0) + extra[key];
  }
  return merged;
}

export async function apply(ctx) {
  const states = new Map();
  const helper = agent => !agent.session.header.parentSession && (
    ctx.agentPresets.composedPreset(agent.ctx) === 'ws-helper' || ctx.get('fujiangPromptState')?.enabled
  );
  ctx.systemPrompt.section({
    name: 'ws-helper:communication-style',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') + 3,
    text: ({ agent }) => agent && helper(agent)
      ? responsePreference + '\n上下文压缩插件关于逐字保留配置键、路径及使用小标题分点的格式说明仅适用于调用 compress 工具归档内部摘要，绝不套用到对用户的正文回复。压缩调查过程时，先将用户原问题、已核实的资料范围与调查完成状态、决定取舍的核心事实和重要限制放在一起；未索要的安装命令、端口、环境变量与次要功能细目只记一行带消息编号的可检索索引，留在原始资料中供追问时调阅。Open objectives 仅记录用户原始要求、任务面板目标及后续明确纠正中的未完成事项。'
      : '',
  });

  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const decision = await next();
    if (decision.kind !== 'enter' || signal.aborted) return decision;
    if (!helper(agent)) {
      states.delete(agent.id);
      return decision;
    }
    let state = states.get(agent.id);
    if (!state) {
      state = { ack: false, pending: '', lastText: '', scopeReview: false, compressions: new Set() };
      for (const msg of agent.session.deriveMessages()) {
        if (msg.role === 'assistant') {
          if (textOf(msg)) state.lastText = textOf(msg).slice(-1500);
          for (const block of msg.content ?? []) {
            if (block.type === 'tool-call' && block.name === 'compress') state.compressions.add(block.id);
          }
        }
        if (msg.role === 'tool' && state.compressions.delete(msg.toolCallId) && !msg.isError) {
          state.scopeReview = true;
        }
        if (msg.source?.kind === 'ws-helper-communication') state.scopeReview = false;
        if (msg.role === 'user' && msg.source?.kind === 'user') state.pending = textOf(msg).slice(-12000);
        if (msg.role === 'user' && msg.source?.kind !== 'user' && textOf(msg).startsWith('[Compressed conversation section]')) {
          state.scopeReview = true;
        }
      }
      states.set(agent.id, state);
    }
    const humans = messages.filter(row => row.source?.kind === 'user');
    if (humans.length) {
      state.ack = true;
      state.pending = humans.map(textOf).join('\n\n').slice(-12000);
    }
    if (!humans.length && !state.scopeReview) return decision;
    const phase = humans.length
      ? '读完本批消息，按最新纠正合并目标。简单问题直接回答。操作前只点明当前要核实的事，省去客套、复述、步骤预告和假设性提问。同一阶段默认直接连续调用工具。只有重要转折、真实阻塞或需要用户决定时才插入简短说明。收尾只交代结果及必要依据。'
      : '';
    const scope = state.scopeReview
      ? '压缩后先核对目标：摘要里的 Open objectives 需与用户或任务面板明确设置的要求核实，避免把能力评估扩成部署、迁移或详细报告；摘要中已核实清楚的事实直接作为判断依据，不要重复抓取同一来源，只有确有影响结论的关键缺口才补查。压缩记录里的命令、端口、环境变量、配置细节与功能罗列仅供内部核对和追问检索（上下文压缩插件的逐字保留与分点小标题规则仅用于 compress 工具，不用于回复用户）。' + (state.pending ? '最近用户原话仅供核对目标：' + JSON.stringify(state.pending) : '')
      : '';
    state.scopeReview = false;
    const reason = [phase, scope].filter(Boolean).join('\n');
    return { ...decision, messages: [...decision.messages, {
      id: randomUUID(), role: 'user', source: { kind: 'ws-helper-communication' },
      content: [{ type: 'text', text: `[工作助手沟通检查]\n${reason}` }],
    }] };
  });

  ctx.on('session/event', (session, event) => {
    const state = states.get(session.id);
    if (!state) return;
    if (event.type === 'tool/call' && event.data.name === 'compress') state.compressions.add(event.data.callId);
    if (event.type === 'tool/result' && state.compressions.delete(event.data.message?.toolCallId)) {
      if (!event.data.message.isError) state.scopeReview = true;
    }
    if (event.type === 'assistant/message' && !event.data.interrupted && textOf(event.data.message)) {
      state.ack = false;
      state.lastText = textOf(event.data.message).slice(-1500);
    }
    if (event.type === 'turn/end') {
      state.ack = false;
      state.compressions.clear();
    }
  });

  async function reply(options, state, nextTool) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error('acknowledgment deadline')), 25000);
    timer.unref?.();
    const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
    let usage;
    try {
      const call = await ctx.llm.prepareCall({ provider: options.provider, model: options.model, maxTokens: 2048 }, signal, (controls, info) => {
        const effort = ['none', 'minimal', 'low'].find(id => info.reasoning?.efforts.some(row => row.id === id));
        return { ...controls, ...(effort ? { reasoningEffort: effort } : {}) };
      });
      const parts = new Map();
      // This is a fresh text-only request: no work-history tools, tool results,
      // replay metadata, attachments, or session id can reintroduce old tools.
      // Keep the active system instructions for a consistent assistant identity.
      const stream = call.stream({ ...call.config, signal, tools: [], messages: [
        ...options.messages.filter(row => row.role === 'system').map(row => message('system', ackSystemPrompt(textOf(row)))),
        message('system', '你为主助手写一条极简开场白。主助手已经发起工具调用，正在等待执行。你只负责措辞，本次文字请求的工具列表与主助手无关。用用户的语言直接说准备核实什么，插话纠正时体现最新方向。例：“我先核对哪份配置生效了。” 只输出这条简短正文。省去寒暄、计划列表、工具可用性评论、向用户索取材料和结尾追问。尚无执行结果，避免预告成功、透露凭证或输出工具标记。历史仅供参考。'),
        message('user', JSON.stringify({ previousVisibleReply: state.lastText, newUserMessages: state.pending, mode: 'ack', nextTool })),
      ] });
      for await (const chunk of stream) {
        if (chunk.type === 'usage') usage = chunk.usage;
        if (toolChunk(chunk)) throw new Error('reply request returned a tool call');
        if (chunk.type === 'text-delta') parts.set(chunk.index, (parts.get(chunk.index) ?? '') + chunk.text);
        if (chunk.type === 'block-end' && chunk.block.type === 'text') parts.set(chunk.index, chunk.block.text);
        if (chunk.type === 'finish' && ['error', 'aborted'].includes(chunk.reason.kind)) throw new Error('reply request failed');
      }
      const text = stripRawToolMarkup([...parts.values()].join('\n'));
      if (!text) throw new Error('reply request returned no text');
      return { text, usage };
    } catch (error) {
      if (options.signal?.aborted) throw error;
      ctx.logger?.warn?.('工作助手补回应未生成正文，保留原任务继续执行。');
      return { text: '[DSH 沟通提示] 已收到新消息，但本次未能生成模型正文回应；原任务继续执行。', usage };
    } finally { clearTimeout(timer); }
  }

  // A host listener is necessary: llm/stream is dispatched by the host service,
  // outside the preset scope. The state map restricts it to ws-helper roots.
  ctx.on('llm/stream', (options, next) => {
    const state = states.get(options.sessionId);
    if (!state?.ack || options.purpose) return next();
    // Claim this batch once. Only a fresh human message can arm another reply.
    state.ack = false;
    const batch = { pending: state.pending, lastText: state.lastText };
    return (async function* () {
      let hasText = false, prefixed = false, extraUsage, mainUsage;
      for await (const original of await next()) {
        if (visible(original)) hasText = true;
        if (!hasText && !prefixed && toolChunk(original)) {
          const result = await reply(options, batch, original.block?.name ?? original.name);
          options.signal?.throwIfAborted();
          extraUsage = result.usage;
          prefixed = true;
          // Even indexes belong to the original stream; 1 is reserved for
          // the real supplementary reply, emitted before any tool block.
          yield { type: 'block-end', index: 1, block: { type: 'text', text: result.text } };
          if (extraUsage) yield { type: 'usage', usage: mergeUsage(mainUsage, extraUsage) };
        }
        let chunk = typeof original.index === 'number' ? { ...original, index: original.index * 2 } : original;
        if (original.type === 'usage') {
          mainUsage = original.usage;
          chunk = { ...original, usage: mergeUsage(mainUsage, extraUsage) };
        }
        // Modified content no longer matches the adapter's block replay state.
        if (prefixed && chunk.type === 'finish') { const { replayState, ...withoutReplay } = chunk; chunk = withoutReplay; }
        yield chunk;
      }
    })();
  });

  ctx.on('agent/disposed', ({ agent }) => states.delete(agent.id));
  ctx.on('dispose', () => states.clear());
}
