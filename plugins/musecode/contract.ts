// The plugin's contract: one kind, a model provider whose login is the `muse` command's own.
import {
	arr,
	bool,
	EpochMs,
	editor,
	method,
	num,
	obj,
	oneOf,
	opt,
	Server,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { musecodePlugin } from "./plugin.ts";

/**
 * What the command says of its login. `checking`: not asked yet; `unknown`: it gave
 * no answer; `conflict`: this Pi was started with an API key variable, which would
 * bill per token instead of against the subscription. Never the account.
 */
export const CliStatus = obj({
	state: oneOf("checking", "ready", "missing", "loggedOut", "unknown", "conflict"),
	tier: str(),
	variables: arr(str()),
});
export type CliStatus = Static<typeof CliStatus>;

/** One allowance window (`five_hour`, `seven_day`): share used (1 = all), reached, reset time. */
export const UsageWindow = obj({ name: str(), used: num(), reached: bool(), resetsAt: EpochMs });
export type UsageWindow = Static<typeof UsageWindow>;

/** The plan's allowance as `muse usage --json` last reported it (`NO_TIME`: never). */
export const UsageReading = obj({ at: EpochMs, tier: str(), windows: arr(UsageWindow) });
export type UsageReading = Static<typeof UsageReading>;

/** The command itself: version (empty: unknown) and when its login was last checked. */
export const About = obj({ version: str(), checkedAt: EpochMs });

/**
 * Muse Code's models. Making one asks only about Contributor mode, which
 * defaults off: on, Meta may train on prompts, code and outputs in exchange for
 * more usage. There is nothing to sign in to here; the command keeps the login.
 */
export const MuseModels = musecodePlugin.thing("models", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: editor, for: "people" },
	state: { cli: CliStatus, usage: UsageReading, about: About, contributor: bool() },
	ticks: {},
	input: obj({ contributor: opt(bool()) }),
});

/** Where a session's worker reports a fresh allowance reading after an answer. */
export const UsageReports = musecodePlugin.remote("usage-reports", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: { report: method(UsageReading) },
});
