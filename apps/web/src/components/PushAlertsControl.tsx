import { useCallback, useEffect, useState } from 'react';
import {
  fetchPushStatus,
  fetchPushVapidKey,
  subscribePush,
  unsubscribePush,
} from '../transport/client.js';

interface PushAlertsControlProps {
  matchId: string;
}

const CLIENT_ID_KEY = 'krikbuzz_push_client_id';

function getOrCreateClientId(): string {
  try {
    const existing = localStorage.getItem(CLIENT_ID_KEY);
    if (existing) return existing;
    const id = `kb-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    localStorage.setItem(CLIENT_ID_KEY, id);
    return id;
  } catch {
    return `kb-ephemeral-${Date.now().toString(36)}`;
  }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function PushAlertsControl({ matchId }: PushAlertsControlProps) {
  const supported =
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window;

  const [permission, setPermission] = useState<NotificationPermission>(
    supported ? Notification.permission : 'denied',
  );
  const [subscribed, setSubscribed] = useState(false);
  const [notifyWickets, setNotifyWickets] = useState(true);
  const [notifyInnings, setNotifyInnings] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const syncCurrentSubscription = useCallback(async () => {
    if (!supported) return;
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager.getSubscription();
      if (!sub) {
        setSubscribed(false);
        return;
      }
      const status = await fetchPushStatus(sub.endpoint);
      setSubscribed(status.subscribed);
      setNotifyWickets(status.notifyWickets);
      setNotifyInnings(status.notifyInnings);
    } catch {
      // Non-fatal on offline / unsubscribed
    }
  }, [supported]);

  useEffect(() => {
    void syncCurrentSubscription();
  }, [syncCurrentSubscription]);

  async function savePreferences(nextWickets: boolean, nextInnings: boolean, enableIfUnsubscribed = false) {
    if (!supported) return;
    setBusy(true);
    setFeedback(null);
    try {
      let perm = Notification.permission;
      if (enableIfUnsubscribed && perm === 'default') {
        perm = await Notification.requestPermission();
        setPermission(perm);
      }
      if (perm !== 'granted') {
        setFeedback('Browser notification permission was denied. Enable notifications in browser site settings to receive wicket alerts.');
        return;
      }

      const reg = (await navigator.serviceWorker.getRegistration()) ?? (await navigator.serviceWorker.register('/sw.js'));
      await navigator.serviceWorker.ready;

      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        const { publicKey } = await fetchPushVapidKey();
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
      }

      const json = sub.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        throw new Error('Browser returned incomplete PushSubscription keys');
      }

      await subscribePush({
        clientId: getOrCreateClientId(),
        matchId,
        notifyWickets: nextWickets,
        notifyInnings: nextInnings,
        subscription: {
          endpoint: json.endpoint,
          keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        },
      });
      setSubscribed(true);
      setNotifyWickets(nextWickets);
      setNotifyInnings(nextInnings);
      setFeedback('Wicket & innings Web Push alerts active for this device.');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Unable to enable Web Push notifications.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDisable() {
    if (!supported) return;
    setBusy(true);
    setFeedback(null);
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager.getSubscription();
      if (sub) {
        await unsubscribePush(sub.endpoint);
        await sub.unsubscribe();
      }
      setSubscribed(false);
      setFeedback('Push alerts disabled cleanly.');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Could not unsubscribe');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="receipt-cell" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div>
          <strong style={{ fontSize: '0.88rem', color: 'var(--ivory)' }}>Wicket &amp; Innings Push Alerts</strong>
          <div style={{ fontSize: '0.76rem', color: 'var(--secondary)' }}>
            {!supported
              ? 'Web Push is unavailable in this browser context (requires HTTPS + Service Worker + PushManager).'
              : permission === 'denied'
                ? 'Blocked in browser site settings.'
                : subscribed
                  ? 'Subscribed via VAPID Web Push (delivers even when tab is backgrounded).'
                  : 'Get instant alerts on wickets and innings breaks.'}
          </div>
        </div>

        {supported && permission !== 'denied' && (
          subscribed ? (
            <button
              type="button"
              className="btn-tactile btn-compact"
              disabled={busy}
              onClick={() => void handleDisable()}
            >
              {busy ? 'Saving…' : 'Mute alerts'}
            </button>
          ) : (
            <button
              type="button"
              className="btn-tactile btn-brass btn-compact"
              disabled={busy}
              onClick={() => void savePreferences(notifyWickets, notifyInnings, true)}
            >
              {busy ? 'Enabling…' : 'Enable push'}
            </button>
          )
        )}
      </div>

      {supported && permission !== 'denied' && (
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: '0.8rem', color: 'var(--secondary)' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={notifyWickets}
              disabled={busy}
              onChange={(e) => {
                const next = e.target.checked;
                setNotifyWickets(next);
                if (subscribed) void savePreferences(next, notifyInnings, false);
              }}
            />
            Wickets
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={notifyInnings}
              disabled={busy}
              onChange={(e) => {
                const next = e.target.checked;
                setNotifyInnings(next);
                if (subscribed) void savePreferences(notifyWickets, next, false);
              }}
            />
            Innings breaks
          </label>
        </div>
      )}

      {feedback && (
        <div role="status" style={{ fontSize: '0.78rem', color: 'var(--brass-edge)' }}>
          {feedback}
        </div>
      )}
    </div>
  );
}
