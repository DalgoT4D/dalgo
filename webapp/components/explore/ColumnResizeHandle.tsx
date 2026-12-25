'use client';
import { useRef } from 'react';
interface Props {
  label: string;
  width: number;
  min?: number;
  onResize: (width?: number) => void;
}
export function ColumnResizeHandle({ label, width, min = 100, onResize }: Props) {
  const start = useRef<{ x: number; width: number } | null>(null);
  const max = Math.max(1200, width);
  const resize = (value: number) => onResize(Math.max(min, Math.min(max, Math.round(value))));
  return (
    <span
      role="separator"
      aria-orientation="vertical"
      aria-label={'Resize ' + label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(width)}
      title="Drag to resize · Double-click to reset"
      tabIndex={0}
      className="absolute inset-y-0 right-0 z-10 flex w-2 cursor-col-resize touch-none select-none items-center justify-center rounded-sm after:h-5 after:w-0.5 after:rounded-full after:bg-primary/35 hover:bg-primary/15 hover:after:bg-teal-700 focus-visible:outline-2 focus-visible:outline-primary active:bg-primary/20"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onResize();
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        start.current = { x: e.clientX, width };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (start.current && e.currentTarget.hasPointerCapture(e.pointerId))
          resize(start.current.width + e.clientX - start.current.x);
      }}
      onLostPointerCapture={() => {
        start.current = null;
      }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          e.stopPropagation();
          resize(width + (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 40 : 10));
        } else if (e.key === 'Enter') {
          e.preventDefault();
          onResize();
        }
      }}
    />
  );
}
