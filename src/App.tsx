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
  search: string;
  hash: string;
}

function readLocation(): RouteState {
  return {
    pathname: window.location.pathname || '/',
    search: window.location.search || '',
    hash: window.location.hash || '',
  };
}

export default function App() {
  const [route, setRoute] = useState<RouteState>(() => readLocation());
  const [autoStartedRoomId, setAutoStartedRoomId] = useState<string | null>(null);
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
    const [pathAndQuery, hashPart] = targetPath.split('#');
    const [rawPath, queryPart] = (pathAndQuery || '/').split('?');
    const pathname = rawPath || '/';
    const search = queryPart ? `?${queryPart}` : '';
    const hash = hashPart ? `#${hashPart}` : '';
    window.history.pushState({}, '', `${pathname}${search}${hash}`);
    setRoute({ pathname, search, hash });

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

  const createRoom = useCallback(
    (autoStart: boolean) => {
      const roomId = generateRoomId();
      const fragmentKey = generateFragmentKey();
      setAutoStartedRoomId(autoStart ? roomId : null);
      navigate(buildRoomPath(roomId, fragmentKey));
    },
    [navigate]
  );

  const handleCreateRoom = useCallback(() => {
    createRoom(false);
  }, [createRoom]);

  const handleJoinRoom = useCallback(
    (roomId: string, fragmentKey: string | null) => {
      setAutoStartedRoomId(null);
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

  // Support ?autostart=1 to jump directly into an instant room without showing the lobby
  useEffect(() => {
    const params = new URLSearchParams(route.search);
    if (params.get('autostart') === '1' && route.pathname === '/') {
      createRoom(true);
    }
  }, [createRoom, route.pathname, route.search]);

  // Active call room route: /r/:roomId#k=...
  const roomMatch = route.pathname.match(/^\/r\/([a-zA-Z0-9-]{4,32})\/?$/);
  if (roomMatch && isValidRoomId(roomMatch[1])) {
    const roomId = roomMatch[1].toLowerCase();
    const fragmentKey = extractKeyFromHash(route.hash);
    const skipLobby =
      autoStartedRoomId === roomId ||
      new URLSearchParams(route.search).get('autostart') === '1';
    return (
      <CallRoom
        key={roomId}
        roomId={roomId}
        fragmentKey={fragmentKey}
        displayName={displayName}
        onDisplayNameChange={handleDisplayNameChange}
        skipLobby={skipLobby}
        onLeave={() => {
          setAutoStartedRoomId(null);
          navigate('/');
        }}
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
