import React from 'react';

interface TopBarProps {
  currentPath: string;
  onNavigate: (path: string) => void;
  onStartInstantCall: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  currentPath,
  onNavigate,
  onStartInstantCall,
}) => {
  const handleLinkClick = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    e.preventDefault();
    onNavigate(path);
  };

  const isHome = currentPath === '/';
  const isArchitecture = currentPath.startsWith('/architecture');

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-[#FAFAFB]/95 backdrop-blur-sm">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-8 px-6">
        {/* Zone 1: Single text wordmark */}
        <a
          href="/"
          onClick={(e) => handleLinkClick(e, '/')}
          className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#1D4ED8]"
        >
          Meshline
        </a>

        {/* Zone 2: Concise single-line navigation links */}
        <nav
          aria-label="Primary navigation"
          className="flex items-center gap-5 md:gap-7 text-sm font-medium text-slate-600"
        >
          <a
            href="/"
            onClick={(e) => handleLinkClick(e, '/')}
            className={`hidden md:inline whitespace-nowrap shrink-0 transition-colors hover:text-slate-950 ${
              isHome ? 'text-slate-950 underline decoration-slate-900 underline-offset-8' : ''
            }`}
          >
            Overview
          </a>
          <a
            href="/architecture"
            onClick={(e) => handleLinkClick(e, '/architecture')}
            className={`whitespace-nowrap shrink-0 transition-colors hover:text-slate-950 ${
              isArchitecture ? 'text-slate-950 underline decoration-slate-900 underline-offset-8' : ''
            }`}
          >
            Architecture
          </a>
          <a
            href="/architecture#hybrid-mesh"
            onClick={(e) => handleLinkClick(e, '/architecture#hybrid-mesh')}
            className="hidden md:inline whitespace-nowrap shrink-0 transition-colors hover:text-slate-950"
          >
            Hybrid Mesh
          </a>
          <a
            href="/architecture#skeleton"
            onClick={(e) => handleLinkClick(e, '/architecture#skeleton')}
            className="hidden md:inline whitespace-nowrap shrink-0 transition-colors hover:text-slate-950"
          >
            Project Layout
          </a>
        </nav>

        {/* Zone 3: Single primary action */}
        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={onStartInstantCall}
            className="h-10 rounded-lg bg-[#0F172A] px-4 text-sm font-medium text-white whitespace-nowrap shrink-0 transition-colors hover:bg-[#1D4ED8] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1D4ED8] cursor-pointer"
          >
            Start a Call
          </button>
        </div>
      </div>
    </header>
  );
};
