import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { useApp } from './AppContext';
import { useAuth } from './AuthContext';
import { useCall } from './CallContext';
import {
  fetchNotifications,
  fetchUnreadNotificationCount,
  markAllNotificationsRead as markAllNotificationsReadService,
  markNotificationReadById,
  subscribeToUserNotifications,
} from '../lib/notificationService';
import type { UserNotificationRecord } from '../types/database';
import {
  countUnreadNotifications,
  mergeNotificationsIdempotently,
  resolveNotificationRoute,
  shouldShowNotificationPopup,
} from '../utils/notificationUtils';

const PAGE_SIZE = 25;
const POPUP_TTL_MS = 6000;

interface NotificationContextValue {
  notifications: UserNotificationRecord[];
  unreadCount: number;
  loading: boolean;
  hasMore: boolean;
  error: string | null;
  schemaPending: boolean;
  popups: UserNotificationRecord[];
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  markRead: (id: string) => Promise<void>;
  markAllRead: () => Promise<void>;
  openNotification: (notification: UserNotificationRecord) => Promise<void>;
  dismissPopup: (id: string) => void;
}

const NotificationContext = createContext<NotificationContextValue | null>(null);

export function NotificationProvider({ children }: { children: React.ReactNode }) {
  const { user, configured } = useAuth();
  const { currentPath, navigate } = useApp();
  const { activeSession, incomingSession } = useCall();

  const [notifications, setNotifications] = useState<UserNotificationRecord[]>([]);
  const [serverUnreadCount, setServerUnreadCount] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(false);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [schemaPending, setSchemaPending] = useState<boolean>(false);
  const [popups, setPopups] = useState<UserNotificationRecord[]>([]);

  const channelRef = useRef<RealtimeChannel | null>(null);
  const seenPopupIdsRef = useRef<Set<string>>(new Set());
  const popupTimersRef = useRef<Map<string, number>>(new Map());
  const currentPathRef = useRef<string>(currentPath);
  const hasCallOverlayRef = useRef<boolean>(false);
  const userIdRef = useRef<string | null>(null);

  useEffect(() => {
    currentPathRef.current = currentPath;
  }, [currentPath]);

  useEffect(() => {
    hasCallOverlayRef.current = Boolean(activeSession || incomingSession);
  }, [activeSession, incomingSession]);

  useEffect(() => {
    userIdRef.current = user?.id ?? null;
  }, [user?.id]);

  const clearPopupTimers = useCallback(() => {
    if (typeof window === 'undefined') return;
    popupTimersRef.current.forEach((timerId) => window.clearTimeout(timerId));
    popupTimersRef.current.clear();
  }, []);

  const dismissPopup = useCallback((id: string) => {
    setPopups((prev) => prev.filter((p) => p.id !== id));
    const timer = popupTimersRef.current.get(id);
    if (timer !== undefined && typeof window !== 'undefined') {
      window.clearTimeout(timer);
      popupTimersRef.current.delete(id);
    }
  }, []);

  const enqueuePopup = useCallback(
    (notification: UserNotificationRecord) => {
      const search = typeof window !== 'undefined' ? window.location.search : '';
      const shouldShow = shouldShowNotificationPopup({
        notification,
        currentUserId: userIdRef.current,
        currentPath: currentPathRef.current,
        currentSearch: search,
        hasActiveCallOverlay: hasCallOverlayRef.current,
        seenIds: seenPopupIdsRef.current,
      });
      if (!shouldShow) return;

      seenPopupIdsRef.current.add(notification.id);
      setPopups((prev) => [notification, ...prev.filter((p) => p.id !== notification.id)].slice(0, 3));

      if (typeof window !== 'undefined') {
        const timer = window.setTimeout(() => {
          dismissPopup(notification.id);
        }, POPUP_TTL_MS);
        popupTimersRef.current.set(notification.id, timer);
      }
    },
    [dismissPopup]
  );

  const refresh = useCallback(async () => {
    if (!user || !configured) {
      setNotifications([]);
      setServerUnreadCount(0);
      setHasMore(false);
      setError(null);
      setSchemaPending(false);
      return;
    }
    setLoading(true);
    const [listRes, countRes] = await Promise.all([
      fetchNotifications({ limit: PAGE_SIZE, offset: 0 }),
      fetchUnreadNotificationCount(user.id),
    ]);
    setLoading(false);

    if (listRes.ok && listRes.data) {
      const items = listRes.data;
      setNotifications((prev) => mergeNotificationsIdempotently(prev, items));
      setHasMore(items.length === PAGE_SIZE);
      setError(null);
      setSchemaPending(false);
    } else if (listRes.code === 'schema_pending') {
      setSchemaPending(true);
      setError(listRes.error ?? null);
    } else if (listRes.code !== 'not_configured') {
      setError(listRes.error ?? null);
    }

    if (countRes.ok && typeof countRes.data === 'number') {
      setServerUnreadCount(countRes.data);
    }
  }, [user, configured]);

  const loadMore = useCallback(async () => {
    if (!user || !configured || loading) return;
    setLoading(true);
    const res = await fetchNotifications({ limit: PAGE_SIZE, offset: notifications.length });
    setLoading(false);
    if (res.ok && res.data) {
      const items = res.data;
      setNotifications((prev) => mergeNotificationsIdempotently(prev, items));
      setHasMore(items.length === PAGE_SIZE);
    }
  }, [user, configured, loading, notifications.length]);

  const markRead = useCallback(
    async (id: string) => {
      if (!user) return;
      const nowIso = new Date().toISOString();
      let decremented = false;
      setNotifications((prev) =>
        prev.map((n) => {
          if (n.id === id && !n.read_at) {
            decremented = true;
            return { ...n, read_at: nowIso };
          }
          return n;
        })
      );
      if (decremented) {
        setServerUnreadCount((c) => Math.max(0, c - 1));
      }
      dismissPopup(id);
      await markNotificationReadById(id);
    },
    [user, dismissPopup]
  );

  const markAllRead = useCallback(async () => {
    if (!user) return;
    const nowIso = new Date().toISOString();
    setNotifications((prev) => prev.map((n) => (n.read_at ? n : { ...n, read_at: nowIso })));
    setServerUnreadCount(0);
    setPopups([]);
    clearPopupTimers();
    await markAllNotificationsReadService(user.id);
  }, [user, clearPopupTimers]);

  const openNotification = useCallback(
    async (notification: UserNotificationRecord) => {
      if (!notification.read_at) {
        void markRead(notification.id);
      } else {
        dismissPopup(notification.id);
      }
      const route = resolveNotificationRoute(notification);
      navigate(route);
    },
    [markRead, dismissPopup, navigate]
  );

  // Initial load, realtime subscription, and account switch reset
  useEffect(() => {
    if (channelRef.current) {
      void channelRef.current.unsubscribe();
      channelRef.current = null;
    }

    if (!user || !configured) {
      clearPopupTimers();
      seenPopupIdsRef.current.clear();
      setPopups([]);
      setNotifications([]);
      setServerUnreadCount(0);
      setHasMore(false);
      setError(null);
      setSchemaPending(false);
      return;
    }

    seenPopupIdsRef.current.clear();
    void refresh();

    channelRef.current = subscribeToUserNotifications(user.id, {
      onInsert: (incoming) => {
        setNotifications((prev) => mergeNotificationsIdempotently(prev, [incoming]));
        if (!incoming.read_at) {
          setServerUnreadCount((c) => c + 1);
        }
        enqueuePopup(incoming);
      },
      onUpdate: (updated) => {
        setNotifications((prev) => {
          const prevItem = prev.find((n) => n.id === updated.id);
          if (prevItem && !prevItem.read_at && updated.read_at) {
            setServerUnreadCount((c) => Math.max(0, c - 1));
          }
          return mergeNotificationsIdempotently(prev, [updated]);
        });
        if (updated.read_at) {
          dismissPopup(updated.id);
        }
      },
      onStatusChange: (status) => {
        if (status === 'SUBSCRIBED') {
          void fetchUnreadNotificationCount(user.id).then((res) => {
            if (res.ok && typeof res.data === 'number') setServerUnreadCount(res.data);
          });
        }
      },
    });

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      if (channelRef.current) {
        void channelRef.current.unsubscribe();
        channelRef.current = null;
      }
      clearPopupTimers();
    };
  }, [user?.id, configured, refresh, enqueuePopup, dismissPopup, clearPopupTimers]);

  // Clear visible pop-ups immediately if an incoming/active call starts
  useEffect(() => {
    if (activeSession || incomingSession) {
      setPopups([]);
      clearPopupTimers();
    }
  }, [activeSession, incomingSession, clearPopupTimers]);

  const localUnread = useMemo(() => countUnreadNotifications(notifications), [notifications]);
  const unreadCount = Math.max(serverUnreadCount, localUnread);

  const value = useMemo<NotificationContextValue>(
    () => ({
      notifications,
      unreadCount,
      loading,
      hasMore,
      error,
      schemaPending,
      popups,
      refresh,
      loadMore,
      markRead,
      markAllRead,
      openNotification,
      dismissPopup,
    }),
    [
      notifications,
      unreadCount,
      loading,
      hasMore,
      error,
      schemaPending,
      popups,
      refresh,
      loadMore,
      markRead,
      markAllRead,
      openNotification,
      dismissPopup,
    ]
  );

  return (
    <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>
  );
}

export function useNotifications() {
  const ctx = useContext(NotificationContext);
  if (!ctx) {
    throw new Error('useNotifications must be used inside NotificationProvider');
  }
  return ctx;
}
