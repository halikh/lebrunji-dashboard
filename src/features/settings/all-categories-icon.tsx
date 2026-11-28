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
} from "./api/app-settings";
import { appSettingsKey } from "./use-clock";

/** Under `appSettingsKey`, like the rest of the row. */
const allIconKey = [...appSettingsKey, "all-categories-icon"] as const;

/**
 * The picture on the customer app's "All" tile (0294).
 *
 * It was a PNG bundled into the app, which took a release to change. Now it
 * is uploaded here, with the same rules as a category's icon — a transparent
 * square — since it stands in the same row beside them.
 *
 * - **Saved on upload**, like the notification sound: choosing a picture is
 *   the action, and there is nothing else on the card to save with it.
 * - **Removing it** leaves the app drawing an empty picture slot, as for a
 *   category without one.
 * - **Hidden before 0294**, rather than an uploader that fails on save.
 */
export function AllCategoriesIcon() {
  const queryClient = useQueryClient();
  const toast = useToasts();

  const icon = useQuery({
    queryKey: allIconKey,
    queryFn: fetchAllCategoriesIcon,
    staleTime: 60_000,
  });

  const save = useMutation({
    mutationFn: updateAllCategoriesIcon,
    onSuccess: (_, url) => {
      queryClient.setQueryData(allIconKey, { supported: true, url });
      toast.success(
        t(url ? "general.allIconSaved" : "general.allIconRemoved"),
      );
    },
    onError: (error) =>
      toast.danger(
        error instanceof Error ? error.message : t("common.somethingWentWrong"),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: allIconKey }),
  });

  if (!icon.data?.supported) return null;

  return (
    <Section
      title={t("general.allIconTitle")}
      description={t("general.allIconBlurb")}
    >
      <Field label={t("general.allIconLabel")} hint={t("general.allIconHint")}>
        <ImageUploader
          value={icon.data.url}
          onChange={(url) => save.mutate(url)}
          folder="category-art"
          shape={ARTWORK_SHAPES.categoryIcon}
          cutout
          prompt={{ kind: "category", subject: "All" }}
          disabled={save.isPending}
        />
      </Field>
    </Section>
  );
}
