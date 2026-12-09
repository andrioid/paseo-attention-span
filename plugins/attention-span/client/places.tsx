import { useQuery } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import type { AttentionView } from "../shared/attention";
import { type Places, placesOf } from "../shared/places";
import { VIEW_QUERY_KEY } from "./view-query";

// The hosts listed and what tells them apart, for what's said of an item where no view is at hand [ATT-05].
const PlacesContext = createContext<Places>(placesOf(undefined));
export const usePlaces = () => useContext(PlacesContext);

export function PlacesProvider({ places, children }: { places: Places; children: ReactNode }) {
  return <PlacesContext.Provider value={places}>{children}</PlacesContext.Provider>;
}

// By the view the screen holds, read and never asked for here.
export function ViewPlaces({ children }: { children: ReactNode }) {
  const { data } = useQuery<AttentionView>({ queryKey: VIEW_QUERY_KEY, enabled: false });
  const places = useMemo(() => placesOf(data), [data]);
  return <PlacesProvider places={places}>{children}</PlacesProvider>;
}
