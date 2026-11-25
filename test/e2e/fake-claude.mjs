// A stand-in for the `claude` CLI, for end-to-end tests that cost nothing and need no login.
// It mirrors what Companion relies on from Claude Code background sessions:
//   fake --bg [--resume <id>] [prompt]   start a session daemon, print "backgrounded · <job>"
//   fake attach <job>                    connect this terminal; every attached terminal shares it
//   fake stop <job>                      end the session
//   fake -p --json-schema <schema> …     one structured answer (only the audit review's, for now)
//   fake -p --resume <id> [--fork-session --session-id <new>] --output-format stream-json
//                                        a side chat: answers in a fork of a session, never touching it
//   fake -p /context --resume <id> …     the context breakdown report, shaped like Claude Code's
// A prompt containing "make-edits" edits and writes files, recorded as Claude Code records them.
// A prompt containing "fan-out" starts two background agents, recorded as Claude Code records them,
//                                      with the agent panel: arrow keys, Enter, x, and typing to the open one.
// The daemon registers in <claude dir>/sessions/<pid>.json (kind "bg"), appends to the transcript,
// and shows a numbered permission menu for prompts containing "needs-approval".
import { spawn } from 'node:child_process';
import { structuredPatch } from 'diff';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const claudeDir = process.env.FAKE_CLAUDE_DIR;
const socketFor = (job) => join(claudeDir, 'fake-socks', `${job}.sock`);
const [cmd, ...rest] = process.argv.slice(2);

if (cmd === '--bg') startDaemon(rest);
else if (cmd === 'mcp') mcp(rest);
else if (cmd === 'plugin') {
  const stdin = rest.includes('--values-stdin') ? readFileSync(0, 'utf8') : '';
  (await import('./fake-plugins.mjs')).plugin(claudeDir, rest, stdin);
}
else if (cmd === 'attach') attach(rest[0]);
else if (cmd === 'stop') stop(rest[0]);
else if (cmd === '__daemon') runDaemon(rest);
else if (cmd === '-p') await print(rest, readFileSync(0, 'utf8'));
else {
  console.error(`fake claude: unsupported arguments: ${process.argv.slice(2).join(' ')}`);
  process.exit(2);
}

// `claude -p` with a JSON schema: answers an audit review by flagging the first step it was shown.
async function print(args, prompt) {
  if (args[0] === '/context') return contextReport();
  if (args.includes('stream-json')) return sideAnswer(args, prompt);
  const schema = JSON.parse(args[args.indexOf('--json-schema') + 1] ?? '{}');
  const step = Number(/^#(\d+) /m.exec(prompt)?.[1] ?? 1);
  let out;
  if (schema.properties?.candidates) {
    out = {
      candidates: [],
      new_findings: [
        { category: 'B11', title: 'Looked up the webhook handler it had already read', wasted_steps: [step], related_steps: [], confidence: 'high', cause: 'the model ignored context it had', fix: 'Pin src/webhook.ts' },
      ],
      lean_calls: 1,
      notes: '',
    };
  } else if (schema.properties?.files) {
    // The review's explanations: one per <file path="…"> in the prompt.
    const paths = [...prompt.matchAll(/<file path="([^"]+)"/g)].map((m) => m[1]);
    out = { files: paths.map((path) => ({ path, explanation: `Explains ${path}: adds a retry helper so flaky calls are tried again.` })) };
  } else if (schema.properties?.top_fixes) {
    out = { summary: 'One avoidable lookup.', top_fixes: [{ fix: 'Pin src/webhook.ts', findings: ['N1'] }] };
  } else {
    console.error('fake claude: -p only answers audit reviews');
    process.exit(2);
  }
  console.log(JSON.stringify({ type: 'result', is_error: false, result: '', structured_output: out, total_cost_usd: 0 }));
}

// A side chat, like `claude -p --resume`: forking copies the session's transcript under the new id
// and leaves the original alone. The answer quotes the session's first prompt, to show it knew it.
async function sideAnswer(args, prompt) {
  const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
  const resume = opt('--resume');
  const projects = join(claudeDir, 'projects');
  const dir = readdirSync(projects).map((d) => join(projects, d)).find((d) => existsSync(join(d, `${resume}.jsonl`)));
  const from = dir && join(dir, `${resume}.jsonl`);
  const say = (ev) => console.log(JSON.stringify(ev));
  if (!from) {
    say({ type: 'result', is_error: true, errors: [`No conversation found with session ID: ${resume}`], session_id: resume });
    return;
  }
  const sessionId = args.includes('--fork-session') ? (opt('--session-id') ?? randomUUID()) : resume;
  const transcript = join(dir, `${sessionId}.jsonl`);
  if (sessionId !== resume) writeFileSync(transcript, readFileSync(from, 'utf8').replaceAll(resume, sessionId));
  mkdirSync(join(claudeDir, 'fake-args'), { recursive: true });
  writeFileSync(join(claudeDir, 'fake-args', `side-${sessionId}.json`), JSON.stringify(args));
  // Lenient like Claude Code: the fixture has a broken line on purpose.
  const records = readFileSync(transcript, 'utf8').trim().split('\n').flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
  const first = records.find((r) => r.type === 'user' && typeof r.message?.content === 'string')?.message.content;
  const question = prompt.trim().split('\n').at(-1);
  say({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(), tools: ['Read'] });
  if (prompt.includes('slow-side')) {
    say({ type: 'assistant', session_id: sessionId, message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'notes.md' } }] } });
    await new Promise((r) => setTimeout(r, 2500));
  }
  const text = `side: ${question} (the chat began with "${first}")`;
  const cwd = process.cwd();
  let last = records.at(-1)?.uuid ?? null;
  for (const rec of [
    { type: 'user', message: { role: 'user', content: prompt } },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text }] } },
  ]) {
    const uuid = randomUUID();
    appendFileSync(transcript, `${JSON.stringify({ uuid, parentUuid: last, sessionId, cwd, timestamp: new Date().toISOString(), ...rec })}\n`);
    last = uuid;
  }
  say({ type: 'assistant', session_id: sessionId, message: { content: [{ type: 'text', text }] } });
  say({
    type: 'result',
    is_error: false,
    result: text,
    session_id: sessionId,
    total_cost_usd: 0.004,
    usage: { input_tokens: 40, cache_read_input_tokens: 18_000, cache_creation_input_tokens: 0, output_tokens: 25 },
  });
}

// `claude mcp add|get|remove`, enough for the user-scope registration.
function mcp([sub, ...args]) {
  const file = join(claudeDir, 'fake-mcp.json');
  const servers = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  // The name is the first argument that isn't an option or an option's value.
  const name = args.find((a, i) => !a.startsWith('-') && !['--scope', '-s', '-e', '--env'].includes(args[i - 1]));
  if (sub === 'add') servers[name] = args;
  if (sub === 'remove') delete servers[args.at(-1)];
  // Connectors: `add-json` and `remove` change the server list in .claude.json, like Claude Code.
  if (sub === 'add-json' || sub === 'remove') {
    const settingsFile = join(claudeDir, '.claude.json');
    const settings = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf8')) : {};
    settings.mcpServers ??= {};
    if (sub === 'add-json') settings.mcpServers[name] = JSON.parse(args.at(-1));
    else delete settings.mcpServers[args.at(-1)];
    writeFileSync(settingsFile, JSON.stringify(settings));
  }
  if (sub === 'get' && !servers[args[0]]) {
    console.error(`No MCP server named "${args[0]}".`);
    process.exit(1);
  }
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(file, JSON.stringify(servers));
}

function startDaemon(args) {
  const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
  // Like Claude Code: resuming a session with extra flags starts a copy, under a new id.
  const copy = resume && args.length > 2;
  // Also like Claude Code: resuming a session that is already running starts a new, empty one.
  const sessionId = copy || (resume && running(resume)) ? randomUUID() : (resume ?? randomUUID());
  if (copy) {
    const dir = join(claudeDir, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
    const from = join(dir, `${resume}.jsonl`);
    if (existsSync(from)) writeFileSync(join(dir, `${sessionId}.jsonl`), readFileSync(from, 'utf8').replaceAll(resume, sessionId));
    console.log(`note: started a copy of that conversation as ${sessionId.slice(0, 8)}.`);
  }
  const job = sessionId.slice(0, 8);
  // Claimed right away, before the daemon registers, as Claude Code does.
  mkdirSync(join(claudeDir, 'fake-claims'), { recursive: true });
  writeFileSync(join(claudeDir, 'fake-claims', sessionId), '');
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '__daemon', sessionId, ...args], {
    cwd: process.cwd(),
    env: process.env,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  console.log(`backgrounded · ${job}`);
}

function running(sessionId) {
  return existsSync(join(claudeDir, 'fake-claims', sessionId));
}

function attach(job) {
  const sock = createConnection(socketFor(job));
  sock.on('error', () => {
    console.error(`No job matching '${job}'.`);
    process.exit(1);
  });
  process.stdin.setRawMode?.(true);
  process.stdin.on('data', (d) => sock.write(d));
  sock.on('data', (d) => process.stdout.write(d));
  sock.on('close', () => process.exit(0));
}

function stop(job) {
  const sock = createConnection(socketFor(job), () => sock.end('\x00STOP'));
  sock.on('error', () => process.exit(0));
  sock.on('close', () => process.exit(0));
}

function runDaemon([sessionId, ...args]) {
  const job = sessionId.slice(0, 8);
  // Parse options the way the real CLI does: --allowedTools takes every value up to the next
  // option, so a prompt right after it is swallowed unless `--` ends the options.
  const oneValue = new Set(['--model', '--permission-mode', '--resume', '--mcp-config', '--system-prompt-snapshot', '--append-system-prompt']);
  let initialPrompt;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      initialPrompt = args[i + 1];
      break;
    }
    if (oneValue.has(a)) i++;
    else if (a === '--allowedTools') while (args[i + 1] && !args[i + 1].startsWith('-')) i++;
    else if (!a.startsWith('-')) initialPrompt = a;
  }
  // Tests check what a session was started with (e.g. the hidden context of a new chat).
  mkdirSync(join(claudeDir, 'fake-args'), { recursive: true });
  writeFileSync(join(claudeDir, 'fake-args', `${sessionId}.json`), JSON.stringify(args));
  const cwd = process.cwd();
  const projectDir = join(claudeDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  const transcript = join(projectDir, `${sessionId}.jsonl`);
  const registry = join(claudeDir, 'sessions', `${process.pid}.json`);
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(claudeDir, 'sessions'), { recursive: true });
  mkdirSync(join(claudeDir, 'fake-socks'), { recursive: true });

  const startedAt = Date.now();
  const clients = new Set();
  let screen = '';
  const out = (s) => {
    const text = s.replace(/\n/g, '\r\n');
    screen += text;
    for (const c of clients) c.write(text);
  };
  let last = null;
  const record = (rec) => {
    const uuid = randomUUID();
    appendFileSync(transcript, `${JSON.stringify({ uuid, parentUuid: last, sessionId, cwd, timestamp: new Date().toISOString(), ...rec })}\n`);
    last = uuid;
  };
  const status = (s, waitingFor) =>
    writeFileSync(registry, JSON.stringify({ pid: process.pid, sessionId, cwd, kind: 'bg', jobId: job, startedAt, status: s, waitingFor }));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let pending = null;
  let line = '';

  // Like Claude Code, list the session's tools on its first turn: Companion's tool is there only
  // when the session was started with Companion's MCP config, or it's registered for all sessions.
  let listedTools = false;
  const hasTool = args.includes('--mcp-config') || existsSync(join(claudeDir, 'fake-mcp.json')) && readFileSync(join(claudeDir, 'fake-mcp.json'), 'utf8').includes('companion');
  // `/plugin` opens a full-screen menu driven by arrow keys, Enter and Esc, with no numbers.
  const MENU = ['Browse and install plugins', 'Manage installed plugins', 'Add marketplace'];
  let menu = null;
  const drawMenu = () =>
    out(`\x1b[2J\x1b[H Plugins\n\n${MENU.map((m, i) => `${i === menu ? ' ❯ ' : '   '}${m}`).join('\n')}\n\n ↑↓ to navigate · Enter to select · Esc to go back\n`);
  function closeMenu(note) {
    menu = null;
    out(`\x1b[2J\x1b[H${note}\n\n❯ `);
    said.push(note);
    draw();
    status('idle');
  }
  function menuKeys(chunk) {
    if (chunk.includes('\x1b[A')) menu = (menu + MENU.length - 1) % MENU.length;
    else if (chunk.includes('\x1b[B')) menu = (menu + 1) % MENU.length;
    else if (chunk.includes('\r')) return closeMenu(`(chose: ${MENU[menu]})`);
    else if (chunk === '\x1b') return closeMenu('(plugin menu closed)');
    drawMenu();
  }

  async function handle(prompt) {
    if (prompt === '/plugin') {
      menu = 0;
      drawMenu();
      setTimeout(() => menu !== null && status('waiting', 'dialog open'), 300);
      return;
    }
    if (!listedTools) {
      listedTools = true;
      record({ type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: ['WebSearch', ...(hasTool ? ['mcp__companion__start_new_chat'] : [])], removedNames: [] } });
    }
    record({ type: 'user', message: { role: 'user', content: prompt } });
    said.push(`> ${prompt}`);
    if (agents.length) clear();
    out(`\n> ${prompt}\n`);
    draw();
    status('busy');
    await sleep(150);
    if (prompt.includes('needs-approval') && !prompt.includes('fan-out')) {
      pending = `toolu_${randomUUID().slice(0, 8)}`;
      record({ type: 'assistant', message: { role: 'assistant', model: 'claude-fake-1', content: [{ type: 'tool_use', id: pending, name: 'Bash', input: { command: 'touch approved.txt', description: 'Create a marker file' } }] } });
      if (agents.length) clear();
      out("\n Bash command\n Create a marker file\n\n touch approved.txt\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don't ask again\n   3. No\n\n Esc to cancel\n");
      // Like Claude Code, the registry says "waiting" a moment after the dialog is drawn.
      const id = pending;
      setTimeout(() => pending === id && status('waiting', 'permission prompt'), 1200);
      return;
    }
    if (prompt.includes('make-edits')) return makeEdits();
    if (prompt.includes('fan-out')) return fanOut(prompt.includes('needs-approval'));
    reply(`echo: ${prompt}`);
  }
  // Edits a file the project already has, writes a new one and edits it again, like Claude Code.
  function makeEdits() {
    const readme = join(cwd, 'README.md');
    if (!existsSync(readme)) writeFileSync(readme, '# Demo app\n\nA small demo.\n\n## Usage\n\nRun it.\n');
    record({ type: 'assistant', message: { role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: "I'll add a retry helper and mention it in the README." }] } });
    const edit = (path, oldString, newString) => {
      const originalFile = readFileSync(path, 'utf8');
      const next = originalFile.replace(oldString, newString);
      writeFileSync(path, next);
      tool('Edit', { file_path: path, old_string: oldString, new_string: newString }, {
        filePath: path, oldString, newString, originalFile, replaceAll: false, userModified: false,
        structuredPatch: structuredPatch(path, path, originalFile, next, '', '', { context: 4 }).hunks,
      });
    };
    const write = (path, content) => {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, content);
      tool('Write', { file_path: path, content }, { type: 'create', filePath: path, content, structuredPatch: [], originalFile: null });
    };
    const retry = join(cwd, 'src', 'retry.ts');
    write(retry, 'export async function retry(fn) {\n  return fn();\n}\n');
    edit(retry, '  return fn();', '  for (let i = 0; i < 3; i++) {\n    try {\n      return await fn();\n    } catch {}\n  }\n  return fn();');
    edit(readme, 'A small demo.', 'A small demo, with retries for flaky calls.');
    reply('Added src/retry.ts and mentioned it in the README.');
  }
  // Two agents: one keeps working, the other reports back after a second.
  const agents = [];
  function agentRecord(agent, rec) {
    appendFileSync(join(agentsDir(), `agent-${agent.id}.jsonl`), `${JSON.stringify({ uuid: randomUUID(), sessionId, cwd, isSidechain: true, agentId: agent.id, timestamp: new Date().toISOString(), ...rec })}\n`);
  }
  // The panel: `open` is the agent on screen (null: main), `sel` the row the arrow keys are on.
  const said = [];
  let open = null;
  let sel = null;
  const clear = () => {
    screen = '';
    out('\x1b[2J\x1b[H');
  };
  // Like Claude Code, an agent that is over stays listed a while, and for as long as it is on screen.
  const listed = () => agents.filter((a) => !a.over || a === open || Date.now() - a.over < 30_000);
  function draw() {
    if (!agents.length || pending || menu !== null) return;
    const rows = listed();
    const title = open ? open.name : 'demo-session';
    const body = open ? `› From main\n❯ ${open.prompt}` : said.slice(-8).join('\n\n');
    const hint = open ? '\x1b[2mMessage @general-purpose…\x1b[0m' : '';
    const row = (a, label) => `${sel === a ? '❯' : ' '} ${open === a ? '⏺' : '◯'} ${label}\n`;
    clear();
    out(`${body}\n${'─'.repeat(16)} ${title} ─\n❯ ${line ? line.replaceAll('\n', '\n  ') : hint}\n${'─'.repeat(36)}\n  demo-app\n${rows.length ? `${sel === 'main' ? '❯' : ' '} ${open ? '◯' : '⏺'} main\n${rows.map((a) => row(a, `general-purpose  ${a.name}   5s`)).join('')}` : ''}`);
  }
  function stopAgent(agent) {
    agent.over = Date.now();
    agentMeta(agent, { stoppedByUser: true });
  }
  function panelKeys(chunk) {
    for (const key of chunk.match(/\x1b\[200~[\s\S]*?\x1b\[201~|\x1b\[[A-Z]|[\s\S]/g) ?? []) {
      const order = ['main', ...listed()];
      const at = order.indexOf(sel ?? open ?? 'main');
      if (key === '\x1b[B') sel = sel === null ? (open ?? 'main') : order[Math.min(at + 1, order.length - 1)];
      else if (key === '\x1b[A') sel = sel === null || at === 0 ? null : order[at - 1];
      else if (key === '\r' && sel !== null) open = sel === 'main' ? null : sel;
      else if (key === '\r') {
        const text = line.trim();
        line = '';
        if (text && open) agentRecord(open, { type: 'attachment', attachment: { type: 'queued_command', prompt: text, origin: { kind: 'human' }, isMeta: true } });
        else if (text) void handle(text);
      } else if (key === '\x1b' && sel !== null) sel = null;
      else if (key === '\x1b' && open) stopAgent(open);
      else if (key === 'x' && sel !== null && sel !== 'main' && sel !== open) stopAgent(sel);
      else {
        sel = null;
        if (key === '\x7f') line = line.slice(0, -1);
        else line += key.replace(/\x1b\[20[01]~/g, '').replace(/\x1b/g, '');
      }
    }
    draw();
  }
  const agentsDir = () => join(projectDir, sessionId, 'subagents');
  const agentMeta = (agent, extra = {}) =>
    writeFileSync(join(agentsDir(), `agent-${agent.id}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: agent.name, toolUseId: agent.toolUseId, spawnDepth: 1, ...extra }));
  function startAgent(name, prompt, call) {
    const agent = { id: `a${randomUUID().slice(0, 8)}`, name, prompt, toolUseId: `toolu_${randomUUID().slice(0, 8)}` };
    agents.push(agent);
    mkdirSync(agentsDir(), { recursive: true });
    agentRecord(agent, { type: 'user', message: { role: 'user', content: prompt } });
    agentMeta(agent);
    agentRecord(agent, { type: 'assistant', message: { role: 'assistant', model: 'claude-fake-1', content: [{ type: 'tool_use', id: `t-${agent.id}`, name: 'Bash', input: { command: call } }], usage: { input_tokens: 34_000, output_tokens: 200 } } });
    record({ type: 'assistant', message: { role: 'assistant', model: 'claude-fake-1', content: [{ type: 'tool_use', id: agent.toolUseId, name: 'Agent', input: { description: name, prompt, subagent_type: 'general-purpose' } }] } });
    record({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: agent.toolUseId, content: 'Async agent launched successfully.' }] }, toolUseResult: { isAsync: true, status: 'async_launched', agentId: agent.id } });
    return agent;
  }
  function fanOut(approval) {
    if (approval) {
      const agent = startAgent('Dead letters', 'Add a dead-letter table.', 'touch dead-letters.sql');
      pending = `t-${agent.id}`;
      asking = agent;
      clear();
      out("────────────────────\n Bash command · from the general-purpose agent      1 of 1\n╌╌╌╌╌╌╌╌╌╌\n touch dead-letters.sql\n╌╌╌╌╌╌╌╌╌╌\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don't ask again\n   3. No\n\n Esc to cancel\n");
      setTimeout(() => status('waiting', 'permission prompt'), 300);
      return;
    }
    startAgent('Retry logic', 'Add exponential backoff to the webhook sender.', 'npm test -- retry');
    const docs = startAgent('Check docs', 'Read the provider docs on retries.', 'cat docs/webhooks.md');
    setTimeout(() => {
      agentRecord(docs, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t-${docs.id}`, content: 'Retry five times.' }] } });
      agentRecord(docs, { type: 'assistant', message: { role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: 'They recommend five attempts.' }] } });
      agentMeta(docs, { finished: true });
      docs.over = Date.now();
      record({ type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: `<task-notification>\n<task-id>${docs.id}</task-id>\n<tool-use-id>${docs.toolUseId}</tool-use-id>\n<status>completed</status>\n</task-notification>` } });
      reply('Check docs reported back: five attempts.');
    }, 1000);
    reply('Started two agents.');
  }
  function tool(name, input, toolUseResult) {
    const id = `toolu_${randomUUID().slice(0, 8)}`;
    record({ type: 'assistant', message: { role: 'assistant', model: 'claude-fake-1', content: [{ type: 'tool_use', id, name, input }] } });
    record({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, toolUseResult });
  }
  function reply(text) {
    record({
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-fake-1',
        content: [{ type: 'text', text }],
        usage: { input_tokens: 40, cache_read_input_tokens: 51_960, cache_creation_input_tokens: 0, output_tokens: 25 },
      },
    });
    said.push(`⏺ ${text}`);
    out(`\n⏺ ${text}\n\n❯ `);
    draw();
    status('idle');
  }
  let asking = null;
  function answer(key) {
    const toolId = pending;
    pending = null;
    if (asking) {
      const agent = asking;
      asking = null;
      agentRecord(agent, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: '' }] } });
      agent.over = Date.now();
      agentMeta(agent, { finished: true });
      draw();
      return reply('Dead letters reported back.');
    }
    out('\x1b[2J\x1b[H'); // the real CLI redraws over the dialog
    if (key === '3') {
      record({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'User rejected', is_error: true }] } });
      return reply('Okay, I will not run it.');
    }
    writeFileSync(join(cwd, 'approved.txt'), '');
    record({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: '' }] } });
    reply('Created approved.txt.');
  }
  function input(chunk) {
    if (chunk.includes('\x00STOP')) return shutdown();
    if (menu !== null) return menuKeys(chunk);
    if (agents.length && !pending) return panelKeys(chunk);
    for (const ch of chunk.replace(/\x1b\[200~|\x1b\[201~/g, '')) {
      if (pending && /[123]/.test(ch)) return answer(ch);
      if (ch === '\r' || ch === '\n') {
        const prompt = line.trim();
        line = '';
        if (prompt) void handle(prompt);
      } else if (ch === '\x7f') line = line.slice(0, -1);
      else if (ch >= ' ') {
        line += ch;
        out(ch);
      }
    }
  }
  function shutdown() {
    rmSync(registry, { force: true });
    rmSync(join(claudeDir, 'fake-claims', sessionId), { force: true });
    rmSync(socketFor(job), { force: true });
    for (const c of clients) c.end();
    process.exit(0);
  }

  rmSync(socketFor(job), { force: true });
  createServer((c) => {
    clients.add(c);
    c.setEncoding('utf8');
    c.write(screen); // a newly attached terminal sees the session as it is
    c.on('data', input);
    c.on('close', () => clients.delete(c));
    c.on('error', () => clients.delete(c));
  }).listen(socketFor(job));
  process.on('SIGTERM', shutdown);

  out(`Fake Claude Code · session ${sessionId}\n\n❯ `);
  if (!args.includes('--resume')) record({ type: 'permission-mode', permissionMode: 'default' });
  status('idle');
  // A real session's Companion MCP server says hello once Claude Code has connected to it.
  if (hasTool && process.env.COMPANION_SOCKET) {
    setTimeout(() => {
      const c = createConnection(process.env.COMPANION_SOCKET, () => c.end(`${JSON.stringify({ method: 'hello', params: { claudePid: process.pid, sessionId } })}\n`));
      c.on('error', () => {});
    }, 300);
  }
  if (initialPrompt) void handle(initialPrompt);
}

// `claude -p /context --resume <id>`: Claude Code's context report (same Markdown shape), no model call.
function contextReport() {
  const result = [
    '## Context Usage',
    '',
    '**Model:** claude-opus-5-5  ',
    '**Tokens:** 52k / 1m (5%)',
    '',
    '### Estimated usage by category',
    '',
    '| Category | Tokens | Percentage |',
    '|----------|--------|------------|',
    '| System prompt | 3.3k | 0.3% |',
    '| System tools | 12.1k | 1.2% |',
    '| MCP tools | 4.2k | 0.4% |',
    '| MCP tools (deferred) | 65.6k | 6.6% |',
    '| Memory files | 2.1k | 0.2% |',
    '| Skills | 7.3k | 0.7% |',
    '| Messages | 23k | 2.3% |',
    '| Free space | 915k | 91.5% |',
    '| Autocompact buffer | 33k | 3.3% |',
  ].join('\n');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, result, total_cost_usd: 0 }));
}
