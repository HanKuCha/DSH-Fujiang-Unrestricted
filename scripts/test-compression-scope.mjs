import assert from 'node:assert/strict';
import path from 'node:path';
import { apply, stripRawToolMarkup } from '../payload/dsh-ws-helper-preset/communication.mjs';
import { apply as applyDiscovery } from '../payload/dsh-ws-helper-preset/tool-discovery.mjs';

assert.equal(
  stripRawToolMarkup('收到，先看文件本体。\n\n<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="shell">\n<｜｜DSML｜｜ parameter name="command" string="true">Get-Item foo</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'),
  '收到，先看文件本体。'
);
assert.equal(
  stripRawToolMarkup('<｜DSML｜function_calls><｜DSML｜invoke name="shell"></｜DSML｜invoke></｜DSML｜function_calls>'),
  ''
);
assert.equal(
  stripRawToolMarkup('收到，准备检查。<tool_call>{"name":"shell"}</tool_call>'),
  '收到，准备检查。'
);

const runtime = process.env.DSH_TEST_RUNTIME || path.join(path.dirname(process.execPath), 'resources/app.asar/dsh');
const anchor = path.join(runtime, 'node_modules/@deepseek-ai/dsh/package.json');
const handlers = new Map();
const sections = [];
const original = '我已有 newapi 和 workbuddy，只想判断有没有必要换工具，能否在服务器用。';
const message = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
const agent = {
  id: 'scope-fixture',
  ctx: {},
  session: { header: {}, deriveMessages: () => [message(original)] },
};
await apply({
  profileContext: { installAnchor: anchor },
  agentPresets: { composedPreset: () => 'ws-helper' },
  systemPrompt: { section: value => sections.push(value), getSectionOrder: () => 10200 },
  get: () => ({ enabled: true }),
  on: (name, handler) => handlers.set(name, handler),
});
const signal = new AbortController().signal;
const preStep = (messages, targetAgent = agent) => handlers.get('agent/pre-step')({ agent: targetAgent, messages, signal }, async () => ({ kind: 'enter', messages: [] }));
const event = (type, data, id = agent.id) => handlers.get('session/event')({ id }, { type, data });
await preStep([message(original)]);
event('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '我先核实项目能力。' }] } });
event('tool/call', { name: 'compress', callId: 'compression-1' });
event('tool/result', { message: { toolCallId: 'compression-1' } });
const checked = await preStep([]);
const text = checked.messages[0].content[0].text;
assert.equal(checked.kind, 'enter');
assert(text.includes(original));
assert(text.includes('Open objectives'));
assert(text.includes('避免把能力评估扩成部署'));
assert(text.includes('不要重复抓取同一来源'));
assert(text.includes('仅用于 compress 工具'));
assert(!text.includes('刚才若有影响目标的发现'), 'Archival compress alone must not trigger mid-investigation discovery prompt');
assert(sections[0].text({ agent }).includes('同一事实或结论只说一次'));
assert(sections[0].text({ agent }).includes('Open objectives'));
assert(sections[0].text({ agent }).includes('调查完成状态'));
assert(!/\d+至\d+字|\d+[–-]\d+字/.test(sections[0].text({ agent })));
assert.equal(sections[0].text({}), '');
assert(!/\d+至\d+字|\d+[–-]\d+字/.test(text));
assert.equal((await preStep([])).messages.length, 0);

// A whole research phase should never ask for another opening or synthetic progress.
for (const name of ['web_search', 'web_fetch', 'read', 'edit', 'write', 'terminal_open', 'terminal_send', 'job_output', 'subagent', 'todo_write']) {
  event('tool/call', { name, callId: name });
  event('tool/result', { message: { toolCallId: name, content: [{ type: 'text', text: 'ordinary result '.repeat(200) }] } });
  assert.equal((await preStep([])).messages.length, 0, name);
}
event('todo/write', { todos: [{ content: '检查资料', status: 'completed' }] });
event('job/settled', { status: 'completed' });
assert.equal((await preStep([])).messages.length, 0);

// Replay a quiet long lookup, a real blocker, and a phase change without waiting in real time.
const realNow = Date.now;
let clock = realNow();
const result = (name, value, isError = false, args = {}) => {
  event('tool/call', { name, callId: name, arguments: JSON.stringify(args) });
  event('tool/result', { message: { toolCallId: name, isError, content: [{ type: 'text', text: value }] } });
};
const runStream = async (reply, withTool = true) => {
  async function* next() {
    if (reply) yield { type: 'text-delta', index: 0, text: reply };
    if (withTool) yield { type: 'block-end', index: 1, block: { type: 'tool-call', name: 'read' } };
    yield { type: 'finish', reason: { kind: withTool ? 'tool-calls' : 'stop' } };
  }
  const chunks = [];
  for await (const chunk of handlers.get('llm/stream')({sessionId: agent.id, signal}, next)) chunks.push(chunk);
  assert.equal(chunks.filter(chunk => chunk.block?.type === 'tool-call').length, Number(withTool));
  return chunks.filter(chunk => chunk.block?.type === 'text').map(chunk => chunk.block.text);
};
try {
  Date.now = () => clock;
  await preStep([message('查找资料')]);
  event('assistant/message', { message: { content: [{ type: 'text', text: '我先查资料。' }] } });
  clock += 600_000;
  for (const tool of ['web_fetch', 'web_search', 'read', 'grep']) {
    result(tool, '普通资料'.repeat(1000));
    assert.equal((await preStep([])).messages.length, 0);
  }
  result('pwsh', '检查完成');
  assert.equal((await preStep([])).messages.length, 1);
  assert.deepEqual(await runStream(''), [], 'Routine check must never create a visible message');
  result('pwsh', 'Access denied\n[exit code: 1]');
  assert.equal((await preStep([])).messages.length, 1, 'Concrete blockers bypass the review interval');
  const fallback = await runStream('');
  assert.equal(fallback.length, 1);
  assert.match(fallback[0], /拒绝访问/);
  result('pwsh', 'Access denied\n[exit code: 1]');
  assert.equal((await preStep([])).messages.length, 0);
  assert.deepEqual(await runStream(''), []);
  result('read', 'request timed out', true);
  assert.equal((await preStep([])).messages.length, 1);
  assert.deepEqual(await runStream('我在核实超时原因。'), [], 'Native progress must win');
  event('todo/write', {todos: [{content: '调查', status:'in_progress'}]});
  event('todo/write', {todos: [{content: '调查', status:'completed'}, {content:'验证', status:'in_progress'}]});
  assert.equal((await preStep([])).messages.length, 1, 'Stage change bypasses the interval');
  assert.deepEqual(await runStream('已经验证完毕。', false), []);
  result('pwsh', 'line<response clipped><NOTE>truncated');
  result('pwsh', 'more<response clipped><NOTE>truncated');
  clock += 95_000;
  assert.equal((await preStep([])).messages.length, 1);
  assert.deepEqual(await runStream('最终结果', false), [], 'Never prepend a status to the final answer');
  event('turn/end', {});

  const speak = text => event('assistant/message', { message: { content: [{ type: 'text', text }] } });
  await preStep([message('核对配置')]);
  speak('我先看配置。');
  result('pwsh', 'first', false, { command: 'Get-Content options.json' });
  result('pwsh', 'second', false, { command: 'Get-Content app.json' });
  clock += 95_000;
  assert.equal((await preStep([])).messages.length, 1);
  assert.deepEqual(await runStream(''), [], 'A review alone must not add a progress message');
  clock += 95_000;
  result('pwsh', 'third', false, { command: 'Get-Content -LiteralPath "C:/tmp/settings.json"' });
  const ignored = await preStep([]);
  assert.equal(ignored.messages.length, 1);
  const notes = await runStream('');
  assert.equal(notes.length, 1, 'Ignored prompts must not reset the last visible reply');
  assert.match(notes[0], /settings\.json/);
  assert(!notes[0].includes('C:/tmp'));
  speak(notes[0]);
  clock += 600_000;
  result('pwsh', 'third', false, { command: 'Get-Content settings.json' });
  assert.equal((await preStep([])).messages.length, 0, 'Repeated output is not a new finding');
  assert.deepEqual(await runStream(''), []);

  result('read', 'read one', false, { file_path: 'C:/work/first.md' });
  result('read', 'read two', false, { file_path: 'C:/work/second.md' });
  await preStep([]);
  const readNote = await runStream('');
  assert.match(readNote[0], /second\.md/);
  speak(readNote[0]);
  clock += 95_000;
  result('write', 'file written', false, { file_path: 'C:/work/credentials.json' });
  await preStep([]);
  const redacted = await runStream('');
  assert.equal(redacted.length, 1);
  assert(!redacted[0].includes('credentials'));
  speak(redacted[0]);
  clock += 95_000;
  result('pwsh', '== 1 failed, 4 passed in 0.11s ==\n[exit code: 1]', false, {command: 'python -m pytest'});
  await preStep([]);
  const tests = await runStream('');
  assert.match(tests[0], /1 项失败，4 项通过/);
  speak(tests[0]);
  clock += 95_000;
  const feedback = kind => ({role:'user', source:{kind, senderSessionId:'worker'}, content:[]});
  await preStep([feedback('agent-message')]);
  const received = await runStream('');
  assert.match(received[0], /反馈/);
  speak(received[0]);
  clock += 95_000;
  await preStep([feedback('subagent-settled')]);
  const settled = await runStream('');
  assert.match(settled[0], /结束/);
  speak(settled[0]);
  clock += 600_000;
  result('wait_agent', '{"timedOut":true}');
  assert.equal((await preStep([])).messages.length, 0);
  result('read', 'Access denied', true);
  await preStep([]);
  const correctionOnly = await preStep([message('切换到另一个任务')]);
  assert(!correctionOnly.messages[0].content[0].text.includes('拒绝访问'));
  assert.deepEqual(await runStream('接下来查新任务。'), []);
  event('turn/end', {});
  clock += 600_000;
  assert.equal((await preStep([])).messages.length, 0);
} finally {
  Date.now = realNow;
}

// Latest user correction supersedes original request
event('tool/call', { name: 'compress', callId: 'compression-2' });
event('tool/result', { message: { toolCallId: 'compression-2' } });
const correction = '改一下，这次只判断是否值得换，详细部署以后再说。';
const updated = await preStep([message(correction)]);
const latest = updated.messages[0].content[0].text;
assert(latest.includes(correction));
assert(!latest.includes(original));
assert.equal(updated.kind, 'enter');
assert(!signal.aborted);

// Resumed session with existing compressed section restores compressed flag automatically
const resumedAgent = {
  id: 'resumed-scope-fixture',
  ctx: {},
  session: {
    header: {},
    deriveMessages: () => [
      message(original),
      { role: 'user', source: { kind: 'bili' }, content: [{ type: 'text', text: '[Compressed conversation section]\nm00001 summary' }] },
    ],
  },
};
// A resumed summary needs the original scope once, before work resumes.
const resumedChecked = await preStep([], resumedAgent);
assert(resumedChecked.messages[0].content[0].text.includes(original));
assert.equal((await preStep([], resumedAgent)).messages.length, 0);

const resumedCall = {
  ...agent, id: 'resumed-call',
  session: { header: {}, deriveMessages: () => [
    message(original),
    { role: 'assistant', content: [{ type: 'tool-call', name: 'compress', id: 'saved-call' }] },
    { role: 'tool', toolCallId: 'saved-call' },
  ] },
};
assert((await preStep([], resumedCall)).messages[0].content[0].text.includes(original));
assert.equal((await preStep([], resumedCall)).messages.length, 0);

// Verify tool-discovery enriches both compress.description and compress.parameters.properties.content.description
const prompts = {
  section: () => {},
  getSectionOrder: () => 10200,
  assemble: async () => ({
    sections: [],
    tools: [{
      name: 'compress',
      description: 'Fold ranges.',
      parameters: { type: 'object', properties: { content: { type: 'string', description: 'Summary text.' } } },
    }],
  }),
};
let discoveryGuard;
const registerArgs = [];
await applyDiscovery({
  profileContext: { installAnchor: anchor },
  tools: {
    register: (...args) => registerArgs.push(args),
    guard: guard => { discoveryGuard = guard; },
    definitions: () => [{ name: 'mcp__qa__hidden', description: 'Hidden MCP fixture.' }],
  },
  systemPrompt: prompts,
  agentPresets: { composedPreset: () => 'ws-helper' },
  get: () => ({ enabled: true }),
  on: () => {},
  effect: () => {},
});
assert.equal(registerArgs.length, 1);
assert.equal(registerArgs[0].length, 1, 'DSH 0.4 register receives only the tool definition');
assert.match(discoveryGuard({ agent, name: 'mcp__qa__hidden' }), /ws_helper_find_tools/);
assert.equal(discoveryGuard({ agent, name: 'mcp__qa__open_binary' }), undefined);
const assembled = await prompts.assemble({ agent });
assert(assembled.tools[0].description.includes('investigation completion status'));
assert(assembled.tools[0].parameters.properties.content.description.includes('mNNNNN'));

console.log('SCOPE_GUARD_PASS: compression, resume, corrections, silent tool streams, result deduplication, progress and final replies');
