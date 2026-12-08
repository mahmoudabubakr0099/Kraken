// Terminal UI primitives: step list, status markers, spinner, summary table,
// and a prompt session that can be driven by an injected async key source.
//
// Pure Node stdlib. No emoji and no Unicode arrows: only ASCII so cmd.exe and
// every Windows console code page renders the output correctly.
//
// Non-TTY behavior is a hard rule: prompts never read stdin. They return the
// supplied default (or null) immediately, so scripted runs can never block.
import { warningCount } from './core/report.mjs';

export const MARKERS = {
  pending: '[ ]',
  running: '[>>]',
  ok: '[ok]',
  skipped: '[--]',
  failed: '[!!]',
  'would-do': '[..]',
  blocked: '[!!]',
};

const STATUS_ORDER = ['ok', 'skipped', 'failed', 'blocked', 'would-do', 'pending', 'running'];

const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

/** Color is opt-in: disabled on NO_COLOR / --no-color / non-TTY streams. */
export function colorEnabled(opts = {}) {
  if (opts.noColor) return false;
  const env = opts.env || process.env;
  if (env.NO_COLOR) return false;
  const stream = opts.stream || process.stdout;
  if (opts.isTTY !== undefined ? !opts.isTTY : !stream.isTTY) return false;
  return true;
}

function paint(text, code, enabled) {
  return enabled ? `${code}${text}${ANSI.reset}` : text;
}

function statusColor(status) {
  if (status === 'ok') return ANSI.green;
  if (status === 'failed' || status === 'blocked') return ANSI.red;
  if (status === 'skipped') return ANSI.dim;
  if (status === 'running') return ANSI.cyan;
  if (status === 'would-do') return ANSI.yellow;
  return ANSI.dim;
}

/** Human elapsed time: '850ms', '2.3s', '1m 04s'. */
export function formatElapsed(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  const total = Math.round(n / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

/** One ASCII line for a step: marker, number, title and its one-line why. */
export function stepLine(step, opts = {}) {
  const color = Boolean(opts.color);
  const marker = MARKERS[step.status] || MARKERS.pending;
  const num = step.num === undefined ? '' : `${step.num}. `;
  const head = `${paint(marker, statusColor(step.status), color)} ${num}${step.title || step.id || ''}`;
  const explain = step.explain ? ` - ${step.explain}` : '';
  const reason = step.reason ? ` (${step.reason})` : '';
  return `${head}${explain}${reason}`;
}

/** Numbered step list, one line per step. */
export function renderStepList(steps, opts = {}) {
  return (steps || []).map((step) => stepLine(step, opts)).join('\n');
}

/** 'ok 6  skipped 1  failed 0 ...' one-liner used by the summary table. */
export function statusCounts(report) {
  const counts = { ok: 0, skipped: 0, failed: 0, blocked: 0, 'would-do': 0, pending: 0, running: 0 };
  for (const step of (report && report.steps) || []) {
    if (counts[step.status] === undefined) counts[step.status] = 0;
    counts[step.status] += 1;
  }
  return counts;
}

/**
 * Final summary table: per-status step counts, writes/backups and elapsed.
 * Returns an array of plain lines (caller prints them).
 */
export function renderSummary(report, opts = {}) {
  const color = Boolean(opts.color);
  const counts = statusCounts(report);
  const lines = [];
  lines.push(opts.title || 'Summary');
  lines.push('-'.repeat((opts.title || 'Summary').length));
  for (const status of STATUS_ORDER) {
    if (!counts[status] && status !== 'ok' && status !== 'failed') continue;
    lines.push(`  ${status.padEnd(9)} ${counts[status]}`);
  }
  const summary = (report && report.summary) || {};
  const wrote = summary.wrote || 0;
  const wouldWrote = summary.wouldWrote || 0;
  const backedUp = summary.backedUp || 0;
  const warnings = summary.warnings ?? warningCount(report);
  lines.push(`  ${'wrote'.padEnd(9)} ${wrote} file(s), ${backedUp} backup(s)`);
  if (wouldWrote) lines.push(`  ${'would-write'.padEnd(9)} ${wouldWrote} file(s)`);
  lines.push(`  ${'warnings'.padEnd(9)} ${warnings}`);
  if (opts.elapsedMs !== undefined) lines.push(`  ${'elapsed'.padEnd(9)} ${formatElapsed(opts.elapsedMs)}`);
  return lines;
}

/**
 * Single verdict line for the end of a run. Only a fatal failed step or a
 * blocked step is a failure; everything else is reported as warnings.
 * The verdict always reads `DONE with N warning(s)` so a warning-only install
 * is visibly a success.
 */
export function verdict(report, mode) {
  const counts = statusCounts(report);
  if (mode === 'rollback') return 'VERDICT: ROLLBACK COMPLETE';
  const fatal = ((report && report.steps) || []).some((step) => step.status === 'failed' && step.fatal);
  const warnings = warningCount(report);
  const suffix = mode === 'dry-run' ? ' (dry run, nothing was written)' : '';
  if (fatal || counts.blocked > 0) {
    const parts = [];
    if (counts.blocked > 0) parts.push(`${counts.blocked} blocked`);
    if (fatal) parts.push('fatal failure');
    return `VERDICT: DONE with ${warnings} warning(s) - ${parts.join(', ')} - see the report${suffix}`;
  }
  return `VERDICT: DONE with ${warnings} warning(s)${suffix}`;
}

/**
 * ASCII spinner for TTYs only. The timer is unref'd so it can never keep the
 * process alive, and nothing is written when disabled (non-TTY, tests).
 */
export class Spinner {
  constructor(opts = {}) {
    this.stream = opts.stream || process.stdout;
    this.frames = opts.frames || ['|', '/', '-', '\\'];
    this.intervalMs = opts.intervalMs || 120;
    this.enabled = opts.enabled !== undefined ? Boolean(opts.enabled) : Boolean(this.stream.isTTY);
    this.timer = null;
    this.index = 0;
    this.label = '';
    this.lineOpen = false;
  }

  start(label = '') {
    this.label = label;
    if (!this.enabled || this.timer) return this;
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
    this.tick();
    return this;
  }

  update(label) {
    this.label = label;
    return this;
  }

  tick() {
    if (!this.enabled) return;
    const frame = this.frames[this.index % this.frames.length];
    this.index += 1;
    this.stream.write(`\r${frame} ${this.label}`);
    this.lineOpen = true;
  }

  stop(finalText) {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.enabled && this.lineOpen) {
      this.stream.write(`\r${' '.repeat(this.label.length + 3)}\r`);
      this.lineOpen = false;
    }
    if (finalText && this.enabled) this.stream.write(`${finalText}\n`);
    return this;
  }
}

const NAMED_KEYS = {
  '\x1b[A': 'up',
  '\x1b[B': 'down',
  '\x1b[C': 'right',
  '\x1b[D': 'left',
  '\r': 'enter',
  '\n': 'enter',
  '\x7f': 'backspace',
  '\b': 'backspace',
  '\x03': 'ctrl-c',
  '\x04': 'ctrl-d',
  '\t': 'tab',
  ' ': 'space',
};

/** Normalize a raw key chunk to a named token ('up', 'enter', ...) or itself. */
export function normalizeKey(raw) {
  if (raw === undefined || raw === null) return 'eof';
  const text = String(raw);
  if (NAMED_KEYS[text]) return NAMED_KEYS[text];
  if (text === 'up' || text === 'down' || text === 'left' || text === 'right') return text;
  if (text === 'enter' || text === 'backspace' || text === 'eof' || text === 'ctrl-c') return text;
  if (text === 'j') return 'down';
  if (text === 'k') return 'up';
  return text;
}

/**
 * PromptSession runs all keyboard interactions. `keys` is the key source:
 * either a function returning the next key (possibly a Promise) or an async
 * iterable. Tests inject an array-backed function, so no PTY is needed.
 *
 * In non-TTY mode every prompt returns immediately (default or null) and the
 * key source is never consumed.
 */export class PromptSession {
  constructor(opts = {}) {
    this.keys = opts.keys || null;
    this.output = opts.output || process.stdout;
    this.isTTY = opts.isTTY !== undefined ? Boolean(opts.isTTY) : Boolean(this.output && this.output.isTTY);
    this.color = Boolean(opts.color);
    this.cancelled = false;
    this.closed = false;
    this._iterator = null;
    this._renderedLines = 0;
  }

  write(text) {
    if (this.output && typeof this.output.write === 'function') this.output.write(text);
  }

  async nextKey() {
    if (this.closed) return 'eof';
    if (typeof this.keys === 'function') {
      const value = await this.keys();
      return normalizeKey(value);
    }
    if (this.keys && typeof this.keys[Symbol.asyncIterator] === 'function') {
      if (!this._iterator) this._iterator = this.keys[Symbol.asyncIterator]();
      const { value, done } = await this._iterator.next();
      return done ? 'eof' : normalizeKey(value);
    }
    return 'eof';
  }

  clearRender() {
    if (!this.isTTY || this._renderedLines === 0) return;
    this.write(`\x1b[${this._renderedLines}A\x1b[0J`);
    this._renderedLines = 0;
  }

  renderLines(lines) {
    this.clearRender();
    if (!this.isTTY) return;
    this.write(lines.join('\n') + '\n');
    this._renderedLines = lines.length;
  }

  close() {
    this.clearRender();
    this.closed = true;
  }

  cancel() {
    this.cancelled = true;
    this.close();
  }

  /**
   * Arrow-key select menu.
   * Returns { index, value, label, cancelled }. Non-TTY: the initial choice.
   */
  async select(opts = {}) {
    const options = (opts.options || []).map((o) => (typeof o === 'string' ? { label: o, value: o } : o));
    if (options.length === 0) throw new Error('select: at least one option is required');
    let index = Math.min(Math.max(opts.initial || 0, 0), options.length - 1);
    if (!this.isTTY) {
      return { index, value: options[index].value ?? options[index].label, label: options[index].label, cancelled: false };
    }
    const draw = () => {
      const lines = [];
      if (opts.title) lines.push(opts.title);
      options.forEach((option, i) => {
        const cursor = i === index ? '>' : ' ';
        const desc = option.description ? ` - ${option.description}` : '';
        lines.push(`${cursor} ${i + 1}. ${option.label}${desc}`);
      });
      lines.push('  (Up/Down or j/k, Enter to choose, digits to jump, q to quit)');
      this.renderLines(lines);
    };
    draw();
    for (;;) {
      const key = await this.nextKey();
      if (key === 'up') index = (index - 1 + options.length) % options.length;
      else if (key === 'down') index = (index + 1) % options.length;
      else if (/^[1-9]$/.test(key) && Number(key) <= options.length) index = Number(key) - 1;
      else if (key === 'enter') {
        this.clearRender();
        const chosen = options[index];
        return { index, value: chosen.value ?? chosen.label, label: chosen.label, cancelled: false };
      } else if (key === 'q' || key === 'ctrl-c' || key === 'eof') {
        this.cancel();
        return { index, value: null, label: null, cancelled: true };
      }
      draw();
    }
  }

  /**
   * y/n confirmation. Returns true/false, or null when cancelled (q/Ctrl+C).
   * Non-TTY: returns the default without reading anything.
   */
  async confirm(opts = {}) {
    const def = opts.default === undefined ? true : Boolean(opts.default);
    const message = opts.message || 'Continue?';
    if (!this.isTTY) return def;
    const suffix = def ? '[Y/n]' : '[y/N]';
    this.write(`${message} ${suffix} `);
    for (;;) {
      const key = await this.nextKey();
      if (key === 'enter') {
        this.write('\n');
        return def;
      }
      if (key === 'y' || key === 'Y') {
        this.write('y\n');
        return true;
      }
      if (key === 'n' || key === 'N') {
        this.write('n\n');
        return false;
      }
      if (key === 'q' || key === 'ctrl-c' || key === 'eof') {
        this.write('\n');
        this.cancel();
        return null;
      }
    }
  }

  /**
   * Masked password input: nothing but '*' is echoed, Backspace edits,
   * Enter submits, Ctrl+C cancels. Returns the value or null. The value is
   * never written to the output.
   */
  async password(opts = {}) {
    const message = opts.message || 'Secret:';
    if (!this.isTTY) return null;
    this.write(message + ' ');
    let value = '';
    for (;;) {
      const key = await this.nextKey();
      if (key === 'enter') {
        this.write('\n');
        return value;
      }
      if (key === 'backspace') {
        if (value.length > 0) {
          value = value.slice(0, -1);
          this.write('\b \b');
        }
        continue;
      }
      if (key === 'ctrl-c' || key === 'eof') {
        this.write('\n');
        this.cancel();
        return null;
      }
      if (key.length === 1 && key >= ' ' && key !== '\x7f') {
        value += key;
        this.write('*');
      } else if (key.length > 1) {
        // Pasted chunk: accept printable characters one by one.
        for (const ch of key) {
          if (ch >= ' ' && ch !== '\x7f') {
            value += ch;
            this.write('*');
          }
        }
      }
    }
  }
}

/**
 * Real-terminal key source for PromptSession: raw stdin, one chunk per
 * keypress. Returns an async function; call .dispose() to restore the terminal.
 * Only used when stdin is a TTY.
 */
export function ttyKeySource(input = process.stdin, opts = {}) {
  const queue = [];
  let waiting = null;
  const onData = (chunk) => {
    if (String(chunk) === '\x03') {
      if (waiting) {
        const resolve = waiting;
        waiting = null;
        resolve('ctrl-c');
      }
      if (typeof opts.onInterrupt === 'function') opts.onInterrupt();
      return;
    }
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve(chunk);
    } else {
      queue.push(chunk);
    }
  };
  if (input.setRawMode) input.setRawMode(true);
  if (input.setEncoding) input.setEncoding('utf8');
  input.resume();
  input.on('data', onData);
  const next = async () => {
    if (queue.length > 0) return queue.shift();
    return new Promise((resolve) => {
      waiting = resolve;
    });
  };
  next.dispose = () => {
    input.off('data', onData);
    if (input.setRawMode) input.setRawMode(false);
    input.pause();
  };
  return next;
}
