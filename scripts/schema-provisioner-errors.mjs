const TEMPORARY_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
  '57P01', '57P02', '57P03', '53300', 'P1001', 'P1002', 'P1017', 'P2024',
]);

const TRANSIENT_MESSAGES = [
  /can't reach database server/i,
  /could not connect to server/i,
  /connection refused/i,
  /connection reset/i,
  /database system is (?:starting up|shutting down)/i,
  /server closed the connection unexpectedly/i,
  /connection (?:terminated|closed).*unexpectedly/i,
  /socket hang up/i,
];

/**
 * True only for recognizable transient PostgreSQL/network readiness failures.
 * Authentication, malformed URLs, missing databases, SQL/programming errors and
 * unknown failures deliberately remain ordinary 500s.
 */
export function isTemporaryDatabaseUnavailable(error) {
  const pending = [error];
  const seen = new Set();

  while (pending.length) {
    const current = pending.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);

    const code = String(current.code || '');
    if (TEMPORARY_ERROR_CODES.has(code) || code.startsWith('08')) return true;

    const details = [current.message, current.stderr, current.stdout]
      .filter((value) => typeof value === 'string')
      .join('\n');
    if (TRANSIENT_MESSAGES.some((pattern) => pattern.test(details))) return true;

    if (current.cause && typeof current.cause === 'object') pending.push(current.cause);
  }

  return false;
}
