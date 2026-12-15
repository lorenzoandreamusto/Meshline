import { useCallback, useEffect, useState } from 'react';
import { ArchitecturePage } from './components/ArchitecturePage';
import { CallRoom } from './components/CallRoom';
import { Footer } from './components/Footer';
import { LandingPage } from './components/LandingPage';
import { TopBar } from './components/TopBar';
import {
  buildRoomPath,
  extractKeyFromHash,
  generateFragmentKey,
  generateRoomId,
  isValidRoomId,
} from './mesh/roomUrl';

const DISPLAY_NAME_STORAGE_KEY = 'meshline.displayName';

interface RouteState {
  pathname: string;
  hash: string;
}

function readLocation(): RouteState {
  return {
    pathname: window.location.pathname || '/',
    hash: window.location.hash || '',
  };
}

export default function App() {
  const [route, setRoute] = useState<RouteState>(() => readLocation());
  const [displayName, setDisplayName] = useState<string>(() => {
    try {
      return localStorage.getItem(DISPLAY_NAME_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });

  const handleDisplayNameChange = useCallback((value: string) => {
    setDisplayName(value);
    try {
      localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, value);
    } catch {
      // Ignore storage quota / privacy mode restrictions
    }
  }, []);

  const navigate = useCallback((targetPath: string) => {
    const [rawPath, hashPart] = targetPath.split('#');
    const pathname = rawPath || '/';
    const hash = hashPart ? `#${hashPart}` : '';
    window.history.pushState({}, '', `${pathname}${hash}`);
    setRoute({ pathname, hash });

    if (hashPart && !pathname.startsWith('/r/')) {
      setTimeout(() => {
        const el = document.getElementById(hashPart);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 40);
    } else {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  }, []);

  const handleCreateRoom = useCallback(() => {
    const roomId = generateRoomId();
    const fragmentKey = generateFragmentKey();
    navigate(buildRoomPath(roomId, fragmentKey));
  }, [navigate]);

  const handleJoinRoom = useCallback(
    (roomId: string, fragmentKey: string | null) => {
      navigate(buildRoomPath(roomId, fragmentKey));
    },
    [navigate]
  );

  useEffect(() => {
    const onPopState = () => {
      setRoute(readLocation());
    };
    window.addEventListener('popstate', onPopState);
    window.addEventListener('hashchange', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('hashchange', onPopState);
    };
  }, []);

  // Support ?autostart=1 to jump directly into an instant room
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('autostart') === '1' && route.pathname === '/') {
      handleCreateRoom();
    }
  }, [handleCreateRoom, route.pathname]);

  // Active call room route: /r/:roomId#k=...
  const roomMatch = route.pathname.match(/^\/r\/([a-zA-Z0-9-]{4,32})\/?$/);
  if (roomMatch && isValidRoomId(roomMatch[1])) {
    const roomId = roomMatch[1].toLowerCase();
    const fragmentKey = extractKeyFromHash(route.hash);
    const skipLobby = new URLSearchParams(window.location.search).get('autostart') === '1';
    return (
      <CallRoom
        roomId={roomId}
        fragmentKey={fragmentKey}
        displayName={displayName}
        onDisplayNameChange={handleDisplayNameChange}
        skipLobby={skipLobby}
        onLeave={() => navigate('/')}
      />
    );
  }

  const isArchitecture = route.pathname === '/architecture' || route.pathname === '/architecture/';

  return (
    <div className="flex min-h-screen flex-col bg-[#FAFAFB] text-[#0F172A]">
      <TopBar
        currentPath={route.pathname}
        onNavigate={navigate}
        onStartInstantCall={handleCreateRoom}
      />

      <div className="flex-1">
        {isArchitecture ? (
          <ArchitecturePage onStartInstantCall={handleCreateRoom} />
        ) : (
          <LandingPage
            displayName={displayName}
            onDisplayNameChange={handleDisplayNameChange}
            onCreateRoom={handleCreateRoom}
            onJoinRoom={handleJoinRoom}
            onNavigate={navigate}
          />
        )}
      </div>

      <Footer onNavigate={navigate} />
    </div>
  );
}
