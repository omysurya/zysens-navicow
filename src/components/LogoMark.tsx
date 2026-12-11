export function LogoMark({ size = 28 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <rect width="64" height="64" rx="14" fill="url(#nc-bg)" />
      <path d="M18 24 L13 12 L21 17 L24 22 Z" fill="#c98a5b" />
      <path d="M46 24 L51 12 L43 17 L40 22 Z" fill="#c98a5b" />
      <ellipse cx="32" cy="21" rx="15" ry="7" fill="#eceae4" />
      <path d="M17 21 v20 c0 4 6.7 7 15 7 s15 -3 15 -7 V21" fill="#eceae4" />
      <path
        d="M17 28 c0 4 6.7 7 15 7 s15 -3 15 -7 v6 c0 4 -6.7 7 -15 7 s-15 -3 -15 -7 z"
        fill="#b37345"
      />
      <ellipse cx="27" cy="46" rx="2.6" ry="3.2" fill="#eceae4" />
      <ellipse cx="37" cy="46" rx="2.6" ry="3.2" fill="#eceae4" />
      <defs>
        <linearGradient id="nc-bg" x1="0" y1="0" x2="64" y2="64">
          <stop stopColor="#1c1e23" />
          <stop offset="1" stopColor="#2b2723" />
        </linearGradient>
      </defs>
    </svg>
  );
}
