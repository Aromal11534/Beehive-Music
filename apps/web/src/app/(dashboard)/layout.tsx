'use client';

import { useAuth } from '@/context/AuthContext';
import { useRouter, usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { BrandMark, Icon, RadioLiveIcon, type IconName } from '@/components/icons';
import { getApiBase } from '@/lib/api';
import { prefetchApi } from '@/lib/cache';
import { TopSearchBar } from '@/components/TopSearchBar';
import { GuildProvider } from '@/context/GuildContext';
import { PlayerProvider, usePlayer } from '@/context/PlayerContext';
import { GlobalPlayer } from '@/components/GlobalPlayer';

const NAV_PREFETCH_PATHS: Record<string, string> = {
  '/playground': '/stats/playground',
  '/playlists': '/playlists',
  '/favorites': '/favorites',
  '/24x7': '/playlists',
  '/history': '/history?limit=50',
  '/servers': '/guilds/my',
  '/admin': '/users?page=1&page_size=50',
};

const navigationTop: Array<{ name: string; href: string; icon: IconName }> = [
  { name: 'Playground', href: '/playground', icon: 'activity' },
  { name: 'Now Playing', href: '/', icon: 'music' },
  { name: 'Playlists', href: '/playlists', icon: 'disc' },
  { name: 'Favorites', href: '/favorites', icon: 'star' },
  { name: 'Queue', href: '/queue', icon: 'queue' },
  { name: '24x7 Music', href: '/24x7', icon: 'radio' },
  { name: 'History', href: '/history', icon: 'clock' },
  { name: 'Servers', href: '/servers', icon: 'server' },
];

const adminNav: Array<{ name: string; href: string; icon: IconName }> = [
  { name: 'Admin', href: '/admin', icon: 'shield' },
];

const navigationBottom: Array<{ name: string; href: string; icon: IconName }> = [
  { name: 'Settings', href: '/settings', icon: 'settings' },
];

function SidebarNav({
  allNav,
  pathname,
  onNavigate,
}: {
  allNav: Array<{ name: string; href: string; icon: IconName }>;
  pathname: string;
  onNavigate: () => void;
}) {
  const { state } = usePlayer();
  const is24x7Live = Boolean(state?.loop_mode === 'queue' && (state?.is_playing || state?.current_track));

  return (
    <nav className="flex-1 overflow-y-auto p-4 space-y-1">
      {allNav.map((item) => {
        const isActive = pathname === item.href;
        const showLiveRadio = item.href === '/24x7' && is24x7Live;
        return (
          <Link
            key={item.href}
            href={item.href}
            onMouseEnter={() => {
              const apiPath = NAV_PREFETCH_PATHS[item.href];
              if (apiPath) prefetchApi(apiPath);
            }}
            onFocus={() => {
              const apiPath = NAV_PREFETCH_PATHS[item.href];
              if (apiPath) prefetchApi(apiPath);
            }}
            onClick={onNavigate}
            className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-all duration-200 ${
              isActive
                ? 'bg-amber-500/15 text-amber-400 shadow-sm'
                : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/50'
            }`}
          >
            {showLiveRadio ? (
              <RadioLiveIcon className="h-5 w-5 text-white shrink-0" />
            ) : (
              <Icon name={item.icon} className="h-5 w-5 shrink-0" />
            )}
            {item.name}
          </Link>
        );
      })}
    </nav>
  );
}

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const { user, isLoading, isAuthenticated, logout } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const [sidebarOpen, setSidebarOpen] = useState(false);

  const [splashVisible, setSplashVisible] = useState(true);
  const [splashFading, setSplashFading] = useState(false);

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      router.push('/login');
    } else if (!isLoading && isAuthenticated) {
      // Keep the splash screen for 1.5 seconds to let images and content load
      const fadeTimer = setTimeout(() => setSplashFading(true), 1500);
      const removeTimer = setTimeout(() => setSplashVisible(false), 2000);
      return () => { clearTimeout(fadeTimer); clearTimeout(removeTimer); };
    }
  }, [isLoading, isAuthenticated, router]);

  if (!isAuthenticated && !isLoading) return null;

  const allNav = [...navigationTop, ...(user?.is_admin ? adminNav : []), ...navigationBottom];
  const avatarFilename = user?.avatar_path ? user.avatar_path.split(/[/\\]/).pop() : null;
  const avatarUrl = avatarFilename ? `${getApiBase()}/avatars/${avatarFilename}` : null;

  return (
    <GuildProvider>
      <PlayerProvider>
        {/* Splash Screen Overlay */}
        {splashVisible && (
          <div className={`fixed inset-0 z-[100] bg-zinc-950 flex flex-col items-center justify-center transition-opacity duration-500 overflow-hidden ${splashFading ? 'opacity-0 pointer-events-none' : 'opacity-100'}`}>
            <div className="absolute inset-0 bg-gradient-to-br from-amber-500/10 via-zinc-950 to-zinc-950 pointer-events-none"></div>
            <div className="absolute inset-0 bg-[radial-gradient(circle_at_top_left,_rgba(245,158,11,0.15),_transparent_40%),radial-gradient(circle_at_bottom_right,_rgba(245,158,11,0.05),_transparent_40%)] pointer-events-none"></div>
            <div className="absolute top-1/4 left-1/4 w-96 h-96 bg-amber-500/10 rounded-full blur-3xl pointer-events-none"></div>

            <div className="relative z-10 flex flex-col items-center text-center max-w-lg">
              <div className="relative">
                <BrandMark className="w-24 h-24 rounded-[2rem] mb-8 shadow-2xl shadow-amber-500/30" />
                <div className="absolute inset-0 w-24 h-24 rounded-[2rem] shadow-[0_0_40px_rgba(245,158,11,0.5)] animate-ping opacity-20"></div>
              </div>
              <h1 className="text-5xl font-semibold text-white tracking-tight mb-4">Beehive Music</h1>
              <p className="text-lg text-amber-500/80 font-medium animate-pulse">
                Warming up the servers...
              </p>
            </div>
          </div>
        )}

        {/* Main Application */}
        {(!isLoading && isAuthenticated) && (
          <div className="h-screen bg-zinc-950 flex overflow-hidden">
          {/* Sidebar */}
        <aside className={`fixed inset-y-0 left-0 z-[60] w-64 bg-zinc-900/95 backdrop-blur-xl border-r border-zinc-800/50 flex flex-col transform transition-transform duration-300 lg:z-40 lg:translate-x-0 lg:static lg:pb-[82px] ${sidebarOpen ? 'translate-x-0' : '-translate-x-full'}`}>
          {/* Logo */}
          <div className="h-16 shrink-0 flex items-center gap-3 px-6 border-b border-zinc-800/50">
            <BrandMark className="w-9 h-9" />
            <span className="text-lg font-semibold text-zinc-100">Beehive Music</span>
          </div>

          {/* Nav items */}
          <SidebarNav
            allNav={allNav}
            pathname={pathname}
            onNavigate={() => setSidebarOpen(false)}
          />
        </aside>

        {/* Mobile overlay */}
        {sidebarOpen && (
          <div className="fixed inset-0 bg-black/50 z-40 lg:hidden" onClick={() => setSidebarOpen(false)} />
        )}

        {/* Main content */}
        <div className="flex-1 flex flex-col h-screen min-w-0">
          {/* Header */}
          <header className="h-16 shrink-0 border-b border-zinc-800/50 flex items-center justify-between gap-4 px-6 bg-zinc-900/50 backdrop-blur-sm sticky top-0 z-30">
            <div className="flex items-center flex-1 min-w-0">
              <button
                onClick={() => setSidebarOpen(true)}
                className="lg:hidden text-zinc-400 hover:text-zinc-200 transition mr-3 shrink-0"
              >
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
                </svg>
              </button>
              <div className="flex-1 max-w-[960px] hidden sm:block pr-4 min-w-0">
                <TopSearchBar />
              </div>
            </div>
            <div className="flex items-center gap-3 shrink-0 ml-auto">
              <div className="w-8 h-8 rounded-full bg-zinc-800 flex items-center justify-center text-amber-400 text-xs font-semibold overflow-hidden shrink-0">
                {avatarUrl ? (
                  <Image src={avatarUrl} alt="Avatar" width={32} height={32} unoptimized className="w-full h-full object-cover" />
                ) : (
                  user?.display_name?.[0]?.toUpperCase() || '?'
                )}
              </div>
              <div className="hidden sm:block min-w-0 leading-tight">
                <p className="text-sm font-medium text-zinc-200 truncate max-w-[140px]">{user?.display_name}</p>
                <p className="text-[11px] text-zinc-500 truncate max-w-[140px]">@{user?.username}</p>
              </div>
              <button
                type="button"
                onClick={logout}
                title="Sign Out"
                aria-label="Sign Out"
                className="p-2 text-zinc-400 hover:text-red-400 hover:bg-red-500/10 border border-zinc-700/50 rounded-lg transition shrink-0"
              >
                <Icon name="log-out" className="h-4 w-4" />
              </button>
            </div>
          </header>

          {/* Mobile Search Bar (visible only on small screens below the header) */}
          <div className="sm:hidden px-4 py-2 bg-zinc-900/50 border-b border-zinc-800/50">
            <TopSearchBar />
          </div>

          {/* Page content */}
          <main className="flex-1 p-6 pb-28 min-h-0 overflow-y-auto animate-fade-in flex flex-col relative">
            {children}
          </main>
        </div>
        
        <GlobalPlayer />
      </div>
      )}
      </PlayerProvider>
    </GuildProvider>
  );
}
