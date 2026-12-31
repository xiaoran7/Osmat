import { useCallback, useEffect, useRef, useState } from 'react';

export interface RemoteFindTargetItem {
  itemId: string;
  nonce: number;
}

export function usePendingRemoteFind(
  activeKey: string,
  setFindInChatOpen: (open: boolean) => void,
  setFindInChatQuery: (query: string) => void,
) {
  const pendingFind = useRef<{ key: string; query: string; itemId?: string } | null>(null);
  const [target, setTarget] = useState<(RemoteFindTargetItem & { key: string }) | null>(null);
  const setOpenRef = useRef(setFindInChatOpen);
  const setQueryRef = useRef(setFindInChatQuery);
  setOpenRef.current = setFindInChatOpen;
  setQueryRef.current = setFindInChatQuery;

  useEffect(() => {
    const next = pendingFind.current;
    pendingFind.current = null;
    if (next && next.key === activeKey) {
      setQueryRef.current(next.query);
      setOpenRef.current(true);
      setTarget((prev) => (next.itemId ? { key: next.key, itemId: next.itemId, nonce: (prev?.nonce ?? 0) + 1 } : null));
    } else {
      setOpenRef.current(false);
      setTarget(null);
    }
  }, [activeKey]);

  const requestRemoteFind = useCallback(
    (runnerId: string, hubSessionId: string, query: string, itemId?: string) => {
      const key = `ah:${runnerId}::${hubSessionId}`;
      if (key !== activeKey) {
        pendingFind.current = { key, query, itemId };
        return;
      }
      setQueryRef.current(query);
      setOpenRef.current(true);
      setTarget((prev) => (itemId ? { key, itemId, nonce: (prev?.nonce ?? 0) + 1 } : null));
    },
    [activeKey],
  );

  return {
    findInChatTarget: target && target.key === activeKey ? target : null,
    requestRemoteFind,
  };
}
