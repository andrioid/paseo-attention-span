import { useQuery } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import type { AttentionView, Hosts } from "../shared/attention";
import { VIEW_QUERY_KEY } from "./view-query";

// The hosts listed, for what's said of an item where no view is at hand [ATT-05].
export interface Places {
  hosts: Hosts;
}

const PlacesContext = createContext<Places>({ hosts: {} });
export const usePlaces = () => useContext(PlacesContext);

export function PlacesProvider({ places, children }: { places: Places; children: ReactNode }) {
  return <PlacesContext.Provider value={places}>{children}</PlacesContext.Provider>;
}

// By the view the screen holds, read and never asked for here.
export function ViewPlaces({ children }: { children: ReactNode }) {
  const { data } = useQuery<AttentionView>({ queryKey: VIEW_QUERY_KEY, enabled: false });
  const places = useMemo(() => ({ hosts: data?.hosts ?? {} }), [data?.hosts]);
  return <PlacesProvider places={places}>{children}</PlacesProvider>;
}
