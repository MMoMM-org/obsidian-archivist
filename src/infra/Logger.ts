import { ArchivistError } from '../model/Errors';
import { errCode } from '../util/errCode';

// Gated logger. Path-like fields are redacted by default; users must opt in
// via Advanced → diagnostic_logging before paths appear in logs (SDD
// Cross-Cutting/Logging + the README disclosure pattern that applied to
// ADR-7's tokens.json and now applies to ADR-21's SecretStorage usage).

export interface LogPayload {
  [key: string]: unknown;
}

export interface Logger {
  info(message: string, payload?: LogPayload): void;
  warn(message: string, payload?: LogPayload): void;
  error(message: string, payload?: LogPayload): void;
  /** Diagnostic-only. Suppressed entirely unless diagnostic_logging is enabled. */
  debug(message: string, payload?: LogPayload): void;
}

// Keys whose values are assumed to be vault paths. Redacted to
// `<dir>/<redacted>` so operators can still see where in the tree the event
// occurred without leaking note names. Exact-match only; callers that want
// path redaction should use one of these keys.
const PATH_KEYS: ReadonlySet<string> = new Set([
  'path',
  'prev_path',
  'from',
  'to',
  'vault_path',
  'file',
  'filename',
  'dir',
]);

function redactPath(p: unknown): unknown {
  if (typeof p !== 'string') return p;
  if (p.length === 0) return p;
  const idx = p.lastIndexOf('/');
  if (idx === -1) return '<redacted>';
  return `${p.slice(0, idx)}/<redacted>`;
}

function redactPayload(payload: LogPayload | undefined): LogPayload | undefined {
  if (!payload) return payload;
  const out: LogPayload = {};
  for (const [k, v] of Object.entries(payload)) {
    if (PATH_KEYS.has(k)) {
      if (Array.isArray(v)) {
        out[k] = v.map(redactPath);
      } else {
        out[k] = redactPath(v);
      }
    } else {
      out[k] = v;
    }
  }
  return out;
}

// Error messages routinely quote vault paths (fs errors, schema-validation
// text, SDK responses), so without Diagnostic logging the `error` field keeps
// only identifying metadata — name, code, retryable — and never the message
// (#180). With Diagnostic logging on, the message is shown verbatim.
function normalizeError(payload: LogPayload | undefined, diagnostic: boolean): LogPayload | undefined {
  if (!payload || !('error' in payload)) return payload;
  return { ...payload, error: describeError(payload.error, diagnostic) };
}

function describeError(err: unknown, diagnostic: boolean): unknown {
  if (err instanceof ArchivistError) {
    const base = { name: err.name, code: err.code, retryable: err.retryable };
    return diagnostic ? { ...base, message: err.message } : base;
  }
  if (err instanceof Error) {
    return diagnostic ? { name: err.name, message: err.message } : { name: err.name, code: errCode(err) };
  }
  if (diagnostic) return err;
  if (typeof err === 'string') return '<redacted>';
  if (typeof err === 'object' && err !== null) return { code: errCode(err) };
  return err;
}

export interface CreateLoggerOptions {
  sink?: Pick<Console, 'log' | 'warn' | 'error'>;
}

export function createLogger(
  getDiagnosticFlag: () => boolean,
  options: CreateLoggerOptions = {},
): Logger {
  const sink = options.sink ?? console;
  const emit = (level: 'log' | 'warn' | 'error', message: string, payload?: LogPayload): void => {
    const diagnostic = getDiagnosticFlag();
    const normalized = normalizeError(payload, diagnostic);
    const redacted = diagnostic ? normalized : redactPayload(normalized);
    if (redacted === undefined) {
      sink[level](`[archivist] ${message}`);
    } else {
      sink[level](`[archivist] ${message}`, redacted);
    }
  };

  return {
    info: (m, p) => emit('log', m, p),
    warn: (m, p) => emit('warn', m, p),
    error: (m, p) => emit('error', m, p),
    debug: (m, p) => {
      if (!getDiagnosticFlag()) return;
      emit('log', m, p);
    },
  };
}
