import { openAgentTitle, titleMatches, unsentText, type Panel } from './agent-panel.js';

/** The terminal a session is attached to, as the driver sees and types into it. */
export interface Terminal {
  read(): Panel | null;
  write(data: string): void;
  /** Claude Code is asking something: keys would answer it. */
  dialogOpen(): boolean;
  wait(ms: number): Promise<void>;
  /** Has the session drawn for a size that can be read here; `restore` gives the pane its own size back. */
  fit(): void;
  restore(): void;
}

export interface Target {
  name: string;
  /** What it was asked to do: tells same-named agents apart. */
  task: string;
  /** The session's other agents. */
  siblings: { name: string; task: string }[];
}

/** `leftOn`: the agent the terminal still shows, when it couldn't be put back. */
export type DriveResult = { ok: true; leftOn: string | null } | { ok: false; error: string; leftOn: string | null; /** The text is in the terminal's input, unsent. */ typed: boolean };

const UP = '\x1b[A';
const DOWN = '\x1b[B';
/** How many waits to allow for a key to show on screen before taking it as ignored. */
const SETTLE = 5;
/** Keys in a row without effect before giving up on moving. */
const IGNORED = 3;
const TASK_CHARS = 60;

const UNREADABLE = "Can't read Claude Code's screen.";
const SWITCHED = "The terminal changed before this was sent, so it wasn't.";

class Refused extends Error {
  typed = false;
}

/** Refused after the text was typed: it is in an input that every conversation shares. */
class LeftTyped extends Refused {
  override typed = true;

  constructor(why: string) {
    super(`${why} It's still in the terminal's input.`);
  }
}

/** Claude Code takes a moment to take in a paste; an Enter before that becomes part of it. */
const PASTE_MS = 80;
const ENTERS = 3;

/**
 * Types a message into the conversation on screen and submits it; false when it stays in the input.
 * The conversation can change under us: Enter is only pressed while `stillRight`.
 */
export async function submit(t: Terminal, text: string, stillRight: () => boolean): Promise<boolean> {
  // Bracketed paste keeps multi-line messages in one prompt.
  t.write(`\x1b[200~${text}\x1b[201~`);
  await t.wait(PASTE_MS);
  return enter(t, text, stillRight);
}

/** Presses Enter until the message leaves the input, as long as it is our message that is there. */
async function enter(t: Terminal, text: string, stillRight: () => boolean): Promise<boolean> {
  for (let i = 0; i < ENTERS; i++) {
    // A screen that is being redrawn may come right; a conversation that has changed must.
    for (let j = 0; !stillRight(); j++) {
      if (j >= SETTLE) return false;
      await t.wait(PASTE_MS);
    }
    t.write('\r');
    let seen = false;
    let last: Panel | null = null;
    for (let j = 0; j < SETTLE; j++) {
      await t.wait(PASTE_MS);
      if (t.dialogOpen()) return true;
      last = t.read();
      if (last && !holds(last, text)) return true;
      seen ||= !!last;
    }
    // Nothing to go by on a screen that was never readable: it is typed as well as it can be.
    if (!seen) return true;
    // Only another look at our own text allows another Enter.
    if (!last) return false;
  }
  return false;
}

/** The input still has this message, perhaps folded into "[Pasted text …]". */
function holds(p: Panel, text: string): boolean {
  if (!unsentText(p)) return false;
  return p.input.startsWith('[Pasted') || squeeze(p.input).startsWith(squeeze(text).slice(0, 30));
}

/**
 * Talks to one agent through Claude Code's own panel: opens it, types, and puts the view back. The
 * view is shared by every attached terminal and can change under us, so each key is followed by a
 * look at the screen, and nothing is typed unless the right agent is seen to be open.
 */
export class AgentDriver {
  private left = 0;
  private timeoutMs: number;
  private stepMs: number;

  constructor(
    private t: Terminal,
    opts: { timeoutMs?: number; stepMs?: number } = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.stepMs = opts.stepMs ?? 120;
  }

  async send(target: Target, text: string): Promise<DriveResult> {
    if (/^\s*[/!]/.test(text)) return { ok: false, error: "Commands can't be sent to an agent.", leftOn: null, typed: false };
    return this.with(target, async () => {
      const p = await this.read();
      if (unsentText(p)) throw new Refused("There's unsent text in the terminal.");
      await this.open(target);
      // Anything may have happened since: look again right before typing.
      const ready = this.look();
      if (!this.isOpen(ready, target) || unsentText(ready)) throw new Refused(SWITCHED);
      this.t.write(`\x1b[200~${text}\x1b[201~`);
      try {
        const typed = await this.settle((q) => unsentText(q) && !q.rows.some((r) => r.selected));
        if (!typed || !this.isOpen(this.look(), target)) throw new Refused('The terminal switched away before this was sent.');
        const right = () => {
          const p = this.t.dialogOpen() ? null : this.t.read();
          return !!p && this.isOpen(p, target);
        };
        if (!(await enter(this.t, text, right))) throw new Refused('It was typed but not sent.');
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        throw new LeftTyped(err.message);
      }
    });
  }

  async stop(target: Target): Promise<DriveResult> {
    return this.with(target, async () => {
      if (unsentText(await this.read())) throw new Refused("There's unsent text in the terminal.");
      await this.open(target);
      // Esc stops the conversation on screen, unless it would only leave the list.
      await this.leaveList();
      const p = this.look();
      if (!this.isOpen(p, target) || unsentText(p) || p.rows.some((r) => r.selected)) throw new Refused('The terminal changed before this agent was stopped, so it was not.');
      this.t.write('\x1b');
      await this.t.wait(this.stepMs);
    });
  }

  /** Main on screen and the keys going to its input. */
  async toMain(): Promise<DriveResult> {
    this.left = this.timeoutMs;
    try {
      await this.read();
      await this.show(null);
      const p = this.look();
      if (openAgentTitle(p) !== null || p.rows.some((r) => r.selected)) throw new Refused("Couldn't get the terminal back to main.");
      return { ok: true, leftOn: null };
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      return { ok: false, error: err.message, leftOn: this.openNow(), typed: false };
    }
  }

  /** Runs `work`, then shows again whatever was on screen before it. */
  private async with(target: Target, work: () => Promise<void>): Promise<DriveResult> {
    this.left = this.timeoutMs;
    if (target.siblings.some((s) => s.name === target.name && alike(s.task, target.task)))
      return { ok: false, error: "Two agents look the same here, so this wasn't sent.", leftOn: null, typed: false };
    let before: string | null;
    let failed: Refused | null = null;
    try {
      before = openAgentTitle(await this.read());
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      return { ok: false, error: err.message, leftOn: null, typed: false };
    }
    try {
      await work();
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      failed = err;
    }
    this.left = this.timeoutMs / 2;
    try {
      await this.show(before);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
    }
    const now = this.openNow();
    const leftOn = now !== null && now !== before ? now : null;
    return failed ? { ok: false, error: failed.message, leftOn, typed: failed.typed } : { ok: true, leftOn };
  }

  /** Opens the agent: rows with its name first, then rows that show an activity instead of a name. */
  private async open(target: Target): Promise<void> {
    if (this.isOpen(this.look(), target)) return;
    const byName = (label: string) => label.includes(target.name);
    const unnamed = (label: string) => !byName(label) && !target.siblings.some((s) => label.includes(s.name));
    for (const plausible of [byName, unnamed]) {
      const found = await this.walk(plausible, (p) => this.isOpen(p, target));
      if (found) return;
    }
    throw new Refused('Claude Code no longer lists this agent.');
  }

  /** Goes down the list from the top, opening each plausible row until one is right. */
  private async walk(plausible: (label: string) => boolean, right: (p: Panel) => boolean): Promise<boolean> {
    if (!(await this.select((r) => r.main))) throw new Refused("Couldn't reach this agent in the terminal.");
    for (;;) {
      if (atEnd(this.look()) || !(await this.press(DOWN, IGNORED))) return false;
      const row = this.look().rows.find((r) => r.selected);
      if (!row || row.main || !plausible(row.label)) continue;
      if (!row.open) await this.press('\r', 1);
      if (right(this.look())) return true;
    }
  }

  /** Shows main (null) or the agent with this title, with the keys going to the input. */
  private async show(title: string | null): Promise<void> {
    if (openAgentTitle(this.look()) !== title) {
      if (title !== null) await this.walk(() => true, (p) => openAgentTitle(p) === title);
      else {
        if (!(await this.select((r) => r.main))) throw new Refused("Couldn't get the terminal back to main.");
        await this.press('\r', 1);
        if (openAgentTitle(this.look()) !== null) throw new Refused("Couldn't get the terminal back to main.");
      }
    }
    await this.leaveList();
  }

  /** Gives the keys back to the input. */
  private async leaveList(): Promise<void> {
    // Up from the top of the list returns to the input; from the input it would recall a message.
    for (;;) {
      const p = this.look();
      if (!p.rows.some((r) => r.selected)) return;
      if (!p.rows[0]!.selected) {
        if (!(await this.press(UP, IGNORED))) return;
        continue;
      }
      // The last one: pressed again only if it is seen to have done nothing.
      let left = false;
      for (let i = 0; i < IGNORED && !left; i++) {
        this.t.write(UP);
        left = await this.settle((q) => !q.rows.some((r) => r.selected));
      }
      if (!left) return;
    }
  }

  /** Moves the selection to a row in view or above, entering the list if needed. */
  private async select(wanted: (r: Panel['rows'][number]) => boolean): Promise<boolean> {
    for (;;) {
      const rows = this.look().rows;
      const at = rows.findIndex((r) => r.selected);
      const to = rows.findIndex(wanted);
      if (at >= 0 && at === to) return true;
      if (at < 0 && !rows.length) return false;
      if (!(await this.press(at < 0 || (to > at && to >= 0) ? DOWN : UP, IGNORED))) return false;
    }
  }

  /** Presses a key and waits for the screen to change; false when it never does. */
  private async press(key: string, tries: number): Promise<boolean> {
    for (let i = 0; i < tries; i++) {
      const before = signature(this.look());
      this.t.write(key);
      if (await this.settle((p) => signature(p) !== before)) return true;
    }
    return false;
  }

  private async settle(done: (p: Panel) => boolean): Promise<boolean> {
    for (let i = 0; i < SETTLE; i++) {
      await this.pause();
      if (this.t.dialogOpen()) throw new Refused('Claude Code is showing a dialog.');
      // Half drawn: look again.
      const p = this.t.read();
      if (p && done(p)) return true;
    }
    return false;
  }

  private async pause(): Promise<void> {
    if ((this.left -= this.stepMs) < 0) throw new Refused("Couldn't reach this agent in the terminal.");
    await this.t.wait(this.stepMs);
  }

  /** The panel now, allowing for a screen that is being redrawn. */
  private async read(): Promise<Panel> {
    for (let i = 0; ; i++) {
      if (this.t.dialogOpen()) throw new Refused('Claude Code is showing a dialog.');
      const p = this.t.read();
      if (p) return p;
      if (i >= SETTLE) throw new Refused(UNREADABLE);
      await this.t.wait(this.stepMs);
    }
  }

  private look(): Panel {
    if (this.t.dialogOpen()) throw new Refused('Claude Code is showing a dialog.');
    const p = this.t.read();
    if (!p) throw new Refused(UNREADABLE);
    return p;
  }

  private openNow(): string | null {
    const p = this.t.read();
    return p && openAgentTitle(p);
  }

  private isOpen(p: Panel, target: Target): boolean {
    const title = openAgentTitle(p);
    if (title === null || !titleMatches(title, target.name)) return false;
    // Several agents could carry this title: the task on screen must be this one's, and no other's.
    const clashing = target.siblings.filter((s) => titleMatches(title, s.name));
    if (!clashing.length) return true;
    if (clashing.some((s) => alike(s.task, target.task))) return false;
    return squeeze(p.body).includes(`${TASK_MARK}${taskKey(target.task)}`);
  }
}

/** Rows can change what they say at any time, so the end is told by place, not by nothing moving. */
function atEnd(p: Panel): boolean {
  return !p.more.down && !!p.rows.at(-1)?.selected;
}

const squeeze = (s: string) => s.replace(/[\s`]+/g, '');
/** What Claude Code draws above an agent's task. */
const TASK_MARK = '›Frommain❯';
/** The start of a task as it can be recognised on screen, where it is wrapped and loses its backticks. */
const taskKey = (task: string) => squeeze(task).slice(0, TASK_CHARS);
/** Too alike to tell apart by what the screen shows of them; a task we don't know is like any other. */
function alike(a: string, b: string): boolean {
  const [x, y] = [taskKey(a), taskKey(b)];
  return x.startsWith(y) || y.startsWith(x);
}

/**
 * What a key can change. Rows change what they say by themselves, so their text counts only where a
 * key may scroll them past a selection that stays in place.
 */
const signature = (p: Panel) => JSON.stringify([p.title, p.input, p.rows.map((r) => [r.open, r.selected]), p.more, (p.more.up || p.more.down) && p.rows.map((r) => r.label)]);
