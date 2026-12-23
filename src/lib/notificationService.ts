import type { RealtimeChannel } from '@supabase/supabase-js';
import { isSupabaseConfigured, supabase } from './supabase';
import type { ServiceResult } from './authService';
import type { UserNotificationRecord } from '../types/database';
import { fetchAuthorizedPeerProfiles } from './chatService';

const NOT_CONFIGURED_MSG =
  'Supabase database is not configured yet. Connect VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.';
const SCHEMA_PENDING_MSG =
  'Database migration 0014_fix_realtime_comm_identity_notifications.sql has not been applied to the connected Supabase project yet.';

function isSchemaPendingError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (
    error.code === 'PGRST205' ||
    error.code === 'PGRST202' ||
    error.code === '42P01' ||
    error.code === '42703' ||
    error.code === '42883'
  ) {
    return true;
  }
  const msg = (error.message ?? '').toLowerCase();
  return msg.includes('schema cache') || msg.includes('does not exist');
}

function handleError<T>(error: { code?: string; message?: string }, fallback: T): ServiceResult<T> {
  if (isSchemaPendingError(error)) {
    return { ok: false, code: 'schema_pending', error: SCHEMA_PENDING_MSG, data: fallback };
  }
  return { ok: false, code: 'network', error: error.message ?? 'Notification request failed.', data: fallback };
}

async function hydrateNotificationSenders(
  rows: UserNotificationRecord[]
): Promise<UserNotificationRecord[]> {
  if (rows.length === 0) return rows;
  const senderIds = Array.from(
    new Set(rows.map((r) => r.sender_id).filter((id): id is string => Boolean(id)))
  );
  if (senderIds.length === 0) return rows;

  const peerMap = await fetchAuthorizedPeerProfiles(senderIds);
  if (peerMap.size === 0) return rows;

  return rows.map((row) => {
    if (!row.sender_id) return row;
    const peer = peerMap.get(row.sender_id);
    if (!peer) return row;
    return {
      ...row,
      sender_name: peer.display_name,
      sender_avatar_url: peer.avatar_url,
    };
  });
}

export async function fetchNotifications(params?: {
  limit?: number;
  offset?: number;
  unreadOnly?: boolean;
}): Promise<ServiceResult<UserNotificationRecord[]>> {
  if (!isSupabaseConfigured || !supabase) {
    return { ok: false, code: 'not_configured', error: NOT_CONFIGURED_MSG, data: [] };
  }

  const limit = Math.max(1, Math.min(100, params?.limit ?? 25));
  const offset = Math.max(0, params?.offset ?? 0);

  let query = supabase
    .from('user_notifications')
    .select('*')
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (params?.unreadOnly) {
    query = query.is('read_at', null);
  }

  const { data, error } = await query;
  if (error) return handleError(error, []);

  const hydrated = await hydrateNotificationSenders((data ?? []) as UserNotificationRecord[]);
  return { ok: true, data: hydrated };
}

export async function fetchUnreadNotificationCount(
  userId: string
): Promise<ServiceResult<number>> {
  if (!isSupabaseConfigured || !supabase) {
    return { ok: false, code: 'not_configured', error: NOT_CONFIGURED_MSG, data: 0 };
  }

  const { count, error } = await supabase
    .from('user_notifications')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .is('read_at', null);

  if (error) return handleError(error, 0);
  return { ok: true, data: count ?? 0 };
}

export async function markNotificationReadById(id: string): Promise<ServiceResult<null>> {
  if (!isSupabaseConfigured || !supabase) {
    return { ok: false, code: 'not_configured', error: NOT_CONFIGURED_MSG, data: null };
  }

  const { error } = await supabase
    .from('user_notifications')
    .update({ read_at: new Date().toISOString() })
    .eq('id', id)
    .is('read_at', null);

  if (error) return handleError(error, null);
  return { ok: true, data: null };
}

export async function markAllNotificationsRead(userId: string): Promise<ServiceResult<number>> {
  if (!isSupabaseConfigured || !supabase) {
    return { ok: false, code: 'not_configured', error: NOT_CONFIGURED_MSG, data: 0 };
  }

  const rpcRes = await supabase.rpc('mark_all_notifications_read');
  if (!rpcRes.error) {
    return { ok: true, data: typeof rpcRes.data === 'number' ? rpcRes.data : 0 };
  }

  // Fallback when migration 0014 RPC has not been applied yet
  if (isSchemaPendingError(rpcRes.error)) {
    const { error } = await supabase
      .from('user_notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('user_id', userId)
      .is('read_at', null);
    if (error) return handleError(error, 0);
    return { ok: true, data: 0 };
  }

  return handleError(rpcRes.error, 0);
}

export function subscribeToUserNotifications(
  userId: string,
  handlers: {
    onInsert: (notification: UserNotificationRecord) => void;
    onUpdate: (notification: UserNotificationRecord) => void;
    onStatusChange?: (status: string) => void;
  }
): RealtimeChannel | null {
  if (!isSupabaseConfigured || !supabase) return null;

  const topic = `user-notifications:${userId}`;
  const existing = supabase.getChannels().find((ch) => ch.topic === `realtime:${topic}`);
  if (existing) {
    void supabase.removeChannel(existing);
  }

  return supabase
    .channel(topic)
    .on(
      'postgres_changes',
      {
        event: 'INSERT',
        schema: 'public',
        table: 'user_notifications',
        filter: `user_id=eq.${userId}`,
      },
      async (payload) => {
        const raw = payload.new as UserNotificationRecord | undefined;
        if (!raw || raw.user_id !== userId) return;
        const [hydrated] = await hydrateNotificationSenders([raw]);
        handlers.onInsert(hydrated ?? raw);
      }
    )
    .on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'user_notifications',
        filter: `user_id=eq.${userId}`,
      },
      async (payload) => {
        const raw = payload.new as UserNotificationRecord | undefined;
        if (!raw || raw.user_id !== userId) return;
        const [hydrated] = raw.sender_id
          ? await hydrateNotificationSenders([raw])
          : [raw];
        handlers.onUpdate(hydrated ?? raw);
      }
    )
    .subscribe((status) => {
      handlers.onStatusChange?.(status);
    });
}

export function removeNotificationChannel(channel: RealtimeChannel | null): void {
  if (channel && supabase) {
    void supabase.removeChannel(channel);
  }
}
