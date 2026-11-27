import { useEffect, useRef, useState } from 'react';

/**
 * Reading participant cards with the device camera.
 *
 * Chrome on Android reads QR codes natively (BarcodeDetector). Safari on
 * iPhone does not, so jsQR, loaded only when needed, reads the frames there.
 * Frames never leave the device: only the code read from them is sent.
 *
 * The camera needs HTTPS and the site's Permissions-Policy to allow
 * `camera=(self)` (app/docker/nginx.conf).
 */

interface Detector { detect(source: CanvasImageSource): Promise<{ rawValue: string }[]> }
interface DetectorClass {
  new (options: { formats: string[] }): Detector;
  getSupportedFormats?: () => Promise<string[]>;
}

async function makeReader(video: HTMLVideoElement): Promise<() => Promise<string | null>> {
  const Native = (window as unknown as { BarcodeDetector?: DetectorClass }).BarcodeDetector;
  if (Native && (await Native.getSupportedFormats?.().catch((): string[] => []))?.includes('qr_code')) {
    const detector = new Native({ formats: ['qr_code'] });
    return async () => (await detector.detect(video))[0]?.rawValue ?? null;
  }
  const { default: jsQR } = await import('jsqr');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  return async () => {
    // Small frames read quickly on a phone and are plenty for a card held up close.
    const scale = Math.min(1, 640 / (video.videoWidth || 640));
    const width = Math.round(video.videoWidth * scale);
    const height = Math.round(video.videoHeight * scale);
    if (!context || !width || !height) return null;
    canvas.width = width;
    canvas.height = height;
    context.drawImage(video, 0, 0, width, height);
    return jsQR(context.getImageData(0, 0, width, height).data, width, height, { inversionAttempts: 'dontInvert' })?.data || null;
  };
}

export type CameraState = 'off' | 'starting' | 'on' | 'blocked' | 'unavailable';

/** Runs the camera while `enabled`, calling `onCode` with each code it reads. */
export function useQrScanner(onCode: (text: string) => void, enabled: boolean) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const handler = useRef(onCode);
  const [state, setState] = useState<Exclude<CameraState, 'off'>>('starting');

  useEffect(() => {
    handler.current = onCode;
  });

  useEffect(() => {
    if (!enabled) return undefined;
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer = 0;
    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        await Promise.resolve();
        setState('unavailable');
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      } catch (err) {
        if (!stopped) setState((err as DOMException)?.name === 'NotAllowedError' ? 'blocked' : 'unavailable');
        return;
      }
      const video = videoRef.current;
      if (stopped || !video) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      video.srcObject = stream;
      await video.play().catch(() => undefined);
      const read = await makeReader(video);
      if (stopped) return;
      setState('on');
      const tick = async () => {
        if (stopped) return;
        try {
          const text = video.readyState >= 2 ? await read() : null;
          if (text && !stopped) handler.current(text);
        } catch {
          // A frame that cannot be read is skipped.
        }
        timer = window.setTimeout(tick, 150);
      };
      tick();
    })();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      setState('starting');
    };
  }, [enabled]);

  return { videoRef, state: (enabled ? state : 'off') as CameraState };
}

let audio: AudioContext | null = null;

/** Readies the scan sound; browsers allow it only from a tap. */
export function prepareSound() {
  try {
    audio ??= new AudioContext();
    void audio.resume();
  } catch {
    audio = null;
  }
}

/** A short high tone for a good scan, a low one for a refusal, and a buzz where phones can. */
export function signal(ok: boolean) {
  navigator.vibrate?.(ok ? 60 : [90, 60, 90]);
  if (!audio) return;
  const tone = audio.createOscillator();
  const gain = audio.createGain();
  tone.frequency.value = ok ? 880 : 220;
  gain.gain.value = 0.08;
  tone.connect(gain);
  gain.connect(audio.destination);
  tone.start();
  tone.stop(audio.currentTime + (ok ? 0.12 : 0.35));
}
