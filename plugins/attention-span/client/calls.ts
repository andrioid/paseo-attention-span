import type { PluginRpcContract } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import type { input as ZodInput, output as ZodOutput } from "zod";

type Contracts = Record<string, PluginRpcContract>;

// The plugin's requests a part of the app makes, by name, each as `useRpc` makes it: what it's given is checked, sent over
// the app's connection to the plugin's server, and its answer checked.
export type Calls<C extends Contracts> = { readonly [K in keyof C]: (input: ZodInput<C[K]["input"]>) => Promise<ZodOutput<C[K]["output"]>> };

export function useCalls<C extends Contracts>(contracts: C): Calls<C> {
  const calls: Record<string, unknown> = {};
  // The same contracts on every render, in the same order, so the hooks run the same way each time.
  // oxlint-disable-next-line react/rules-of-hooks
  for (const [name, contract] of Object.entries(contracts)) calls[name] = useRpc(contract);
  return calls as Calls<C>;
}
