import { createContext, useContext, useEffect, useId } from "react";

// Something I have open from a chat footer, a sheet, a confirmation or a chooser, keeps the footer while its session works
// until I close it, so a turn starting doesn't throw away what I was doing [SES-12]. Elsewhere it holds nothing.
export const HoldContext = createContext<(id: string, open: boolean) => void>(() => {});

export function useHold(open: boolean) {
  const hold = useContext(HoldContext);
  const id = useId();
  useEffect(() => {
    hold(id, open);
    return () => hold(id, false);
  }, [hold, id, open]);
}
