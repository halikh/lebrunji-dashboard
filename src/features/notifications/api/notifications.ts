import { getClient } from "@/lib/supabase/client";

/**
 * Push notifications (0297, quotation MAD-2026-06): the announcements the
 * team sends, and the three automatic reminders the server sends on its own.
 *
 * Everything is decided in the database: `api_v1_admin_send_announcement`
 * checks the caller is an admin, fans the message out to every customer who
 * allows announcements, and records it; the reminders run every hour from
 * pg_cron. This module only reads and writes the rows the team owns.
 */

/** A table or function that does not exist yet: a database before 0297. */
function isMissing(error: { code?: string; message: string }): boolean {
  return (
    error.code === "42P01" ||
    error.code === "PGRST205" ||
    error.code === "PGRST202" ||
    error.code === "42883"
  );
}

// ---------------------------------------------------------------------------
// Reminders
// ---------------------------------------------------------------------------

export type ReminderKind = "basket" | "firstOrder" | "lapsed";

export type Reminder = {
  kind: ReminderKind;
  enabled: boolean;
  /** Fixed in the database: 2 hours, 3 days, 14 days. Shown, never edited. */
  afterHours: number;
  titleEn: string;
  bodyEn: string;
  titleAr: string;
  bodyAr: string;
  updatedAt: string;
};

/** The order the page lists them in: soonest first. */
export const REMINDER_ORDER: ReminderKind[] = [
  "basket",
  "firstOrder",
  "lapsed",
];

/** Null before 0297, which hides the page's content behind a notice. */
export async function fetchReminders(): Promise<Reminder[] | null> {
  const { data, error } = await getClient()
    .from("push_reminders")
    .select(
      "kind, enabled, after_hours, title_en, body_en, title_ar, body_ar, updated_at",
    );
  if (error) {
    if (isMissing(error)) return null;
    throw new Error(`Could not read the reminders: ${error.message}`);
  }
  const rows = (data ?? []) as Array<Record<string, unknown>>;
  return rows
    .map((row) => ({
      kind: row.kind as ReminderKind,
      enabled: row.enabled === true,
      afterHours: Number(row.after_hours),
      titleEn: String(row.title_en ?? ""),
      bodyEn: String(row.body_en ?? ""),
      titleAr: String(row.title_ar ?? ""),
      bodyAr: String(row.body_ar ?? ""),
      updatedAt: String(row.updated_at ?? ""),
    }))
    .sort(
      (a, b) => REMINDER_ORDER.indexOf(a.kind) - REMINDER_ORDER.indexOf(b.kind),
    );
}

export type ReminderChange = Partial<
  Pick<Reminder, "enabled" | "titleEn" | "bodyEn" | "titleAr" | "bodyAr">
>;

/** Only the switch and the words are writable; the timing is the database's. */
export async function updateReminder(
  kind: ReminderKind,
  change: ReminderChange,
): Promise<void> {
  const row: Record<string, unknown> = {};
  if (change.enabled !== undefined) row.enabled = change.enabled;
  if (change.titleEn !== undefined) row.title_en = change.titleEn.trim();
  if (change.bodyEn !== undefined) row.body_en = change.bodyEn.trim();
  if (change.titleAr !== undefined) row.title_ar = change.titleAr.trim();
  if (change.bodyAr !== undefined) row.body_ar = change.bodyAr.trim();

  const { data, error } = await getClient()
    .from("push_reminders")
    .update(row)
    .eq("kind", kind)
    .select("kind");
  if (error) throw new Error(error.message);
  // RLS lets only admins update; anyone else updates nothing, silently.
  if (!data || data.length === 0) {
    throw new Error("Only an admin can change the reminders.");
  }
}

// ---------------------------------------------------------------------------
// Announcements
// ---------------------------------------------------------------------------

export type Announcement = {
  id: string;
  titleEn: string;
  bodyEn: string;
  titleAr: string;
  bodyAr: string;
  storeId: string | null;
  bundleId: string | null;
  sentAt: string;
  /** Customers it went to. */
  recipients: number;
  /** Their phones — a customer may be signed in on several. */
  devices: number;
};

function toAnnouncement(row: Record<string, unknown>): Announcement {
  return {
    id: String(row.id),
    titleEn: String(row.title_en ?? ""),
    bodyEn: String(row.body_en ?? ""),
    titleAr: String(row.title_ar ?? ""),
    bodyAr: String(row.body_ar ?? ""),
    storeId: (row.store_id as string | null) ?? null,
    bundleId: (row.bundle_id as string | null) ?? null,
    sentAt: String(row.sent_at),
    recipients: Number(row.recipients ?? 0),
    devices: Number(row.devices ?? 0),
  };
}

/** The latest first. Null before 0297. */
export async function fetchAnnouncements(): Promise<Announcement[] | null> {
  const { data, error } = await getClient()
    .from("push_announcements")
    .select(
      "id, title_en, body_en, title_ar, body_ar, store_id, bundle_id, sent_at, recipients, devices",
    )
    .order("sent_at", { ascending: false })
    .limit(200);
  if (error) {
    if (isMissing(error)) return null;
    throw new Error(`Could not read the announcements: ${error.message}`);
  }
  return ((data ?? []) as Array<Record<string, unknown>>).map(toAnnouncement);
}

export type Audience = { recipients: number; devices: number };

/** Who an announcement sent now would reach. */
export async function fetchAudience(): Promise<Audience | null> {
  const { data, error } = await getClient().rpc(
    "api_v1_admin_announcement_audience",
  );
  if (error) {
    if (isMissing(error)) return null;
    throw new Error(error.message);
  }
  const row = (Array.isArray(data) ? data[0] : data) as
    Record<string, unknown> | undefined;
  return {
    recipients: Number(row?.recipients ?? 0),
    devices: Number(row?.devices ?? 0),
  };
}

export type AnnouncementDraft = {
  titleEn: string;
  bodyEn: string;
  titleAr: string;
  bodyAr: string;
  storeId: string | null;
  bundleId: string | null;
};

/** The database's limits (0297), checked here too so the form can say so. */
export const TITLE_MAX = 65;
export const BODY_MAX = 240;

/** What is wrong with a draft, field by field; empty when it can be sent. */
export function draftProblems(
  draft: AnnouncementDraft,
): Partial<Record<keyof AnnouncementDraft, "required" | "tooLong">> {
  const problems: Partial<
    Record<keyof AnnouncementDraft, "required" | "tooLong">
  > = {};
  const check = (
    key: "titleEn" | "bodyEn" | "titleAr" | "bodyAr",
    max: number,
  ) => {
    const value = draft[key].trim();
    if (!value) problems[key] = "required";
    else if (value.length > max) problems[key] = "tooLong";
  };
  check("titleEn", TITLE_MAX);
  check("bodyEn", BODY_MAX);
  check("titleAr", TITLE_MAX);
  check("bodyAr", BODY_MAX);
  if (draft.bundleId && !draft.storeId) problems.storeId = "required";
  return problems;
}

/** Send it. Every customer who allows announcements gets it within moments. */
export async function sendAnnouncement(
  draft: AnnouncementDraft,
): Promise<Announcement> {
  const { data, error } = await getClient().rpc(
    "api_v1_admin_send_announcement",
    {
      p_title_en: draft.titleEn.trim(),
      p_body_en: draft.bodyEn.trim(),
      p_title_ar: draft.titleAr.trim(),
      p_body_ar: draft.bodyAr.trim(),
      p_store_id: draft.storeId ?? undefined,
      p_bundle_id: draft.bundleId ?? undefined,
    },
  );
  if (error) {
    if (error.code === "PEMPT") {
      throw new Error("Write the title and the message in both languages.");
    }
    if (error.code === "PBNDL") {
      throw new Error("That bundle is not one of the chosen shop's.");
    }
    if (error.code === "42501") {
      throw new Error("Only an admin can send announcements.");
    }
    throw new Error(error.message);
  }
  return toAnnouncement(data as Record<string, unknown>);
}
