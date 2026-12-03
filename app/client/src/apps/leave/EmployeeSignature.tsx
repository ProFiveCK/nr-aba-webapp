import { useEffect, useState } from 'react';
import { apiClient } from '../../lib/api';
import { Field, inputClass } from './ManagementFields';
import { prepareSignature } from './signatureImage';

// The signature in the same space it gets on the leave form (149 x 22.5
// points, shown at twice that size), resting on the line.
function OnLine({ src }: { src: string }) {
    return <div className="inline-block border-b border-gray-400 bg-white"><img src={src} alt="Signature" className="block h-[45px] w-[298px] max-w-full object-contain object-left-bottom" /></div>;
}

/** The signature on file for a staff member; `version` reloads it after a change. */
export function StoredSignature({ employeeId, version }: { employeeId: string; version: string }) {
    const key = `${employeeId}:${version}`;
    const [loaded, setLoaded] = useState<{ key: string; url?: string }>({ key: '' });
    useEffect(() => {
        let live = true, url = '';
        apiClient.getBlob(`/hr/directory/${employeeId}/signature`)
            .then((blob) => { if (live) { url = URL.createObjectURL(blob); setLoaded({ key, url }); } })
            .catch(() => { if (live) setLoaded({ key }); });
        return () => { live = false; if (url) URL.revokeObjectURL(url); };
    }, [employeeId, key]);
    if (loaded.key !== key) return <span className="text-gray-500">Loading…</span>;
    return loaded.url ? <OnLine src={loaded.url} /> : <span className="text-amber-800">Could not load the signature</span>;
}

/** Chooses a scanned signature and shows it cleaned up, as it will print. */
export function SignatureFileField({ onChange }: { onChange: (signature: Blob | null) => void }) {
    const [url, setUrl] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
    useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
    async function choose(file: File | undefined) {
        setUrl(''); onChange(null); setError('');
        if (!file) return;
        setBusy(true);
        try { const next = await prepareSignature(file); setUrl(URL.createObjectURL(next)); onChange(next); }
        catch (err) { setError((err as Error).message); }
        finally { setBusy(false); }
    }
    return <div className="space-y-3">
        <Field label="Scanned signature (PNG or JPEG)"><input type="file" accept="image/png,image/jpeg" required className={inputClass} onChange={(e) => void choose(e.target.files?.[0])} /></Field>
        {busy && <p className="text-sm text-gray-500">Preparing…</p>}
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        {url && <OnLine src={url} />}
    </div>;
}
