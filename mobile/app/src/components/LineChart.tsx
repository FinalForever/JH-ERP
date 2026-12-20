/** 轻量 SVG 折线图（不引入图表库）。 */
export interface ChartPoint { label: string; value: number }

export function niceMax(value: number): number {
  if (!(value > 0)) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const normalized = value / magnitude;
  const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return step * magnitude;
}

export function buildChartPath(points: ChartPoint[], width: number, height: number, max: number): string {
  if (points.length === 0) return '';
  const stepX = points.length > 1 ? width / (points.length - 1) : 0;
  return points.map((point, index) => {
    const x = Math.round(index * stepX * 10) / 10;
    const y = Math.round((height - (Math.max(0, point.value) / max) * height) * 10) / 10;
    return `${index === 0 ? 'M' : 'L'}${x},${y}`;
  }).join(' ');
}

function compact(value: number): string {
  if (value >= 10000) return `${(value / 10000).toFixed(value >= 100000 ? 0 : 1)}万`;
  return String(Math.round(value));
}

export function LineChart({ points, hide, color = 'var(--accent)' }: { points: ChartPoint[]; hide?: boolean; color?: string }) {
  const width = 320;
  const height = 140;
  const padLeft = 36;
  const padBottom = 22;
  const max = niceMax(Math.max(0, ...points.map((p) => p.value)));
  const path = buildChartPath(points, width - padLeft - 8, height - padBottom - 8, max);
  const labelEvery = points.length > 10 ? Math.ceil(points.length / 6) : 1;
  const stepX = points.length > 1 ? (width - padLeft - 8) / (points.length - 1) : 0;
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label="销售趋势图">
      <defs>
        <linearGradient id="jhArea" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" style={{ stopColor: color, stopOpacity: 0.25 }} />
          <stop offset="100%" style={{ stopColor: color, stopOpacity: 0 }} />
        </linearGradient>
      </defs>
      {[0, 0.5, 1].map((ratio) => {
        const y = 8 + (height - padBottom - 8) * (1 - ratio);
        return (
          <g key={ratio}>
            <line x1={padLeft} x2={width - 8} y1={y} y2={y} style={{ stroke: 'var(--line)' }} />
            <text x={padLeft - 4} y={y + 4} fontSize="10" textAnchor="end" style={{ fill: 'var(--text-3)' }}>{hide ? '*' : compact(max * ratio)}</text>
          </g>
        );
      })}
      <g transform={`translate(${padLeft},8)`}>
        {path ? <path d={`${path} L${(points.length - 1) * stepX},${height - padBottom - 8} L0,${height - padBottom - 8} Z`} style={{ fill: 'url(#jhArea)' }} /> : null}
        {path ? <path d={path} fill="none" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" style={{ stroke: color }} /> : null}
        {points.map((point, index) => (
          index % labelEvery === 0 || index === points.length - 1 ? (
            <text key={point.label} x={index * stepX} y={height - padBottom + 8} fontSize="10" textAnchor={index === points.length - 1 ? 'end' : index === 0 ? 'start' : 'middle'} style={{ fill: 'var(--text-3)' }}>{point.label}</text>
          ) : null
        ))}
      </g>
    </svg>
  );
}
