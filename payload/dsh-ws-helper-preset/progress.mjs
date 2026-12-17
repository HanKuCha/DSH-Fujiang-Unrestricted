import { createHash } from 'node:crypto';

// Spacing for optional check-ins. Time alone never generates a message.
const REVIEW_INTERVAL = 90_000;
const EXTENDED_SILENCE = 180_000;
const shellTools = new Set(['pwsh', 'bash', 'terminal_send']);
const lookupTools = new Set(['read', 'grep', 'glob', 'web_search', 'web_fetch', 'search_context', 'read_image']);
const bookkeeping = new Set(['todo_write', 'terminal_open', 'job_output', 'list_agents', 'wait_agent', 'send_message', 'compress', 'decompress', 'ws_helper_find_tools']);

export function newProgress(time) {
  return {
    visibleAt: time, reviewedAt: time, dirty: false, stage: false, blocker: '',
    kinds: new Set(), commands: 0, writes: 0, failures: 0, clipped: 0,
    agents: new Set(), finishedAgents: new Set(), jobs: 0, longest: 0,
    changedFile: '', checkedFile: '', tests: '', steps: new Set(), files: new Set(),
  };
}

// Compare results without retaining command lines, file contents or credentials.
function remember(state, kind, text) {
  const key = createHash('sha256').update(kind).update('\0').update(text).digest('hex');
  if (state.seen.has(key)) return false;
  if (state.seen.size >= 256) state.seen.delete(state.seen.values().next().value);
  state.seen.add(key);
  return true;
}

// Keep only a short, displayable basename or an operation category, never raw arguments.
function fileLabel(path) {
  const file = typeof path === 'string' ? path.split(/[\\/]/).at(-1) : '';
  if (!/^[\p{L}\d_][\p{L}\d._ -]{0,60}\.(?:[cm]?[jt]sx?|py|go|rs|cs|cpp|java|kt|sh|ps1|html|css|md|txt|log|json|ya?ml|xml|toml|csv)$/iu.test(file)) return '';
  if (/secret|token|password|credential|private|api[._-]?key|[a-z\d_-]{25,}/i.test(file)) return '';
  return file;
}

export function describeCall(event, started) {
  const { name } = event;
  const call = { name, started };
  if (!shellTools.has(name) && !['write', 'edit', 'read'].includes(name)) return call;
  let args = event.arguments;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return call; }
  }
  if (!shellTools.has(name)) {
    call.file = fileLabel(args?.file_path);
    return call;
  }
  const command = args?.command ?? args?.text;
  if (typeof command !== 'string') return call;
  if (/\b(?:pytest|vitest|jest|unittest|node\s+--test|npm\s+test|cargo\s+test|go\s+test)\b/i.test(command)) call.step = 'test';
  else if (/\b(?:get-content|select-string|get-childitem|get-item|rg|grep|cat)\b/i.test(command)) {
    call.step = 'files';
    const literal = command.match(/(?:^|[;|\n]\s*)\s*(?:Get-Content|Select-String|Get-Item|cat)\s+(?:-LiteralPath\s+|-Path\s+)?(?:'([^'\n]+)'|"([^"\n]+)"|([^\s;|]+))/i);
    if (literal) call.file = fileLabel(literal[1] ?? literal[2] ?? literal[3]);
  } else if (/\b(?:python3?|node|pwsh|powershell)\b/i.test(command)) call.step = 'script';
  else if (/\bgit\s+(?:status|diff|log|show)\b/i.test(command)) call.step = 'git';
  return call;
}

export function recordResult(state, result, text, time) {
  const call = state.calls.get(result.toolCallId);
  state.calls.delete(result.toolCallId);
  const p = state.progress;
  if (!call || !p) return;
  const { name, started } = call;
  const shell = shellTools.has(name);
  const failed = result.isError || (shell && /(?:^|\n)\[exit code: -?[1-9]\d*\]$/i.test(text));
  if (failed && !remember(state, 'failure:' + name, text)) return;
  if (shell && !failed && !remember(state, 'command', text)) return;
  if (call.step === 'test') {
    const summary = text.replace(/\n\[exit code: -?\d+\]$/i, '').trim().split('\n').at(-1)
      .match(/^\s*=*\s*(\d+ (?:passed|failed)(?:, \d+ (?:failed|passed|skipped))*)(?: in [\d.]+s)?\s*=*\s*$/i);
    p.tests = summary ? summary[1].toLowerCase().replace(/ passed/g, ' 项通过').replace(/ failed/g, ' 项失败').replace(/ skipped/g, ' 项跳过').replaceAll(', ', '，') : '';
  }
  if (failed) {
    p.dirty = true;
    p.failures++;
    if (/permission denied|access (?:is )?denied|EACCES|拒绝访问|权限不足/i.test(text)) {
      p.blocker = '有操作被拒绝访问，这部分还没法核实。';
    } else if (/timed out|timeout exceeded|ETIMEDOUT|超时/i.test(text)) {
      p.blocker = '有操作超时了，这次没有拿到完整结果。';
    }
    return;
  }
  if (bookkeeping.has(name)) return;
  if (name === 'write' || name === 'edit') {
    p.writes++;
    p.changedFile = call.file || '';
    p.tests = '';
    p.kinds.add('change');
  } else {
    if (!text || /^(?:ok|done|no matches found|empty output)[.!]?$/i.test(text)) return;
    if (shell) {
      p.commands++;
      if (call.step) p.steps.add(call.step);
      p.longest = Math.max(p.longest, time - started);
      if (text.includes('<response clipped><NOTE>')) p.clipped++;
      p.kinds.add('command');
    } else {
      p.kinds.add(lookupTools.has(name) ? 'lookup' : name);
    }
  }
  if (call.file && (name === 'read' || call.step === 'files')) {
    if (name === 'read' && !remember(state, 'read:' + call.file, text)) return;
    p.files.add(call.file);
    p.checkedFile = call.file;
  }
  p.dirty = true;
}

export function recordTeamMessages(p, messages) {
  if (!p) return;
  for (const { source } of messages) {
    if (!['agent-message', 'subagent-settled'].includes(source?.kind)) continue;
    if (!source.senderSessionId) continue;
    const group = source.kind === 'subagent-settled' ? p.finishedAgents : p.agents;
    if (group.has(source.senderSessionId)) continue;
    group.add(source.senderSessionId);
    p.dirty = true;
  }
}

// Keep this factual even if the model skips the reminder. A returned command
// or a finished worker alone says nothing about the success of the task.
function fallback(p, quiet) {
  if (p.blocker) return p.blocker;
  if (p.stage && !p.tests && !p.writes && !p.failures && quiet >= REVIEW_INTERVAL) {
    return '上一项已标为完成，已进入下一阶段。';
  }
  if (p.tests) return '刚才的测试有 ' + p.tests + '。';
  const facts = [];
  if (p.writes) facts.push(p.changedFile ? '已更新 `' + p.changedFile + '`' : '已写入文件改动');
  if (p.finishedAgents.size) facts.push('有 ' + p.finishedAgents.size + ' 个子任务结束了');
  else if (p.agents.size) facts.push('已收到 ' + p.agents.size + ' 个子任务的反馈');
  if (p.jobs) facts.push('有 ' + p.jobs + ' 个后台任务已结束');
  if (p.clipped >= 2) facts.push('几次命令的输出被截断了');
  if (p.failures >= 2) facts.push('部分检查返回了错误或非零退出码');
  if (p.longest >= REVIEW_INTERVAL) facts.push('刚才耗时约 ' + Math.round(p.longest / 1000) + ' 秒的命令已经返回');
  if (!facts.length && quiet >= EXTENDED_SILENCE && (p.commands >= 2 || p.files.size >= 2)) {
    if (p.checkedFile) facts.push('已查看 `' + p.checkedFile + '`，还在核对相关结果');
    else if (p.steps.has('test')) facts.push('测试命令已有输出，结果还需核对');
    else if (p.steps.has('git')) facts.push('已查看版本记录或文件差异，还在核对当前改动');
    else if (p.steps.has('files') && p.steps.has('script')) facts.push('文件检索和脚本检查都有了结果，还在交叉核对');
    else if (p.steps.has('files')) facts.push('文件检查返回了新的内容，暂时还没有确认结论');
    else if (p.steps.has('script')) facts.push('脚本返回了新的检查结果，仍在核对');
    else facts.push('已有新的命令输出，结果还需核实');
    if (p.failures) facts.push('还有一项检查返回了错误或非零退出码');
  }
  return facts.length ? facts.slice(0, 2).join('，') + '。' : '';
}

export function reviewProgress(state, now) {
  const p = state.progress;
  if (!p) return '';
  const quiet = now - p.visibleAt;
  const urgent = p.stage || (p.blocker && !state.reported.has(p.blocker));
  const evidence = p.tests || p.files.size >= 2 || p.kinds.size > 1 || p.failures >= 2 || p.clipped >= 2 ||
    p.commands >= 2 || p.writes || p.agents.size || p.finishedAgents.size || p.jobs || p.longest >= REVIEW_INTERVAL;
  if (!urgent && !(p.dirty && evidence && now - p.reviewedAt >= REVIEW_INTERVAL)) return '';

  // Keep the evidence until the assistant actually speaks. An ignored hint
  // must not restart the silence window or consume a later milestone.
  p.reviewedAt = now;
  p.dirty = false;
  const note = fallback(p, quiet);
  p.stage = false;
  p.blocker = '';
  if (note && !state.reported.has(note) && !state.lastText.includes(note)) state.note = note;
  let focus = '还没找到原因时，说明排除了哪种可能、当前疑点或耗时的原因。';
  if (p.agents.size || p.finishedAgents.size) focus = '归纳子任务已确认的发现和仍待核实的部分。';
  else if (p.writes || p.tests) focus = '点明改动解决什么问题，以及验证到了哪一步。';
  return '如果还要调用工具，先用简短正文向用户同步一个有依据的新进展，再继续工作。' +
    focus + '省去操作清单、重复开场和猜测。没有新依据就继续，能收尾时直接给最终答复。';
}
