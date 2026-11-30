import { randomUUID } from 'node:crypto';
import type { QuoteData } from '@/lib/quote-schema';
import { storage } from '@/lib/storage';

/**
 * Submission store for the admin dashboard.
 *
 * Every accepted form submission (quote, contact, newsletter) is written here
 * before the email goes out, so nothing is lost when email delivery isn't
 * configured or fails. Persistence is lib/storage.ts: Cloudflare D1 in
 * production, local JSON files in development.
 */

export const QUOTE_STATUSES = ['new', 'in_progress', 'quoted', 'won', 'lost'] as const;
export const MESSAGE_STATUSES = ['new', 'read', 'replied', 'archived'] as const;
export const SUBSCRIBER_STATUSES = ['active', 'unsubscribed'] as const;
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const CURRENCIES = ['USD', 'IQD', 'EUR'] as const;

export type QuoteStatus = (typeof QUOTE_STATUSES)[number];
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];
export type SubscriberStatus = (typeof SUBSCRIBER_STATUSES)[number];
export type Priority = (typeof PRIORITIES)[number];
export type Currency = (typeof CURRENCIES)[number];

/** One line in a record's activity timeline. */
export type HistoryEvent = {
  at: string;
  type: 'created' | 'status' | 'note' | 'deal' | 'email';
  text: string;
};

type Base = {
  id: string;
  createdAt: string;
  updatedAt: string;
  notes: string;
  /** Whether the notification email was delivered (null = no provider configured). */
  delivered?: boolean | null;
  /** Older records may not have one; treat as empty. */
  history?: HistoryEvent[];
};

/** Commercial follow-up fields the team fills in while working a quote. */
export type Deal = {
  amount?: number;
  currency?: Currency;
  priority?: Priority;
  assignee?: string;
  /** YYYY-MM-DD */
  followUpAt?: string;
};

export type QuoteRecord = Base & { status: QuoteStatus; data: Omit<QuoteData, 'privacy_policy'>; deal?: Deal };
export type MessageRecord = Base & {
  status: MessageStatus;
  data: { name: string; email: string; message: string; newsletter: boolean };
};
export type SubscriberRecord = Base & { status: SubscriberStatus; email: string; source: 'newsletter' | 'contact' };

export type Collections = {
  quotes: QuoteRecord;
  messages: MessageRecord;
  subscribers: SubscriberRecord;
};
export type CollectionName = keyof Collections;
export const COLLECTIONS: CollectionName[] = ['quotes', 'messages', 'subscribers'];

export const isCollection = (v: string): v is CollectionName => (COLLECTIONS as string[]).includes(v);

export function list<C extends CollectionName>(name: C): Promise<Collections[C][]> {
  return storage().list<Collections[C]>(name);
}

export function get<C extends CollectionName>(name: C, id: string): Promise<Collections[C] | null> {
  return storage().get<Collections[C]>(name, id);
}

const now = () => new Date().toISOString();
const MAX_HISTORY = 100;

function log(row: Base, event: Omit<HistoryEvent, 'at'> | undefined, at: string) {
  if (!event) return;
  row.history = [...(row.history ?? []), { ...event, at }].slice(-MAX_HISTORY);
}

export async function addQuote(data: QuoteData) {
  const { privacy_policy: _accepted, ...fields } = data;
  const t = now();
  const record: QuoteRecord = {
    id: randomUUID(),
    createdAt: t,
    updatedAt: t,
    notes: '',
    status: 'new',
    data: fields,
    deal: { priority: 'normal' },
    history: [{ at: t, type: 'created', text: 'ورد الطلب من الموقع' }],
  };
  await storage().put('quotes', record);
  return record;
}

export async function addMessage(data: MessageRecord['data']) {
  const t = now();
  const record: MessageRecord = {
    id: randomUUID(),
    createdAt: t,
    updatedAt: t,
    notes: '',
    status: 'new',
    data,
    history: [{ at: t, type: 'created', text: 'وردت الرسالة من الموقع' }],
  };
  await storage().put('messages', record);
  return record;
}

/** Adds a subscriber, or reactivates an existing one with the same address. */
export async function addSubscriber(email: string, source: SubscriberRecord['source']) {
  const t = now();
  const normalized = email.trim().toLowerCase();
  const existing = (await list('subscribers')).find((r) => r.email === normalized);
  if (existing) {
    if (existing.status !== 'active') log(existing, { type: 'status', text: 'أعاد الاشتراك' }, t);
    existing.status = 'active';
    existing.updatedAt = t;
    await storage().put('subscribers', existing);
    return existing;
  }
  const record: SubscriberRecord = {
    id: randomUUID(),
    createdAt: t,
    updatedAt: t,
    notes: '',
    status: 'active',
    email: normalized,
    source,
    history: [{ at: t, type: 'created', text: 'اشترك في النشرة' }],
  };
  await storage().put('subscribers', record);
  return record;
}

type Patch<C extends CollectionName> = Partial<Pick<Collections[C], 'status' | 'notes' | 'delivered'>> &
  (C extends 'quotes' ? { deal?: Deal } : unknown);

export function update<C extends CollectionName>(name: C, id: string, patch: Patch<C>, event?: Omit<HistoryEvent, 'at'>) {
  return updateMany(name, [id], patch, event).then((rows) => rows[0] ?? null);
}

/** Applies one patch (and one timeline entry) to several records at once. */
export async function updateMany<C extends CollectionName>(name: C, ids: string[], patch: Patch<C>, event?: Omit<HistoryEvent, 'at'>) {
  const t = now();
  const changed: Collections[C][] = [];
  for (const id of new Set(ids)) {
    const row = await get(name, id);
    if (!row) continue;
    Object.assign(row, patch, { updatedAt: t });
    log(row, event, t);
    await storage().put(name, row);
    changed.push(row);
  }
  return changed;
}

export function remove(name: CollectionName, id: string) {
  return removeMany(name, [id]).then((n) => n > 0);
}

export function removeMany(name: CollectionName, ids: string[]) {
  return storage().remove(name, ids);
}

/**
 * Store a submission without letting a storage failure break the public form:
 * the email is still the primary delivery path, so log and carry on.
 */
export async function record<T>(label: string, write: () => Promise<T>): Promise<T | null> {
  try {
    return await write();
  } catch (err) {
    console.error('[store] could not save %s submission', label, err);
    return null;
  }
}

/** Timeline entry for the notification email result (none when email isn't configured). */
export function emailEvent(sent: boolean | null): Omit<HistoryEvent, 'at'> | undefined {
  if (sent === null) return undefined;
  return { type: 'email', text: sent ? 'أُرسل إشعار بالبريد إلى الشركة' : 'فشل إرسال إشعار البريد' };
}
