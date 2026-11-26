"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { ConfirmToggle } from "@/components/ui/confirm-toggle";
import { SettingRow, SettingsGroup } from "@/components/ui/setting-row";
import { useToasts } from "@/components/ui/toast";
import { t } from "@/i18n/translations";

import {
  fetchChristmasEdition,
  updateChristmasEdition,
} from "./api/app-settings";
import { appSettingsKey } from "./use-clock";

/** Under `appSettingsKey`, like the rest of the row. */
const christmasKey = [...appSettingsKey, "christmas"] as const;

/**
 * The customer app's Christmas edition (0290), on or off.
 *
 * It used to be a line in the app's code, which took a release to switch on
 * and another to switch off in January. Now it is this switch.
 *
 * - **Saved on the switch**, not with the form below it: flipping it is the
 *   action, like pausing orders.
 * - **It asks first**, both ways, because every customer sees the change
 *   within moments and nothing here would show a slip.
 * - **The app icon is not covered**, and the row says so: the icon is part of
 *   the store build.
 * - **Hidden before 0290**, rather than a switch that fails on save.
 */
export function ChristmasEdition() {
  const queryClient = useQueryClient();
  const toast = useToasts();

  const christmas = useQuery({
    queryKey: christmasKey,
    queryFn: fetchChristmasEdition,
    staleTime: 60_000,
  });

  const save = useMutation({
    mutationFn: updateChristmasEdition,
    onSuccess: (_, on) => {
      queryClient.setQueryData(christmasKey, on);
      toast.success(
        t(on ? "general.christmasOnDone" : "general.christmasOffDone"),
      );
    },
    onError: (error) =>
      toast.danger(
        error instanceof Error ? error.message : t("common.somethingWentWrong"),
      ),
    // Whatever happened, read back what the database holds — another admin
    // may have flipped it meanwhile.
    onSettled: () => queryClient.invalidateQueries({ queryKey: christmasKey }),
  });

  // Before 0290, or not read yet: nothing to switch.
  if (christmas.data == null) return null;
  const on = christmas.data;

  return (
    <SettingsGroup
      title={t("general.christmasTitle")}
      description={t("general.christmasBlurb")}
    >
      <SettingRow
        label={t("general.christmasRow")}
        description={t("general.christmasIconNote")}
      >
        <ConfirmToggle
          on={on}
          disabled={save.isPending}
          labelOn={t("general.christmasOn")}
          labelOff={t("general.christmasOff")}
          whenTurningOn={{
            titleKey: "general.christmasOnTitle",
            bodyKey: "general.christmasOnBody",
            confirmKey: "general.christmasOnConfirm",
          }}
          whenTurningOff={{
            titleKey: "general.christmasOffTitle",
            bodyKey: "general.christmasOffBody",
            confirmKey: "general.christmasOffConfirm",
          }}
          onChange={async () => {
            await save.mutateAsync(!on).catch(() => undefined);
          }}
        />
      </SettingRow>
    </SettingsGroup>
  );
}
