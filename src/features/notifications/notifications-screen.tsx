"use client";

import { Bell } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMemo, useState } from "react";

import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  Input,
  Notice,
  Page,
  PageHeader,
  QueryState,
  Section,
  Switch,
  TBody,
  THead,
  Table,
  Tabs,
  Td,
  Textarea,
  Th,
  Tr,
} from "@/components/ui";
import { Select } from "@/components/ui/select";
import { useUnsavedChanges } from "@/components/unsaved-changes";
import { useBundles } from "@/features/catalog/use-bundles";
import { useStores } from "@/features/catalog/use-stores";
import { useClock } from "@/features/settings/use-clock";
import { pickLocalized } from "@/i18n/db-text";
import { t, type TranslationKey } from "@/i18n/translations";

import {
  BODY_MAX,
  draftProblems,
  TITLE_MAX,
  type Announcement,
  type AnnouncementDraft,
  type Reminder,
  type ReminderKind,
} from "./api/notifications";
import {
  useAnnouncements,
  useAudience,
  useReminders,
  useSendAnnouncement,
  useUpdateReminder,
} from "./use-notifications";

type TabKey = "send" | "reminders" | "sent";
const TABS: TabKey[] = ["send", "reminders", "sent"];

/**
 * Push notifications (0297, quotation MAD-2026-06).
 *
 * - **Send** — an announcement in English and Arabic to every customer who
 *   allows "Offers & news", optionally opening a shop or one of its bundles.
 *   It says how many it will reach, and asks before sending: it lands on
 *   phones within moments and cannot be taken back.
 * - **Reminders** — the three the server sends by itself, each with its
 *   switch and its words. When they go out is fixed (and said).
 * - **Sent** — what went out, when, and to how many.
 *
 * Order updates (confirmed, on the way, delivered…) are not here: they are
 * sent by the order moving, in the customer's language, with nothing to set.
 *
 * The tab is in the URL (`?tab=`), replaced not pushed.
 */
export function NotificationsScreen() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const requested = params.get("tab") as TabKey | null;
  const tab: TabKey =
    requested && TABS.includes(requested) ? requested : "send";
  const reminders = useReminders();

  const go = (next: TabKey) =>
    router.replace(next === "send" ? pathname : `${pathname}?tab=${next}`);

  return (
    <Page>
      <PageHeader
        title={t("notifications.title")}
        description={t("notifications.blurb")}
      />
      {reminders.data === null ? (
        <Notice tone="warning" title={t("notifications.notReadyTitle")}>
          {t("notifications.notReadyBody")}
        </Notice>
      ) : (
        <div className="flex min-w-0 flex-col gap-6">
          <Tabs
            items={TABS.map((key) => ({
              key,
              label: t(`notifications.tabs.${key}`),
            }))}
            value={tab}
            onChange={go}
          />
          {tab === "send" && <SendTab onSent={() => go("sent")} />}
          {tab === "reminders" && <RemindersTab />}
          {tab === "sent" && <SentTab />}
        </div>
      )}
    </Page>
  );
}

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

type Opens = "home" | "store" | "bundle";

const EMPTY: AnnouncementDraft = {
  titleEn: "",
  bodyEn: "",
  titleAr: "",
  bodyAr: "",
  storeId: null,
  bundleId: null,
};

function SendTab({ onSent }: { onSent: () => void }) {
  const [draft, setDraft] = useState<AnnouncementDraft>(EMPTY);
  const [opens, setOpens] = useState<Opens>("home");
  const [tried, setTried] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const audience = useAudience();
  const send = useSendAnnouncement();
  const stores = useStores("");
  const bundles = useBundles(
    "",
    opens === "bundle" ? (draft.storeId ?? "") : "",
  );

  const dirty =
    !send.isPending &&
    (draft.titleEn || draft.bodyEn || draft.titleAr || draft.bodyAr) !== "";
  useUnsavedChanges(Boolean(dirty));

  const problems = draftProblems(draft);
  const missingTarget =
    (opens === "store" && !draft.storeId) ||
    (opens === "bundle" && (!draft.storeId || !draft.bundleId));
  const ready = Object.keys(problems).length === 0 && !missingTarget;

  const set = (key: keyof AnnouncementDraft, value: string | null) =>
    setDraft((current) => ({ ...current, [key]: value }));

  const errorFor = (key: "titleEn" | "bodyEn" | "titleAr" | "bodyAr") => {
    if (!tried) return undefined;
    const problem = problems[key];
    if (problem === "required") return t("notifications.required");
    if (problem === "tooLong") {
      return t("notifications.tooLong", {
        max: key.startsWith("title") ? TITLE_MAX : BODY_MAX,
      });
    }
    return undefined;
  };

  const storeOptions = useMemo(
    () =>
      (Array.isArray(stores.data) ? [] : (stores.data?.stores ?? [])).map(
        (store) => ({
          value: store.id,
          label: pickLocalized(store.name),
        }),
      ),
    [stores.data],
  );
  const bundleOptions = useMemo(
    () =>
      (bundles.data ?? [])
        .filter((bundle) => bundle.storeId === draft.storeId)
        .map((bundle) => ({
          value: bundle.id,
          label: pickLocalized(bundle.name),
          detail: bundle.isActive ? undefined : t("notifications.bundleOff"),
        })),
    [bundles.data, draft.storeId],
  );

  const count = (value: string, max: number) =>
    t("notifications.counter", { used: value.trim().length, max });

  const submit = () => {
    setTried(true);
    if (ready) setConfirming(true);
  };

  return (
    <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="flex min-w-0 flex-col gap-6">
        <Section
          title={t("notifications.english")}
          description={t("notifications.englishHint")}
        >
          <div className="flex flex-col gap-4">
            <Field
              label={t("notifications.titleLabel")}
              hint={count(draft.titleEn, TITLE_MAX)}
              error={errorFor("titleEn")}
              required
            >
              {(wiring) => (
                <Input
                  {...wiring}
                  value={draft.titleEn}
                  placeholder={t("notifications.titlePlaceholderEn")}
                  onChange={(event) => set("titleEn", event.target.value)}
                  maxLength={TITLE_MAX}
                />
              )}
            </Field>
            <Field
              label={t("notifications.messageLabel")}
              hint={count(draft.bodyEn, BODY_MAX)}
              error={errorFor("bodyEn")}
              required
            >
              {(wiring) => (
                <Textarea
                  {...wiring}
                  value={draft.bodyEn}
                  placeholder={t("notifications.messagePlaceholderEn")}
                  onChange={(event) => set("bodyEn", event.target.value)}
                  maxLength={BODY_MAX}
                />
              )}
            </Field>
          </div>
        </Section>

        <Section
          title={t("notifications.arabic")}
          description={t("notifications.arabicHint")}
        >
          <div className="flex flex-col gap-4" dir="rtl">
            <Field
              label={t("notifications.titleLabel")}
              hint={count(draft.titleAr, TITLE_MAX)}
              error={errorFor("titleAr")}
              required
            >
              {(wiring) => (
                <Input
                  {...wiring}
                  value={draft.titleAr}
                  placeholder={t("notifications.titlePlaceholderAr")}
                  onChange={(event) => set("titleAr", event.target.value)}
                  maxLength={TITLE_MAX}
                />
              )}
            </Field>
            <Field
              label={t("notifications.messageLabel")}
              hint={count(draft.bodyAr, BODY_MAX)}
              error={errorFor("bodyAr")}
              required
            >
              {(wiring) => (
                <Textarea
                  {...wiring}
                  value={draft.bodyAr}
                  placeholder={t("notifications.messagePlaceholderAr")}
                  onChange={(event) => set("bodyAr", event.target.value)}
                  maxLength={BODY_MAX}
                />
              )}
            </Field>
          </div>
        </Section>

        <Section
          title={t("notifications.opensTitle")}
          description={t("notifications.opensHint")}
        >
          <div className="flex flex-col gap-4">
            <Field label={t("notifications.opensLabel")}>
              {(wiring) => (
                <Select
                  {...wiring}
                  value={opens}
                  onChange={(next) => {
                    setOpens(next as Opens);
                    setDraft((current) => ({
                      ...current,
                      storeId: next === "home" ? null : current.storeId,
                      bundleId: null,
                    }));
                  }}
                  options={(["home", "store", "bundle"] as Opens[]).map(
                    (value) => ({
                      value,
                      label: t(`notifications.opens.${value}`),
                    }),
                  )}
                />
              )}
            </Field>
            {opens !== "home" && (
              <Field
                label={t("notifications.shopLabel")}
                error={
                  tried && !draft.storeId
                    ? t("notifications.pickShop")
                    : undefined
                }
              >
                {(wiring) => (
                  <Select
                    {...wiring}
                    value={draft.storeId ?? ""}
                    onChange={(next) =>
                      setDraft((current) => ({
                        ...current,
                        storeId: next || null,
                        bundleId: null,
                      }))
                    }
                    options={storeOptions}
                    placeholder={t("notifications.pickShop")}
                    disabled={!stores.isSuccess}
                  />
                )}
              </Field>
            )}
            {opens === "bundle" && draft.storeId && (
              <Field
                label={t("notifications.bundleLabel")}
                hint={
                  bundles.isSuccess && bundleOptions.length === 0
                    ? t("notifications.noBundles")
                    : undefined
                }
                error={
                  tried && !draft.bundleId
                    ? t("notifications.pickBundle")
                    : undefined
                }
              >
                {(wiring) => (
                  <Select
                    {...wiring}
                    value={draft.bundleId ?? ""}
                    onChange={(next) => set("bundleId", next || null)}
                    options={bundleOptions}
                    placeholder={t("notifications.pickBundle")}
                    disabled={!bundles.isSuccess || bundleOptions.length === 0}
                  />
                )}
              </Field>
            )}
          </div>
        </Section>
      </div>

      <div className="flex min-w-0 flex-col gap-4 lg:sticky lg:top-6 lg:self-start">
        <Section title={t("notifications.previewTitle")}>
          <div className="flex flex-col gap-3">
            <PhonePreview title={draft.titleEn} body={draft.bodyEn} />
            <PhonePreview title={draft.titleAr} body={draft.bodyAr} rtl />
          </div>
        </Section>
        <p className="text-[13px] text-ink-3">
          {audience.data
            ? t("notifications.audience", {
                customers: audience.data.recipients,
                phones: audience.data.devices,
              })
            : t("notifications.audienceLoading")}
        </p>
        <Button
          variant="primary"
          onClick={submit}
          pending={send.isPending}
          disabled={send.isPending}
        >
          {t("notifications.send")}
        </Button>
      </div>

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t("notifications.confirmTitle")}
        description={t("notifications.confirmBody", {
          customers: audience.data?.recipients ?? 0,
        })}
        confirmLabel={t("notifications.confirmSend")}
        onConfirm={async () => {
          await send.mutateAsync(draft).then(
            () => {
              setDraft(EMPTY);
              setOpens("home");
              setTried(false);
              onSent();
            },
            () => undefined,
          );
        }}
      />
    </div>
  );
}

/** Roughly how a lock screen shows it — the words, not the pixels. */
function PhonePreview({
  title,
  body,
  rtl = false,
}: {
  title: string;
  body: string;
  rtl?: boolean;
}) {
  return (
    <div
      dir={rtl ? "rtl" : "ltr"}
      className="flex gap-3 rounded-lg border border-line bg-subtle p-3"
    >
      <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md bg-surface text-ink-3">
        <Bell aria-hidden className="size-4" />
      </span>
      <div className="min-w-0 text-start">
        <p className="truncate text-[13px] font-semibold text-ink">
          {title.trim() || t("notifications.previewEmptyTitle")}
        </p>
        <p className="line-clamp-3 text-[13px] text-ink-2">
          {body.trim() || t("notifications.previewEmptyBody")}
        </p>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Reminders
// ---------------------------------------------------------------------------

function RemindersTab() {
  const reminders = useReminders();
  const status = reminders.isPending
    ? "pending"
    : reminders.isError
      ? "error"
      : (reminders.data ?? []).length === 0
        ? "empty"
        : "ready";

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <Notice tone="info">{t("notifications.remindersNote")}</Notice>
      <QueryState status={status} onRetry={() => void reminders.refetch()} />
      {status === "ready" &&
        (reminders.data ?? []).map((reminder) => (
          <ReminderCard key={reminder.kind} reminder={reminder} />
        ))}
    </div>
  );
}

const WHEN: Record<ReminderKind, TranslationKey> = {
  basket: "notifications.whenBasket",
  firstOrder: "notifications.whenFirstOrder",
  lapsed: "notifications.whenLapsed",
};

function ReminderCard({ reminder }: { reminder: Reminder }) {
  const update = useUpdateReminder();
  const [words, setWords] = useState({
    titleEn: reminder.titleEn,
    bodyEn: reminder.bodyEn,
    titleAr: reminder.titleAr,
    bodyAr: reminder.bodyAr,
  });
  const dirty =
    words.titleEn !== reminder.titleEn ||
    words.bodyEn !== reminder.bodyEn ||
    words.titleAr !== reminder.titleAr ||
    words.bodyAr !== reminder.bodyAr;
  useUnsavedChanges(dirty);

  const tooLong = (key: keyof typeof words) =>
    words[key].trim().length > (key.startsWith("title") ? TITLE_MAX : BODY_MAX);
  const empty = (key: keyof typeof words) => words[key].trim() === "";
  const invalid = (Object.keys(words) as Array<keyof typeof words>).some(
    (key) => empty(key) || tooLong(key),
  );
  const errorFor = (key: keyof typeof words) =>
    empty(key)
      ? t("notifications.required")
      : tooLong(key)
        ? t("notifications.tooLong", {
            max: key.startsWith("title") ? TITLE_MAX : BODY_MAX,
          })
        : undefined;

  const field = (key: keyof typeof words, rtl: boolean) => {
    const isTitle = key.startsWith("title");
    return (
      <Field
        label={t(
          isTitle ? "notifications.titleLabel" : "notifications.messageLabel",
        )}
        error={errorFor(key)}
      >
        {(wiring) =>
          isTitle ? (
            <Input
              {...wiring}
              dir={rtl ? "rtl" : "ltr"}
              value={words[key]}
              maxLength={TITLE_MAX}
              onChange={(event) =>
                setWords((current) => ({
                  ...current,
                  [key]: event.target.value,
                }))
              }
            />
          ) : (
            <Textarea
              {...wiring}
              dir={rtl ? "rtl" : "ltr"}
              value={words[key]}
              maxLength={BODY_MAX}
              rows={2}
              onChange={(event) =>
                setWords((current) => ({
                  ...current,
                  [key]: event.target.value,
                }))
              }
            />
          )
        }
      </Field>
    );
  };

  return (
    <Section
      title={t(`notifications.reminders.${reminder.kind}`)}
      description={t(WHEN[reminder.kind])}
      actions={
        <Switch
          checked={reminder.enabled}
          onCheckedChange={(on) =>
            update.mutate({ kind: reminder.kind, change: { enabled: on } })
          }
          label={t(reminder.enabled ? "notifications.on" : "notifications.off")}
        />
      }
    >
      <div className="grid gap-4 md:grid-cols-2">
        <div className="flex flex-col gap-3">
          <p className="text-[13px] font-medium text-ink-3">
            {t("notifications.english")}
          </p>
          {field("titleEn", false)}
          {field("bodyEn", false)}
        </div>
        <div className="flex flex-col gap-3">
          <p className="text-[13px] font-medium text-ink-3">
            {t("notifications.arabic")}
          </p>
          {field("titleAr", true)}
          {field("bodyAr", true)}
        </div>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        {dirty && (
          <Button
            variant="ghost"
            onClick={() =>
              setWords({
                titleEn: reminder.titleEn,
                bodyEn: reminder.bodyEn,
                titleAr: reminder.titleAr,
                bodyAr: reminder.bodyAr,
              })
            }
          >
            {t("notifications.discard")}
          </Button>
        )}
        <Button
          variant="primary"
          disabled={!dirty || invalid || update.isPending}
          pending={update.isPending}
          onClick={() => update.mutate({ kind: reminder.kind, change: words })}
        >
          {t("notifications.save")}
        </Button>
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Sent
// ---------------------------------------------------------------------------

function SentTab() {
  const announcements = useAnnouncements();
  const clock = useClock();
  const stores = useStores("");
  const storeName = (id: string | null) =>
    id
      ? pickLocalized(
          (Array.isArray(stores.data) ? [] : (stores.data?.stores ?? [])).find(
            (store) => store.id === id,
          )?.name,
        ) || t("notifications.opens.store")
      : null;

  const rows = announcements.data ?? [];
  const status = announcements.isPending
    ? "pending"
    : announcements.isError
      ? "error"
      : rows.length === 0
        ? "empty"
        : "ready";

  const opens = (row: Announcement) =>
    row.bundleId
      ? t("notifications.opensBundleAt", { shop: storeName(row.storeId) ?? "" })
      : row.storeId
        ? (storeName(row.storeId) ?? "")
        : t("notifications.opens.home");

  if (status !== "ready") {
    return (
      <QueryState
        status={status}
        onRetry={() => void announcements.refetch()}
        empty={
          <EmptyState
            icon={<Bell aria-hidden />}
            title={t("notifications.sentEmptyTitle")}
            description={t("notifications.sentEmptyBody")}
          />
        }
      />
    );
  }

  return (
    <div className="overflow-x-auto rounded-lg border border-line bg-surface">
      <Table>
        <THead>
          <Tr>
            <Th>{t("notifications.colSent")}</Th>
            <Th>{t("notifications.colMessage")}</Th>
            <Th>{t("notifications.colOpens")}</Th>
            <Th className="text-end">{t("notifications.colReached")}</Th>
          </Tr>
        </THead>
        <TBody>
          {rows.map((row) => (
            <Tr key={row.id}>
              <Td className="whitespace-nowrap tabular-nums">
                {clock.dateTime(row.sentAt)}
              </Td>
              <Td>
                <p className="font-medium text-ink">{row.titleEn}</p>
                <p className="line-clamp-2 text-[13px] text-ink-3">
                  {row.bodyEn}
                </p>
              </Td>
              <Td>
                <Badge>{opens(row)}</Badge>
              </Td>
              <Td className="whitespace-nowrap text-end tabular-nums">
                {t("notifications.reached", {
                  customers: row.recipients,
                  phones: row.devices,
                })}
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </div>
  );
}
