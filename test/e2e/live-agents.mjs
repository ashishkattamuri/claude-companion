// Live check of agents against the real Claude Code CLI (Haiku; a few cents): Companion shows a
// session's agents, talks to one through Claude Code's own panel, and keeps main's messages in main
// whatever another attached terminal is looking at. Runs in a sandbox (see sandbox.mjs).
// Usage: npm run build && npm run test:live-agents
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { _electron as electron } from 'playwright';
import { liveSandbox } from './sandbox.mjs';

const require = createRequire(import.meta.url);
const pty = require('node-pty');
const { Terminal } = require('@xterm/headless');

const repo = fileURLToPath(new URL('../..', import.meta.url));
const shots = join(repo, 'test/e2e/screenshots');
mkdirSync(shots, { recursive: true });
const sandbox = liveSandbox('agents');
const { project } = sandbox;
// Agents tick away in a script they may run without asking; anything else asks.
writeFileSync(join(project, 'tick.sh'), 'for i in $(seq 1 "$1"); do sleep 1; done\necho ticked\n');
chmodSync(join(project, 'tick.sh'), 0o755);
const settings = join(sandbox.root, 'settings.json');
writeFileSync(settings, JSON.stringify({ permissions: { allow: ['Bash(bash tick.sh:*)', 'Agent', 'SendMessage'] } }));
const real = execFileSync('which', ['claude'], { encoding: 'utf8' }).trim();
const claude = join(sandbox.root, 'claude');
writeFileSync(claude, `#!/bin/sh\nif [ "$1" = "--bg" ]; then shift; exec "${real}" --bg --settings "${settings}" "$@"; fi\nexec "${real}" "$@"\n`, { mode: 0o755 });

const checks = [];
const check = (name, ok) => {
  checks.push([name, ok]);
  console.log(`${ok ? '✓' : '✗'} ${name}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 60000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn().catch(() => false)) return true;
    await sleep(250);
  }
  return false;
};

/** Every transcript of the run: main's and each agent's, by the agent's name. */
function transcripts() {
  const out = {};
  for (const dir of sandbox.transcriptDirs()) {
    for (const f of readdirSync(dir)) {
      if (f.endsWith('.jsonl')) out[`main:${f}`] = readFileSync(join(dir, f), 'utf8');
      const sub = join(dir, f, 'subagents');
      if (!existsSync(sub)) continue;
      for (const a of readdirSync(sub).filter((x) => x.endsWith('.jsonl'))) {
        const meta = join(sub, a.replace('.jsonl', '.meta.json'));
        out[existsSync(meta) ? JSON.parse(readFileSync(meta, 'utf8')).description : a] = readFileSync(join(sub, a), 'utf8');
      }
    }
  }
  return out;
}
/** The transcripts in which a person said this. */
const saidIn = (text) =>
  Object.entries(transcripts()).flatMap(([name, body]) => {
    const said = body.split('\n').some((l) => {
      if (!l.includes(text)) return false;
      const r = JSON.parse(l);
      if (r.type === 'attachment') return r.attachment?.type === 'queued_command' && r.attachment.origin?.kind === 'human';
      // Agents' own tasks, and main's report of them, are not a person speaking.
      return r.type === 'user' && (r.origin?.kind === 'human' || (!r.isSidechain && typeof r.message?.content === 'string' && !r.message.content.startsWith('<')));
    });
    return said ? [name.startsWith('main:') ? 'main' : name] : [];
  });

const app = await electron.launch({ args: [repo], env: { ...sandbox.appEnv, COMPANION_CLAUDE_BIN: claude } });
const page = await app.firstWindow();
await page.setViewportSize({ width: 1440, height: 900 });
const thread = () => page.locator('.thread').innerText();
const shot = (name) => page.screenshot({ path: join(shots, `live-agents-${name}.png`) });
const strip = page.locator('.agent-strip');
const tab = (name) => strip.locator('.agent-tab', { hasText: name });
const mainBox = page.locator('.composer textarea').first();
let other = null;

try {
  await page.waitForSelector('.sidebar');
  await page.keyboard.press('Meta+n');
  await page.selectOption('#ns-project', project);
  await page.selectOption('#ns-model', 'haiku');
  await page.fill(
    '#ns-prompt',
    'Start two general-purpose agents in the background (run_in_background true), with the descriptions "Alpha loop" and "Beta loop". Tell each to run exactly `bash tick.sh 60` with the Bash tool three times, waiting for each result before making the next call (run_in_background false, timeout 120000), then report done plus anything the user told it. After launching them reply only LAUNCHED.',
  );
  await page.keyboard.press('Meta+Enter');
  check('both agents show in the strip, at work', await until(async () => /Running bash tick|Running .*/.test(await tab('Alpha loop').innerText()) && (await tab('Beta loop').count()) === 1, 90000));
  check('the card counts them', await until(async () => (await page.locator('.agent-card header').first().innerText()).includes('2 agents · 2 running')));
  await shot('1-strip');

  // A second terminal, bigger than Companion's, so Claude Code draws for its size and not ours.
  const job = (await page.locator('.crumbs').innerText()).match(/claude attach ([0-9a-f]{8})/)?.[1];
  const screen = new Terminal({ cols: 150, rows: 44, allowProposedApi: true });
  other = pty.spawn('claude', ['attach', job], { name: 'xterm-256color', cols: 150, rows: 44, cwd: project, env: { ...sandbox.claudeEnv, TERM: 'xterm-256color' } });
  other.onData((d) => screen.write(d));
  other.exited = new Promise((r) => other.onExit(r));
  const otherText = () => {
    const b = screen.buffer.active;
    return Array.from({ length: screen.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true) ?? '').join('\n');
  };
  /** The conversation on screen: the label on the line above the input. */
  const looking = () => [...otherText().matchAll(/─{2,} (.+?) ─\s*$/gm)].at(-1)?.[1];
  check('a second terminal attaches', await until(async () => otherText().includes('Alpha loop'), 20000));
  const onMain = () => !['Alpha loop', 'Beta loop'].includes(looking());
  const why = async (what) => console.log(`  ${what}: looking at ${JSON.stringify(looking())}, composer says ${JSON.stringify(await page.locator('.composer-error').allInnerTexts())}\n${otherText().split('\n').filter((l) => l.trim()).slice(-16).map((l) => `  | ${l}`).join('\n')}`);

  await tab('Alpha loop').click();
  check("an agent's conversation starts with its task", await until(async () => (await thread()).includes('Task from main')));
  const box = page.locator('.composer-box.agent textarea');
  await box.fill('The secret word is PELICAN.\nInclude it in your report.');
  await page.locator('.composer-box.agent .send').click();
  check('the message is typed to the agent', await until(async () => (await thread()).includes('PELICAN')));
  // Its current step may be all three calls at once, when Haiku makes them together.
  check('…delivered after its current step', await until(async () => (await thread()).includes('Delivered · from Companion'), 240000));
  check('…to that agent and nowhere else', saidIn('PELICAN').join() === 'Alpha loop');
  check('…leaving the other terminal on main', (await until(async () => onMain(), 10000)) || (await why('main'), false));
  await shot('2-message');

  // The other terminal goes to an agent; what is meant for main must still get there.
  const selected = () => otherText().split('\n').find((l) => /^❯\s+[⏺◯]/.test(l)) ?? '';
  const goTo = async (name) => {
    // Rows name what an agent is doing once it is under way, so open each and look at the title.
    for (let i = 0; i < 8; i++) {
      const before = selected();
      other.write('\x1b[B');
      await until(async () => selected() !== before, 1500);
      if (!selected() || /[⏺◯]\s+main/.test(selected())) continue;
      other.write('\r');
      if (await until(async () => looking() === name, 1500)) return true;
    }
    return false;
  };
  check('the other terminal goes to an agent', (await goTo('Beta loop')) || (await why('goTo'), false));
  await page.getByRole('button', { name: 'Back to main' }).click();
  await mainBox.fill('Reply with exactly the word MAINLAND and nothing else.');
  await mainBox.press('Enter');
  check("main's message reaches main", await until(async () => /\bMAINLAND\b/.test(await page.locator('.a-text').last().innerText()), 90000));
  check('…and no agent', saidIn('MAINLAND').join() === 'main');

  // The same from the narrow pane of the Split view.
  await page.getByRole('button', { name: 'Split', exact: true }).click();
  await sleep(1500);
  other.resize(149, 43);
  screen.resize(149, 43);
  await sleep(1500);
  await mainBox.fill('Reply with exactly the word SPLITTER and nothing else.');
  await mainBox.press('Enter');
  check('main is reached from a narrow terminal pane too', await until(async () => /\bSPLITTER\b/.test(await page.locator('.a-text').last().innerText()), 90000));
  check('…and no agent', saidIn('SPLITTER').join() === 'main');
  await shot('3-split');
  await page.getByRole('button', { name: 'Conversation', exact: true }).click();

  await tab('Beta loop').click();
  const before = Object.keys(transcripts()).length;
  await page.getByRole('button', { name: 'Stop this agent' }).click();
  check('stopping an agent stops it', await until(async () => (await tab('Beta loop').innerText()).includes('Stopped'), 20000) || (await why('stop'), false));
  check('…and the other one keeps working', !/Stopped|Ended/.test(await tab('Alpha loop').innerText()) && Object.keys(transcripts()).length === before);
  await page.getByRole('button', { name: 'Back to main' }).click();

  await mainBox.fill('Call the Agent tool once in the FOREGROUND (run_in_background false), general-purpose, with the description "Gamma ask". Tell it to run exactly `touch gamma-was-here.txt` with the Bash tool and report done.');
  await mainBox.press('Enter');
  check('a foreground agent shows too', await until(async () => (await tab('Gamma ask').count()) === 1, 90000));
  check('its approval names it', await until(async () => (await page.locator('.approval').innerText()).includes('Gamma ask wants to run a command'), 60000));
  await shot('4-approval');
  await page.locator('.approval .btn').first().click();
  check('allowing it lets the agent go on', await until(async () => existsSync(join(project, 'gamma-was-here.txt')), 30000));
  check("the first agent's report has what it was told", await until(async () => transcripts()['Alpha loop'].split('\n').some((l) => l.includes('"type":"assistant"') && /PELICAN/.test(l)), 240000));
} catch (err) {
  console.error(err);
  checks.push(['no exceptions', false]);
  await shot('error').catch(() => {});
} finally {
  if (other) {
    other.kill();
    await Promise.race([other.exited, sleep(5000)]);
  }
  await app.close().catch(() => app.process().kill());
  check('nothing left behind in ~/.claude', sandbox.cleanup().length === 0);
}

const failed = checks.filter(([, ok]) => !ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed. Screenshots: ${shots}/live-agents-*.png`);
process.exit(failed.length ? 1 : 0);
