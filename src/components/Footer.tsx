import React from 'react';

interface FooterProps {
  onNavigate: (path: string) => void;
}

export const Footer: React.FC<FooterProps> = ({ onNavigate }) => {
  const go = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    e.preventDefault();
    onNavigate(path);
  };

  return (
    <footer className="border-t border-slate-200 bg-white">
      <div className="mx-auto flex max-w-6xl flex-col gap-6 px-6 py-10 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <a
            href="/"
            onClick={(e) => go(e, '/')}
            className="font-display text-base font-bold tracking-tight text-slate-900"
          >
            Meshline
          </a>
          <p className="text-xs text-slate-500">
            Cloudflare Workers · Durable Objects · Go WebAssembly · STUN-only P2P WebRTC
          </p>
        </div>

        <nav
          aria-label="Footer navigation"
          className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-slate-600"
        >
          <a
            href="/"
            onClick={(e) => go(e, '/')}
            className="whitespace-nowrap transition-colors hover:text-slate-950"
          >
            Overview
          </a>
          <a
            href="/architecture"
            onClick={(e) => go(e, '/architecture')}
            className="whitespace-nowrap transition-colors hover:text-slate-950"
          >
            Architecture
          </a>
          <a
            href="/architecture#hybrid-mesh"
            onClick={(e) => go(e, '/architecture#hybrid-mesh')}
            className="whitespace-nowrap transition-colors hover:text-slate-950"
          >
            Hybrid Mesh
          </a>
          <a
            href="/architecture#skeleton"
            onClick={(e) => go(e, '/architecture#skeleton')}
            className="whitespace-nowrap transition-colors hover:text-slate-950"
          >
            Project Layout
          </a>
        </nav>
      </div>
    </footer>
  );
};
