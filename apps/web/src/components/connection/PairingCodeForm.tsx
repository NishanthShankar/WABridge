import { useEffect, useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { api, type PairingCode } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

/**
 * Link by code instead of QR: enter the phone number, the server asks WhatsApp for a code,
 * and the owner types that code on the phone. For when the phone cannot scan this screen.
 */
export function PairingCodeForm() {
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<(PairingCode & { until: number }) | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!issued) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [issued]);

  const secondsLeft = issued ? Math.max(0, Math.ceil((issued.until - now) / 1000)) : 0;
  const expired = issued !== null && secondsLeft === 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.pairingCode(phone);
      setNow(Date.now());
      setIssued({ ...res, until: Date.now() + res.validForSeconds * 1000 });
    } catch (err) {
      setIssued(null);
      setError(err instanceof Error ? err.message : 'Could not get a code');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="w-full space-y-4 border-t pt-4">
      <form onSubmit={submit} className="space-y-2">
        <Label htmlFor="pairing-phone">Can&apos;t scan? Link with your phone number</Label>
        <div className="flex gap-2">
          <Input
            id="pairing-phone"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            placeholder="919812345678"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            disabled={busy}
          />
          <Button type="submit" disabled={busy || phone.trim() === ''}>
            {busy ? <Loader2 className="animate-spin" /> : null}
            {issued ? 'New code' : 'Get code'}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Full number with country code, no + or spaces needed.
        </p>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </form>

      {issued && (
        <div className="space-y-3 rounded-lg border p-4 text-center">
          <p
            className={`font-mono text-3xl font-semibold tracking-widest ${expired ? 'text-muted-foreground line-through' : ''}`}
            aria-label={`Pairing code ${issued.code.split('').join(' ')}`}
          >
            {issued.code.slice(0, 4)}-{issued.code.slice(4)}
          </p>
          <p className="text-xs text-muted-foreground">
            {expired
              ? 'This code has expired. Get a new one.'
              : `For +${issued.phone} · valid for about ${secondsLeft}s`}
          </p>
          <ol className="list-decimal space-y-1 pl-5 text-left text-sm text-muted-foreground">
            <li>On that phone, open WhatsApp &gt; Linked Devices &gt; Link a Device</li>
            <li>Tap &ldquo;Link with phone number instead&rdquo;</li>
            <li>Enter the code above</li>
          </ol>
        </div>
      )}
    </div>
  );
}
