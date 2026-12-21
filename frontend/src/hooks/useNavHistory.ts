import { useEffect, useRef } from 'react';

export interface NavLayerEntry {
  id: string;
  active: boolean;
  onBack: () => void;
}

/**
 * Deterministic Hierarchical Back Navigation Hook
 * Supports mobile edge swipe-back, PC right-click-left-drag, and browser Back button.
 * Pass layers ordered BOTTOM-MOST -> TOP-MOST.
 * Uses activeKey + poppedByBrowserRef Set to prevent any double-pop race when closing overlays
 * (e.g., closing Lightbox via mobile swipe-back stays strictly on Work Detail!).
 */
export function useNavHistory(layers: NavLayerEntry[]) {
  const stackRef = useRef<string[]>([]);
  const poppedByBrowserRef = useRef<Set<string>>(new Set());
  const ignorePopRef = useRef(0);
  const layersRef = useRef(layers);
  layersRef.current = layers;

  const activeIds = layers.filter(l => l.active).map(l => l.id);
  const activeKey = activeIds.join('|');

  useEffect(() => {
    const stack = stackRef.current;
    const currentSet = new Set(activeIds);

    // 1. Remove layers that became inactive
    for (let i = stack.length - 1; i >= 0; i--) {
      const id = stack[i];
      if (!currentSet.has(id)) {
        stack.splice(i, 1);
        if (poppedByBrowserRef.current.has(id)) {
          // Browser already popped this history entry via popstate; do NOT call history.back() again
          poppedByBrowserRef.current.delete(id);
        } else {
          // Closed programmatically (e.g., close button); sync browser history back 1 step
          ignorePopRef.current += 1;
          try {
            window.history.back();
          } catch {
            ignorePopRef.current = Math.max(0, ignorePopRef.current - 1);
          }
        }
      }
    }

    // 2. Push newly active layers in bottom-to-top order
    for (const id of activeIds) {
      if (!stack.includes(id)) {
        poppedByBrowserRef.current.delete(id);
        stack.push(id);
        try {
          window.history.pushState({ efLayer: id, efDepth: stack.length }, '');
        } catch {}
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey]);

  useEffect(() => {
    const onPopState = () => {
      if (ignorePopRef.current > 0) {
        ignorePopRef.current -= 1;
        return;
      }
      const currentLayers = layersRef.current;
      for (let i = currentLayers.length - 1; i >= 0; i--) {
        if (currentLayers[i].active) {
          const target = currentLayers[i];
          poppedByBrowserRef.current.add(target.id);
          target.onBack();
          return;
        }
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
}
