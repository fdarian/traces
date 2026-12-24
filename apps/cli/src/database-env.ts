/** A connection URL taken apart, with the percent-encoding libpq would undo removed. Throws `URIError` on a malformed escape. */
export const connectionParts = (url: URL) => {
  const decoded = (value: string) =>
    value === '' ? undefined : decodeURIComponent(value);
  return {
    host: url.hostname,
    port: Number(url.port),
    user: decoded(url.username),
    password: decoded(url.password),
    database: decoded(url.pathname.slice(1)),
  };
};

/**
 * What the command run through the tunnel gets on top of our own environment.
 * `undefined` removes an inherited variable: one left over would point `psql`
 * at another user or database, or demand a certificate that `127.0.0.1` cannot pass.
 */
export const postgresEnvironment = (
  url: URL,
): Readonly<Record<string, string | undefined>> => {
  const parts = connectionParts(url);
  const sslMode = url.searchParams.get('sslmode');
  return {
    DATABASE_URL: url.href,
    PGHOST: parts.host,
    PGPORT: String(parts.port),
    PGUSER: parts.user,
    PGPASSWORD: parts.password,
    PGDATABASE: parts.database,
    // Both take precedence over PGHOST and would send psql somewhere else.
    PGHOSTADDR: undefined,
    PGSERVICE: undefined,
    PGSSLMODE: sslMode === null ? undefined : sslMode,
  };
};
