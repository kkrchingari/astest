import React, { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { ShieldCheck, KeyRound, Loader2, AlertCircle } from 'lucide-react';
import api from '@/src/lib/api';

const EMPTY = { currentPassword: '', newPassword: '', confirmPassword: '' };

const FIELDS = [
  { key: 'currentPassword', label: 'Current Password', autoComplete: 'current-password' },
  { key: 'newPassword', label: 'New Password (min 10 characters)', autoComplete: 'new-password' },
  { key: 'confirmPassword', label: 'Confirm New Password', autoComplete: 'new-password' },
] as const;

export default function ChangePasswordCard() {
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    if (form.newPassword !== form.confirmPassword) {
      setError('New passwords do not match.');
      return;
    }
    setSaving(true);
    try {
      await api.post('/auth/change-password', {
        currentPassword: form.currentPassword,
        newPassword: form.newPassword,
      });
      setForm(EMPTY);
      setSuccess('Password changed.');
    } catch (err: any) {
      setError(err.response?.data?.error || 'Could not change password');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSubmit}>
      <Card className="border-astro-gold/20 shadow-sm rounded-3xl overflow-hidden bg-white">
        <div className="h-2 bg-astro-navy w-full" />
        <CardHeader>
          <CardTitle className="font-serif text-2xl text-astro-navy">Change Password</CardTitle>
          <CardDescription className="font-serif italic">Updates the password for your own account.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {error && (
            <div role="alert" className="p-4 bg-rose-50 border border-rose-100 text-rose-600 rounded-xl flex items-center gap-3 text-sm font-medium">
              <AlertCircle className="w-5 h-5 shrink-0" /> {error}
            </div>
          )}
          {success && (
            <div role="status" className="p-4 bg-emerald-50 border border-emerald-100 text-emerald-600 rounded-xl flex items-center gap-3 text-sm font-medium">
              <ShieldCheck className="w-5 h-5 shrink-0" /> {success}
            </div>
          )}
          {FIELDS.map(({ key, label, autoComplete }) => (
            <div key={key} className="space-y-3">
              <Label htmlFor={key} className="text-[10px] font-bold uppercase tracking-widest text-astro-navy/40">{label}</Label>
              <Input
                id={key}
                type="password"
                required
                minLength={key === 'currentPassword' ? undefined : 10}
                autoComplete={autoComplete}
                value={form[key]}
                onChange={(e) => setForm({ ...form, [key]: e.target.value })}
                className="h-12 bg-astro-cream/30 border-astro-gold/10 rounded-xl focus:ring-astro-gold"
              />
            </div>
          ))}
        </CardContent>
        <CardFooter className="bg-astro-cream/20 border-t border-astro-gold/5 p-6">
          <Button
            type="submit"
            disabled={saving}
            className="bg-astro-navy text-astro-gold hover:bg-astro-navy/90 rounded-xl px-8 h-12 font-bold uppercase tracking-widest gap-2 shadow-xl shadow-astro-navy/10"
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <KeyRound className="w-4 h-4" />}
            Change Password
          </Button>
        </CardFooter>
      </Card>
    </form>
  );
}
