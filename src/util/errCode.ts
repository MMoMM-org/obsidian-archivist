// errCode — the one way to put an error into a log payload (spec 003, SDD
// Logging). Adapter errors carry the absolute plugin-folder path in both
// `.message` and `.path`, and parse errors can quote vault paths, so callers
// log only the reason code this helper returns: `code`, else `name`, else
// 'unknown'. Never the Error object or its message.
//
// The Logger uses this helper too: without Diagnostic logging it reduces any
// `error` field to name + code (#180), so an Error passed elsewhere loses its
// message at default level. Code that must keep messages out of diagnostic
// logs as well (spec 003) still logs `errCode(err)` explicitly.

export function errCode(err: unknown): string {
  if (typeof err !== 'object' || err === null) return 'unknown';
  const code = 'code' in err ? err.code : undefined;
  const name = 'name' in err ? err.name : undefined;
  if (typeof code === 'string' && code !== '') return code;
  if (typeof code === 'number') return String(code);
  if (typeof name === 'string' && name !== '') return name;
  return 'unknown';
}
