import React, { useEffect, useRef, useState } from 'react';
import { Trash2, Download } from 'lucide-react';

export interface WhiteboardStroke {
  id?: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  color: string;
  width: number;
}

interface WhiteboardPanelProps {
  strokes: WhiteboardStroke[];
  onLocalStroke: (stroke: WhiteboardStroke) => void;
  onClearBoard: () => void;
}

const INK_COLORS = [
  { label: 'White', value: '#F8FAFC' },
  { label: 'Cobalt', value: '#60A5FA' },
  { label: 'Emerald', value: '#34D399' },
  { label: 'Amber', value: '#FBBF24' },
];

export const WhiteboardPanel: React.FC<WhiteboardPanelProps> = ({
  strokes,
  onLocalStroke,
  onClearBoard,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);
  const strokeSeqRef = useRef(0);
  const [color, setColor] = useState(INK_COLORS[0].value);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.fillStyle = '#0B1120';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Subtle drafting grid
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
    ctx.lineWidth = 1;
    for (let x = 32; x < canvas.width; x += 32) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, canvas.height);
      ctx.stroke();
    }
    for (let y = 32; y < canvas.height; y += 32) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(canvas.width, y);
      ctx.stroke();
    }

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of strokes) {
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width;
      ctx.beginPath();
      ctx.moveTo(s.x0 * canvas.width, s.y0 * canvas.height);
      ctx.lineTo(s.x1 * canvas.width, s.y1 * canvas.height);
      ctx.stroke();
    }
  }, [strokes]);

  const getNormalizedPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    drawingRef.current = true;
    lastPointRef.current = getNormalizedPoint(e);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || !lastPointRef.current) return;
    const next = getNormalizedPoint(e);
    const prev = lastPointRef.current;
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    if (dx * dx + dy * dy < 0.00004) return;

    strokeSeqRef.current += 1;
    onLocalStroke({
      id: `wb_${Date.now()}_${strokeSeqRef.current}_${Math.random().toString(36).slice(2, 6)}`,
      x0: prev.x,
      y0: prev.y,
      x1: next.x,
      y1: next.y,
      color,
      width: 2.5,
    });
    lastPointRef.current = next;
  };

  const handlePointerUp = () => {
    drawingRef.current = false;
    lastPointRef.current = null;
  };

  const handleExportPng = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const url = canvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = url;
    a.download = `meshline-whiteboard-${Date.now()}.png`;
    a.click();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5" role="group" aria-label="Whiteboard ink color">
          {INK_COLORS.map((c) => (
            <button
              key={c.value}
              type="button"
              onClick={() => setColor(c.value)}
              aria-label={`Select ${c.label} ink`}
              aria-pressed={color === c.value}
              className={`h-6 w-6 rounded-full border-2 transition-transform cursor-pointer ${
                color === c.value ? 'scale-110 border-white' : 'border-[#243044]'
              }`}
              style={{ backgroundColor: c.value }}
            />
          ))}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleExportPng}
            aria-label="Export whiteboard PNG"
            className="inline-flex h-8 items-center gap-1 rounded-md border border-[#243044] bg-[#131A26] px-2.5 text-[11px] font-medium text-slate-200 hover:bg-[#1B2435] cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>PNG</span>
          </button>
          <button
            type="button"
            onClick={onClearBoard}
            aria-label="Clear whiteboard"
            className="inline-flex h-8 items-center gap-1 rounded-md border border-[#243044] bg-[#131A26] px-2.5 text-[11px] font-medium text-slate-200 hover:bg-[#1B2435] cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Clear</span>
          </button>
        </div>
      </div>

      <div className="mt-3 flex-1 overflow-hidden rounded-lg border border-[#243044] bg-[#0B1120]">
        <canvas
          ref={canvasRef}
          width={640}
          height={720}
          data-testid="p2p-whiteboard-canvas"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          className="h-full w-full touch-none cursor-crosshair"
        />
      </div>
      <p className="mt-2 text-[11px] text-slate-400">
        Draw directly on the board. Strokes sync peer-to-peer across active participants.
      </p>
    </div>
  );
};
