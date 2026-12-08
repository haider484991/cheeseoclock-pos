'use client';

import { useState, type FormEvent } from 'react';
import { fullDay, money } from '@/lib/dashboard/format';
import { LEVEL_WORD } from '@/lib/dashboard/rewards-form';
import { customerBirthday, customerWork, type FinderCustomer } from '@/lib/dashboard/rewards-profile';
import { Card, Row } from '../ui';
import { DANGER_BUTTON, DoneBox, ErrorBox, INPUT, LABEL, MainButton, PLAIN_BUTTON, postJson } from './form-bits';

/**
 * Find an app customer by their number (sent in the body, never in the address), see their Cheese Cash with the
 * number masked, mark them as staff (staff earn nothing), or delete their personal data exactly as the app's own
 * "Delete account" does, after a second tap. Their birthday and work show read only, so a WhatsApp question about a
 * birthday gift can be answered; only the customer changes them, in the app.
 */
export function CustomerFinder() {
  const [phone, setPhone] = useState('');
  const [customer, setCustomer] = useState<FinderCustomer | null>(null);
  const [none, setNone] = useState(false);
  const [busy, setBusy] = useState<null | 'find' | 'staff' | 'delete'>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function find(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setDone(null);
    setNone(false);
    setConfirmDelete(false);
    setCustomer(null);
    setBusy('find');
    const r = await postJson<{ customer: FinderCustomer | null }>('/dashboard/api/rewards/customers/find', { phone });
    setBusy(null);
    if (!r.ok) return setError(r.message);
    if (r.data.customer === null) setNone(true);
    else setCustomer(r.data.customer);
  }

  async function setStaff(isStaff: boolean) {
    if (!customer) return;
    setError(null);
    setDone(null);
    setBusy('staff');
    const r = await postJson<{ customer: FinderCustomer }>(`/dashboard/api/rewards/customers/${encodeURIComponent(customer.id)}/staff`, { isStaff });
    setBusy(null);
    if (!r.ok) return setError(r.message);
    setCustomer(r.data.customer);
    setDone(isStaff ? 'Marked as staff. They earn nothing from now on.' : 'Staff mark taken off.');
  }

  async function remove() {
    if (!customer) return;
    setError(null);
    setDone(null);
    setBusy('delete');
    const r = await postJson(`/dashboard/api/rewards/customers/${encodeURIComponent(customer.id)}/delete`, { confirm: true });
    setBusy(null);
    setConfirmDelete(false);
    if (!r.ok) return setError(r.message);
    setCustomer(null);
    setPhone('');
    setDone('Deleted. Their order records stay for the shop’s sales and tax records.');
  }

  return (
    <div className="space-y-4">
      <Card title="Find a customer">
        <form onSubmit={find} className="space-y-3" noValidate>
          <div>
            <label htmlFor="rw-phone" className={LABEL}>
              Their mobile number
            </label>
            <input
              id="rw-phone"
              type="tel"
              inputMode="tel"
              autoComplete="off"
              placeholder="0300 1234567"
              value={phone}
              maxLength={20}
              onChange={(e) => setPhone(e.target.value)}
              className={INPUT}
            />
          </div>
          <MainButton busy={busy === 'find'} disabled={busy !== null || phone.trim().length === 0} className="w-full sm:w-auto">
            Find
          </MainButton>
        </form>
      </Card>

      <ErrorBox text={error} />
      <DoneBox text={done} />
      {none ? <p className="text-sm text-dash-muted">No app account has that number.</p> : null}

      {customer ? (
        <Card title={customer.name ?? 'No name'} sub={customer.phoneMasked}>
          <div className="text-sm">
            <Row label="Level" value={LEVEL_WORD[customer.level] ?? customer.level} />
            <Row label="Joined" value={fullDay(customer.joinedAt)} />
            <Row label="Cheese Cash to use" value={money(customer.wallet.availableCents)} />
            <Row label="Cheese Cash on hold" value={money(customer.wallet.pendingCents)} />
            <Row label="Delivered app orders" value={String(customer.deliveredOrders)} />
            <Row label="Last delivered" value={customer.lastDeliveredAt ? fullDay(customer.lastDeliveredAt) : '–'} />
            <Row label="Staff" value={customer.isStaff ? 'Yes: earns nothing' : 'No'} />
            {/* OWNER-CHECK: new 2026-12-08. Left out by a rewards server that predates them (undefined). */}
            {customer.birthday !== undefined ? <Row label="Birthday" value={customerBirthday(customer.birthday, customer.birthdayNext)} /> : null}
            {customer.profession !== undefined ? <Row label="Work" value={customerWork(customer.profession)} /> : null}
          </div>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <button type="button" onClick={() => void setStaff(!customer.isStaff)} disabled={busy !== null} className={PLAIN_BUTTON}>
              {busy === 'staff' ? 'One moment…' : customer.isStaff ? 'Take off the staff mark' : 'Mark as staff'}
            </button>
            {!confirmDelete ? (
              <button type="button" onClick={() => setConfirmDelete(true)} disabled={busy !== null} className={DANGER_BUTTON}>
                Delete customer
              </button>
            ) : null}
          </div>
          {confirmDelete ? (
            <div role="alertdialog" aria-labelledby="rw-delete" className="mt-3 rounded-xl border border-dash-line bg-dash-bad-bg px-3.5 py-3 text-dash-bad-text">
              <p id="rw-delete" className="font-semibold">
                Delete this customer?
              </p>
              <p className="mt-0.5 text-sm">
                Their number, name, birthday, work, invite code, saved addresses and sign-ins go, and any Cheese Cash left is lost. Order records stay for sales
                and tax. This cannot be undone.
              </p>
              <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                <button type="button" onClick={() => void remove()} disabled={busy !== null} className={DANGER_BUTTON}>
                  {busy === 'delete' ? 'Deleting…' : 'Yes, delete'}
                </button>
                <button type="button" onClick={() => setConfirmDelete(false)} disabled={busy !== null} className={PLAIN_BUTTON}>
                  Keep them
                </button>
              </div>
            </div>
          ) : null}
        </Card>
      ) : null}
    </div>
  );
}
