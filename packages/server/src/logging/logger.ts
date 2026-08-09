// One signature, declared once: the four levels differ in where a line goes,
// never in what it takes. `data` exists so a caller with a structured aggregator
// gets fields rather than numbers interpolated into a sentence.
type LogMethod = (message: string, data?: Record<string, unknown>) => void;

// Where the engine's own output goes — the interface inside the package, the
// implementation outside it. A library that writes to stdout has taken a
// decision that was not its to take: no levels, no structured output, no way to
// silence the engine under test. Server-owned, so it stays out of
// @mudloom/shared: a line the engine logs never crosses the socket.
export interface ILogger {
  debug: LogMethod;
  info: LogMethod;
  warn: LogMethod;
  error: LogMethod;
}

// The default, so a creator who only wants to play gets output without
// configuring one, and the only place in this package that may call console.
// Each level takes the console method of the same name, which is what puts warn
// and error on stderr, where a process manager already looks for them.
export const consoleLogger: ILogger = {
  debug: (message, data) => console.debug(format('debug', message, data)),
  info: (message, data) => console.info(format('info', message, data)),
  warn: (message, data) => console.warn(format('warn', message, data)),
  error: (message, data) => console.error(format('error', message, data)),
};

// `[info] World loaded world=Mudloom rooms=1`. One line per entry, which is what
// keeps a log greppable, and no timestamp: whatever collects stdout stamps its
// lines already, and a second stamp in another format is noise.
function format(level: keyof ILogger, message: string, data?: Record<string, unknown>): string {
  const fields = data === undefined ? '' : renderFields(data);
  return fields === '' ? `[${level}] ${message}` : `[${level}] ${message} ${fields}`;
}

// key=value pairs rather than handing the object to console, which expands it
// over several lines and puts the message out of reach of the grep that found
// its fields.
function renderFields(data: Record<string, unknown>): string {
  return Object.entries(data)
    .map(([key, value]) => `${key}=${renderValue(value)}`)
    .join(' ');
}

function renderValue(value: unknown): string {
  // Quoted only when it would run into the next pair; an id reads better bare.
  if (typeof value === 'string') {
    return /[\s"=]/.test(value) ? JSON.stringify(value) : value;
  }

  if (value === null || typeof value !== 'object') {
    return String(value);
  }

  // Nested data stays on the one line. Circular structures and a bigint field
  // both make stringify throw, and no log line is worth the process for.
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
