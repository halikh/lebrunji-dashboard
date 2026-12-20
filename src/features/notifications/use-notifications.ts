"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useToasts } from "@/components/ui/toast";
import { t } from "@/i18n/translations";

import {
  fetchAnnouncements,
  fetchAudience,
  fetchReminders,
  sendAnnouncement,
  updateReminder,
  type AnnouncementDraft,
  type ReminderChange,
  type ReminderKind,
} from "./api/notifications";

export const notificationKeys = {
  all: ["notifications"] as const,
  reminders: ["notifications", "reminders"] as const,
  announcements: ["notifications", "announcements"] as const,
  audience: ["notifications", "audience"] as const,
};

export function useReminders() {
  return useQuery({
    queryKey: notificationKeys.reminders,
    queryFn: fetchReminders,
  });
}

export function useAnnouncements() {
  return useQuery({
    queryKey: notificationKeys.announcements,
    queryFn: fetchAnnouncements,
  });
}

/** Re-read every minute while the page is open: phones come and go. */
export function useAudience() {
  return useQuery({
    queryKey: notificationKeys.audience,
    queryFn: fetchAudience,
    refetchInterval: 60_000,
  });
}

export function useUpdateReminder() {
  const queryClient = useQueryClient();
  const toast = useToasts();
  return useMutation({
    mutationFn: ({
      kind,
      change,
    }: {
      kind: ReminderKind;
      change: ReminderChange;
    }) => updateReminder(kind, change),
    onSuccess: (_, { change }) =>
      toast.success(
        t(
          change.enabled === undefined
            ? "notifications.reminderSaved"
            : change.enabled
              ? "notifications.reminderOnDone"
              : "notifications.reminderOffDone",
        ),
      ),
    onError: (error) =>
      toast.danger(
        error instanceof Error ? error.message : t("common.somethingWentWrong"),
      ),
    // Whatever happened, show what the database holds.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: notificationKeys.reminders }),
  });
}

export function useSendAnnouncement() {
  const queryClient = useQueryClient();
  const toast = useToasts();
  return useMutation({
    mutationFn: (draft: AnnouncementDraft) => sendAnnouncement(draft),
    onSuccess: (sent) =>
      toast.success(
        t("notifications.sentDone", {
          customers: sent.recipients,
          phones: sent.devices,
        }),
      ),
    onError: (error) =>
      toast.danger(
        error instanceof Error ? error.message : t("common.somethingWentWrong"),
      ),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: notificationKeys.all }),
  });
}
