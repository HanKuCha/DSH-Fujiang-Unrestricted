import { randomUUID } from 'node:crypto';

export const name = 'ws-helper-communication';
export const inject = ['llm', 'systemPrompt', 'agentPresets', 'profileContext'];
const textOf = message => (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text ?? '').join('\n').trim();
const message = (role, text) => ({ id: randomUUID(), role, source: { kind: 'ws-helper-ack-context' }, content: [{ type: 'text', text }] });
const visible = chunk => (chunk.type === 'text-delta' && chunk.text.trim()) || (chunk.type === 'block-end' && chunk.block.type === 'text' && chunk.block.text.trim());
const toolChunk = chunk => chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call') || (chunk.type === 'block-end' && chunk.block.type === 'tool-call');
const responsePreference = `简单问题直接作答。需要动手时，开头简短说明先查什么。收到插话先合并最新要求，回应用户的问题或纠正，再继续工作。
同一阶段的读查合并进行。定位到原因、排除主要假设、进入修改或验证阶段、遇到耗时或受阻的操作时，主动用简短正文讲清新发现及其影响，再继续任务。调查较久仍没找到答案时，说明查清了什么、还缺什么或准备换哪条思路。普通翻页、单次重试和待办勾选留在工具记录中。没有新情况就继续，快结束时直接交付。用户追问时先回答。
先给结论或实际结果，保留理解和使用所需的依据、限制和待办。不同事项用空行分成自然段，同一事实或结论只说一次。省去操作流水账、开场复述和结尾小结。列举资源时优先挑最贴合需求的，合并同类项，给可用链接和选择理由。细节留待追问，不设置字数、句数或段落数量目标。明确索要的详细分析、清单、代码或步骤按请求完整交付。`;

// Time only spaces out optional reviews. A blocking result can arrive on any step.
const REVIEW_INTERVAL = 90_000;
const shellTools = new Set(['pwsh', 'bash', 'terminal_send']);
const lookupTools = new Set(['read', 'grep', 'glob', 'web_search', 'web_fetch', 'search_context']);
const bookkeeping = new Set(['todo_write', 'terminal_open', 'job_output', 'list_agents']);

function newProgress(time) {
  return { since: time, kinds: new Set(), failures: 0, clipped: 0, blocker: '', stage: false };
}

function recordResult(state, result) {
  const name = state.calls.get(result.toolCallId);
  state.calls.delete(result.toolCallId);
  const progress = state.progress;
  if (!name || !progress) return;
  const text = textOf(result);
  const shell = shellTools.has(name);
  const failed = result.isError || (shell && /(?:^|\n)\[exit code: -?[1-9]\d*\]$/i.test(text));
  if (failed) {
    progress.failures++;
    if (/permission denied|access (?:is )?denied|EACCES|拒绝访问|权限不足/i.test(text)) {
      progress.blocker = '有操作被拒绝访问，当前结果还不足以确认任务完成。';
    } else if (/timed out|timeout exceeded|ETIMEDOUT|超时/i.test(text)) {
      progress.blocker = '有操作超时了，这次没有拿到完整结果。';
    }
    return;
  }
  if (shell && text.includes('<response clipped><NOTE>')) progress.clipped++;
  if (!text || bookkeeping.has(name) || /^(?:ok|done|no matches found|empty output)[.!]?$/i.test(text)) return;
  // Repeating a single lookup (including pagination) never creates a phase change.
  if (lookupTools.has(name)) progress.kinds.add('lookup');
  else if (shell) progress.kinds.add('command');
  else if (name === 'edit' || name === 'write') progress.kinds.add('change');
  else progress.kinds.add(name);
}

function reviewProgress(state, now) {
  const progress = state.progress;
  if (!progress) return '';
  const { blocker, stage, failures, clipped, kinds, since } = progress;
  const repeated = failures >= 2 || clipped >= 2;
  const mixedWork = kinds.size > 1;
  const reviewDue = now - since >= REVIEW_INTERVAL && (repeated || mixedWork);
  if (!blocker && !stage && !reviewDue) return '';
  state.progress = newProgress(now);
  if (blocker && state.reported.has(blocker) && !stage && !reviewDue) return '';

  // Use only verifiable local status as fallback. Ordinary work stays model-led.
  const note = blocker || (clipped >= 2 ? '几次命令的输出都被截断了，现有记录不完整。' : '');
  if (note && !state.reported.has(note)) {
    state.reported.add(note);
    state.note = note;
  }
  return '请结合近期证据判断是否值得打断用户。遇到实质阻塞、方向改变、排除了关键假设或阶段成果影响后续时，简短说明具体影响和下一步。普通翻页、例行重试、仅有时间流逝或已经说过的情况，直接继续调用工具。可以收尾时直接给最终答复。';
}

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
      state = {
        ack: false, pending: '', lastText: '', scopeReview: false, compressions: new Set(),
        calls: new Map(), progress: null, note: '', reported: new Set(), activeTodos: new Set(),
      };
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
      state.progress = newProgress(Date.now());
      state.calls.clear();
      state.note = '';
      state.reported.clear();
      state.activeTodos.clear();
      state.pending = humans.map(textOf).join('\n\n').slice(-12000);
    }
    const checkpoint = humans.length ? '' : reviewProgress(state, Date.now());
    if (!humans.length && !state.scopeReview && !checkpoint) return decision;
    const phase = humans.length
      ? '读完本批消息，按最新纠正合并目标。简单问题直接回答。操作前只点明当前要核实的事，省去客套、复述、步骤预告和假设性提问。同一阶段合并汇报。关键发现、调查受阻和阶段转折要主动告诉用户，普通操作直接继续。收尾只交代结果及必要依据。'
      : '';
    const scope = state.scopeReview
      ? '压缩后先核对目标：摘要里的 Open objectives 需与用户或任务面板明确设置的要求核实，避免把能力评估扩成部署、迁移或详细报告；摘要中已核实清楚的事实直接作为判断依据，不要重复抓取同一来源，只有确有影响结论的关键缺口才补查。压缩记录里的命令、端口、环境变量、配置细节与功能罗列仅供内部核对和追问检索（上下文压缩插件的逐字保留与分点小标题规则仅用于 compress 工具，不用于回复用户）。' + (state.pending ? '最近用户原话仅供核对目标：' + JSON.stringify(state.pending) : '')
      : '';
    state.scopeReview = false;
    const reason = [phase, scope, checkpoint].filter(Boolean).join('\n');
    return { ...decision, messages: [...decision.messages, {
      id: randomUUID(), role: 'user', source: { kind: 'ws-helper-communication' },
      content: [{ type: 'text', text: `[工作助手沟通检查]\n${reason}` }],
    }] };
  });

  ctx.on('session/event', (session, event) => {
    const state = states.get(session.id);
    if (!state) return;
    const time = event.time ?? Date.now();
    if (event.type === 'tool/call') {
      const { callId, name } = event.data;
      if (name === 'compress') state.compressions.add(callId);
      else if (state.progress) state.calls.set(callId, name);
    }
    if (event.type === 'tool/result' && event.data.message) {
      const result = event.data.message;
      if (state.compressions.delete(result.toolCallId)) {
        if (!result.isError) state.scopeReview = true;
      } else {
        recordResult(state, result);
      }
    }
    if (event.type === 'job/settled' && state.progress) state.progress.kinds.add('background');
    if (event.type === 'todo/write' && state.progress) {
      const todos = event.data.todos;
      const active = new Set(todos.filter(row => row.status === 'in_progress').map(row => row.content));
      const finished = todos.some(row => row.status === 'completed' && state.activeTodos.has(row.content));
      if (finished && [...active].some(item => !state.activeTodos.has(item))) state.progress.stage = true;
      state.activeTodos = active;
    }
    if (event.type === 'assistant/message' && !event.data.interrupted && textOf(event.data.message)) {
      state.ack = false;
      state.lastText = textOf(event.data.message).slice(-1500);
      if (state.progress) state.progress = newProgress(time);
      state.note = '';
    }
    if (event.type === 'turn/end') {
      state.ack = false;
      state.compressions.clear();
      state.calls.clear();
      state.activeTodos.clear();
      state.progress = null;
      state.note = '';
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
    if (options.purpose || (!state?.ack && !state?.note)) return next();
    // A correction always takes priority over the previous task's progress.
    const note = state.ack ? '' : state.note;
    state.ack = false;
    state.note = '';
    const batch = { pending: state.pending, lastText: state.lastText };
    return (async function* () {
      let hasText = false, prefixed = false, extraUsage, mainUsage;
      for await (const original of await next()) {
        if (visible(original)) hasText = true;
        if (!hasText && !prefixed && toolChunk(original)) {
          const result = note ? { text: note } : await reply(options, batch, original.block?.name ?? original.name);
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
