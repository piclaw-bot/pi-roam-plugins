import { formatNumber, formatTime } from "@earendil-works/pi-roam/v1";
import { musecodePlugin } from "./plugin.ts";

const MOMENT: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" };
const PERCENT: Intl.NumberFormatOptions = { style: "percent", maximumFractionDigits: 0 };

export const messages = musecodePlugin.messages({
	en: {
		kindTitle: "Muse Code",
		checking: "Looking for the muse command…",
		ready: (tier: string) => (tier === "" ? "Logged in" : `Logged in · ${tier}`),
		missing:
			"No muse command on this machine. Install Muse Code (curl -fsSL https://dev.meta.ai/install.sh | bash), then Refresh models",
		loggedOut: "Not logged in: run muse login in a terminal on this machine, then Refresh models",
		unknown: "The muse command didn't say whether it is logged in",
		conflict: (variables: string) =>
			`This Pi was started with ${variables}, which would bill Muse Code per token instead of against the subscription. Start it without`,
		noSignIn: "The muse command keeps this login: run muse login in a terminal on this machine",
		contributorOn:
			"Contributor mode is on for this provider: Meta may train on prompts, code and outputs in exchange for more usage",
		contributorOff: "Contributor mode is off for this provider: content is not used to train Meta models",
		usage: "Usage",
		limit: (name: string) => (name === "five_hour" ? "5-hour limit" : "Weekly limit"),
		used: (share: number) => `${formatNumber(share, PERCENT)} used`,
		reached: "Limit reached",
		resets: (at: number) => `Resets ${formatTime(at, MOMENT)}`,
		noUsage: "How much of the plan is used shows here after the first check.",
		details: "Details",
		command: "muse command",
		checked: "Login last checked",
		checkedAt: (at: number) => formatTime(at, MOMENT),
	},
});
