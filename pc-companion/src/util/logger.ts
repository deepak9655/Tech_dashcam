/**
 * Structured logger with ring-buffer retention so the dashboard can render a
 * live "terminal" pane without dragging in an extra dependency.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  id: number;
  ts: number;
  level: LogLevel;
  scope: string;
  message: string;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const ANSI: Record<LogLevel, string> = {
  debug: '\x1b[90m',
  info: '\x1b[36m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
};

/**
 * Shared log store.  Every Logger instance (each module creates its own) writes
 * into this one ring buffer and the same sink list, so the dashboard sees the
 * whole gateway's output no matter which module logged it.
 */
const store = {
  seq: 0,
  entries: [] as LogEntry[],
  limit: 2000,
  sinks: [] as Array<(e: LogEntry) => void>,
};

export function onLogEntry(fn: (e: LogEntry) => void): void {
  store.sinks.push(fn);
}

/**
 * Extra destination for plain-text lines (a log file, once the app is packaged).
 * Kept separate from `onLogEntry` sinks because those receive structured
 * entries for the dashboard, whereas this receives finished strings.
 */
let fileSink: ((line: string) => void) | null = null;

export function setFileSink(fn: ((line: string) => void) | null): void {
  fileSink = fn;
}

/**
 * Write to a console that may not exist.
 *
 * The packaged .exe is built for the Windows GUI subsystem, so there is no
 * stdout to write to; `process.stdout.write` throws EPIPE/EBADF there. Logging
 * must never be the thing that crashes the gateway.
 */
function writeConsole(text: string): void {
  try {
    if (process.stdout.writable) process.stdout.write(text);
  } catch {
    /* no console attached */
  }
}

export function logHistory(sinceId = 0): LogEntry[] {
  return store.entries.filter((e) => e.id > sinceId);
}

export class Logger {
  private readonly minLevel: LogLevel;
  readonly scope: string;

  constructor(scope: string, minLevel: LogLevel = 'debug', private readonly pretty = true) {
    this.scope = scope;
    this.minLevel = minLevel;
  }

  /** Kept for call-site compatibility; scopes now share one store. */
  child(scope: string): Logger {
    return new Logger(`${this.scope}:${scope}`, this.minLevel, this.pretty);
  }

  onEntry(fn: (e: LogEntry) => void): void {
    onLogEntry(fn);
  }

  private emit(level: LogLevel, message: string): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.minLevel]) return;
    const entry: LogEntry = { id: ++store.seq, ts: Date.now(), level, scope: this.scope, message };
    store.entries.push(entry);
    if (store.entries.length > store.limit) store.entries.splice(0, store.entries.length - store.limit);
    for (const sink of store.sinks) {
      try {
        sink(entry);
      } catch {
        /* a broken sink must never break the gateway */
      }
    }
    if (fileSink) {
      const t = new Date(entry.ts).toISOString().slice(11, 23);
      try {
        fileSink(`${t} [${level.toUpperCase()}] (${this.scope}) ${message}`);
      } catch {
        /* a broken sink must never break the gateway */
      }
    }
    if (this.pretty) {
      const t = new Date(entry.ts).toISOString().slice(11, 23);
      writeConsole(`${ANSI[level]}${t} [${level.toUpperCase()}] (${this.scope}) ${message}\x1b[0m\n`);
    }
  }

  debug(m: string): void {
    this.emit('debug', m);
  }
  info(m: string): void {
    this.emit('info', m);
  }
  warn(m: string): void {
    this.emit('warn', m);
  }
  error(m: string): void {
    this.emit('error', m);
  }

  /** Most recent entries, oldest first. */
  history(sinceId = 0): LogEntry[] {
    return logHistory(sinceId);
  }
}

export const rootLogger = new Logger('fleetcam', (process.env.LOG_LEVEL as LogLevel) || 'debug');
