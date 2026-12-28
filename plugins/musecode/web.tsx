// The provider on its Settings page: whether it works, Contributor mode, how much
// of the plan is used, its models, and what the command is.
import { Text } from "@earendil-works/elanor-react";
import { defineFacet, NO_TIME, Translations } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	RowHeading,
	RowList,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { ModelsRefreshedRow, ModelsRow } from "@earendil-works/pi-roam/v1/web/providers";
import { MuseModels } from "./contract.ts";
import { MusecodeIcon } from "./icon.tsx";
import { messages } from "./messages.ts";

const READ = ["info", "models", "modelsRefreshedAt", "usage", "about", "cli", "contributor"] as const;

export default defineFacet((_host, self) => {
	thingPage(self, MuseModels, {
		title: messages.message("kindTitle"),
		icon: MusecodeIcon,
		views: [],
		configuration: true,
		status: { component: Status, read: ["cli"] },
		settings: { component: Settings, read: READ },
	});
	self.contribute(Translations, messages.translations);
});

function Status({ held }: ThingSettingsProps<typeof MuseModels, readonly ["cli"]>) {
	const { t } = useMessages(messages);
	const { state, tier, variables } = held.data.cli;
	const said =
		state === "ready" ? t("ready", tier) : state === "conflict" ? t("conflict", variables.join(", ")) : t(state);
	return <Text data-musecode-status={state}>{said}</Text>;
}

function Settings({ held, readOnly }: ThingSettingsProps<typeof MuseModels, typeof READ>) {
	const { t } = useMessages(messages);
	const { info, models, modelsRefreshedAt, usage, about, contributor } = held.data;
	const refresh = readOnly ? undefined : held.can.manage?.refreshModels;
	const action = useAction(held.can.manage);
	return (
		<>
			<RowHeading>{t("usage")}</RowHeading>
			<RowList>
				{usage.at === NO_TIME ? (
					<ValueRow label={t("usage")} value={t("noUsage")} />
				) : (
					usage.windows.map((window) => (
						<ValueRow
							key={window.name}
							label={t("limit", window.name)}
							value={`${window.reached ? t("reached") : t("used", window.used)} · ${t("resets", window.resetsAt)}`}
						/>
					))
				)}
				<ValueRow label="Contributor mode" value={contributor ? t("contributorOn") : t("contributorOff")} />
			</RowList>
			<RowHeading>{t("details")}</RowHeading>
			<RowList>
				<ModelsRow models={models.rows} providerName={info.providerName} />
				<ModelsRefreshedRow
					refreshedAt={modelsRefreshedAt}
					refresh={refresh && { run: () => void action.run((ctx) => refresh({}, ctx)), pending: action.pending }}
				/>
				{about.checkedAt === NO_TIME ? null : (
					<ValueRow label={t("checked")} value={t("checkedAt", about.checkedAt)} />
				)}
				{about.version === "" ? null : <ValueRow label={t("command")} value={about.version} />}
			</RowList>
			<ErrorLine text={action.error} />
		</>
	);
}
