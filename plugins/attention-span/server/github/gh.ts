import { type CliAnswer, runCli, TooMany } from "../cli";

// Everything goes through the host's existing gh login; no token is stored [SEC-01].

export class NoGh extends Error {
  constructor() {
    super("The GitHub CLI (gh) isn't on the daemon's PATH.");
  }
}

// GitHub's limits as gh says them, at the start of a line: the hourly one, the secondary one, which comes as a 403, or a 429.
const TOO_MANY = /^(?:gh: )?(?:GraphQL: )?(?:API rate limit (?:already )?exceeded\b|You have exceeded a secondary rate limit\b)|\(HTTP 429\)\s*$/im;

// `timeoutMs` is for asks that mustn't hold anything else up; without it gh is waited for. Fails with TooMany where GitHub
// said there were too many requests.
export async function runGh(args: string[], input?: string, { timeoutMs }: { timeoutMs?: number } = {}): Promise<CliAnswer> {
  const answer = await runCli("gh", args, { site: "GitHub", missing: NoGh, input, timeoutMs });
  if (answer.code !== 0 && TOO_MANY.test(answer.stderr)) throw new TooMany(answer.stderr.trim());
  return answer;
}

// GitHub's answer with its errors kept beside whatever data resolved, for callers that must tell a partial answer from a
// whole one. Throws only when nothing came back at all.
// `failures` says where each error was and what kind, for callers that tell a node GitHub can't find from one it failed on.
export interface GraphqlFailure {
  message: string;
  type?: string;
  path?: (string | number)[];
}

export async function graphqlResult<T>(
  query: string,
  variables: Record<string, unknown> = {},
  options: { timeoutMs?: number } = {},
): Promise<{ data: T | null; errors: string[]; failures: GraphqlFailure[] }> {
  const { code, stdout, stderr } = await runGh(["api", "graphql", "--input", "-"], JSON.stringify({ query, variables }), options);
  let parsed: { data?: T | null; errors?: GraphqlFailure[] } | undefined;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // Not JSON: an auth or network failure.
  }
  const failures = parsed?.errors ?? [];
  const errors = failures.map((error) => error.message);
  if (failures.some(({ type }) => type === "RATE_LIMITED")) throw new TooMany(errors.join("; "));
  if (parsed?.data) return { data: parsed.data, errors, failures };
  throw new Error(errors.join("; ") || stderr.trim() || `gh exited with ${code}`);
}

// The data that resolved, whatever errors came beside it; `judge` hears them, and fails the call by throwing.
export async function graphql<T>(
  query: string,
  variables: Record<string, unknown> = {},
  { judge, ...options }: { judge?: (failures: GraphqlFailure[], data: T) => void; timeoutMs?: number } = {},
): Promise<T> {
  const { data, failures } = await graphqlResult<T>(query, variables, options);
  judge?.(failures, data as T);
  return data as T;
}

// What one GitHub asks through gh, each request of it sent only while GitHub may be asked (source.ts) [GH-01].
export interface GhRequests {
  runGh: typeof runGh;
  graphql: typeof graphql;
  graphqlResult: typeof graphqlResult;
}
