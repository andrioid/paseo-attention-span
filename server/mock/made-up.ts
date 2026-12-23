import type { AttentionConfig } from "../../shared/config";
import type { ProviderId } from "../../shared/identity";
import { sameName } from "../../shared/names";
import type { CliStatus, CoverageCheck, CoverageKind, IssueField } from "../../shared/setup";
import type { Message, Person } from "../model";
import type { Source } from "../source";
import type { MockHas } from "./source";

// What a preview's mock host is dressed as (preview.ts): who's signed in, what it has as of a refresh, written in Attention
// Span's own models, and what it answers besides. Each system's is its own file beside this one.
export interface Dressing {
  provider: ProviderId;
  host: string;
  login: string;
  // What's there as of `now`, where `config` says what Next up looks in.
  live(now: Date, config: AttentionConfig): MockHas["live"];
  history(now: Date): MockHas["history"];
  // The issues Wrap up asks about, by key.
  referenced?: MockHas["referenced"];
  fields?: IssueField[];
  // What its CLI says of who's signed in, or that nobody is.
  status(login: string | null): CliStatus;
  answers: Partial<Pick<Source, "itemDetails" | "reviewerChoices" | "myOrgs" | "findProjects" | "checkCoverage" | "sessionContext" | "defaultBranch">>;
}

const DAY = 86_400_000;

// Who's signed in on every made-up host, by the name each shows beside the login.
export const NAME = "Richard Hendriks";

// Times as of `now`, and people at `host`.
export function madeUp(host: string, now: Date) {
  const ago = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
  const person = (login: string, more: Partial<Person> = {}): Person => ({ host, login, kind: "person", ...more });
  // A message by `author`, which asks nothing, tags nobody and doesn't mention me, unless `more` says.
  const said = (author: Person | null, body: string, days: number, more: Partial<Message> = {}): Message => ({ author, body, createdAt: ago(days), asks: false, tags: [], mention: null, ...more });
  return { ago, person, said };
}

// Settings' check of a name against what's there, under the exact name it has; `missing` says why one isn't.
export const coverage =
  (known: Record<CoverageKind, string[]>, missing: (kind: CoverageKind, name: string) => string, spelled = (input: string) => input.trim()) =>
  async (kind: CoverageKind, input: string): Promise<CoverageCheck> => {
    const name = spelled(input);
    const found = known[kind].find((one) => sameName(one, name));
    return found ? { name: found, error: null } : { name: null, error: missing(kind, name) };
  };
