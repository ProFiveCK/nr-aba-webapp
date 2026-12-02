import { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient } from '../../lib/api';
import type { PublicHealthScanResult } from './types';

/**
 * Scans kept on this device while it had no signal, and sent in the order
 * they were made once it is back. Each goes with the time it was made, so the
 * register shows when the person really came in or left. They live in the
 * browser's storage, so closing the page or the phone going to sleep loses
 * nothing; they are sent from any open register or the check-in page.
 */
export interface KeptScan {
  key: string;
  session_id: string;
  card?: string;
  participant_id?: string;
  /** Who it was, when this device could tell from its list. */
  name?: string;
  scanned_at: string;
}

const STORE = 'ffd-kept-scans';
const CHANGED = 'ffd-kept-scans-changed';
const RETRY_MS = 20_000;

export function keptScans(): KeptScan[] {
  try {
    const list = JSON.parse(localStorage.getItem(STORE) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function save(list: KeptScan[]) {
  localStorage.setItem(STORE, JSON.stringify(list));
  window.dispatchEvent(new Event(CHANGED));
}

export function keepScan(scan: Omit<KeptScan, 'key' | 'scanned_at'>): KeptScan {
  const kept = { ...scan, key: `${Date.now()}-${Math.random().toString(36).slice(2)}`, scanned_at: new Date().toISOString() };
  save([...keptScans(), kept]);
  return kept;
}

const drop = (key: string) => save(keptScans().filter((scan) => scan.key !== key));

/** The server was never reached: no signal, or no answer in time. Sending again is safe. */
export const unreached = (err: unknown) => !(err as { status?: number })?.status;

/** Worth trying again later rather than giving up on: signed out, too many requests, or a server fault. */
const tryAgain = (err: unknown) => {
  const status = (err as { status?: number })?.status ?? 0;
  return unreached(err) || status === 401 || status === 429 || status >= 500;
};

/** A card as stored, however it was read: K7QM2XPA. */
export function cardKey(text: string | null | undefined): string {
  const code = String(text ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return code.length === 11 && code.startsWith('FFD') ? code.slice(3) : code;
}

let sending = false;

/**
 * Sends kept scans now, when the signal returns, and every 20 seconds while
 * any are left. `onSent` hears each one the server took; `onRefused` each one
 * it turned down (a replaced card, someone made inactive), which is dropped.
 */
export function useKeptScans({ onSent, onRefused }: {
  onSent?: (scan: KeptScan, result: PublicHealthScanResult) => void;
  onRefused?: (scan: KeptScan, message: string) => void;
} = {}) {
  const [kept, setKept] = useState<KeptScan[]>(keptScans);
  const handlers = useRef({ onSent, onRefused });
  useEffect(() => {
    handlers.current = { onSent, onRefused };
  });

  const send = useCallback(async () => {
    if (sending) return;
    sending = true;
    try {
      for (const scan of keptScans()) {
        try {
          const { session_id: sessionId, card, participant_id: participantId, scanned_at: scannedAt } = scan;
          const result = await apiClient.post<PublicHealthScanResult>(`/public-health/sessions/${sessionId}/attendance`,
            card ? { card, scanned_at: scannedAt } : { participant_id: participantId, scanned_at: scannedAt });
          drop(scan.key);
          handlers.current.onSent?.(scan, result);
        } catch (err) {
          if (tryAgain(err)) break;
          drop(scan.key);
          handlers.current.onRefused?.(scan, (err as Error)?.message || 'Not recorded.');
        }
      }
    } finally {
      sending = false;
    }
  }, []);

  useEffect(() => {
    const refresh = () => setKept(keptScans());
    window.addEventListener(CHANGED, refresh);
    window.addEventListener('storage', refresh);
    window.addEventListener('online', send);
    return () => {
      window.removeEventListener(CHANGED, refresh);
      window.removeEventListener('storage', refresh);
      window.removeEventListener('online', send);
    };
  }, [send]);

  useEffect(() => {
    if (!kept.length) return undefined;
    void send();
    const timer = window.setInterval(() => void send(), RETRY_MS);
    return () => window.clearInterval(timer);
  }, [kept.length, send]);

  return { kept, send };
}
