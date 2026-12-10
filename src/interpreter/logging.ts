/** Logging and the ring buffer of the record log used in error messages. */
import { escapeText } from "../utils/textEncoding.js";

export const LogLevel = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40, CRITICAL: 50 } as const;

/** A logger; the methods of the console are used by default. */
export interface Logger {
  debug(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export class LevelLogger {
  readonly level: number;
  private readonly sink: Logger;
  readonly name: string;
  constructor(name: string, level: number, sink?: Logger | null) {
    this.name = name;
    this.level = level;
    this.sink = sink ?? {
      debug: (m) => console.debug(m),
      info: (m) => console.info(m),
      warn: (m) => console.warn(m),
      error: (m) => console.error(m),
    };
  }
  isEnabledFor(level: number): boolean {
    return level >= this.level;
  }
  private fmt(level: string, msg: string): string {
    return `${new Date().toISOString()} - ${this.name} - ${level} - ${msg}`;
  }
  debug(msg: string): void {
    if (this.isEnabledFor(LogLevel.DEBUG)) this.sink.debug(this.fmt("DEBUG", msg));
  }
  info(msg: string): void {
    if (this.isEnabledFor(LogLevel.INFO)) this.sink.info(this.fmt("INFO", msg));
  }
  warn(msg: string): void {
    if (this.isEnabledFor(LogLevel.WARNING)) this.sink.warn(this.fmt("WARNING", msg));
  }
  error(msg: string): void {
    if (this.isEnabledFor(LogLevel.ERROR)) this.sink.error(this.fmt("ERROR", msg));
  }
}

export interface RecordLogEntry {
  ofs: number;
  line: string;
  recordSpec: string;
}

export class RingBuffer {
  capacity: number;
  buffer: (RecordLogEntry | null)[];
  tail = -1;
  numEnqueued = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.buffer = new Array(capacity).fill(null);
  }

  enqueue(elem: RecordLogEntry): void {
    this.tail = (this.tail + 1) % this.capacity;
    this.buffer[this.tail] = elem;
    this.numEnqueued += 1;
  }

  getQueue(): RecordLogEntry[] {
    if (this.numEnqueued > this.capacity) {
      return [...this.buffer.slice(this.tail + 1), ...this.buffer.slice(0, this.tail + 1)] as RecordLogEntry[];
    }
    return this.buffer.slice(0, this.tail + 1) as RecordLogEntry[];
  }

  dumpState(): { buffer: (RecordLogEntry | null)[]; tail: number; numEnqueued: number } {
    return { buffer: [...this.buffer], tail: this.tail, numEnqueued: this.numEnqueued };
  }

  loadState(s: { buffer: (RecordLogEntry | null)[]; tail: number; numEnqueued: number }): void {
    this.buffer = s.buffer;
    this.tail = s.tail;
    this.numEnqueued = s.numEnqueued;
  }

  saveRecordLog(ofs: number, line: string, recordSpec: string, onlyFirst = false): void {
    if (onlyFirst) recordSpec = recordSpec.split("\n")[0]!;
    this.enqueue({ ofs, line: line.replace(/\s+$/, ""), recordSpec });
  }

  displayRecordLogs(lineNumber?: (ofs: number) => number): string {
    let out = "";
    for (const e of this.getQueue()) {
      const ofs = lineNumber ? lineNumber(e.ofs) : e.ofs;
      out += `-------- Line ${ofs} -----------\n`;
      out += `Template:  ${e.recordSpec}\n`;
      out += `Line:     "${escapeText(e.line)}"\n\n`;
    }
    return out;
  }

  saveReducedRecordLog(recordSpec: string, onlyFirst = false): void {
    this.saveRecordLog(0, "", recordSpec, onlyFirst);
  }

  displayReducedRecordLogs(): string {
    let out = "";
    for (const e of this.getQueue()) out += `Template:  ${e.recordSpec}\n`;
    return out;
  }

  lastEntry(): RecordLogEntry | null {
    return this.tail >= 0 ? this.buffer[this.tail] ?? null : null;
  }
}
