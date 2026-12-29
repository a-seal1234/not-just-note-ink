import { RefObject, useEffect } from 'react';

/**
 * Lets touch and pen drag the tabs of a strip instead of scrolling it. A strip with more tabs than
 * fit still scrolls along its axis; its tabs are then pulled out across it.
 * `tabsKey` changes when the strip is created again or gets other tabs.
 */
export function useTabStripTouchAction(
  ref: RefObject<HTMLElement | null>,
  axis: 'x' | 'y',
  tabsKey: string
) {
  useEffect(() => {
    const strip = ref.current;
    if (!strip) return;
    const update = () => {
      const overflows =
        axis === 'x'
          ? strip.scrollWidth > strip.clientWidth
          : strip.scrollHeight > strip.clientHeight;
      // A single tab that is a little too wide has nothing to scroll to
      const scrolls = overflows && strip.childElementCount > 1;
      strip.style.touchAction = scrolls ? `pan-${axis}` : 'none';
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(strip);
    for (const tab of Array.from(strip.children)) observer.observe(tab);
    return () => observer.disconnect();
  }, [ref, axis, tabsKey]);
}
