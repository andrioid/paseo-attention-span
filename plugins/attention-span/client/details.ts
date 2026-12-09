import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { type QueryClient, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { type Item, type ItemDetails, type NextUpIssue, ownStack } from "../shared/attention";
import { repoPlace } from "../shared/identity";
import type * as rpc from "../shared/rpc";

// What a sheet fetches when it opens; the card and its sheet share it, so what the card fetched the sheet reuses [ATT-06].

type Ask = RpcInput<typeof rpc.itemDetails>;
export type FetchDetails = (input: Ask) => Promise<RpcOutput<typeof rpc.itemDetails>>;

interface DetailsQuery {
  queryKey: readonly unknown[];
  queryFn: () => Promise<ItemDetails>;
}

// Fetched details stay fresh this long, so a sheet opened again, or after its card was pointed at, is complete at once.
export const DETAILS_STALE_MS = 60_000;

// Keyed by everything the fetch reads: the item, the PR its actions apply to, and with `checks` the PRs of my stack, so the
// same issue in Doing (acting on its PR) and in Next up (no PR) don't share what each fetched [ATT-06].
function detailsQuery(ask: Ask, fetchDetails: FetchDetails): DetailsQuery {
  const { subject, target, checks } = ask;
  const pr = target?.kind === "pr" ? `${target.repo}#${target.number}` : null;
  return {
    queryKey: ["attention-span", "details", subject.kind, `${subject.repo}#${subject.number}`, pr, checks, checks && target ? ownStack(target).map((p) => p.number) : []],
    queryFn: () => fetchDetails(ask),
  };
}

// What's linked to the subject, and the size and failing checks of the target.
export interface ItemQueries {
  subject: DetailsQuery;
  target: DetailsQuery;
}

// One request asks for both on one host [GH-01]. On two, each is asked of its own, so cards under one issue share its fetch.
// `checks` asks for failing checks too, for Rerun.
export function itemDetailsQueries({ kind, repo, number, target, actions }: Pick<Item, "kind" | "repo" | "number" | "target" | "actions">, fetchDetails: FetchDetails): ItemQueries {
  const checks = actions.includes("rerun");
  if (repoPlace(repo).host === repoPlace(target.repo).host) {
    const both = detailsQuery({ subject: { kind, repo, number }, target, checks }, fetchDetails);
    return { subject: both, target: both };
  }
  return {
    subject: detailsQuery({ subject: { kind, repo, number }, checks: false }, fetchDetails),
    target: detailsQuery({ subject: { kind: target.kind, repo: target.repo, number: target.number }, target, checks }, fetchDetails),
  };
}

// The same for an issue without a PR, as Next up has it.
export function issueDetailsQueries({ repo, number }: Pick<NextUpIssue, "repo" | "number">, fetchDetails: FetchDetails): ItemQueries {
  const query = detailsQuery({ subject: { kind: "issue", repo, number }, checks: false }, fetchDetails);
  return { subject: query, target: query };
}

const fresh = (query: DetailsQuery) => ({ ...query, staleTime: DETAILS_STALE_MS });

// Asked ahead, best effort.
export function prefetchDetails(client: QueryClient, { subject, target }: ItemQueries): void {
  for (const query of [subject, target]) void client.prefetchQuery(fresh(query));
}

// What Rerun needs, when it's pressed before the sheet had it [PRS-09].
export const fetchTarget = (client: QueryClient, { target }: ItemQueries): Promise<ItemDetails> => client.fetchQuery(fresh(target));

// Both as one; a part that couldn't be fetched is left out.
function joinDetails(subject: ItemDetails | undefined, target: ItemDetails | undefined): ItemDetails | undefined {
  if (subject === target) return subject;
  return { size: target?.size, linked: subject?.linked ?? [], failing: target?.failing ?? [], ...(subject?.description ? { description: subject.description } : {}) };
}

// What a sheet shows of the two, as they're fetched.
type Fetched = Pick<UseQueryResult<ItemDetails>, "data" | "isLoading" | "error">;
export function shownDetails(subject: Fetched, target: Fetched) {
  return {
    data: joinDetails(subject.data, target.data),
    isLoading: subject.isLoading || target.isLoading,
    error: subject.error ?? target.error,
    // The target's alone, for Rerun's line.
    target: { data: target.data, isLoading: target.isLoading },
  };
}

export function useDetails(queries: ItemQueries) {
  return shownDetails(useQuery(fresh(queries.subject)), useQuery(fresh(queries.target)));
}
