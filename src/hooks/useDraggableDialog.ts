import { useRef, useState } from 'react';
import type React from 'react';

/** Lets a dialog be dragged by its title bar, so it never has to cover the artwork it changes. */
export function useDraggableDialog(enabled = true) {
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const grab = useRef<{ x: number; y: number } | null>(null);

  const release = () => {
    grab.current = null;
  };

  const handleProps = enabled
    ? {
        onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
          if ((e.target as HTMLElement).closest('button, input, select, textarea')) return;
          grab.current = { x: e.clientX - offset.x, y: e.clientY - offset.y };
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // Synthetic pointers can't be captured
          }
        },
        onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
          if (!grab.current) return;
          setOffset({ x: e.clientX - grab.current.x, y: e.clientY - grab.current.y });
        },
        onPointerUp: release,
        onPointerCancel: release,
      }
    : {};

  return {
    handleProps,
    dialogStyle: enabled ? { transform: `translate(${offset.x}px, ${offset.y}px)` } : undefined,
  };
}
