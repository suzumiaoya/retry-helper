import React, { useEffect } from 'react';
import { useAppStore } from '@/store/useAppStore';
import { AppShell } from '@/ui/layout/AppShell';

export function App() {
  const hydrated = useAppStore((s) => s.hydrated);
  const uiPreferences = useAppStore((s) => s.uiPreferences);
  const hydrateFromStorage = useAppStore((s) => s.hydrateFromStorage);
  const refreshOverdueTasks = useAppStore((s) => s.refreshOverdueTasks);

  // Sync Liquid Glass theme, high-contrast style & wallpaper mode attributes to <html>
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = uiPreferences.theme;
    root.dataset.style = uiPreferences.visualStyle;
    root.dataset.wallpaper = uiPreferences.wallpaperMode ?? 'clean';
  }, [
    uiPreferences.theme,
    uiPreferences.visualStyle,
    uiPreferences.wallpaperMode,
  ]);

  // Hydrate (Tauri async storage / Web verification) and refresh overdue tasks on mount
  useEffect(() => {
    let active = true;
    const init = async () => {
      if (!hydrated) {
        await hydrateFromStorage();
      }
      if (active) {
        refreshOverdueTasks();
      }
    };
    void init();
    return () => {
      active = false;
    };
  }, [hydrated, hydrateFromStorage, refreshOverdueTasks]);

  return <AppShell />;
}

export default App;
