import { Suspense } from "react";

import { NotificationsScreen } from "@/features/notifications/notifications-screen";
import { t } from "@/i18n/translations";

export const metadata = { title: t("notifications.title") };

export default function NotificationsPage() {
  return (
    <Suspense>
      <NotificationsScreen />
    </Suspense>
  );
}
