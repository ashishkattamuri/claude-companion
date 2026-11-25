import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readCompleteLines } from '../ingest/scanner.js';

/** Finds `<sessionId>.jsonl` under any project folder. Cheap: one readdir per project. */
export function findTranscript(projectsDir: string, sessionId: string): string | null {
  if (!existsSync(projectsDir)) return null;
  for (const dir of readdirSync(projectsDir)) {
    const path = join(projectsDir, dir, `${sessionId}.jsonl`);
    if (existsSync(path)) return path;
  }
  return null;
}

/** Reads what was appended to a file since the last read. The offset survives the file moving. */
export class FileTail {
  private offset = 0;

  /** New complete lines, or null when there is no such file. */
  poll(path: string): string[] | null {
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return null;
    }
    if (size < this.offset) this.offset = 0; // rewritten
    if (size === this.offset) return [];
    const { lines, consumed } = readCompleteLines(path, this.offset, size);
    this.offset += consumed;
    return lines;
  }
}

/**
 * Follows a transcript as Claude Code appends to it. Claude Code writes one line per finished
 * content block, so polling a few times a second keeps the view within a step of the terminal.
 * The file may not exist yet for a session that is just starting.
 */
export class TranscriptTail {
  private path: string | null = null;
  private file = new FileTail();

  constructor(
    private projectsDir: string,
    private sessionId: string,
  ) {}

  /** Switch to another session id (Claude Code can mint a new one on resume). */
  follow(sessionId: string): void {
    if (sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    this.path = null;
    this.file = new FileTail();
  }

  /** Where the transcript is, once found. */
  get current(): string | null {
    return this.path;
  }

  /** New complete lines since the last call. */
  poll(): string[] {
    this.path ??= findTranscript(this.projectsDir, this.sessionId);
    if (!this.path) return [];
    const lines = this.file.poll(this.path);
    if (!lines) {
      // Gone: Claude Code moves the whole file to another project folder when the session enters a
      // worktree. Find it there and carry on from the same offset.
      this.path = null;
      return [];
    }
    return lines;
  }
}
