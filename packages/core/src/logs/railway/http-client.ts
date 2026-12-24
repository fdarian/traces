import { Effect, Redacted, type Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import {
  ProviderAuthError,
  type ProviderError,
  ProviderRequestError,
} from '../errors.js';
import {
  decodeEnvelopeData,
  looksUnauthorized,
  parseEnvelope,
  type RailwayClient,
  type RailwayQueryOptions,
  type Variables,
  WITHHELD,
} from './client.js';
import { PROVIDER } from './normalize.js';

const ENDPOINT = 'https://backboard.railway.com/graphql/v2';

const AUTH_HINT =
  'Railway rejected the token; use an account or workspace token with access to this project (check with traces services)';

/** Railway GraphQL over HTTP, authenticated with an account or workspace token. */
export const makeRailwayHttpClient = (token: Redacted.Redacted<string>) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;

    const query = <A, I>(
      operation: string,
      document: string,
      variables: Variables,
      schema: Schema.Codec<A, I>,
      options?: RailwayQueryOptions,
    ): Effect.Effect<A, ProviderError> =>
      Effect.gen(function* () {
        const definedVariables: Record<string, string | number> = {};
        for (const [name, value] of Object.entries(variables)) {
          if (value !== undefined) definedVariables[name] = value;
        }
        const request = HttpClientRequest.post(ENDPOINT).pipe(
          HttpClientRequest.bearerToken(Redacted.value(token)),
          HttpClientRequest.bodyJsonUnsafe({
            query: document,
            variables: definedVariables,
          }),
        );
        const requestError = (cause: unknown) =>
          new ProviderRequestError({ provider: PROVIDER, cause });
        const response = yield* client
          .execute(request)
          .pipe(Effect.mapError(requestError));
        const text = yield* response.text.pipe(Effect.mapError(requestError));
        const parsed = parseEnvelope(text);
        const messages = parsed.messages;

        if (
          response.status === 401 ||
          response.status === 403 ||
          looksUnauthorized(messages)
        ) {
          return yield* new ProviderAuthError({
            provider: PROVIDER,
            hint: AUTH_HINT,
          });
        }
        if (response.status === 429) {
          return yield* new ProviderRequestError({
            provider: PROVIDER,
            cause: new Error('rate limited by Railway'),
          });
        }
        const failed = response.status < 200 || response.status >= 300;
        if (failed || messages.length > 0) {
          const detail =
            messages.length > 0 ? messages.join('; ') : text.slice(0, 300);
          return yield* new ProviderRequestError({
            provider: PROVIDER,
            cause: new Error(
              `${operation}: HTTP ${response.status}: ${options?.secretResponse ? WITHHELD : detail}`,
            ),
          });
        }
        return yield* decodeEnvelopeData(
          operation,
          text,
          parsed,
          schema,
          options,
        );
      });

    return { query } satisfies RailwayClient;
  });
