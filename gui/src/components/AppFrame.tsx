import type { ReactNode } from 'react';
import { useEngineStatus } from '../lib/engine';
import type { AppTheme } from '../lib/theme';
import type { AppInfo, Route } from '../types';
import { ChatSidebar } from './ChatSidebar';
import { GlobalNav } from './GlobalNav';
import { ToastStack } from './ToastStack';

/**
 * App frame (Muse, group-chat upgrade).
 *
 * Layout: global nav rail | session list (chat routes only) | main.
 * The old topbar is gone — navigation, engine status, theme, settings and
 * help all live in the rail. The Agent HUD capsule lives inside the rail
 * (see GlobalNav); legacy task pages stay on their routes.
 *
 * 2026-11-25 motion pass: the page body is keyed by route so a route change
 * re-runs the 200ms opacity fade (`.content__route`), and the toast stack is
 * mounted once here, above every page.
 */
export function AppFrame({
  route,
  mode,
  onToggleTheme,
  appInfo,
  children,
}: {
  route: Route;
  mode: AppTheme;
  onToggleTheme: () => void;
  appInfo: AppInfo;
  children: ReactNode;
}) {
  const { status } = useEngineStatus(5_000);

  const isChatRoute = route.name === 'chats' || route.name === 'chat';

  // Keying by route (and id) is what restarts the fade; the pages themselves
  // already treat a route change as a remount.
  const routeKey = `${route.name}:${'id' in route ? route.id : ''}`;

  return (
    <div className={`app${isChatRoute ? ' app--chat' : ''}`}>
      <GlobalNav
        route={route}
        mode={mode}
        onToggleTheme={onToggleTheme}
        appInfo={appInfo}
        engine={status}
      />

      {isChatRoute && <ChatSidebar route={route} />}

      <main className="main">
        <div className={`content${isChatRoute ? ' content--chat' : ''}`}>
          <div className="content__route" key={routeKey}>
            {children}
          </div>
        </div>
      </main>

      <ToastStack />
    </div>
  );
}
