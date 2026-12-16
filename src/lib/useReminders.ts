import { useCallback, useEffect, useRef, useState } from 'react';

import { supabase } from './supabase';

type ReminderState = {
  enabled: boolean;
  time: string; // "HH:MM" 24h
};

type Permission = 'default' | 'granted' | 'denied' | 'unsupported';

const DEFAULT_TIME = '09:00';
const VAPID_KEY_CACHE = 'tikrar_vapid_public_key';

function base64UrlToUint8Array(base64url: string): Uint8Array {
  const pad = '='.repeat((4 - (base64url.length % 4)) % 4);
  const base64 = (base64url + pad).replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Fetch the VAPID public key from the edge function (cached in localStorage). */
async function fetchVapidPublicKey(): Promise<string | null> {
  const cached = localStorage.getItem(VAPID_KEY_CACHE);
  if (cached) return cached;
  try {
    const url = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/vapid-public-key`;
    console.log('[useReminders] fetching VAPID public key from', url);
    const res = await fetch(url, {
      headers: { apikey: import.meta.env.VITE_SUPABASE_ANON_KEY },
    });
    if (!res.ok) {
      console.error('[useReminders] VAPID key fetch returned', res.status);
      return null;
    }
    const data = (await res.json()) as { publicKey?: string };
    if (!data.publicKey) {
      console.error('[useReminders] VAPID key response missing publicKey');
      return null;
    }
    console.log('[useReminders] got VAPID public key');
    localStorage.setItem(VAPID_KEY_CACHE, data.publicKey);
    return data.publicKey;
  } catch (err) {
    console.error('[useReminders] VAPID key fetch failed:', err);
    return null;
  }
}

async function getSWRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) {
    console.warn('[useReminders] serviceWorker not supported');
    return null;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    return reg;
  } catch (err) {
    console.error('[useReminders] SW registration not ready:', err);
    return null;
  }
}

export function useReminders(
  _dueCount: number,
  _lastReviewDate: string | null,
) {
  const [state, setState] = useState<ReminderState>({
    enabled: false,
    time: DEFAULT_TIME,
  });
  const [permission, setPermission] = useState<Permission>('default');
  const [loaded, setLoaded] = useState(false);

  // Mirror state into a ref so the update callback reads fresh values
  // without being re-created on every state change.
  const stateRef = useRef(state);
  stateRef.current = state;

  // --- Notification permission tracking ---
  useEffect(() => {
    if (!('Notification' in window)) {
      setPermission('unsupported');
      return;
    }
    setPermission(Notification.permission as Permission);
  }, []);

  const requestPermission = useCallback(async (): Promise<Permission> => {
    if (!('Notification' in window)) {
      console.warn('[useReminders] Notification API not supported');
      setPermission('unsupported');
      return 'unsupported';
    }
    try {
      const result = await Notification.requestPermission();
      console.log('[useReminders] requestPermission result:', result);
      setPermission(result as Permission);
      return result as Permission;
    } catch (err) {
      console.error('[useReminders] requestPermission threw:', err);
      setPermission('denied');
      return 'denied';
    }
  }, []);

  // --- Register a Web Push subscription with the server ---
  const registerPush = useCallback(async (): Promise<void> => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      console.warn('[useReminders] push not supported — SW or PushManager missing');
      return;
    }
    if (!('showNotification' in ServiceWorkerRegistration.prototype)) {
      console.warn('[useReminders] SW showNotification not supported');
      return;
    }
    console.log('[useReminders] registerPush: getting SW registration…');
    const reg = await getSWRegistration();
    if (!reg) {
      console.error('[useReminders] registerPush: no SW registration — aborting');
      return;
    }
    console.log('[useReminders] registerPush: fetching VAPID key…');
    const vapidKey = await fetchVapidPublicKey();
    if (!vapidKey) {
      console.error('[useReminders] registerPush: no VAPID key — aborting');
      return;
    }

    let sub: PushSubscription | null = null;
    try {
      sub = await reg.pushManager.getSubscription();
      console.log('[useReminders] existing subscription:', sub ? 'found' : 'none');
    } catch (err) {
      console.error('[useReminders] getSubscription failed:', err);
      sub = null;
    }
    if (!sub) {
      try {
        console.log('[useReminders] subscribing via pushManager.subscribe()…');
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlToUint8Array(vapidKey),
        });
        console.log('[useReminders] push subscription created');
      } catch (err) {
        console.error('[useReminders] pushManager.subscribe failed:', err);
        return;
      }
    }

    // Persist subscription server-side
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      if (!accessToken) {
        console.error('[useReminders] no auth session — cannot send subscription to server');
        return;
      }
      console.log('[useReminders] sending subscription to subscribe-push…');
      const url = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/subscribe-push`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
          apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
        },
        body: JSON.stringify(sub),
      });
      if (!res.ok) {
        console.error('[useReminders] subscribe-push returned', res.status);
      } else {
        console.log('[useReminders] subscription persisted server-side');
      }
    } catch (err) {
      console.error('[useReminders] subscribe-push fetch failed:', err);
    }
  }, []);

  // --- Unsubscribe from push and remove the row server-side ---
  const unregisterPush = useCallback(async (): Promise<void> => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
    const reg = await getSWRegistration();
    if (!reg) return;
    try {
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await sub.unsubscribe();
        console.log('[useReminders] push subscription unsubscribed');
      }
    } catch (err) {
      console.error('[useReminders] unsubscribe failed:', err);
    }
  }, []);

  // --- Load saved reminder settings from Supabase ---
  const loadSettings = useCallback(async (userId: string) => {
    try {
      const { data, error } = await supabase
        .from('user_settings')
        .select('reminder_enabled, reminder_time, timezone')
        .eq('user_id', userId)
        .maybeSingle();
      if (error) return;
      setState({
        enabled: data?.reminder_enabled ?? false,
        time: data?.reminder_time || DEFAULT_TIME,
      });
      // Keep the stored timezone current so server-side reminders fire in local time
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (data && data.timezone !== tz) {
        void saveSettings(userId, {
          enabled: data?.reminder_enabled ?? false,
          time: data?.reminder_time || DEFAULT_TIME,
        });
      }
    } catch {
      // network — keep defaults
    } finally {
      setLoaded(true);
    }
  }, []);

  // --- Persist reminder settings ---
  const saveSettings = useCallback(
    async (userId: string, next: ReminderState) => {
      try {
        await supabase
          .from('user_settings')
          .upsert({
            user_id: userId,
            reminder_enabled: next.enabled,
            reminder_time: next.time,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            updated_at: new Date().toISOString(),
          });
      } catch {
        // network — settings still applied locally
      }
    },
    [],
  );

  const update = useCallback(
    (userId: string, patch: Partial<ReminderState>) => {
      const prev = stateRef.current;
      const next = { ...prev, ...patch };
      setState(next);
      void saveSettings(userId, next);

      // When enabling: request permission + register push subscription
      if (patch.enabled === true && !prev.enabled) {
        console.log('[useReminders] toggle ON — starting push registration flow');
        void (async () => {
          try {
            console.log('[useReminders] requesting notification permission…');
            const perm = await requestPermission();
            console.log('[useReminders] permission result:', perm);
            if (perm !== 'granted') {
              console.warn('[useReminders] permission not granted — skipping push subscription');
              return;
            }
            console.log('[useReminders] registering push subscription…');
            await registerPush();
            console.log('[useReminders] push registration flow complete');
          } catch (err) {
            console.error('[useReminders] push registration flow failed:', err);
          }
        })();
      }

      // When disabling: unsubscribe from push
      if (patch.enabled === false && prev.enabled) {
        console.log('[useReminders] toggle OFF — unregistering push');
        void (async () => {
          try {
            await unregisterPush();
            console.log('[useReminders] push unregistered');
          } catch (err) {
            console.error('[useReminders] push unregistration failed:', err);
          }
        })();
      }
    },
    [saveSettings, requestPermission, registerPush, unregisterPush],
  );

  // --- Register push when reminders enabled and permission granted ---
  useEffect(() => {
    if (!state.enabled) return;
    if (permission !== 'granted') return;
    void registerPush();
  }, [state.enabled, permission, registerPush]);

  return {
    state,
    permission,
    loaded,
    requestPermission,
    loadSettings,
    update,
  };
}
