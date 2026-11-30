import { ListSkeleton, Page, Skeleton } from "@/components/ui";
import { t } from "@/i18n/translations";

/**
 * Between routes: the shape of a page — title, toolbar, rows — rather than a
 * spinner on a blank screen, so following a link reads as the page arriving,
 * not as the app stopping. No heading element: recent visits are named from
 * the page's `h1`, and this is not a page.
 */
export default function Loading() {
  return (
    <Page>
      <div
        role="status"
        aria-busy
        aria-label={t("shell.loadingPage")}
        className="flex flex-col gap-6"
      >
        <div className="flex flex-col gap-2">
          <Skeleton className="h-7 w-56" />
          <Skeleton className="h-4 w-80 max-w-full" />
        </div>
        <section className="overflow-hidden rounded-lg border border-line bg-surface shadow-xs">
          <div className="flex items-center gap-3 border-b border-line px-4 py-3 sm:px-5">
            <Skeleton className="h-9 w-full max-w-sm" />
            <Skeleton className="ms-auto h-9 w-24" />
          </div>
          <ListSkeleton rows={8} />
        </section>
      </div>
    </Page>
  );
}
