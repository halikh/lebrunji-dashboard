"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { Field, Section } from "@/components/ui";
import { ImageUploader } from "@/components/ui/image-uploader";
import { useToasts } from "@/components/ui/toast";
import { t } from "@/i18n/translations";
import { ARTWORK_SHAPES } from "@/lib/image-shape";

import {
  fetchAllCategoriesIcon,
  updateAllCategoriesIcon,
  type AllIconSeason,
} from "./api/app-settings";
import { appSettingsKey } from "./use-clock";

/** Under `appSettingsKey`, like the rest of the row. */
const allIconKey = (season: AllIconSeason) =>
  [...appSettingsKey, "all-categories-icon", season] as const;

/**
 * The pictures on the customer app's "All" tile: the everyday one (0294) and
 * the one shown while the Christmas edition is on (0295).
 *
 * It was a PNG bundled into the app, which took a release to change. Now it
 * is uploaded here, with the same rules as a category's icon — a transparent
 * square — since it stands in the same row beside them.
 *
 * - **Saved on upload**, like the notification sound: choosing a picture is
 *   the action, and there is nothing else on the card to save with it.
 * - **Removing the everyday one** leaves the app drawing an empty picture
 *   slot, as for a category without one. **Removing the Christmas one**
 *   leaves the everyday one showing at Christmas too.
 * - **Hidden before its migration**, rather than an uploader that fails on
 *   save; the Christmas field alone before 0295.
 */
export function AllCategoriesIcon() {
  const normal = useAllIcon("normal");
  const christmas = useAllIcon("christmas");

  if (!normal.icon.data?.supported) return null;

  return (
    <Section
      title={t("general.allIconTitle")}
      description={t("general.allIconBlurb")}
    >
      <Field label={t("general.allIconLabel")} hint={t("general.allIconHint")}>
        <ImageUploader
          value={normal.icon.data.url}
          onChange={(url) => normal.save.mutate(url)}
          folder="category-art"
          shape={ARTWORK_SHAPES.categoryIcon}
          cutout
          prompt={{ kind: "category", subject: "All" }}
          disabled={normal.save.isPending}
        />
      </Field>

      {christmas.icon.data?.supported ? (
        <Field
          label={t("general.allIconChristmasLabel")}
          hint={t("general.allIconChristmasHint")}
        >
          <ImageUploader
            value={christmas.icon.data.url}
            onChange={(url) => christmas.save.mutate(url)}
            folder="category-art"
            shape={ARTWORK_SHAPES.categoryIcon}
            cutout
            prompt={{ kind: "category", subject: "All (Christmas)" }}
            disabled={christmas.save.isPending}
          />
        </Field>
      ) : null}
    </Section>
  );
}

function useAllIcon(season: AllIconSeason) {
  const queryClient = useQueryClient();
  const toast = useToasts();
  const key = allIconKey(season);

  const icon = useQuery({
    queryKey: key,
    queryFn: () => fetchAllCategoriesIcon(season),
    staleTime: 60_000,
  });

  const save = useMutation({
    mutationFn: (url: string | null) => updateAllCategoriesIcon(url, season),
    onSuccess: (_, url) => {
      queryClient.setQueryData(key, { supported: true, url });
      toast.success(
        t(
          season === "christmas"
            ? url
              ? "general.allIconChristmasSaved"
              : "general.allIconChristmasRemoved"
            : url
              ? "general.allIconSaved"
              : "general.allIconRemoved",
        ),
      );
    },
    onError: (error) =>
      toast.danger(
        error instanceof Error ? error.message : t("common.somethingWentWrong"),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  });

  return { icon, save };
}
